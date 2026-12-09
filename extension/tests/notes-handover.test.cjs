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

/* ---------- 0.16.18: cut-off replies, stray tool calls, mode switches ---------- */

function loopWith(replies, mode = () => 'build') {
  const bodies = []; const events = [];
  const gateway = { url: 'http://x', async completeTurn() {}, async chatStream(body, onDelta) {
    bodies.push(body);
    const r = replies.shift() || { content: 'done', tool_calls: [], finish_reason: 'stop' };
    if (r.content && onDelta) onDelta(r.content);
    return { tool_calls: [], ...r };
  } };
  const agent = new AgentLoop({ gateway, post: (m) => events.push(m), getMode: mode, getRootName: () => 'proj', getPermissions: () => ({ autoReads: true, autoEdits: true, autoTerminal: false, confirmDestructive: true }) });
  return { agent, bodies, events };
}
const PLAN = JSON.stringify({ title: 'Fix stats', stages: [{ title: 'Hook', summary: 's', group: 'SONNET', files: ['src/a.ts'], prompt: 'UPDATE src/a.ts\nFIND: a\nREPLACE WITH: b' }] });

test('a finalized plan cut off at the output limit is continued and joined, not failed', async () => {
  const cut = 70;
  const { agent, bodies, events } = loopWith([
    { content: PLAN.slice(0, cut), finish_reason: 'length' },
    { content: PLAN.slice(cut), finish_reason: 'stop' },
  ], () => 'plan');
  agent.capturingPlan = true;
  const res = await agent.send('Finalize', [], 'OPUS', { quiet: true });
  assert.equal(res.error, undefined);
  assert.equal(bodies.length, 2);
  assert.match(bodies[1].messages.at(-1).content, /cut off at the output limit[\s\S]*continue the JSON from the last character/);
  assert.equal(bodies[1].messages.at(-2).content, PLAN.slice(0, cut));
  assert.ok(events.some((e) => e.type === 'planReady' && e.plan.title === 'Fix stats'));
  assert.equal(bodies[0].gateway_output_tokens, 16000, 'asks the gateway for room for long replies');
});

test('cut off again and again: a clear message (not "stage paused") after 3 continuations', async () => {
  const { agent, bodies } = loopWith(Array.from({ length: 6 }, () => ({ content: '{"title":"x",', finish_reason: 'length' })), () => 'plan');
  agent.capturingPlan = true;
  const res = await agent.send('Finalize', [], 'OPUS', { quiet: true });
  assert.equal(bodies.length, 4);
  assert.match(res.error, /too long for the models' room[\s\S]*Try again/);
  assert.doesNotMatch(res.error, /stage paused/);
});

test('finalize: a stray tool call is retried for text only instead of failing', async () => {
  const { agent, bodies, events } = loopWith([
    { content: '', tool_calls: [{ id: 'x1', name: 'read_file', arguments: '{"path":"a"}' }], finish_reason: 'tool_calls' },
    { content: PLAN, finish_reason: 'stop' },
  ], () => 'plan');
  agent.capturingPlan = true;
  const res = await agent.send('Finalize', [], 'OPUS', { quiet: true });
  assert.equal(res.error, undefined);
  assert.match(bodies[1].messages.at(-1).content, /no tools are available in this step/);
  assert.ok(events.some((e) => e.type === 'planReady'));
});

test('a cut-off tool call is retried once with a "smaller steps" hint; a normal answer is continued', async () => {
  const { agent, bodies } = loopWith([
    { content: '', tool_calls: [{ id: 'w1', name: 'write_file', arguments: '{"path":"big.ts","content":"aaa' }], finish_reason: 'length' },
    { content: 'Part one, ', finish_reason: 'length' },
    { content: 'part two.', finish_reason: 'stop' },
  ]);
  const res = await agent.send('write it', [], 'SONNET');
  assert.equal(res.error, undefined);
  assert.match(bodies[1].messages.at(-1).content, /split a large file into several edit_file calls/);
  assert.equal(res.output, 'Part one, part two.');
  assert.ok(!fs.existsSync(path.join(root, 'big.ts')), 'the cut-off write was not run');
});

test('0.16.30: a reply cut off while thinking is never shown as the answer; retried with more room, no "continue"', async () => {
  const { agent, bodies, events } = loopWith([
    { content: '', reasoning: 'Let me think about the files, then the hooks, then…', finish_reason: 'length', contextWindow: 128000 },
    { content: 'Here is the answer.', finish_reason: 'stop' },
  ], () => 'plan');
  const res = await agent.send('plan it', [], 'OPUS');
  assert.equal(res.error, undefined);
  assert.equal(res.output, 'Here is the answer.');
  assert.equal(bodies.length, 2);
  assert.equal(bodies[0].gateway_min_output_tokens, 8192, 'every reply asks for real room');
  assert.equal(bodies[0].gateway_retry_cut_off, undefined);
  assert.equal(bodies[1].gateway_retry_cut_off, true, 'the gateway skips the model that ran out of room');
  assert.ok(!bodies[1].messages.some((m) => /continue exactly where it stopped/i.test(String(m.content))), 'no continue request');
  assert.match(bodies[1].messages.at(-1).content, /used all of its room for thinking/);
  const shown = events.filter((e) => e.type === 'assistantDelta').map((e) => e.text).join('');
  assert.doesNotMatch(shown, /Let me think/, 'the thoughts were not shown as the answer');
});

test('0.16.30: still cut off after the retries: one short plain message, no "press Continue"', async () => {
  const { agent, bodies } = loopWith(Array.from({ length: 5 }, () => ({ content: '', reasoning: 'thinking…', finish_reason: 'length' })));
  const res = await agent.send('do it', [], 'SONNET');
  assert.equal(bodies.length, 3, 'first try + 2 retries with more room');
  assert.match(res.error, /ran out of room/);
  assert.doesNotMatch(res.error, /Press Continue|output limit/);
});

test('0.16.30: a very long visible answer is kept (with a note) instead of failing', async () => {
  const { agent, events } = loopWith(Array.from({ length: 5 }, (_, i) => ({ content: `part${i} `, finish_reason: 'length' })));
  const res = await agent.send('explain', [], 'SONNET');
  assert.equal(res.error, undefined);
  assert.match(res.output, /^part0 part1 part2 part3/);
  assert.ok(events.some((e) => e.type === 'notice' && /cut short at the end/.test(e.text)));
});

test('0.16.30: the same check is not run again while no file changed since it passed; after an edit it runs again', async () => {
  const call = (id, name, args) => ({ content: '', tool_calls: [{ id, name, arguments: JSON.stringify(args) }], finish_reason: 'tool_calls' });
  const { agent, bodies, events } = loopWith([
    call('k1', 'run_command', { command: 'node --test' }),
    call('k2', 'run_command', { command: 'node --test' }),
    call('k3', 'write_file', { path: 'checked.txt', content: 'x' }),
    call('k4', 'run_command', { command: 'node --test' }),
    { content: 'All good.', finish_reason: 'stop' },
  ]);
  const res = await agent.send('check it', [], 'SONNET');
  assert.equal(res.error, undefined);
  const result = (id) => bodies.at(-1).messages.find((m) => m.role === 'tool' && m.tool_call_id === id).content;
  assert.doesNotMatch(result('k1'), /Not run again/);
  assert.match(result('k2'), /^\[Not run again: "node --test" already passed earlier in this request and no files have changed since/);
  assert.doesNotMatch(result('k4'), /Not run again/, 'a file changed, so the check runs again');
  assert.ok(events.some((e) => e.type === 'toolEnd' && e.callId === 'k2' && /not run again/i.test(e.summary)));
});

test('switching Plan → Build is pointed out to the model on the next request (and on Continue)', async () => {
  let mode = 'plan';
  const { agent, bodies } = loopWith([], () => mode);
  await agent.send('look at the stats bug', [], 'SONNET');
  assert.doesNotMatch(bodies[0].messages.at(-1).content, /switched/);
  mode = 'build';
  await agent.send('now fix it', [], 'SONNET');
  assert.match(bodies[1].messages.at(-1).content, /now fix it\n\n\[Kairo: the user switched from PLAN mode to BUILD mode/);
  await agent.send('', [], 'SONNET', { resume: true, turnId: 'R' });
  const resumeNote = bodies[2].messages.filter((m) => m.role === 'user').at(-1).content;
  assert.doesNotMatch(resumeNote, /switched/);
});
