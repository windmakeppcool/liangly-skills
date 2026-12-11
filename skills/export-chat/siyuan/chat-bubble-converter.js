/**
 * 思源笔记 JS 片段：把导入的 chat-md 对话文档转成左右对话气泡。
 *
 * 用法：思源 → 设置 → 外观 → 代码片段 → JS，粘贴本文件内容并启用。
 * 之后打开导入的 Markdown 文档，点击顶部工具栏的 💬。
 * 气泡样式见同目录的 chat-bubble.css。
 *
 * 转换逻辑：
 *   1. 扫描文档顶层块，把“标题块里文字恰为 User / AI”的块当作角色行；
 *   2. 相邻两个角色行之间的顶层块归为一条消息（第一个角色行之前的内容保持原样）；
 *   3. 每条消息：在首个内容块之前插入一个空引述块并立刻打上 custom-chat 属性，
 *      把内容块依次移入，再删掉引述块自带的空段落；
 *   4. 所有气泡建好之后再删除角色行。
 * 中途失败时角色行与已建好的气泡都还在，重新点击会接着做，不会重复包裹。
 *
 * 用到的接口（均为思源公开 API）：insertBlock、moveBlock、getChildBlocks、
 * deleteBlock、getBlockAttrs、setBlockAttrs、pushMsg / pushErrMsg。
 */
(function () {
    'use strict';

    const CONFIG = {
        // 角色行识别模式：
        //   'strict' —— 只认“标题块里文字恰为 User / AI”（export-chat 技能导出的格式）
        //   'compat' —— 另外兼容 **AI:**、纯文本 User: 等段落写法与更多角色词，
        //               用来转换其他工具导出的对话
        roleDetectMode: 'strict',
        // 气泡属性名，CSS 靠它区分左右
        attrName: 'custom-chat',
        // 是否删除顶层水平分割线（---）。本格式不产生分割线，默认不删以免误伤正文
        deleteThematicBreaks: false,
        buttonId: 'chat-bubble-converter',
    };

    const COMPAT_TOKENS = {
        user: ['user', 'me', '我', 'human', 'prompt'],
        ai: ['ai', 'assistant', 'trae', 'chatgpt', 'claude', 'gpt', 'bot', 'response'],
    };

    // ───────────────────────── 工具函数 ─────────────────────────

    async function apiRequest(url, data) {
        const headers = { 'Content-Type': 'application/json' };
        const token = window.siyuan && window.siyuan.config && window.siyuan.config.api
            ? window.siyuan.config.api.token
            : '';
        if (token) headers.Authorization = `Token ${token}`;

        const res = await fetch(url, {
            method: 'POST',
            headers,
            body: JSON.stringify(data),
        });
        let json;
        try {
            json = await res.json();
        } catch {
            throw new Error(`${url} 返回了非 JSON 响应（HTTP ${res.status}）`);
        }
        if (!res.ok || (typeof json.code === 'number' && json.code !== 0)) {
            throw new Error(`${url}：${json.msg || res.statusText || '请求失败'}`);
        }
        return json;
    }

    async function notify(msg, isError = false, timeout = 3500) {
        try {
            await apiRequest(`/api/notification/${isError ? 'pushErrMsg' : 'pushMsg'}`, { msg, timeout });
        } catch (error) {
            console.error('[chat-bubble-converter] 通知失败', error);
        }
    }

    function findActiveWysiwyg() {
        return document.querySelector('.layout__wnd--active .protyle:not(.fn__none) .protyle-wysiwyg')
            || document.querySelector('.protyle:not(.fn__none) .protyle-wysiwyg');
    }

    /** 取块的正文纯文字（不含块属性面板、图标等非正文节点）。 */
    function blockText(block) {
        const clone = block.cloneNode(true);
        clone.querySelectorAll('.protyle-attr, .protyle-icons, .protyle-gutter, .protyle-action')
            .forEach((el) => el.remove());
        return (clone.textContent || '').replace(/\s+/g, ' ').trim();
    }

    /** 判断一个顶层块是不是角色行；是则返回 'user' / 'ai'，否则返回 null。 */
    function detectRole(block) {
        const type = block.getAttribute('data-type');
        const compat = CONFIG.roleDetectMode === 'compat';
        if (type !== 'NodeHeading' && !(compat && type === 'NodeParagraph')) return null;

        const text = blockText(block);
        if (text === '' || text.length > 40) return null;
        const token = text.replace(/[:：]+$/u, '').trim().toLowerCase();

        if (token === 'user') return 'user';
        if (token === 'ai') return 'ai';
        if (!compat) return null;
        if (COMPAT_TOKENS.user.includes(token)) return 'user';
        if (COMPAT_TOKENS.ai.includes(token)) return 'ai';
        return null;
    }

    /** 已经是气泡的引述块（带 custom-chat 属性）。 */
    async function isConvertedBubble(block, id) {
        if (block.getAttribute('data-type') !== 'NodeBlockquote') return false;
        const res = await apiRequest('/api/attr/getBlockAttrs', { id });
        return Boolean(res.data && res.data[CONFIG.attrName]);
    }

    /** 删掉气泡首尾的空段落（上次中断时留下的占位段落）。 */
    async function removeEmptyEdgeParagraphs(bubbleId) {
        const wysiwyg = findActiveWysiwyg();
        const bubble = wysiwyg ? wysiwyg.querySelector(`:scope > [data-node-id="${bubbleId}"]`) : null;
        if (!bubble) return;
        const children = Array.from(bubble.querySelectorAll(':scope > [data-node-id]'));
        if (children.length < 2) return;
        for (const child of [children[0], children[children.length - 1]]) {
            if (child.getAttribute('data-type') === 'NodeParagraph' && blockText(child) === '') {
                await apiRequest('/api/block/deleteBlock', { id: child.getAttribute('data-node-id') });
            }
        }
    }

    // ───────────────────────── 扫描与转换 ─────────────────────────

    /**
     * 只读扫描：把顶层块分成若干消息组，不改动文档。
     * 每组：{ role, ids: 待移入的内容块, bubbleId: 可复用的已有气泡（没有则为空） }
     */
    async function buildPlan(wysiwyg) {
        const blocks = Array.from(wysiwyg.querySelectorAll(':scope > [data-node-id]'));
        const plan = { groups: [], headerIds: [], breakIds: [] };
        let current = null;

        for (const block of blocks) {
            const id = block.getAttribute('data-node-id');
            if (!id) continue;

            if (block.getAttribute('data-type') === 'NodeThematicBreak') {
                if (CONFIG.deleteThematicBreaks) plan.breakIds.push(id);
                else if (current) current.ids.push(id);
                continue;
            }

            const role = detectRole(block);
            if (role) {
                current = { role, ids: [], bubbleId: '' };
                plan.groups.push(current);
                plan.headerIds.push(id);
                continue;
            }

            if (!current) continue; // 第一个角色行之前的标题、元信息保持原样

            if (await isConvertedBubble(block, id)) {
                // 紧跟在角色行后的已有气泡是上次中断留下的半成品，续跑时接着往里放；
                // 其余位置的气泡直接跳过，避免重复包裹
                if (current.ids.length === 0 && !current.bubbleId) current.bubbleId = id;
                continue;
            }
            current.ids.push(id);
        }
        return plan;
    }

    /** 把一条消息的内容块包进引述块（新建成续用），并打上角色属性。 */
    async function createBubble(group) {
        let bubbleId = group.bubbleId;
        let previousId = '';
        let placeholderId = '';

        if (bubbleId) {
            // 续跑：复用上次中断时已经建好的气泡，把剩余内容块追加到末尾
            const childRes = await apiRequest('/api/block/getChildBlocks', { id: bubbleId });
            const children = Array.isArray(childRes.data) ? childRes.data : [];
            previousId = children.length > 0 ? children[children.length - 1].id : '';
        } else {
            // nextID：在首个内容块之前插入，位置最准确（优先级高于 previousID / parentID）
            const insertRes = await apiRequest('/api/block/insertBlock', {
                dataType: 'markdown',
                data: '> ',
                nextID: group.ids[0],
            });
            bubbleId = insertRes.data && insertRes.data[0] && insertRes.data[0].doOperations
                ? insertRes.data[0].doOperations[0].id
                : '';
            if (!bubbleId) throw new Error('未能取得新建引述块的 ID');

            // 先打属性：之后任何一步失败，这个气泡都能在下次点击时被认出来
            await apiRequest('/api/attr/setBlockAttrs', {
                id: bubbleId,
                attrs: { [CONFIG.attrName]: group.role },
            });

            // 新建的引述块自带一个空段落：内容块依次移到它后面，最后把它删掉
            const childRes = await apiRequest('/api/block/getChildBlocks', { id: bubbleId });
            const children = Array.isArray(childRes.data) ? childRes.data : [];
            placeholderId = children.length > 0 ? children[0].id : '';
            previousId = placeholderId;
        }

        for (const id of group.ids) {
            await apiRequest('/api/block/moveBlock', { id, parentID: bubbleId, previousID: previousId });
            previousId = id;
        }
        if (placeholderId) await apiRequest('/api/block/deleteBlock', { id: placeholderId });
    }

    let running = false;

    async function convertMarkdownChatDoc() {
        if (running) return;
        const wysiwyg = findActiveWysiwyg();
        if (!wysiwyg) {
            await notify('没有找到正在编辑的文档', true);
            return;
        }

        running = true;
        try {
            let plan;
            try {
                plan = await buildPlan(wysiwyg);
            } catch (error) {
                await notify(`读取文档失败：${error.message}`, true, 7000);
                return;
            }

            if (plan.groups.length === 0) {
                await notify('未识别到 User / AI 角色行（标题块里文字恰为 User 或 AI）');
                return;
            }

            const groups = plan.groups.filter((group) => group.ids.length > 0 || group.bubbleId);
            let done = 0;
            try {
                for (const group of groups) {
                    if (group.bubbleId) await removeEmptyEdgeParagraphs(group.bubbleId);
                    if (group.ids.length === 0) continue;
                    await createBubble(group);
                    done += 1;
                }
                for (const id of plan.headerIds) await apiRequest('/api/block/deleteBlock', { id });
                for (const id of plan.breakIds) await apiRequest('/api/block/deleteBlock', { id });
            } catch (error) {
                await notify(
                    `转换中断：本次处理了 ${done} 个气泡，${error.message}。`
                    + '角色行已保留，修复后重新点击即可续跑；也可以按 Ctrl+Z 撤销。',
                    true,
                    9000,
                );
                return;
            }
            await notify(`已生成 ${done} 个聊天气泡`);
        } finally {
            running = false;
        }
    }

    // ───────────────────────── 工具栏按钮 ─────────────────────────

    function addConvertBtn() {
        const toolbar = document.querySelector('#toolbar');
        if (!toolbar || document.getElementById(CONFIG.buttonId)) return;

        const btn = document.createElement('div');
        btn.id = CONFIG.buttonId;
        btn.className = 'toolbar__item ariaLabel';
        btn.setAttribute('aria-label', '将导入的 Markdown 对话自动分组并转为气泡');
        btn.textContent = '💬';
        btn.style.fontSize = '15px';
        btn.style.cursor = 'pointer';
        btn.addEventListener('click', convertMarkdownChatDoc);

        const dragEl = toolbar.querySelector('#drag');
        if (dragEl && dragEl.nextSibling) {
            toolbar.insertBefore(btn, dragEl.nextSibling);
        } else {
            toolbar.appendChild(btn);
        }
    }

    setTimeout(addConvertBtn, 1500);
})();
