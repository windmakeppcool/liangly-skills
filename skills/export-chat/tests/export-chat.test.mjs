// export-chat.mjs 的单元测试与端到端测试。
// 运行：node --test tests/   （在技能目录下；需要 Node ≥ 22.15 / 23.8）
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

import {
  applyTurnMode,
  buildMarkdown,
  closeUnfinishedFence,
  collectConversation,
  decodeLog,
  defaultFileName,
  escapeRoleLikeLines,
  headingText,
  locateSessionLog,
  parseLog,
  prepareBody,
  scanFences,
  scanZstdFrames,
  verifyMarkdown,
  visibleText,
} from '../scripts/export-chat.mjs';

const SCRIPT = fileURLToPath(new URL('../scripts/export-chat.mjs', import.meta.url));
const HAS_ZSTD = typeof zlib.zstdCompressSync === 'function';

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'export-chat-test-'));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** 把若干 JSON 记录压成与 DSH 相同形态的“帧拼接”日志。 */
function buildLogBuffer(records) {
  const frames = records.map((record) => zlib.zstdCompressSync(Buffer.from(`${JSON.stringify(record)}\n`)));
  return Buffer.concat(frames);
}

const SAMPLE_RECORDS = [
  { type: 'session', version: 4, id: 'session-test-0001', createdAt: 1, cwd: '/tmp', isSeeded: false, delegationDepth: 0 },
  { type: 'turn/start', seq: 0, time: 1000, data: { turn: 1 } },
  {
    type: 'user/message',
    seq: 1,
    time: 1001,
    surfaceOp: 'append',
    data: { source: { kind: 'user' }, content: [{ type: 'text', text: '你好' }] },
  },
  {
    type: 'assistant/message',
    seq: 2,
    time: 1002,
    surfaceOp: 'append',
    data: { turn: 1, message: { role: 'assistant', content: [{ type: 'text', text: '第一句' }] } },
  },
  {
    type: 'assistant/message',
    seq: 3,
    time: 1003,
    surfaceOp: 'append',
    data: { turn: 1, message: { role: 'assistant', content: [{ type: 'text', text: '第二句' }] } },
  },
  { type: 'session/title', seq: 4, time: 1004, data: { title: '测试会话' } },
  { type: 'request/context', seq: 5, time: 1005, data: { model: 'test-model' } },
];

// ───────────── Markdown 文本处理 ─────────────

test('headingText 识别 ATX 标题并去掉闭合式尾部 #', () => {
  assert.equal(headingText('## User'), 'User');
  assert.equal(headingText('### User ##'), 'User');
  assert.equal(headingText('#'), '');
  assert.equal(headingText('##User'), null);
  assert.equal(headingText('hello'), null);
});

test('closeUnfinishedFence 关闭顶层未闭合的围栏', () => {
  const body = '说明\n\n```js\nconst a = 1;';
  assert.equal(closeUnfinishedFence(body), `${body}\n\`\`\``);
  assert.equal(closeUnfinishedFence('~~~\ncode'), '~~~\ncode\n~~~');
});

test('closeUnfinishedFence 的闭合行沿用起始行缩进（列表里的围栏）', () => {
  const body = '- item\n  ```js\n  code';
  assert.equal(closeUnfinishedFence(body), `${body}\n  \`\`\``);
});

test('已闭合的围栏、引用块里的围栏、说明串含反引号的行都不处理', () => {
  const closed = '```js\ncode\n```';
  assert.equal(closeUnfinishedFence(closed), closed);
  const quoted = '> ```js\n> code';
  assert.equal(closeUnfinishedFence(quoted), quoted);
  const notFence = '```foo`bar\ncode';
  assert.equal(closeUnfinishedFence(notFence), notFence);
});

test('scanFences 标记围栏内的行', () => {
  const lines = ['前', '```js', '## User', '```', '后'].join('\n').split('\n');
  const { inCode, openFence } = scanFences(lines);
  assert.deepEqual(inCode, [false, true, true, true, false]);
  assert.equal(openFence, null);
});

test('正文里的角色标题被降级为普通段落', () => {
  const result = escapeRoleLikeLines('前文\n\n## User\n\n后文');
  assert.equal(result.text, '前文\n\n\\## User\n\n后文');
  assert.equal(result.escaped, 1);
});

test('角色标题的各种写法都会被处理', () => {
  for (const line of ['### **AI**', '## User ##', '# ai:', '#### user：', '  ## USER']) {
    assert.equal(escapeRoleLikeLines(line).escaped, 1, line);
  }
});

test('Setext 下划线被转义，标题本身保持原样', () => {
  assert.equal(escapeRoleLikeLines('User\n---').text, 'User\n\\---');
  assert.equal(escapeRoleLikeLines('AI\n===').text, 'AI\n\\===');
});

test('普通标题、列表、引用块与代码块里的角色字样不动', () => {
  for (const body of ['## Username', '- User', '> ## AI', '```md\n## User\n```', '## 用户']) {
    const result = escapeRoleLikeLines(body);
    assert.equal(result.text, body, body);
    assert.equal(result.escaped, 0, body);
  }
});

test('prepareBody 统一换行并去掉首尾空行', () => {
  assert.equal(prepareBody('\n\r\nhello\r\nworld\r\n\n').text, 'hello\nworld');
});

// ───────────── 事件选取 ─────────────

test('visibleText 只保留文字，图片与文件写成占位标签', () => {
  const content = [
    { type: 'text', text: '第一段' },
    { type: 'reasoning', text: '思考' },
    { type: 'tool-call', id: 'x', name: 'pwsh', arguments: '{}' },
    { type: 'image', attachment: { name: 'a [b].png' } },
    { type: 'file', attachment: { name: 'doc.pdf' } },
    { type: 'text', text: '第二段' },
  ];
  assert.equal(visibleText(content), '第一段\n\n[图片：a b.png]\n\n[文件：doc.pdf]\n\n第二段');
});

test('collectConversation 只取人类消息与 AI 的可见文字', () => {
  const events = [
    { type: 'turn/start', seq: 1, time: 1, data: { turn: 1 } },
    { type: 'user/message', seq: 2, time: 2, surfaceOp: 'append', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '你好' }] } },
    { type: 'user/message', seq: 3, time: 3, surfaceOp: 'append', data: { source: { kind: 'time-context' }, content: [{ type: 'text', text: 'Time sampled' }] } },
    { type: 'assistant/message', seq: 4, time: 4, surfaceOp: 'append', data: { turn: 1, message: { role: 'assistant', content: [{ type: 'reasoning', text: 'think' }, { type: 'text', text: '第一句' }, { type: 'tool-call', id: 'c', name: 'x', arguments: '' }] } } },
    { type: 'assistant/message', seq: 5, time: 5, surfaceOp: 'append', data: { turn: 1, message: { role: 'assistant', content: [{ type: 'text', text: '第二句' }] } } },
    { type: 'assistant/message', seq: 6, time: 6, surfaceOp: 'append', data: { turn: 1, message: { role: 'assistant', content: [{ type: 'tool-call', id: 'd', name: 'y', arguments: '' }] } } },
    { type: 'user/message', seq: 7, time: 7, surfaceOp: { op: 'replace', startSeq: 1, endSeq: 6 }, data: { source: { kind: 'compact-checkpoint' }, content: [{ type: 'text', text: 'summary' }] } },
    { type: 'session/title', seq: 8, time: 8, data: { title: ' 标题 ' } },
    { type: 'request/context', seq: 9, time: 9, data: { model: 'm1' } },
    { type: 'request/context', seq: 10, time: 10, data: { model: 'm2' } },
  ];
  const conversation = collectConversation(events);
  assert.deepEqual(
    conversation.messages.map((m) => [m.role, m.text, m.turn]),
    [['user', '你好', 1], ['ai', '第一句', 1], ['ai', '第二句', 1]],
  );
  assert.equal(conversation.title, '标题');
  assert.equal(conversation.model, 'm2');
});

test('applyTurnMode 的 final-only 与 merge-turn', () => {
  const messages = [
    { role: 'user', text: 'u1', turn: 1 },
    { role: 'ai', text: 'a1', turn: 1, time: 1 },
    { role: 'ai', text: 'a2', turn: 1, time: 2 },
    { role: 'user', text: 'u2', turn: 2 },
    { role: 'ai', text: 'a3', turn: 2, time: 3 },
  ];
  assert.deepEqual(
    applyTurnMode(messages, { finalOnly: true }).map((m) => m.text),
    ['u1', 'a2', 'u2', 'a3'],
  );
  assert.deepEqual(
    applyTurnMode(messages, { mergeTurn: true }).map((m) => m.text),
    ['u1', 'a1\n\na2', 'u2', 'a3'],
  );
  assert.equal(applyTurnMode(messages).length, 5);
});

// ───────────── 文档生成与自检 ─────────────

test('buildMarkdown 生成文档并通过自检', () => {
  const messages = [
    { role: 'user', text: '帮我写一个 ## User 标题', time: 1 },
    { role: 'ai', text: '好的\n\n## User\n\n```js\nconst a = 1;', time: 2 },
  ];
  const { markdown, escaped } = buildMarkdown({ messages, title: '测试', sessionId: 'session-x', exportedAt: 1 });
  assert.equal(escaped, 1);
  assert.deepEqual(verifyMarkdown(markdown, 2), []);
  assert.match(markdown, /^# 测试\n\n> 导出时间：/u);
  assert.ok(markdown.includes('## User\n\n帮我写一个 ## User 标题'));
  assert.ok(markdown.includes('\\## User'));
  assert.ok(markdown.endsWith('const a = 1;\n```\n'));
});

test('verifyMarkdown 能发现角色行数量不符', () => {
  const problems = verifyMarkdown('# t\n\n## User\n\n你好\n\n## User\n\n再见\n', 1);
  assert.equal(problems.length, 1);
});

test('标题本身长得像角色行时会被改写', () => {
  const { markdown } = buildMarkdown({ messages: [{ role: 'user', text: 'x', time: 1 }], title: 'AI', meta: false });
  assert.match(markdown, /^# 对话：AI\n/u);
});

test('defaultFileName 不含文件系统非法字符', () => {
  const name = defaultFileName('a/b:c*?"<>| d.e', 'session-12345678-abcd', Date.now());
  assert.match(name, /^chat-\d{4}-\d{2}-\d{2}_\d{6}-.+\.md$/u);
  assert.ok(!/[\\/:*?"<>|]/.test(name));
  assert.ok(defaultFileName('', 'session-12345678-abcd', Date.now()).endsWith('-未命名对话.md'));
  assert.ok(defaultFileName('***', 'session-12345678-abcd', Date.now()).endsWith('-12345678.md'));
});

// ───────────── 日志解码 ─────────────

test('parseLog 读取日志头并按 seq 排序', () => {
  const parts = [
    '{"type":"session","version":4,"id":"s"}\n{"type":"turn/start","seq":2,"time":2,"data":{}}\n',
    '{"type":"turn/start","seq":1,"time":1,"data":{}}\n',
  ];
  const { header, events } = parseLog(parts);
  assert.equal(header.version, 4);
  assert.deepEqual(events.map((e) => e.seq), [1, 2]);
});

test('scanZstdFrames 与 decodeLog 处理帧拼接和撕裂的尾帧', { skip: !HAS_ZSTD }, () => {
  const buffer = buildLogBuffer(SAMPLE_RECORDS);
  const scan = scanZstdFrames(buffer);
  assert.equal(scan.frames.length, SAMPLE_RECORDS.length);
  assert.equal(scan.tornStart, undefined);

  withTempDir((dir) => {
    const file = path.join(dir, 'session.v4.jsonl.zstd');
    fs.writeFileSync(file, buffer);
    const { parts, warnings } = decodeLog(file);
    assert.equal(warnings.length, 0);
    const { header, events } = parseLog(parts);
    assert.equal(header.id, 'session-test-0001');
    assert.equal(events.length, SAMPLE_RECORDS.length - 1);

    // 截掉最后一帧的一部分：完整帧照常解出，尾帧给出警告而不是报错
    fs.writeFileSync(file, buffer.subarray(0, buffer.length - 4));
    const torn = decodeLog(file);
    assert.equal(torn.parts.length, SAMPLE_RECORDS.length - 1);
    assert.equal(torn.warnings.length, 1);
  });
});

test('decodeLog 也能读未压缩的纯文本日志', () => {
  withTempDir((dir) => {
    const file = path.join(dir, 'session.v4.jsonl');
    fs.writeFileSync(file, '{"type":"session","version":4,"id":"s"}\n');
    assert.equal(decodeLog(file).parts.length, 1);
  });
});

test('locateSessionLog 支持完整 ID、前缀与版本选择', { skip: !HAS_ZSTD }, () => {
  withTempDir((root) => {
    const a = path.join(root, '--proj-a--', 'session-abcdef01-1111');
    const b = path.join(root, '--proj-b--', 'session-abcdef02-2222');
    fs.mkdirSync(a, { recursive: true });
    fs.mkdirSync(b, { recursive: true });
    fs.writeFileSync(path.join(a, 'session.v3.jsonl.zstd'), buildLogBuffer(SAMPLE_RECORDS.slice(0, 1)));
    fs.writeFileSync(path.join(a, 'session.v4.jsonl.zstd'), buildLogBuffer(SAMPLE_RECORDS.slice(0, 1)));
    fs.writeFileSync(path.join(b, 'session.v4.jsonl.zstd'), buildLogBuffer(SAMPLE_RECORDS.slice(0, 1)));

    const hit = locateSessionLog('session-abcdef01-1111', root);
    assert.equal(hit.version, 4);
    assert.equal(hit.name, 'session.v4.jsonl.zstd');
    assert.equal(locateSessionLog('session-abcdef02', root).dir, b);
    assert.throws(() => locateSessionLog('session-abcdef', root), /多个会话/u);
    assert.throws(() => locateSessionLog('session-99999999', root), /未找到/u);
  });
});

// ───────────── 命令行端到端 ─────────────

test('命令行：导出、拒绝覆盖、--force 覆盖、无消息时报错', { skip: !HAS_ZSTD }, () => {
  withTempDir((dir) => {
    const log = path.join(dir, 'session.v4.jsonl.zstd');
    fs.writeFileSync(log, buildLogBuffer(SAMPLE_RECORDS));
    const out = path.join(dir, 'out.md');
    const runCli = (...args) => spawnSync(process.execPath, [SCRIPT, '--log', log, '--out', out, ...args], { stdio: 'ignore' });

    assert.equal(runCli().status, 0);
    const markdown = fs.readFileSync(out, 'utf8');
    assert.match(markdown, /^# 测试会话\n/u);
    assert.ok(markdown.includes('> 来源：DeepSeek Harness（test-model）'));
    assert.ok(markdown.includes('## User\n\n你好\n\n## AI\n\n第一句\n\n## AI\n\n第二句\n'));

    assert.equal(runCli().status, 2); // 已存在且没有 --force
    assert.equal(runCli('--force').status, 0);
    assert.equal(runCli('--final-only', '--force').status, 0);
    assert.ok(fs.readFileSync(out, 'utf8').includes('## AI\n\n第二句'));

    const empty = path.join(dir, 'empty.v4.jsonl.zstd');
    fs.writeFileSync(empty, buildLogBuffer(SAMPLE_RECORDS.slice(0, 1)));
    const result = spawnSync(process.execPath, [SCRIPT, '--log', empty, '--out', path.join(dir, 'empty.md')], { stdio: 'ignore' });
    assert.equal(result.status, 1);
  });
});
