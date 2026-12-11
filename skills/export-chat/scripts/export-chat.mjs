#!/usr/bin/env node
/**
 * export-chat.mjs —— 把 DeepSeek Harness (DSH) 的会话日志导出为 chat-md 格式的 Markdown。
 *
 * 用法：
 *   node export-chat.mjs [--session <id>] [--log <文件>] [--out <文件或目录>]
 *                        [--final-only | --merge-turn] [--stdout] [--force] [--quiet]
 *
 * 数据来源：DSH 的 JSONL 会话持久化产物
 *   ~/.dsh/sessions/<项目目录>/<sessionId>/session.v4.jsonl.zstd
 * 该文件是仅追加日志：若干 Zstandard 帧首尾拼接，每帧内一行一个 JSON 事件。
 * 本脚本只读这个文件，不依赖 DSH 运行时；需要 Node ≥ 22.15 / 23.8（zlib 自带 zstd）。
 *
 * 选取规则与 DSH 自带的“复制会话为 Markdown”一致：
 *   - user/message：只取 surfaceOp === "append" 且 source.kind === "user" 的人类消息；
 *   - assistant/message：只取 surfaceOp === "append"，且只保留 text 块
 *     （reasoning 思考块与 tool-call 工具调用不导出）；
 *   - 压缩检查点等 surfaceOp 为 replace 的表层替换事件不导出。
 *
 * 输出格式见上一级目录的 references/chat-md-format.md。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import zlib from 'node:zlib';

const SUPPORTED_VERSION = 4;
const ZSTD_MAGIC = 0xfd2fb528;
const ROLE_HEADING = { user: '## User', ai: '## AI' };

/** 角色词：渲染后的标题/段落文字只要是 User 或 AI（可带冒号）就会被思源转换脚本当成角色行。 */
const ROLE_TOKEN_RE = /^(user|ai)[:：]?$/iu;
const ATX_HEADING_RE = /^ {0,3}#{1,6}(?:[ \t]+(.*?))?[ \t]*$/u;
const SETEXT_UNDERLINE_RE = /^ {0,3}(=+|-+)[ \t]*$/u;
const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/u;
const LIST_ITEM_RE = /^ {0,3}(?:[-*+]|\d{1,9}[.)])[ \t]/u;
const LOG_FILE_RE = /^session(?:\.v(\d+))?\.jsonl(\.zstd)?$/;

class UsageError extends Error {}

// ───────────────────────────── 命令行 ─────────────────────────────

const HELP = `把 DSH 会话导出为 chat-md 格式的 Markdown（用于导入思源笔记后转成对话气泡）。

用法：
  node export-chat.mjs [选项]

选项：
  --session <id>     要导出的会话 ID；默认取环境变量 DSH_SESSION_ID（当前会话）
  --log <文件>       直接指定会话日志文件，跳过自动查找
  --out <路径>       输出文件；若是目录则在其中自动命名。默认 ./chat-exports/<自动命名>.md
  --final-only       每轮只保留 AI 的最后一条回复（省略中间的“我先看看…”类消息）
  --merge-turn       把同一轮内的多条 AI 消息合并成一个气泡
  --stdout           把 Markdown 打印到标准输出，不写文件
  --force            目标文件已存在时允许覆盖
  --quiet            不打印摘要
  --help             显示本帮助

导出内容：人类消息与 AI 的可见文字回复；不含思考过程、工具调用、系统提示与上下文注入。
`;

function parseArgs(argv) {
  const valueKeys = new Set(['session', 'log', 'out']);
  const flagKeys = new Set(['final-only', 'merge-turn', 'stdout', 'force', 'quiet', 'help']);
  const values = new Map();
  const flags = new Set();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('--')) throw new UsageError(`无法识别的参数：${arg}`);
    let key = arg.slice(2);
    let value;
    const eq = key.indexOf('=');
    if (eq >= 0) {
      value = key.slice(eq + 1);
      key = key.slice(0, eq);
    }
    if (valueKeys.has(key)) {
      if (value === undefined) {
        value = argv[++i];
        if (value === undefined) throw new UsageError(`参数 --${key} 缺少取值`);
      }
      values.set(key, value);
    } else if (flagKeys.has(key)) {
      if (value !== undefined) throw new UsageError(`参数 --${key} 不接受取值`);
      flags.add(key);
    } else {
      throw new UsageError(`未知参数：--${key}`);
    }
  }
  if (flags.has('final-only') && flags.has('merge-turn')) {
    throw new UsageError('--final-only 与 --merge-turn 不能同时使用');
  }
  return { values, flags };
}

// ───────────────────────────── 定位日志 ─────────────────────────────

function dshHome() {
  const home = process.env.DSH_HOME;
  return home && home.trim() !== '' ? home : path.join(os.homedir(), '.dsh');
}

/** 在一个会话目录里选出规范日志文件：版本号最高者优先，同版本优先压缩文件。 */
function pickLogFile(dir) {
  let best = null;
  for (const name of fs.readdirSync(dir)) {
    const match = LOG_FILE_RE.exec(name);
    if (match === null) continue;
    const candidate = {
      name,
      version: match[1] === undefined ? 0 : Number(match[1]),
      compressed: match[2] === '.zstd',
    };
    if (
      best === null ||
      candidate.version > best.version ||
      (candidate.version === best.version && candidate.compressed && !best.compressed)
    ) {
      best = candidate;
    }
  }
  return best;
}

/**
 * 在 ~/.dsh/sessions 下按会话 ID 查找日志。
 * ID 可以是完整的会话目录名，也可以是足够长（≥ 8 个字符）且唯一的目录名前缀。
 */
export function locateSessionLog(sessionId, sessionsRoot = path.join(dshHome(), 'sessions')) {
  let projects;
  try {
    projects = fs.readdirSync(sessionsRoot, { withFileTypes: true });
  } catch {
    throw new UsageError(`未找到 DSH 会话目录：${sessionsRoot}`);
  }
  const allowPrefix = sessionId.length >= 8;
  const exact = [];
  const prefixed = [];
  for (const project of projects) {
    if (!project.isDirectory()) continue;
    const projectDir = path.join(sessionsRoot, project.name);
    let sessions;
    try {
      sessions = fs.readdirSync(projectDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const session of sessions) {
      if (!session.isDirectory()) continue;
      const isExact = session.name === sessionId;
      if (!isExact && !(allowPrefix && session.name.startsWith(sessionId))) continue;
      const dir = path.join(projectDir, session.name);
      const picked = pickLogFile(dir);
      if (picked === null) continue;
      (isExact ? exact : prefixed).push({ dir, ...picked });
    }
  }
  const hits = exact.length > 0 ? exact : prefixed;
  if (hits.length === 0) {
    throw new UsageError(`在 ${sessionsRoot} 下未找到会话 ${sessionId} 的日志`);
  }
  if (hits.length > 1) {
    throw new UsageError(`会话 ID 前缀 ${sessionId} 匹配到多个会话，请提供完整 ID`);
  }
  return hits[0];
}

// ───────────────────────────── 解码日志 ─────────────────────────────

/**
 * 按 Zstandard 帧结构（RFC 8878）逐帧定界，不解压内容。
 * 返回完整帧的字节区间；如果文件尾部是一帧没写完的部分，额外返回 tornStart。
 */
export function scanZstdFrames(buf) {
  const frames = [];
  let offset = 0;
  const torn = (start) => ({ frames, tornStart: start });
  while (offset < buf.length) {
    const start = offset;
    if (buf.length - offset < 4) return torn(start);
    if (buf.readUInt32LE(offset) !== ZSTD_MAGIC) {
      throw new Error(`日志不是合法的 Zstandard 帧拼接（偏移 ${offset} 处的魔数不符）`);
    }
    offset += 4;
    if (offset >= buf.length) return torn(start);

    const descriptor = buf.readUInt8(offset);
    offset += 1;
    if ((descriptor & 0x18) !== 0) throw new Error('Zstandard 帧头的保留位非零');
    const contentSizeFlag = descriptor >>> 6;
    const singleSegment = (descriptor & 0x20) !== 0;
    const checksum = (descriptor & 0x04) !== 0;
    const dictionaryFlag = descriptor & 0x03;
    const dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag;
    const contentSizeBytes = contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : 1 << contentSizeFlag;
    const headerRest = (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes;
    if (buf.length - offset < headerRest) return torn(start);
    offset += headerRest;

    for (;;) {
      if (buf.length - offset < 3) return torn(start);
      const blockHeader = buf.readUIntLE(offset, 3);
      offset += 3;
      const lastBlock = (blockHeader & 1) !== 0;
      const blockType = (blockHeader >>> 1) & 0x03;
      const blockSize = blockHeader >>> 3;
      if (blockType === 3) throw new Error('Zstandard 块类型为保留值');
      const payload = blockType === 1 ? 1 : blockSize; // RLE 块只有 1 字节载荷
      if (buf.length - offset < payload) return torn(start);
      offset += payload;
      if (lastBlock) break;
    }

    if (checksum) {
      if (buf.length - offset < 4) return torn(start);
      offset += 4;
    }
    frames.push({ start, end: offset });
  }
  return { frames };
}

/** 读出日志文本：返回若干段（每段来自一帧），以及解码过程中的警告。 */
export function decodeLog(file) {
  const warnings = [];
  const buf = fs.readFileSync(file);
  if (buf.length < 4 || buf.readUInt32LE(0) !== ZSTD_MAGIC) {
    return { parts: [buf.toString('utf8')], warnings }; // 未启用压缩的纯文本日志
  }
  if (typeof zlib.zstdDecompressSync !== 'function') {
    throw new UsageError('当前 Node 不支持 Zstandard（需要 Node ≥ 22.15 或 ≥ 23.8），请改用 DSH 自带的 Node 运行。');
  }
  const { frames, tornStart } = scanZstdFrames(buf);
  const parts = frames.map((frame) => zlib.zstdDecompressSync(buf.subarray(frame.start, frame.end)).toString('utf8'));
  if (tornStart !== undefined) {
    // 导出时 DSH 可能正在追加：尝试解出尾帧里已经完整的行，丢掉最后半行。
    let recovered = '';
    try {
      recovered = zlib
        .zstdDecompressSync(buf.subarray(tornStart), { finishFlush: zlib.constants.ZSTD_e_flush })
        .toString('utf8');
    } catch {
      recovered = '';
    }
    const lastNewline = recovered.lastIndexOf('\n');
    if (lastNewline >= 0) {
      parts.push(recovered.slice(0, lastNewline + 1));
      warnings.push('日志最后一帧尚未写完，已忽略其中不完整的一行');
    } else {
      warnings.push('日志最后一帧尚未写完，已忽略');
    }
  }
  return { parts, warnings };
}

/** 逐行解析 JSON 事件；第一行 type === "session" 是日志头。 */
export function parseLog(parts, warnings = []) {
  let header = null;
  const events = [];
  let lineNo = 0;
  for (const part of parts) {
    for (const raw of part.split('\n')) {
      lineNo += 1;
      const line = raw.trim();
      if (line === '') continue;
      let record;
      try {
        record = JSON.parse(line);
      } catch {
        warnings.push(`日志第 ${lineNo} 行不是合法 JSON，已跳过`);
        continue;
      }
      if (record === null || typeof record !== 'object') continue;
      if (record.type === 'session' && header === null) {
        header = record;
        continue;
      }
      if (typeof record.seq === 'number') events.push(record);
    }
  }
  events.sort((a, b) => a.seq - b.seq); // 稳定排序：正常情况下文件顺序已是 seq 顺序
  return { header, events };
}

// ───────────────────────────── 提取对话 ─────────────────────────────

function attachmentName(attachment) {
  const name = attachment && typeof attachment.name === 'string'
    ? attachment.name.replace(/\s+/gu, ' ').replace(/[[\]]/gu, '').trim()
    : '';
  return name === '' ? '未命名' : name;
}

/** 取出消息里对用户可见的文字：text 块原样保留，图片/文件写成占位标签，其余块忽略。 */
export function visibleText(content) {
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (block === null || typeof block !== 'object') continue;
    if (block.type === 'text') {
      if (typeof block.text === 'string' && block.text !== '') parts.push(block.text);
    } else if (block.type === 'image') {
      parts.push(`[图片：${attachmentName(block.attachment)}]`);
    } else if (block.type === 'file') {
      parts.push(`[文件：${attachmentName(block.attachment)}]`);
    }
  }
  return parts.join('\n\n');
}

/** 从事件流里挑出人类消息与 AI 回复，并顺带取出标题与模型名。 */
export function collectConversation(events) {
  const messages = [];
  let title = '';
  let requestModel = '';
  let selectedModel = '';
  let turn = 0;
  for (const event of events) {
    const data = event.data !== null && typeof event.data === 'object' ? event.data : {};
    switch (event.type) {
      case 'session/title':
        if (typeof data.title === 'string') title = data.title;
        break;
      case 'request/context':
        if (typeof data.model === 'string' && data.model !== '') requestModel = data.model;
        break;
      case 'model/selection':
        if (typeof data.model === 'string' && data.model !== '') selectedModel = data.model;
        break;
      case 'turn/start':
        if (typeof data.turn === 'number') turn = data.turn;
        break;
      case 'user/message': {
        if (event.surfaceOp !== 'append' || !data.source || data.source.kind !== 'user') break;
        const text = visibleText(data.content);
        if (text.trim() === '') break;
        messages.push({ role: 'user', text, time: event.time, seq: event.seq, turn });
        break;
      }
      case 'assistant/message': {
        if (event.surfaceOp !== 'append') break;
        const text = visibleText(data.message && data.message.content);
        if (text.trim() === '') break;
        messages.push({
          role: 'ai',
          text,
          time: event.time,
          seq: event.seq,
          turn: typeof data.turn === 'number' ? data.turn : turn,
        });
        break;
      }
      default:
        break;
    }
  }
  return { messages, title: title.trim(), model: requestModel || selectedModel };
}

/** --final-only：每轮只留最后一条 AI 消息；--merge-turn：同一轮的 AI 消息合并成一条。 */
export function applyTurnMode(messages, { finalOnly = false, mergeTurn = false } = {}) {
  if (!finalOnly && !mergeTurn) return messages;
  const out = [];
  for (let i = 0; i < messages.length; ) {
    const first = messages[i];
    if (first.role !== 'ai') {
      out.push(first);
      i += 1;
      continue;
    }
    let end = i + 1;
    while (end < messages.length && messages[end].role === 'ai' && messages[end].turn === first.turn) end += 1;
    const run = messages.slice(i, end);
    if (finalOnly) {
      out.push(run[run.length - 1]);
    } else {
      out.push({
        ...run[0],
        text: run.map((item) => item.text.trim()).join('\n\n'),
        time: run[run.length - 1].time,
      });
    }
    i = end;
  }
  return out;
}

// ───────────────────────────── Markdown 处理 ─────────────────────────────

function trimBlankEdgeLines(text) {
  const lines = text.split('\n');
  let start = 0;
  let end = lines.length;
  while (start < end && lines[start].trim() === '') start += 1;
  while (end > start && lines[end - 1].trim() === '') end -= 1;
  return lines.slice(start, end).join('\n');
}

/**
 * 标记哪些行位于顶层围栏代码块内，并报告消息末尾是否还有没闭合的围栏。
 * 只跟踪顶层围栏（缩进 ≤ 3 个空格）：嵌在引用块或列表里的围栏不可能吞掉后面的顶层角色行。
 */
export function scanFences(lines) {
  const inCode = new Array(lines.length).fill(false);
  let open = null; // { char, length, indent }
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (open !== null) {
      inCode[i] = true;
      if (new RegExp(`^ {0,3}${open.char}{${open.length},}[ \\t]*$`, 'u').test(line)) open = null;
      continue;
    }
    const match = FENCE_OPEN_RE.exec(line);
    if (match === null) continue;
    const marker = match[1];
    if (marker[0] === '`' && match[2].includes('`')) continue; // 反引号围栏的说明串里不能再有反引号
    inCode[i] = true;
    open = { char: marker[0], length: marker.length, indent: line.length - line.trimStart().length };
  }
  return { inCode, openFence: open };
}

/**
 * 消息若在代码围栏处被截断（生成被打断等），补上闭合围栏。
 * 闭合行沿用起始行的缩进：顶层围栏与列表里的围栏都能被它关掉。
 */
export function closeUnfinishedFence(text) {
  const { openFence } = scanFences(text.split('\n'));
  if (openFence === null) return text;
  return `${text}\n${' '.repeat(openFence.indent)}${openFence.char.repeat(openFence.length)}`;
}

/** ATX 标题行（# 开头）的标题文字；不是标题则返回 null。 */
export function headingText(line) {
  const match = ATX_HEADING_RE.exec(line);
  if (match === null) return null;
  const content = match[1] === undefined ? '' : match[1];
  return content.replace(/[ \t]+#+[ \t]*$/u, ''); // 去掉闭合式的尾部 #（## User ##）
}

function isRoleLike(text) {
  return ROLE_TOKEN_RE.test(text.replace(/[*_`~]/gu, '').trim());
}

function isPlainParagraphLine(line) {
  if (line.trim() === '') return false;
  if (line.length - line.trimStart().length > 3) return false;
  return (
    headingText(line) === null &&
    !LIST_ITEM_RE.test(line) &&
    !SETEXT_UNDERLINE_RE.test(line) &&
    FENCE_OPEN_RE.exec(line) === null
  );
}

/**
 * 把消息正文里会被误认成角色行的写法“去毒”：
 *   - 标题文字恰为 User / AI 的 ATX 标题：在第一个 # 前加反斜杠，降级成普通段落；
 *   - 文字恰为 User / AI 的段落后面紧跟的 Setext 下划线（--- / ===）：给下划线加反斜杠。
 * 代码块内的行不动。返回处理后的文本与改动行数。
 */
export function escapeRoleLikeLines(text) {
  const lines = text.split('\n');
  const { inCode } = scanFences(lines);
  let escaped = 0;
  for (let i = 0; i < lines.length; i++) {
    if (inCode[i]) continue;
    const line = lines[i];
    const heading = headingText(line);
    if (heading !== null) {
      if (isRoleLike(heading)) {
        lines[i] = line.replace(/^( {0,3})#/u, '$1\\#');
        escaped += 1;
      }
      continue;
    }
    if (i > 0 && !inCode[i - 1] && SETEXT_UNDERLINE_RE.test(line) && isPlainParagraphLine(lines[i - 1])) {
      if (isRoleLike(lines[i - 1])) {
        lines[i] = line.replace(/^( {0,3})/u, '$1\\');
        escaped += 1;
      }
    }
  }
  return { text: lines.join('\n'), escaped };
}

/** 把一条消息的原始文字整理成可以安全夹在两个角色行之间的正文。 */
export function prepareBody(rawText) {
  const normalized = trimBlankEdgeLines(rawText.replace(/\r\n?/gu, '\n'));
  const closed = closeUnfinishedFence(normalized);
  return escapeRoleLikeLines(closed);
}

// ───────────────────────────── 生成文档 ─────────────────────────────

function pad2(n) {
  return String(n).padStart(2, '0');
}

function formatTime(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function fileStamp(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}_${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}`;
}

export function safeTitle(title) {
  const line = title.replace(/[\r\n]+/gu, ' ').trim();
  if (line === '') return '未命名对话';
  return isRoleLike(line) ? `对话：${line}` : line; // 标题本身不能长得像角色行
}

function buildMetaBlock({ messages, model, sessionId, exportedAt }) {
  const userCount = messages.filter((m) => m.role === 'user').length;
  const first = messages[0].time;
  const last = messages[messages.length - 1].time;
  const lines = [
    `> 导出时间：${formatTime(exportedAt)}`,
    `> 来源：DeepSeek Harness${model ? `（${model}）` : ''}`,
    `> 消息：${messages.length} 条（用户 ${userCount}，AI ${messages.length - userCount}）`,
    `> 时间：${formatTime(first)} – ${formatTime(last)}`,
  ];
  if (sessionId) lines.push(`> 会话：${sessionId}`);
  return lines.join('\n>\n');
}

/** 生成完整的 chat-md 文档。 */
export function buildMarkdown({ messages, title, model = '', sessionId = '', exportedAt = Date.now(), meta = true }) {
  const sections = [`# ${safeTitle(title)}`];
  if (meta) sections.push(buildMetaBlock({ messages, model, sessionId, exportedAt }));
  let escaped = 0;
  for (const message of messages) {
    const body = prepareBody(message.text);
    escaped += body.escaped;
    sections.push(ROLE_HEADING[message.role], body.text);
  }
  return { markdown: `${sections.join('\n\n')}\n`, escaped };
}

/**
 * 自检：按思源转换脚本的视角（只看顶层标题块）重新数一遍角色行，
 * 数量必须与消息条数一致，且文档末尾不能残留未闭合的围栏。
 */
export function verifyMarkdown(markdown, expectedMessages) {
  const problems = [];
  const lines = markdown.split('\n');
  const { inCode, openFence } = scanFences(lines);
  if (openFence !== null) problems.push('文档末尾仍有未闭合的代码围栏');
  let roles = 0;
  let lastRoleLine = -1;
  for (let i = 0; i < lines.length; i++) {
    if (inCode[i]) continue;
    const heading = headingText(lines[i]);
    if (heading !== null && isRoleLike(heading)) {
      roles += 1;
      lastRoleLine = i;
    }
  }
  if (roles !== expectedMessages) {
    problems.push(`角色行数量（${roles}）与消息条数（${expectedMessages}）不一致`);
  }
  if (lastRoleLine >= 0 && lines.slice(lastRoleLine + 1).join('\n').trim() === '') {
    problems.push('最后一个角色行之后没有正文');
  }
  return problems;
}

export function defaultFileName(title, sessionId, exportedAt) {
  const slug = safeTitle(title)
    .replace(/[\\/:*?"<>| -]/gu, '-')
    .replace(/[^\p{L}\p{N}_-]+/gu, '-')
    .replace(/-+/gu, '-')
    .replace(/^[-.]+|[-.]+$/gu, '')
    .slice(0, 40)
    .replace(/-+$/u, '');
  const fallback = sessionId ? sessionId.replace(/^session-/u, '').slice(0, 8) : 'chat';
  return `chat-${fileStamp(exportedAt)}-${slug || fallback}.md`;
}

function resolveOutPath(outArg, autoName) {
  if (outArg === undefined) return path.resolve(process.cwd(), 'chat-exports', autoName);
  const resolved = path.resolve(outArg);
  const isDir = /[\\/]$/u.test(outArg) || (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory());
  return isDir ? path.join(resolved, autoName) : resolved;
}

// ───────────────────────────── 主流程 ─────────────────────────────

function run(argv) {
  const { values, flags } = parseArgs(argv);
  if (flags.has('help')) {
    process.stdout.write(HELP);
    return 0;
  }

  let logPath = values.get('log');
  let sessionId = values.get('session') || process.env.DSH_SESSION_ID || '';
  if (logPath !== undefined) {
    logPath = path.resolve(logPath);
    if (!fs.existsSync(logPath)) throw new UsageError(`日志文件不存在：${logPath}`);
  } else {
    if (sessionId === '') {
      throw new UsageError('未指定会话：当前 shell 没有 DSH_SESSION_ID，请用 --session <id> 或 --log <文件>');
    }
    const hit = locateSessionLog(sessionId);
    logPath = path.join(hit.dir, hit.name);
    if (hit.version !== SUPPORTED_VERSION) {
      throw new UsageError(`会话日志格式为 v${hit.version}，本脚本只支持 v${SUPPORTED_VERSION}：${logPath}`);
    }
  }

  const { parts, warnings } = decodeLog(logPath);
  const { header, events } = parseLog(parts, warnings);
  if (header !== null) {
    if (header.version !== SUPPORTED_VERSION) {
      throw new UsageError(`会话日志格式为 v${header.version}，本脚本只支持 v${SUPPORTED_VERSION}：${logPath}`);
    }
    if (typeof header.id === 'string' && header.id !== '') sessionId = header.id;
  }

  const conversation = collectConversation(events);
  const messages = applyTurnMode(conversation.messages, {
    finalOnly: flags.has('final-only'),
    mergeTurn: flags.has('merge-turn'),
  });
  if (messages.length === 0) throw new Error('该会话还没有可导出的对话消息');

  const exportedAt = Date.now();
  const { markdown, escaped } = buildMarkdown({
    messages,
    title: conversation.title,
    model: conversation.model,
    sessionId,
    exportedAt,
  });
  const problems = verifyMarkdown(markdown, messages.length);
  if (problems.length > 0) {
    throw new Error(`生成结果未通过自检：${problems.join('；')}`);
  }
  if (escaped > 0) {
    warnings.push(`有 ${escaped} 行正文与角色行写法冲突，已自动改写以免被误判为角色行`);
  }

  const userCount = messages.filter((m) => m.role === 'user').length;
  const summary = [
    `会话：${sessionId || '(未知)'}（${safeTitle(conversation.title)}）`,
    `消息：${messages.length} 条（用户 ${userCount}，AI ${messages.length - userCount}）`,
    `时间：${formatTime(messages[0].time)} – ${formatTime(messages[messages.length - 1].time)}`,
    ...warnings.map((w) => `警告：${w}`),
  ];

  if (flags.has('stdout')) {
    process.stdout.write(markdown);
    if (!flags.has('quiet')) process.stderr.write(`${summary.join('\n')}\n`);
    return 0;
  }

  const outPath = resolveOutPath(values.get('out'), defaultFileName(conversation.title, sessionId, exportedAt));
  if (fs.existsSync(outPath) && !flags.has('force')) {
    throw new UsageError(`目标文件已存在：${outPath}（加 --force 覆盖，或换一个 --out）`);
  }
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, markdown, 'utf8');
  if (!flags.has('quiet')) {
    process.stdout.write(`${[`已导出：${outPath}`, ...summary].join('\n')}\n`);
  }
  return 0;
}

/** 是否作为命令行入口被直接执行（而不是被测试文件 import）。 */
function isMainModule() {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  const self = fileURLToPath(import.meta.url);
  try {
    const realpath = fs.realpathSync.native ?? fs.realpathSync;
    return realpath(entry) === realpath(self);
  } catch {
    return pathToFileURL(entry).href === import.meta.url;
  }
}

if (isMainModule()) {
  try {
    process.exitCode = run(process.argv.slice(2));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`错误：${message}\n`);
    process.exitCode = error instanceof UsageError ? 2 : 1;
  }
}
