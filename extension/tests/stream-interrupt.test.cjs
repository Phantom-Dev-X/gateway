// A reply stream that stops before the model says it is finished (no finish_reason): the client
// reports what arrived, and the agent asks the next model to carry on from there.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const esbuild = require('esbuild');

function load(entry, name) {
  const code = esbuild.buildSync({ entryPoints: [path.resolve(entry)], bundle: true, write: false, platform: 'node', format: 'cjs', external: ['vscode'] }).outputFiles[0].text;
  const m = new Module(path.resolve(`tests/${name}.cjs`), module); m.filename = path.resolve(`tests/${name}.cjs`); m.paths = module.paths; m._compile(code, m.filename);
  return m.exports;
}
let root = os.tmpdir();
const vscode = { workspace: { isTrusted: true, get workspaceFolders() { return [{ uri: { fsPath: root } }]; }, textDocuments: [], getConfiguration: () => ({ get: (_k, d) => d }) }, Uri: { file: (p) => ({ fsPath: p }) } };
const originalLoad = Module._load;
Module._load = function (request, parent, isMain) { if (request === 'vscode') return vscode; return originalLoad.call(this, request, parent, isMain); };
const client = load('src/gateway/client.ts', 'kairo-interrupt-client-bundle');
const { AgentLoop, IncompleteStreamError, GatewayChatError } = load('src/agent/loop.ts', 'kairo-interrupt-loop-bundle');

const enc = new TextEncoder();
const sse = (events) => new Response(new ReadableStream({ start(c) { for (const e of events) c.enqueue(enc.encode(`data: ${JSON.stringify(e)}\n\n`)); c.close(); } }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
const chunk = (content, finish = null) => ({ choices: [{ index: 0, delta: content ? { content } : {}, finish_reason: finish }] });

test('chatStream: a stream with no finish reason throws IncompleteStreamError carrying the partial text', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => sse([chunk('Half of '), chunk('the answer')]);
  try {
    const gw = new client.GatewayClient('http://gateway.test');
    const seen = [];
    await assert.rejects(
      gw.chatStream({ model: 'SONNET', messages: [], stream: true }, (t) => seen.push(t)),
      (e) => e instanceof client.IncompleteStreamError && e.content === 'Half of the answer' && e.hadToolCalls === false && /Continue/.test(e.message)
    );
    // Some providers end with [DONE] and never send a finish_reason: that reply is complete.
    globalThis.fetch = async () => new Response(new ReadableStream({ start(c) { c.enqueue(enc.encode(`data: ${JSON.stringify(chunk('Complete'))}\n\ndata: [DONE]\n\n`)); c.close(); } }), { status: 200 });
    const done = await gw.chatStream({ model: 'SONNET', messages: [], stream: true }, () => {});
    assert.equal(done.content, 'Complete'); assert.equal(done.finish_reason, 'stop');
    globalThis.fetch = async () => sse([chunk('All of it'), chunk('', 'stop')]);
    const ok = await gw.chatStream({ model: 'SONNET', messages: [], stream: true }, () => {});
    assert.equal(ok.content, 'All of it');
  } finally { globalThis.fetch = originalFetch; }
});

function makeLoop(chatStream) {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'kairo-interrupt-'));
  const events = [];
  const gateway = { url: 'http://localhost:4000', async completeTurn() {}, chatStream };
  const agent = new AgentLoop({ gateway, post: (m) => events.push(m), getMode: () => 'build', getRootName: () => 'workspace', getPermissions: () => ({ autoReads: true, autoEdits: true, autoTerminal: false, confirmDestructive: true }) });
  return { agent, events };
}

test('agent: an interrupted reply is carried on by the next attempt and joined into one reply', async () => {
  const bodies = [];
  const { agent, events } = makeLoop(async (body, onDelta) => {
    bodies.push(JSON.parse(JSON.stringify(body.messages)));
    if (bodies.length === 1) { onDelta('Use npm for this project: npm run '); throw new IncompleteStreamError('Use npm for this project: npm run ', false); }
    return { content: 'lint.', tool_calls: [], finish_reason: 'stop' };
  });
  await agent.send('How do I lint?', [], 'SONNET', { turnId: 'T1' });
  assert.equal(bodies.length, 2);
  const sent = bodies[1];
  assert.equal(sent.at(-2).role, 'assistant'); assert.equal(sent.at(-2).content, 'Use npm for this project: npm run ');
  assert.match(sent.at(-1).content, /interrupted/);
  assert.ok(events.some((e) => e.type === 'notice' && /carry on/.test(e.text)), 'the user is told what happened');
  const end = events.filter((e) => e.type === 'chatEnd').at(-1);
  assert.ok(!end.error, `no error: ${end.error}`);
  const history = agent.history; // private in TypeScript, readable at runtime
  assert.ok(Array.isArray(history) && history.length >= 2);
  const replies = history.filter((m) => m.role === 'assistant');
  assert.equal(replies.length, 1, 'one joined reply, not two halves');
  assert.equal(replies[0].content, 'Use npm for this project: npm run lint.');
  assert.ok(!history.some((m) => /interrupted/.test(String(m.content))), 'the carry-on note is not kept in history');
});

test('agent: an interrupted reply with no text is simply asked again; after 3 interruptions the error shows with Continue', async () => {
  let n = 0;
  const { agent, events } = makeLoop(async (body) => {
    n++;
    if (n === 1) { assert.ok(!body.messages.some((m) => /interrupted/.test(String(m.content)))); throw new IncompleteStreamError('', false); }
    if (n === 2) { assert.match(body.messages.at(-1).content, /interrupted before it finished/); }
    throw new IncompleteStreamError('', false);
  });
  await agent.send('Hi', [], 'SONNET', { turnId: 'T2' });
  assert.equal(n, 4, 'first try + 3 carry-on attempts');
  const end = events.filter((e) => e.type === 'chatEnd').at(-1);
  assert.match(String(end.error), /stopped before it finished/);
  assert.equal(end.resumable, true);
});

test('the gateway call limit shows a plain message with Continue and resets the count', async () => {
  const completed = [];
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'kairo-limit-'));
  const events = [];
  const gateway = {
    url: 'http://localhost:4000',
    async completeTurn(id) { completed.push(id); },
    async chatStream() { throw new GatewayChatError('Gateway error 503: This turn reached the 250-request safety limit. Start a new turn or reduce the number of tool rounds.', false); },
  };
  const agent = new AgentLoop({ gateway, post: (m) => events.push(m), getMode: () => 'build', getRootName: () => 'workspace', getPermissions: () => ({ autoReads: true, autoEdits: true, autoTerminal: false, confirmDestructive: true }) });
  await agent.send('Fix all warnings', [], 'SONNET', { turnId: 'T9' });
  const end = events.filter((e) => e.type === 'chatEnd').at(-1);
  assert.match(end.error, /limit of 250 AI calls[\s\S]*Nothing is lost[\s\S]*Continue/);
  assert.equal(end.resumable, true);
  assert.ok(completed.includes('T9'), 'the gateway count is reset');
});
