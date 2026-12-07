// 0.12.0: chat token usage (no provider quota), cost, resume/continue, task status, review state
// and the post-task plan self-check.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const esbuild = require('esbuild');

function load(entry, name) {
  const code = esbuild.buildSync({ entryPoints: [path.resolve(entry)], bundle: true, write: false, platform: 'node', format: 'cjs', external: ['vscode'] }).outputFiles[0].text;
  const m = new Module(path.resolve(`tests/${name}.cjs`), module); m.filename = path.resolve(`tests/${name}.cjs`); m.paths = module.paths; m._compile(code, m.filename);
  return m.exports;
}
const { readUsage } = load('src/gateway/client.ts', 'kairo-client-bundle');
const usage = load('src/host/usage.ts', 'kairo-usage-bundle');
const turns = load('src/host/turns.ts', 'kairo-turns2-bundle');
const { compareWithPlan, selfCheckPrompt, selfCheckSummary } = load('src/agent/selfCheck.ts', 'kairo-selfcheck-bundle');
const { ChangeStore } = load('src/store/changeStore.ts', 'kairo-changes2-bundle');

const zero = () => ({ prompt: 0, completion: 0, total: 0, requests: 0, estimated: 0 });

test('readUsage parses OpenAI, OpenRouter (cost), DeepSeek and Anthropic cache fields', () => {
  assert.equal(readUsage(null), undefined);
  assert.equal(readUsage({ prompt_tokens: 0, completion_tokens: 0 }), undefined);
  assert.deepEqual(readUsage({ prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 }), { prompt: 100, completion: 20, total: 120 });
  assert.deepEqual(readUsage({ prompt_tokens: 1000, completion_tokens: 50, prompt_tokens_details: { cached_tokens: 800 }, cost: 0.0012 }), { prompt: 1000, completion: 50, total: 1050, cacheRead: 800, cost: 0.0012 });
  assert.equal(readUsage({ prompt_tokens: 10, completion_tokens: 1, prompt_cache_hit_tokens: 6 }).cacheRead, 6);
  // Anthropic: input_tokens excludes cached tokens, so they're added back into prompt.
  assert.deepEqual(readUsage({ input_tokens: 50, output_tokens: 10, cache_read_input_tokens: 900, cache_creation_input_tokens: 50 }), { prompt: 1000, completion: 10, total: 1010, cacheRead: 900, cacheWrite: 50 });
  assert.equal(readUsage({ prompt_tokens: 1, completion_tokens: 1, cost: -1 }).cost, undefined);
});

test('prices: longest matching key wins, cache reads are cheaper, reported cost and estimates are untouched', () => {
  const prices = { deepseek: { input: 1, output: 2 }, 'deepseek-chat': { input: 0.27, output: 1.1, cacheRead: 0.07 }, broken: { input: 'x', output: 1 } };
  assert.equal(usage.priceFor('OpenRouter / deepseek/deepseek-chat', prices), prices['deepseek-chat']);
  assert.equal(usage.priceFor('DeepSeek-Reasoner', prices), prices.deepseek);
  assert.equal(usage.priceFor('broken-model', prices), undefined);
  assert.equal(usage.priceFor(undefined, prices), undefined);
  const cost = usage.costOf({ prompt: 1_000_000, completion: 1_000_000, cacheRead: 500_000 }, prices['deepseek-chat']);
  assert.ok(Math.abs(cost - (0.5 * 0.27 + 0.5 * 0.07 + 1.1)) < 1e-9);
  const base = { type: 'usage', prompt: 1000, completion: 100, total: 1100, estimated: false, model: 'groq / deepseek-chat' };
  assert.equal(usage.priceUsage(base, prices).costSource, 'price');
  assert.equal(usage.priceUsage({ ...base, cost: 0.5, costSource: 'reported' }, prices).cost, 0.5);
  assert.equal(usage.priceUsage({ ...base, estimated: true }, prices).cost, undefined);
  assert.equal(usage.priceUsage({ ...base, model: 'llama' }, prices).cost, undefined);
});

test('addToChat / addToTurn keep per-chat, per-request and per-model totals', () => {
  const chat = zero();
  const t = usage.emptyTurnUsage();
  const call = (model, prompt, completion, extra = {}) => { const m = { type: 'usage', prompt, completion, total: prompt + completion, estimated: false, model, contextWindow: 131072, ...extra }; usage.addToChat(chat, m); usage.addToTurn(t, m); };
  call('A', 1000, 100, { cacheRead: 600, cost: 0.01 });
  call('B', 3000, 50, { estimated: true });
  assert.equal(chat.prompt, 4000); assert.equal(chat.completion, 150); assert.equal(chat.total, 4150); assert.equal(chat.requests, 2);
  assert.equal(chat.estimated, 3050); assert.equal(chat.cacheRead, 600); assert.equal(chat.cost, 0.01); assert.equal(chat.costCalls, 1);
  assert.equal(chat.lastPrompt, 3000); assert.equal(chat.lastModel, 'B'); assert.equal(chat.contextWindow, 131072);
  assert.deepEqual(chat.byModel.A, { prompt: 1000, completion: 100, requests: 1, cost: 0.01 });
  assert.deepEqual({ ...t }, { prompt: 4000, completion: 150, cacheRead: 600, cacheWrite: 0, requests: 2, cost: 0.01, estimated: true });
  // The model table is capped: rare models fold into "other models".
  for (let i = 0; i < 15; i++) call(`M${i}`, 10, 1);
  assert.ok(Object.keys(chat.byModel).length <= 13);
  assert.ok(chat.byModel['other models'].requests >= 1);
  const sum = Object.values(chat.byModel).reduce((s, m) => s + m.requests, 0);
  assert.equal(sum, chat.requests);
});

test('cutEntries treats a Continue (resume) as its own rewind point', () => {
  const entries = [
    { kind: 'user', text: 'fix it', turnId: 'T1' }, { kind: 'assistant', text: 'working' }, { kind: 'error', text: 'Stopped.', resumable: true, stopped: true },
    { kind: 'resume', text: 'fix it', turnId: 'T2' }, { kind: 'assistant', text: 'done' }, { kind: 'turnEnd', turnId: 'T2', files: 1 },
  ];
  assert.equal(turns.cutEntries(entries, 'T2', 'before').length, 3);
  assert.equal(turns.cutEntries(entries, 'T1', 'after').length, 3); // stopped: cut before the next request start
  assert.equal(turns.cutEntries(entries, 'T2', 'after').length, 6);
});

test('taskStatus and markInterrupted', () => {
  const t = (o) => ({ id: 'x', n: 1, text: 't', kind: 'send', ts: 100, histStart: 0, ...o });
  assert.equal(turns.taskStatus({}, { running: true }), 'running');
  assert.equal(turns.taskStatus({ turns: [t({ endTs: 150 })] }, { waiting: true }), 'pending');
  assert.equal(turns.taskStatus({}), 'open');
  assert.equal(turns.taskStatus({ turns: [t({ endTs: 150 })] }), 'open');
  assert.equal(turns.taskStatus({ turns: [t({ endTs: 150, failed: true })] }), 'failed');
  assert.equal(turns.taskStatus({ turns: [t({ endTs: 150, stopped: true })] }), 'pending');
  assert.equal(turns.taskStatus({ turns: [t({ endTs: 150 })], completedAt: 200 }), 'completed');
  assert.equal(turns.taskStatus({ turns: [t({ ts: 300, endTs: 350 })], completedAt: 200 }), 'open', 'a new request after completion reopens the task');
  const list = [t({ id: 'a', endTs: 120 }), t({ id: 'b' }), t({ id: 'c' })];
  const marked = turns.markInterrupted(list, 'c');
  assert.deepEqual(marked.map((x) => x.id), ['b']);
  assert.equal(list[1].interrupted, true); assert.equal(list[1].endTs, 100);
  assert.equal(list[2].interrupted, undefined);
  assert.equal(turns.taskStatus({ turns: list.slice(0, 2) }), 'pending');
});

test('plan self-check: missing, unexpected, your edits and restores', () => {
  const ok = compareWithPlan(['src/a.ts', './src/b.ts'], [{ path: 'src/a.ts', source: 'ai' }, { path: 'src\\b.ts', source: 'ai' }, { path: 'src/c.ts', source: 'restore' }]);
  assert.equal(ok.ok, true); assert.deepEqual(ok.changed, ['src/a.ts', 'src/b.ts']);
  const bad = compareWithPlan(['src/a.ts', 'src/b.ts'], [{ path: 'src/a.ts', source: 'ai' }, { path: 'package-lock.json', source: 'external' }, { path: 'README.md', source: 'human' }]);
  assert.equal(bad.ok, false);
  assert.deepEqual(bad.missing, ['src/b.ts']); assert.deepEqual(bad.unexpected, ['package-lock.json']); assert.deepEqual(bad.yours, ['README.md']);
  assert.match(selfCheckSummary(bad), /1\/2 planned files changed/);
  const prompt = selfCheckPrompt(bad);
  assert.match(prompt, /not written by the user/); assert.match(prompt, /undo_changes/); assert.match(prompt, /never revert/);
});

test('change review state: only Kairo changes need review; persisted as rv lines', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kairo-ws-'));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kairo-hist-'));
  const store = new ChangeStore(dir, root);
  await store.init();
  const write = async (rel, content) => { await fsp.writeFile(path.join(root, rel), content); };
  store.setContext({ chatId: 'C1', turnId: 'T1', task: 'Edit a and b' });
  const before = await store.readDisk('a.txt');
  await write('a.txt', 'one\n');
  const r1 = await store.recordAi('a.txt', before, Buffer.from('one\n'), 'write_file');
  await write('b.txt', 'two\n');
  const r2 = await store.recordAi('b.txt', null, Buffer.from('two\n'), 'write_file');
  store.setContext(null);
  await write('c.txt', 'mine\n');
  await store.recordHumanSave('c.txt', null, Buffer.from('mine\n'));
  assert.equal(store.unreviewedCount(), 2);
  let g = store.groups().find((x) => x.turnId === 'T1');
  assert.equal(g.reviewed, false);
  assert.ok(store.groups().find((x) => x.kind === 'human').reviewed, 'your edits never need review');
  assert.equal(store.markReviewed([r1.id]), 1);
  assert.equal(store.markReviewed([r1.id]), 0, 'already reviewed');
  g = store.groups().find((x) => x.turnId === 'T1');
  assert.equal(g.files.find((f) => f.path === 'a.txt').reviewed, true);
  assert.equal(g.files.find((f) => f.path === 'b.txt').reviewed, false);
  assert.equal(g.reviewed, false);
  assert.equal(store.unreviewedCount({ chatId: 'C1' }), 1);
  assert.equal(store.unreviewedCount({ chatId: 'other' }), 0);
  store.markReviewed([r2.id]);
  await store.flush();
  const again = new ChangeStore(dir, root); await again.init();
  assert.equal(again.unreviewedCount(), 0, 'rv lines replay after a restart');
  assert.equal(again.groups().find((x) => x.turnId === 'T1').reviewed, true);
});

// ---- loop-level: Stop → Continue, and the automatic plan check ----
let root;
const vscode = { workspace: { isTrusted: true, get workspaceFolders() { return [{ uri: { fsPath: root } }]; }, textDocuments: [], getConfiguration: () => ({ get: (_k, d) => d }) }, Uri: { file: (p) => ({ fsPath: p }) } };
const originalLoad = Module._load;
Module._load = function (request, parent, isMain) { if (request === 'vscode') return vscode; return originalLoad.call(this, request, parent, isMain); };
const { AgentLoop } = load('src/agent/loop.ts', 'kairo-loop-resume-bundle');

function makeLoop(chatStream, extra = {}) {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'kairo-resume-'));
  const events = [];
  const gateway = { url: 'http://localhost:4000', async completeTurn() {}, chatStream };
  const agent = new AgentLoop({ gateway, post: (m) => events.push(m), getMode: () => 'build', getRootName: () => 'workspace', getPermissions: () => ({ autoReads: true, autoEdits: true, autoTerminal: false, confirmDestructive: true, planFirst: true }), ...extra });
  return { agent, events };
}

test('Stop mid-tools leaves a valid conversation; Continue resumes it without a new user message', async () => {
  let agentRef; const bodies = [];
  const { agent, events } = makeLoop(async (body) => {
    bodies.push(body);
    if (bodies.length === 1) {
      agentRef.stop(); // the user presses Stop while the reply with tool calls arrives
      return { content: '', tool_calls: [{ id: 'c1', name: 'read_file', arguments: '{"path":"a.txt"}' }, { id: 'c2', name: 'read_file', arguments: '{"path":"b.txt"}' }], finish_reason: 'tool_calls' };
    }
    return { content: 'Finished the rest.', tool_calls: [], finish_reason: 'stop' };
  });
  agentRef = agent;
  await agent.send('do the thing', [], 'SONNET', { turnId: 'T1' });
  const end = events.filter((e) => e.type === 'chatEnd').at(-1);
  assert.equal(end.stopped, true); assert.equal(end.resumable, true);
  assert.equal(agent.canResume, true);
  const before = events.length;
  await agent.send('', [], 'SONNET', { turnId: 'T2', resume: true });
  const sent = bodies.at(-1).messages;
  const assistant = sent.find((m) => m.role === 'assistant' && m.tool_calls);
  for (const tc of assistant.tool_calls) assert.ok(sent.some((m) => m.role === 'tool' && m.tool_call_id === tc.id), `tool call ${tc.id} is answered`);
  assert.match(sent.at(-1).content, /pressed Continue/);
  assert.equal(sent.filter((m) => m.role === 'user' && m.content === 'do the thing').length, 1, 'the request is not duplicated');
  assert.ok(!events.slice(before).some((e) => e.type === 'userMessage'), 'Continue posts no new user bubble');
  assert.ok(!events.filter((e) => e.type === 'chatEnd').at(-1).resumable, 'a finished request offers no Continue');
});

test('after a planned request, the plan check flags missing files once and asks Kairo to follow up', async () => {
  const bodies = []; const script = [
    [['propose_plan', { summary: 'Change both.', steps: ['src/app.js: port', 'src/b.js: port'], files: ['src/app.js', 'src/b.js'] }]],
    [['edit_file', { path: 'src/app.js', target: 'const port = 3000;', replacement: 'const port = 4000;' }]],
  ];
  let n = 0;
  const { agent, events } = makeLoop(async (body) => {
    bodies.push(structuredClone(body));
    const step = script[n++];
    if (!step) return { content: n === 3 ? 'Done.' : 'b.js did not need a change.', tool_calls: [], finish_reason: 'stop' };
    return { content: '', tool_calls: step.map((c, i) => ({ id: `c${n}_${i}`, name: c[0], arguments: JSON.stringify(c[1]) })), finish_reason: 'tool_calls' };
  }, { changesDuringTurn: async () => [{ path: 'src/app.js', source: 'ai' }] });
  fs.mkdirSync(path.join(root, 'src')); fs.writeFileSync(path.join(root, 'src', 'app.js'), 'const port = 3000;\n'); fs.writeFileSync(path.join(root, 'src', 'b.js'), 'const port = 3000;\n');
  // auto-approve plans (autoEdits on in makeLoop)
  const r = await agent.send('Change the port everywhere', [], 'SONNET', { turnId: 'T1' });
  assert.equal(r.error, undefined);
  const checks = events.filter((e) => e.type === 'selfCheck');
  assert.equal(checks.length, 1, 'checked once, not again after the follow-up');
  assert.deepEqual(checks[0].check.missing, ['src/b.js']);
  assert.equal(checks[0].check.ok, false);
  assert.equal(bodies.length, 4);
  assert.match(bodies[3].messages.filter((m) => m.role === 'user').at(-1).content, /Automatic self-check[\s\S]*not changed: src\/b\.js/);
});
