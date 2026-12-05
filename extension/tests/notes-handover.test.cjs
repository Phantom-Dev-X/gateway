// 0.16.17: code blocks in the working notes, the handover after a stopped attempt, text sizes.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const esbuild = require('esbuild');

let root = fs.mkdtempSync(path.join(os.tmpdir(), 'kairo-handover-'));
const vscode = { workspace: { isTrusted: true, get workspaceFolders() { return [{ uri: { fsPath: root } }]; }, textDocuments: [] }, Uri: { file: p => ({ fsPath: p }) } };
const originalLoad = Module._load;
Module._load = function (request, parent, isMain) { return request === 'vscode' ? vscode : originalLoad.call(this, request, parent, isMain); };
function load(entry, name) {
  const code = esbuild.buildSync({ entryPoints: [path.resolve(entry)], bundle: true, write: false, platform: 'node', format: 'cjs', external: ['vscode'] }).outputFiles[0].text;
  const m = new Module(path.resolve(`tests/${name}.cjs`), module); m.filename = path.resolve(`tests/${name}.cjs`); m.paths = module.paths; m._compile(code, m.filename);
  return m.exports;
}
const { parseNoteItems } = load('src/webview/chat/noteItems.ts', 'kairo-noteitems-bundle');
const { buildHandover, handoverFromEntries, actionTarget, HANDOVER_NOTES_CHARS } = load('src/agent/handover.ts', 'kairo-handover-bundle');
const { clampTextSize } = load('src/shared/protocol.ts', 'kairo-protocol-bundle');
const { AgentLoop } = load('src/agent/loop.ts', 'kairo-loop-h-bundle');

test('notes: a fenced code block stays one item (indentation and blank lines kept), lines stay bullets', () => {
  const items = parseNoteItems('I found the bug! In useCountUp.ts (lines 46-50):\n```ts\nuseEffect(() => {\n  startedRef.current = false;\n\n  setDisplayValue(0);\n}, [endValue]);\n```\n\nThis runs whenever endValue changes.');
  assert.deepEqual(items.map((i) => i.kind), ['line', 'code', 'line']);
  assert.equal(items[1].lang, 'ts');
  assert.equal(items[1].open, false);
  assert.equal(items[1].code, 'useEffect(() => {\n  startedRef.current = false;\n\n  setDisplayValue(0);\n}, [endValue]);');
});

test('notes: an unclosed fence while streaming is an open code item; ~~~ fences, shared indent and empty fences', () => {
  const streaming = parseNoteItems('Check this:\n```ts\nconst a = 1;\nconst b');
  assert.deepEqual(streaming.at(-1), { kind: 'code', lang: 'ts', code: 'const a = 1;\nconst b', open: true });
  const tilde = parseNoteItems('~~~\n    if (x) {\n      y();\n    }\n~~~');
  assert.equal(tilde[0].code, 'if (x) {\n  y();\n}');
  assert.deepEqual(parseNoteItems('a\n```\n```\nb').map((i) => i.kind), ['line', 'line']);
  // A ``` line with a language inside a block does not close it.
  assert.equal(parseNoteItems('```md\nx\n```js\ny\n```').length, 1);
});

test('handover: notes tail, actions, error and the "unverified, check and flag" instruction', () => {
  const longNotes = 'early line\n' + 'x'.repeat(HANDOVER_NOTES_CHARS + 500) + '\nlast thought: the reset effect zeroes the value';
  const text = buildHandover({ notes: longNotes, actions: ['read_file src/a.ts: done', 'edit_file src/a.ts: failed (target not found)'], error: 'Provider timed out' });
  assert.match(text, /stopped with: Provider timed out/);
  assert.match(text, /not facts/);
  assert.match(text, /If something in the notes looks wrong, say so/);
  assert.match(text, /don't redo work that already succeeded/);
  assert.match(text, /earlier notes omitted/);
  assert.match(text, /last thought: the reset effect/);
  assert.ok(!text.includes('early line'));
  assert.match(text, /<previous_actions>\n- read_file src\/a.ts: done\n- edit_file src\/a.ts: failed \(target not found\)/);
  assert.ok(text.length < HANDOVER_NOTES_CHARS + 2500, 'bounded size');
  assert.equal(buildHandover({ notes: '', actions: [] }), '');
  assert.match(buildHandover({ notes: 'n', actions: [] }, { stage: true }), /rolled back/);
  assert.equal(actionTarget('{"path":"src/x.ts"}'), 'src/x.ts');
  assert.equal(actionTarget('{"command":"npm run build"}'), 'npm run build');
  assert.equal(actionTarget('not json'), '');
});

test('handover from saved entries uses only the last request (after the last user message or Continue)', () => {
  const entries = [
    { kind: 'user', text: 'old', attachments: [] },
    { kind: 'thinking', text: 'OLD NOTES' },
    { kind: 'user', text: 'fix the stats', attachments: [] },
    { kind: 'thinking', text: 'Stats stuck at 0. Check useCountUp.' },
    { kind: 'tool', name: 'read_file', ok: true, summary: 'ok', args: '{"path":"src/hooks/useCountUp.ts"}' },
    { kind: 'terminal', command: 'npm run build', output: '', exitCode: 2, status: 'failed' },
    { kind: 'terminal', command: 'pnpm i', output: '', exitCode: null, status: 'rejected', feedback: 'use npm, not pnpm' },
    { kind: 'thinking', text: 'Build fails in StatsCard.tsx.' },
    { kind: 'error', text: 'All models failed', resumable: true },
  ];
  const h = handoverFromEntries(entries);
  assert.equal(h.notes, 'Stats stuck at 0. Check useCountUp.\n\nBuild fails in StatsCard.tsx.');
  assert.deepEqual(h.actions, ['read_file src/hooks/useCountUp.ts: done', 'run_command `npm run build`: exit 2', 'run_command `pnpm i`: not run, the user said: use npm, not pnpm']);
  assert.equal(h.error, 'All models failed');
  const after = handoverFromEntries([...entries, { kind: 'resume', text: 'Continue: fix the stats' }]);
  assert.deepEqual(after, { notes: '', actions: [], error: '' });
});

test('Continue sends the handover once with the resume note; it is part of that request', async () => {
  const bodies = [];
  const gateway = { url: 'http://x', async completeTurn() {}, async chatStream(body) { bodies.push(body); return { content: 'Carrying on.', tool_calls: [], finish_reason: 'stop' }; } };
  const agent = new AgentLoop({ gateway, post: () => {}, getMode: () => 'build', getRootName: () => 'proj', getPermissions: () => ({ autoReads: true, autoEdits: true, autoTerminal: false, confirmDestructive: true }) });
  agent.restoreConversation([{ role: 'user', content: 'fix the stats' }, { role: 'assistant', content: 'Working on it' }], []);
  const handover = buildHandover({ notes: 'The reset effect zeroes displayValue.', actions: ['read_file src/a.ts: done'], error: 'timeout' });
  await agent.send('', [], 'SONNET', { turnId: 'T2', resume: true, handover });
  const last = bodies[0].messages.filter((m) => m.role === 'user').at(-1).content;
  assert.match(last, /pressed Continue/);
  assert.match(last, /<previous_working_notes>\nThe reset effect zeroes displayValue\./);
  // Request failed before any reply (history ends with the user message): handover still sent, request not duplicated.
  bodies.length = 0;
  agent.restoreConversation([{ role: 'user', content: 'explain hooks' }], []);
  await agent.send('', [], 'SONNET', { turnId: 'T3', resume: true, handover });
  const msgs = bodies[0].messages;
  assert.equal(msgs.filter((m) => m.role === 'user' && m.content === 'explain hooks').length, 1);
  assert.match(msgs.at(-1).content, /Kairo handover/);
});

test('text sizes are clamped to 80-200% and rounded', () => {
  assert.equal(clampTextSize(100), 100);
  assert.equal(clampTextSize(50), 80);
  assert.equal(clampTextSize(500), 200);
  assert.equal(clampTextSize(132.4), 132);
  assert.equal(clampTextSize('abc'), 100);
});
