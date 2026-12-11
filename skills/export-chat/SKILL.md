---
name: export-chat
description: 将当前与 AI 的对话导出为 chat-md 格式的 Markdown 文件，供导入思源笔记后转成左右对话气泡。当用户说“导出对话”“导出当前会话”“把这段对话导出成 md”“export chat”，或要把对话存档到思源笔记时使用。
---

# 导出对话为 chat-md

把 DSH 会话里的人类消息与 AI 回复导出成一个 Markdown 文件。文件导入思源笔记后，用配套的 JS 片段一键转成左右对话气泡。

脚本直接读取 DSH 的会话日志，不依赖对话上下文：长对话也能完整导出，不会因为上下文被压缩而丢失。

## 流程

1. 取 Node 可执行文件：调用 `load_workspace_dependencies`，用返回的 `node` 路径。没有这个工具时用 PATH 里的 `node`。需要 Node ≥ 22.15 或 ≥ 23.8（zlib 自带 Zstandard）。
2. 运行导出脚本（路径相对本技能目录，技能加载时会给出 Base directory）：

   ```
   "<node>" "<技能目录>/scripts/export-chat.mjs" --out "<保存位置>"
   ```

   用户没有指定保存位置时，去掉 `--out`，文件会写到当前工作目录的 `chat-exports/`。
3. 读脚本输出：文件完整路径、消息条数、警告。
4. 回复用户：给出文件路径和条数，并提示后续步骤——把文件导入思源，打开文档，点顶部工具栏的 💬。不要把对话内容再贴一遍。

正在生成中的这条 AI 回复不会出现在文件里；需要包含它时，等回复完成后再导出一次。

## 参数

| 参数 | 作用 |
|---|---|
| `--out <路径>` | 输出文件；给目录则在其中自动命名。默认 `./chat-exports/chat-<时间>-<标题>.md` |
| `--session <id>` | 导出指定会话（完整 ID 或前 8 位以上的前缀）；默认当前会话 |
| `--log <文件>` | 直接指定会话日志文件 |
| `--final-only` | 每轮只保留 AI 的最后一条回复 |
| `--merge-turn` | 把同一轮内的多条 AI 消息合并成一个气泡 |
| `--stdout` | 把 Markdown 打印到标准输出，不写文件 |
| `--force` | 覆盖已存在的目标文件 |
| `--quiet` | 不打印摘要 |

## 导出内容

人类消息与 AI 的可见文字回复。不含思考过程、工具调用、系统提示和上下文注入。格式细节见 `references/chat-md-format.md`。

## 思源笔记

| 文件 | 用途 |
|---|---|
| `siyuan/chat-bubble-converter.js` | JS 片段：在工具栏加 💬 按钮，点击后把当前文档转成气泡 |
| `siyuan/chat-bubble.css` | CSS 片段：左右气泡样式 |

安装：思源 → 设置 → 外观 → 代码片段，分别粘贴到 JS 和 CSS 标签页并启用。

脚本默认只认标题块里的 `## User` / `## AI`（本技能导出的格式）。要转换其他工具导出的对话，把脚本顶部的 `roleDetectMode` 改成 `'compat'`。

## 故障排查

| 现象 | 处理 |
|---|---|
| 提示找不到会话日志 | 确认 DSH 的会话目录在 `~/.dsh/sessions`（或 `DSH_HOME` 指向的位置）；远程工作区的会话不在本机时，用 `--log` 指定文件 |
| 提示 Node 不支持 Zstandard | 换用 DSH 自带的 Node（`load_workspace_dependencies` 返回的路径） |
| 提示日志格式不是 v4 | 本脚本只支持 v4 日志。不要凭记忆编造对话内容，如实告知用户 |
| 提示目标文件已存在 | 换路径，或加 `--force` |
| 写入被文件沙箱拒绝 | 把文件存到工作区内，或按提示授权 |
| 思源里点 💬 提示“未识别到角色行” | 确认文档是导入的 md、角色行没被改动、JS 片段已启用 |

## 测试

改过脚本后运行（需要 Node ≥ 22.15 / 23.8）：

```
"<node>" "<技能目录>/tests/export-chat.test.mjs"
"<node>" "<技能目录>/tests/siyuan-converter.test.mjs"
```
