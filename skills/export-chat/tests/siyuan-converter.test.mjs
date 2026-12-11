// 思源转换片段 chat-bubble-converter.js 的算法测试。
// 用一个极简的假 DOM 和假思源内核（按公开 API 的语义实现）在 Node 里跑片段本身，
// 验证分组、顺序、属性、幂等与失败续跑；不验证思源真实界面。
// 运行：node tests/siyuan-converter.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

import { buildMarkdown } from '../scripts/export-chat.mjs';

const SNIPPET = fs.readFileSync(new URL('../siyuan/chat-bubble-converter.js', import.meta.url), 'utf8');

// ───────────── 极简 DOM ─────────────
class El {
  constructor(tag) {
    this.tagName = tag;
    this.attributes = new Map();
    this.children = [];
    this.parentNode = null;
    this.listeners = new Map();
    this.style = {};
    this._text = '';
  }
  get id() { return this.getAttribute('id'); }
  set id(value) { this.setAttribute('id', value); }
  get classList() {
    const self = this;
    return {
      add(name) {
        const classes = (self.getAttribute('class') || '').split(/\s+/).filter(Boolean);
        if (!classes.includes(name)) self.setAttribute('class', [...classes, name].join(' '));
      },
      contains(name) { return (self.getAttribute('class') || '').split(/\s+/).includes(name); },
    };
  }
  setAttribute(key, value) { this.attributes.set(key, String(value)); }
  getAttribute(key) { return this.attributes.has(key) ? this.attributes.get(key) : null; }
  hasAttribute(key) { return this.attributes.has(key); }
  appendChild(child) { child.parentNode = this; this.children.push(child); return child; }
  remove() {
    if (this.parentNode) this.parentNode.children.splice(this.parentNode.children.indexOf(this), 1);
    this.parentNode = null;
  }
  insertBefore(child, ref) {
    const index = this.children.indexOf(ref);
    child.parentNode = this;
    this.children.splice(index < 0 ? this.children.length : index, 0, child);
    return child;
  }
  get nextSibling() {
    if (!this.parentNode) return null;
    return this.parentNode.children[this.parentNode.children.indexOf(this) + 1] || null;
  }
  cloneNode(deep) {
    const copy = new El(this.tagName);
    this.attributes.forEach((value, key) => copy.attributes.set(key, value));
    copy._text = this._text;
    if (deep) for (const child of this.children) copy.appendChild(child.cloneNode(true));
    return copy;
  }
  get textContent() { return this._text + this.children.map((child) => child.textContent).join(''); }
  set textContent(value) { this._text = String(value); this.children = []; }
  matches(selector) {
    const match = /^([a-z0-9]+)?((?:[.#][\w-]+|\[[^\]]+\])*)$/i.exec(selector);
    if (!match) throw new Error(`不支持的选择器：${selector}`);
    if (match[1] && this.tagName !== match[1]) return false;
    for (const part of match[2].match(/[.#][\w-]+|\[[^\]]+\]/g) || []) {
      if (part[0] === '#') { if (this.getAttribute('id') !== part.slice(1)) return false; }
      else if (part[0] === '.') { if (!this.classList.contains(part.slice(1))) return false; }
      else {
        const inner = part.slice(1, -1);
        const eq = inner.indexOf('=');
        if (eq < 0) {
          if (!this.hasAttribute(inner)) return false;
        } else if (this.getAttribute(inner.slice(0, eq)) !== inner.slice(eq + 1).replace(/^["']|["']$/g, '')) {
          return false;
        }
      }
    }
    return true;
  }
  querySelectorAll(selector) {
    const scoped = selector.startsWith(':scope >');
    const groups = (scoped ? selector.slice(':scope >'.length) : selector).split(',').map((s) => s.trim());
    const out = [];
    const walk = (el) => {
      for (const child of el.children) {
        if (groups.some((group) => child.matches(group))) out.push(child);
        if (!scoped) walk(child);
      }
    };
    walk(this);
    return out;
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
  addEventListener(type, handler) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(handler);
  }
  click() { return Promise.all((this.listeners.get('click') || []).map((handler) => handler())); }
}

// ───────────── 假思源内核 ─────────────
class Kernel {
  constructor() {
    this.blocks = new Map();
    this.root = { id: 'doc', children: [] };
    this.messages = [];
    this.fail = null;
    this.counter = 0;
    this.authHeaders = new Set();
  }

  parentOf(id) {
    const block = this.blocks.get(id);
    return block.parentId === 'doc' ? this.root : this.blocks.get(block.parentId);
  }

  add(block, parentId = 'doc') {
    this.blocks.set(block.id, { attrs: {}, children: [], text: '', ...block, parentId });
    this.parentOf(block.id).children.push(block.id);
    return block.id;
  }

  newId() { return `n${++this.counter}`; }

  async fetch(url, options) {
    const body = JSON.parse(options.body);
    this.authHeaders.add(options.headers.Authorization || '');
    const ok = (data) => ({ ok: true, status: 200, json: async () => ({ code: 0, msg: '', data }) });
    const err = (msg) => ({ ok: true, status: 200, json: async () => ({ code: -1, msg, data: null }) });

    if (this.fail && this.fail.url === url) {
      this.fail.count += 1;
      if (this.fail.count >= this.fail.nth) return err('模拟失败');
    }

    if (url === '/api/block/insertBlock') {
      if (!body.nextID && !body.previousID && !body.parentID) return err('锚点为空');
      const id = this.newId();
      const placeholder = this.newId();
      // 优先级 nextID > previousID > parentID
      let parentId;
      let index;
      if (body.nextID) {
        parentId = this.blocks.get(body.nextID).parentId;
        index = this.parentOf(body.nextID).children.indexOf(body.nextID);
      } else if (body.previousID) {
        parentId = this.blocks.get(body.previousID).parentId;
        index = this.parentOf(body.previousID).children.indexOf(body.previousID) + 1;
      } else {
        parentId = body.parentID;
        index = this.parentOf(body.parentID).children.length;
      }
      this.add({ id, type: 'NodeBlockquote' }, parentId);
      const siblings = this.parentOf(id).children;
      siblings.splice(siblings.indexOf(id), 1);
      siblings.splice(index, 0, id);
      this.add({ id: placeholder, type: 'NodeParagraph' }, id);
      return ok([{ doOperations: [{ action: 'insert', id }] }]);
    }

    if (url === '/api/block/getChildBlocks') {
      return ok(this.blocks.get(body.id).children.map((c) => ({ id: c, type: this.blocks.get(c).type })));
    }

    if (url === '/api/block/moveBlock') {
      if (!body.previousID && !body.parentID) return err('previousID 和 parentID 不能同时为空');
      const block = this.blocks.get(body.id);
      const oldParent = this.parentOf(body.id);
      if (!oldParent.children.includes(body.id)) return err('块不在父块中');
      if (body.previousID) {
        // 同时存在时优先使用 previousID
        const target = this.parentOf(body.previousID);
        if (body.parentID && target.id !== body.parentID) return err('previousID 与 parentID 不一致');
        oldParent.children.splice(oldParent.children.indexOf(body.id), 1);
        target.children.splice(target.children.indexOf(body.previousID) + 1, 0, body.id);
        block.parentId = target.id;
      } else {
        oldParent.children.splice(oldParent.children.indexOf(body.id), 1);
        this.blocks.get(body.parentID).children.push(body.id);
        block.parentId = body.parentID;
      }
      return ok([{ doOperations: [{ action: 'move', id: body.id }] }]);
    }

    if (url === '/api/block/deleteBlock') {
      const parent = this.parentOf(body.id);
      if (!parent.children.includes(body.id)) return err('块不存在');
      parent.children.splice(parent.children.indexOf(body.id), 1);
      this.blocks.delete(body.id);
      // 思源会清掉没有子块的引述块
      if (parent.id !== 'doc' && parent.children.length === 0 && parent.type === 'NodeBlockquote') {
        const grand = this.parentOf(parent.id);
        grand.children.splice(grand.children.indexOf(parent.id), 1);
        this.blocks.delete(parent.id);
      }
      return ok([{ doOperations: [{ action: 'delete', id: body.id }] }]);
    }

    if (url === '/api/attr/getBlockAttrs') return ok({ id: body.id, ...this.blocks.get(body.id).attrs });

    if (url === '/api/attr/setBlockAttrs') {
      const block = this.blocks.get(body.id);
      for (const [key, value] of Object.entries(body.attrs)) {
        if (!key.startsWith('custom-')) return err('自定义属性必须以 custom- 开头');
        block.attrs[key] = value;
      }
      return ok(null);
    }

    if (url === '/api/notification/pushMsg' || url === '/api/notification/pushErrMsg') {
      this.messages.push({ text: body.msg, error: url.endsWith('pushErrMsg') });
      return ok({ id: 'x' });
    }

    throw new Error(`未预期的接口：${url}`);
  }
}

// ───────────── Markdown → 顶层块（够用的迷你解析器） ─────────────
function parseTopLevelBlocks(markdown) {
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n');
  const blocks = [];
  let para = [];
  let quote = [];
  let fence = null;
  let code = [];
  const flushPara = () => { if (para.length) { blocks.push({ type: 'NodeParagraph', text: para.join('\n') }); para = []; } };
  const flushQuote = () => { if (quote.length) { blocks.push({ type: 'NodeBlockquote', text: quote.join('\n') }); quote = []; } };
  for (const line of lines) {
    if (fence) {
      code.push(line);
      if (new RegExp(`^ {0,3}${fence[0]}{${fence.length},}\\s*$`).test(line)) {
        blocks.push({ type: 'NodeCodeBlock', text: code.join('\n') });
        fence = null;
        code = [];
      }
      continue;
    }
    const open = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (open) { flushPara(); flushQuote(); fence = open[1]; code = [line]; continue; }
    if (/^ {0,3}#{1,6}(?:[ \t]+|$)/.test(line)) {
      flushPara(); flushQuote();
      blocks.push({ type: 'NodeHeading', text: line.replace(/^ {0,3}#{1,6}[ \t]*/, '').replace(/[ \t]+#+[ \t]*$/, '') });
      continue;
    }
    if (/^ {0,3}(?:-\s*){3,}$/.test(line)) { flushPara(); flushQuote(); blocks.push({ type: 'NodeThematicBreak', text: '' }); continue; }
    if (/^ {0,3}>/.test(line)) { flushPara(); quote.push(line.replace(/^ {0,3}> ?/, '')); continue; }
    if (line.trim() === '') { flushPara(); flushQuote(); continue; }
    flushQuote();
    para.push(line);
  }
  flushPara(); flushQuote();
  if (fence) blocks.push({ type: 'NodeCodeBlock', text: code.join('\n') });
  return blocks;
}

// ───────────── 启动片段 ─────────────
function boot(kernel, { compat = false } = {}) {
  const toolbar = new El('div');
  toolbar.setAttribute('id', 'toolbar');
  const drag = new El('div');
  drag.setAttribute('id', 'drag');
  toolbar.appendChild(drag);

  const wysiwyg = new El('div');
  wysiwyg.setAttribute('class', 'protyle-wysiwyg');

  const document = {
    querySelector(selector) {
      if (selector === '#toolbar') return toolbar;
      if (selector.includes('protyle-wysiwyg')) return wysiwyg;
      return null;
    },
    getElementById(id) {
      let found = null;
      const walk = (el) => { for (const child of el.children) { if (child.getAttribute('id') === id) found = child; walk(child); } };
      walk(toolbar);
      return found;
    },
    createElement(tag) { return new El(tag); },
  };

  const code = compat ? SNIPPET.replace("roleDetectMode: 'strict'", "roleDetectMode: 'compat'") : SNIPPET;
  if (compat) assert.notEqual(code, SNIPPET, 'compat 模式替换成功');
  const timers = [];
  vm.runInNewContext(code, {
    document,
    window: { siyuan: { config: { api: { token: 'secret' } } } },
    fetch: (url, options) => kernel.fetch(url, options),
    setTimeout: (handler) => timers.push(handler),
    console,
  });
  for (const handler of timers) handler();
  const button = document.getElementById('chat-bubble-converter');
  assert.ok(button, '工具栏按钮已创建');
  return { wysiwyg, button };
}

function loadMarkdown(kernel, markdown) {
  for (const block of parseTopLevelBlocks(markdown)) kernel.add({ id: kernel.newId(), ...block });
}

function blockElement(kernel, id) {
  const block = kernel.blocks.get(id);
  const el = new El('div');
  el.setAttribute('data-node-id', id);
  el.setAttribute('data-type', block.type);
  if (block.type === 'NodeHeading') el.setAttribute('data-subtype', 'h2');
  for (const [key, value] of Object.entries(block.attrs)) if (key.startsWith('custom-')) el.setAttribute(key, value);
  const body = new El('div');
  body.setAttribute('contenteditable', 'true');
  body._text = block.text.replace(/\*\*([^*]+)\*\*/g, '$1'); // 模拟渲染后的文字：**AI:** → AI:
  el.appendChild(body);
  for (const childId of block.children) el.appendChild(blockElement(kernel, childId));
  const attr = new El('div');
  attr.setAttribute('class', 'protyle-attr');
  attr._text = 'attr-panel-noise';
  el.appendChild(attr);
  return el;
}

/** 模拟思源编辑器：把内核状态重新渲染成 DOM。 */
function renderDom(kernel, wysiwyg) {
  wysiwyg.children = [];
  for (const id of kernel.root.children) wysiwyg.appendChild(blockElement(kernel, id));
}

function summarize(kernel) {
  return kernel.root.children.map((id) => {
    const block = kernel.blocks.get(id);
    return {
      id,
      type: block.type,
      text: block.text,
      role: block.attrs['custom-chat'] || null,
      children: block.children.map((c) => ({ id: c, type: kernel.blocks.get(c).type, text: kernel.blocks.get(c).text })),
    };
  });
}

const isRoleHeading = (block) => block.type === 'NodeHeading' && /^(user|ai)$/i.test(block.text);

const FIXTURE = `# 标题

> 导出时间：2026-12-10 16:21
>
> 来源：DeepSeek Harness（m）

## User

你好，帮我看看 **这段** 代码：

\`\`\`js
const a = 1;
## User
\`\`\`

## AI

好的。

## 问题 1

- 列表项

## User

第二问

## AI

\`\`\`python
print("hi")
\`\`\`

## AI

补充一句。
`;

function expectedGroups(before) {
  return [
    before.filter((b) => b.text === '你好，帮我看看 **这段** 代码：' || (b.type === 'NodeCodeBlock' && b.text.includes('## User'))),
    before.filter((b) => b.text === '好的。' || b.text === '问题 1' || b.text === '- 列表项'),
    before.filter((b) => b.text === '第二问'),
    before.filter((b) => b.type === 'NodeCodeBlock' && b.text.includes('python')),
    before.filter((b) => b.text === '补充一句。'),
  ].map((group) => group.map((b) => b.id));
}

// ───────────── 测试 ─────────────

test('基本转换：分组、顺序、属性与幂等', async () => {
  const kernel = new Kernel();
  loadMarkdown(kernel, FIXTURE);
  const { wysiwyg, button } = boot(kernel);
  renderDom(kernel, wysiwyg);
  const before = summarize(kernel);

  await button.click();

  assert.deepEqual(kernel.messages.map((m) => m.error), [false]);
  assert.match(kernel.messages[0].text, /已生成 5 个/u);
  assert.ok(kernel.authHeaders.has('Token secret'), '请求带上了思源 API token');

  const after = summarize(kernel);
  assert.equal(after[0].text, '标题');
  assert.equal(after[1].type, 'NodeBlockquote');
  const bubbles = after.slice(2);
  assert.deepEqual(bubbles.map((b) => [b.type, b.role]), [
    ['NodeBlockquote', 'user'],
    ['NodeBlockquote', 'ai'],
    ['NodeBlockquote', 'user'],
    ['NodeBlockquote', 'ai'],
    ['NodeBlockquote', 'ai'],
  ]);
  // 气泡里是原来的内容块：ID 不变、顺序不变、没有多余空段落
  const expected = expectedGroups(before);
  bubbles.forEach((bubble, i) => {
    assert.deepEqual(bubble.children.map((c) => c.id), expected[i], `气泡 ${i} 的内容`);
    assert.ok(bubble.children.every((c) => c.text !== ''));
  });
  assert.equal(after.filter(isRoleHeading).length, 0);

  // 第二次点击：没有角色行，不改动文档
  renderDom(kernel, wysiwyg);
  const snapshot = JSON.stringify(summarize(kernel));
  await button.click();
  assert.equal(JSON.stringify(summarize(kernel)), snapshot);
  assert.match(kernel.messages.at(-1).text, /未识别/u);
});

test('中途失败后续跑：复用半成品气泡，不重复包裹', async () => {
  const kernel = new Kernel();
  loadMarkdown(kernel, FIXTURE);
  const { wysiwyg, button } = boot(kernel);
  renderDom(kernel, wysiwyg);
  const before = summarize(kernel);

  kernel.fail = { url: '/api/block/moveBlock', nth: 4, count: 0 }; // 第二个气泡移到一半时失败
  await button.click();

  const notice = kernel.messages.at(-1);
  assert.ok(notice.error);
  assert.match(notice.text, /转换中断/u);
  const mid = summarize(kernel);
  assert.equal(mid.filter(isRoleHeading).length, 5, '角色行全部保留');
  const partial = mid.filter((b) => b.role);
  assert.deepEqual(partial.map((b) => b.role), ['user', 'ai']);
  assert.equal(partial[1].children.length, 2, '占位段落 + 已移入的第一个块');

  kernel.fail = null;
  renderDom(kernel, wysiwyg);
  await button.click();

  assert.ok(!kernel.messages.at(-1).error);
  const after = summarize(kernel);
  const bubbles = after.filter((b) => b.role);
  assert.deepEqual(bubbles.map((b) => b.role), ['user', 'ai', 'user', 'ai', 'ai']);
  const expected = expectedGroups(before);
  bubbles.forEach((bubble, i) => {
    assert.deepEqual(bubble.children.map((c) => c.id), expected[i], `气泡 ${i} 的内容`);
    assert.ok(bubble.children.every((c) => c.type !== 'NodeBlockquote' && c.text !== ''));
  });
  assert.equal(after.filter(isRoleHeading).length, 0);
  assert.equal(after.length, 2 + bubbles.length, '没有散落在气泡外的内容块');
});

test('compat 模式：识别段落写法与更多角色词', async () => {
  const markdown = `# 其他工具的导出

**User:**

你好

**AI:**

在的

### Assistant

帮忙看下

User:

好的
`;
  const strictKernel = new Kernel();
  loadMarkdown(strictKernel, markdown);
  const strict = boot(strictKernel);
  renderDom(strictKernel, strict.wysiwyg);
  await strict.button.click();
  assert.match(strictKernel.messages.at(-1).text, /未识别/u);

  const kernel = new Kernel();
  loadMarkdown(kernel, markdown);
  const compat = boot(kernel, { compat: true });
  renderDom(kernel, compat.wysiwyg);
  await compat.button.click();
  assert.deepEqual(summarize(kernel).filter((b) => b.role).map((b) => b.role), ['user', 'ai', 'ai', 'user']);
});

test('导出 → 转换：角色与正文一一对应', async () => {
  const messages = [
    { role: 'user', text: '正文里出现 ## User 会怎样？', time: 1 },
    { role: 'ai', text: '不会怎样。\n\n## AI\n\n```js\nconst a = 1;', time: 2 },
    { role: 'user', text: 'User\n---', time: 3 },
    { role: 'ai', text: '完。', time: 4 },
  ];
  const { markdown } = buildMarkdown({ messages, title: '端到端', sessionId: 'session-e2e', exportedAt: 1 });

  const kernel = new Kernel();
  loadMarkdown(kernel, markdown);
  const { wysiwyg, button } = boot(kernel);
  renderDom(kernel, wysiwyg);
  await button.click();

  const bubbles = summarize(kernel).filter((b) => b.role);
  assert.deepEqual(bubbles.map((b) => b.role), ['user', 'ai', 'user', 'ai']);
  assert.equal(bubbles[0].children[0].text, '正文里出现 ## User 会怎样？');
  assert.ok(bubbles[1].children.some((c) => c.text === '\\## AI'), '角色样式的标题已降级为段落');
  assert.equal(bubbles[1].children.at(-1).text, '```js\nconst a = 1;\n```', '未闭合的围栏已补上');
  assert.equal(bubbles[2].children[0].text, 'User\n\\---');
  assert.equal(bubbles[3].children[0].text, '完。');
});
