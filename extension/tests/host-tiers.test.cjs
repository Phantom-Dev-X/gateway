// 0.16.19, end to end in the host: requests leaving the last-3 window are archived one by one with
// Groq summaries, the prompt shows them in tiers, recall reads them word for word.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const esbuild = require('esbuild');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kairo-host-tiers-ws-'));
const storage = fs.mkdtempSync(path.join(os.tmpdir(), 'kairo-host-tiers-st-'));
const disposable = { dispose() {} };
const vscode = {
  ConfigurationTarget: { Global: 1 },
  Uri: { joinPath: () => ({}), file: p => ({ fsPath: p }) },
  RelativePattern: class { constructor(base, pattern) { this.base = base; this.pattern = pattern; } },
  workspace: {
    isTrusted: true,
    workspaceFolders: [{ name: 'ws', uri: { fsPath: root } }],
    textDocuments: [],
    onDidChangeConfiguration: () => disposable,
    onDidSaveTextDocument: () => disposable,
    onDidChangeTextDocument: () => disposable,
    onDidCreateFiles: () => disposable,
    onDidDeleteFiles: () => disposable,
    onDidRenameFiles: () => disposable,
    createFileSystemWatcher: () => ({ onDidChange: () => disposable, onDidCreate: () => disposable, onDidDelete: () => disposable, dispose() {} }),
    getConfiguration() { return { get(_k, fallback) { return fallback; }, inspect() { return {}; }, async update() {} }; },
  },
  window: { async showWarningMessage() {}, async showErrorMessage() {}, onDidChangeActiveTextEditor: () => disposable, activeTextEditor: undefined },
  commands: { executeCommand: async () => {} },
};
// Any other workspace/window event the host subscribes to.
const withEvents = (o) => new Proxy(o, { get: (t, k) => (k in t ? t[k] : typeof k === 'string' && /^(on|register)/.test(k) ? () => disposable : undefined) });
vscode.workspace = withEvents(vscode.workspace);
vscode.window = withEvents(vscode.window);
const oldLoad = Module._load;
Module._load = function (request, parent, isMain) { return request === 'vscode' ? vscode : oldLoad.call(this, request, parent, isMain); };
const text = esbuild.buildSync({ entryPoints: [path.resolve('src/host/KairoViewProvider.ts')], bundle: true, write: false, platform: 'node', format: 'cjs', external: ['vscode'] }).outputFiles[0].text;
const m = new Module(path.resolve('tests/kairo-host-tiers-bundle.cjs'), module); m.filename = path.resolve('tests/kairo-host-tiers-bundle.cjs'); m.paths = module.paths; m._compile(text, m.filename);
const { KairoViewProvider } = m.exports;
const mem = () => { const data = {}; return { get: (k, fallback) => data[k] ?? fallback, update: async (k, v) => { data[k] = v; } }; };

function request(n, extra = []) {
  return [
    { role: 'user', content: `request number ${n}: change thing${n}` },
    { role: 'assistant', content: `Looking at thing${n}.`, tool_calls: [{ id: `t${n}`, type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: `src/thing${n}.ts` }) } }] },
    { role: 'tool', tool_call_id: `t${n}`, content: `export const thing${n} = ${n};` },
    ...extra,
    { role: 'assistant', content: `Changed thing${n} to ${n * 10}.` },
  ];
}

test('host: 6 requests → the 3 oldest are archived one by one with Groq summaries; prompt tiers; recall word for word', async () => {
  const provider = new KairoViewProvider({}, mem(), mem(), { fsPath: storage });
  provider.post = () => {};
  await provider.history.ready;
  const calls = [];
  provider.gateway.summarize = async (t) => {
    calls.push(t);
    const n = /request number (\d+)/.exec(t)[1];
    if (n === '2') return null; // Groq failed for this one
    return { detail: `- Asked: change thing${n}\n- Done: thing${n} is now ${n * 10}`, short: `Changed thing${n}.`, model: 'gpt-oss-20b' };
  };
  const msgs = [];
  for (let n = 1; n <= 6; n++) msgs.push(...request(n, n === 4 ? [{ role: 'user', content: '[Kairo auto-continue] do it now' }, { role: 'assistant', content: 'ok' }] : []));
  const s = provider.cur;
  s.loop.restoreConversation(msgs, []);
  const chat = provider.chats.current();

  // A finished request starts the summaries of the requests the next message will archive.
  provider.preSummarize(s.loop.conversationSnapshot().messages, s);
  await provider.maybeArchive(s, chat);
  await new Promise((r) => setTimeout(r, 50));

  const live = s.loop.conversationSnapshot().messages;
  assert.equal(live.filter((x) => x.role === 'user' && !x.content.startsWith('[Kairo')).length, 3, 'the last 3 requests stay word for word');
  assert.match(live[0].content, /request number 4/);
  assert.ok(live.some((x) => x.content === '[Kairo auto-continue] do it now'), 'the auto-continue note stays with request 4');
  assert.equal(chat.archivedCount, 12); assert.equal(chat.archivedTurns, 3);

  const segs = provider.history.archive.forChat(chat.id);
  assert.deepEqual(segs.map((s) => [s.fromTurn, s.toTurn, s.fromMsg, s.toMsg]), [[1, 1, 0, 4], [2, 2, 4, 8], [3, 3, 8, 12]], 'one archive part per request');
  assert.equal(segs[0].short, 'Changed thing1.');
  assert.equal(segs[1].detail, undefined, 'Groq failed for request 2');
  assert.equal(segs[2].detail, '- Asked: change thing3\n- Done: thing3 is now 30');
  const summarized = calls.length;
  assert.ok(summarized >= 3 && summarized <= 4, `each request summarized once (plus one retry of the failure): ${summarized}`);

  const notes = provider.contextNotes(s);
  assert.match(notes, /# Earlier in this chat/);
  assert.match(notes, /### arc_\w+ · request 1\n- Asked: change thing1/);
  assert.match(notes, /### arc_\w+ · request 2\nAsked: “request number 2: change thing2”/, 'extractive summary until Groq succeeds');

  // The next request retries the missing summary in the background.
  provider.gateway.summarize = async () => ({ detail: '- Asked: change thing2 (retried)', short: 'Changed thing2.', model: 'gpt-oss-120b' });
  provider.backfillSummaries(chat.id);
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(provider.history.archive.get(segs[1].id).detail, '- Asked: change thing2 (retried)');

  const full = await provider.history.recall({ id: segs[1].id });
  assert.match(full, /^Archived request 2 \(arc_\w+\), word for word:/);
  assert.match(full, /\[tool result t2\] export const thing2 = 2;/);
  assert.match(full, /→ read_file \{"path":"src\/thing2.ts"\} \(id t2\)/);
});
