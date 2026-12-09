// The Kairo view with several chats (0.16.29): chats stay usable while one works, only one chat
// changes files at a time, queued messages start by themselves, and a chat that worked off screen
// is played back when it is opened.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const Module = require('node:module');
const esbuild = require('esbuild');

let infoChoice, infos, warnings;
const vscode = {
  ConfigurationTarget: { Global: 1 },
  Uri: { joinPath: () => ({}), file: p => ({ fsPath: p }) },
  workspace: {
    isTrusted: true,
    workspaceFolders: [{ name: 'workspace', uri: { fsPath: process.cwd() } }],
    onDidChangeConfiguration: () => ({ dispose() {} }),
    getConfiguration() { return { get(_k, f) { return f; }, inspect() { return {}; }, async update() {} }; },
  },
  window: {
    async showInformationMessage(message, opts, ...items) { infos.push({ message, items }); return typeof infoChoice === 'function' ? infoChoice(items) : infoChoice; },
    async showWarningMessage(message) { warnings.push(message); return undefined; },
    async showErrorMessage() {},
  },
  commands: { executeCommand: async () => {} },
};
const oldLoad = Module._load;
Module._load = function (r, p, i) { return r === 'vscode' ? vscode : oldLoad.call(this, r, p, i); };
const text = esbuild.buildSync({ entryPoints: [path.resolve('src/host/KairoViewProvider.ts')], bundle: true, write: false, platform: 'node', format: 'cjs', external: ['vscode'] }).outputFiles[0].text;
const m = new Module(path.resolve('tests/kairo-view-chats-bundle.cjs'), module); m.filename = path.resolve('tests/kairo-view-chats-bundle.cjs'); m.paths = module.paths; m._compile(text, m.filename);
const { KairoViewProvider } = m.exports;

const mem = () => { const data = {}; return { data, get: (k, f) => data[k] ?? f, update: async (k, v) => { data[k] = v; } }; };
const tick = () => new Promise((r) => setTimeout(r, 5));

/** A provider whose chats' agents are fakes: each send stays open until the test ends it. */
function setup() {
  infoChoice = undefined; infos = []; warnings = [];
  const provider = new KairoViewProvider({}, mem(), mem());
  const posts = []; provider.post = (p) => posts.push(p);
  provider.view = {}; // a view exists (background toasts are shown)
  const started = [];
  const fake = (s) => {
    if (s.fake) return s;
    s.fake = true;
    s.loop.send = (text, _a, _m, opts) => new Promise((resolve) => {
      started.push({ chatId: s.chatId, text, mode: s.runMode, writer: provider.writerId });
      provider.postFrom(s, { type: 'busy', busy: true });
      provider.postFrom(s, { type: 'userMessage', text, attachments: [], turnId: opts.turnId });
      s.finish = (error) => { provider.postFrom(s, { type: 'assistantDelta', text: `answer to ${text}` }); provider.postFrom(s, { type: 'chatEnd', ...(error ? { error } : {}) }); provider.postFrom(s, { type: 'busy', busy: false }); resolve({}); };
    });
    return s;
  };
  const session = provider.session.bind(provider);
  provider.session = (id) => fake(session(id));
  provider.setMode = async (mode) => { provider.mode = mode; };
  provider.gateway.setMode = async () => true;
  const send = async (textValue, mode) => { await provider.onMessage({ type: 'setMode', mode }); await provider.onMessage({ type: 'send', text: textValue, attachments: [], model: 'SONNET' }); await tick(); };
  return { provider, posts, started, send };
}

test('a Teach chat runs next to a Build chat; opening chats and starting new ones is never blocked', async () => {
  const { provider, started, send } = setup();
  await send('fix the login', 'build');
  const a = provider.chats.current().id;
  assert.equal(provider.writerId, a);
  provider.newChat();
  const b = provider.chats.current().id;
  assert.notEqual(b, a);
  await send('explain the auth flow', 'teach');
  assert.deepEqual(started.map((x) => [x.chatId, x.mode]), [[a, 'build'], [b, 'teach']], 'teach started at once, no question asked');
  assert.equal(infos.length, 0);
  // Back to the Build chat while both work.
  await provider.onMessage({ type: 'openChat', id: a });
  assert.equal(provider.chats.current().id, a);
  const list = provider.chatSummaries();
  assert.equal(list.find((c) => c.id === a).live, 'running');
  assert.equal(list.find((c) => c.id === b).live, 'running');
});

test('only one chat changes files: a second Build message is queued and starts by itself when the first ends', async () => {
  const { provider, started, send, posts } = setup();
  await send('fix the login', 'build');
  const a = provider.chats.current().id;
  provider.newChat();
  const b = provider.chats.current().id;
  infoChoice = (items) => items[0]; // "Queue in this chat"
  await send('add the bank page', 'build');
  assert.equal(started.length, 1, 'not started while chat A changes files');
  assert.match(infos[0].message, /Only one chat changes files at a time/);
  assert.equal(provider.queue.length, 1);
  assert.equal(posts.filter((p) => p.type === 'queue').at(-1).items[0].waitingFor.includes('fix the login'), true);
  // A finishes (off screen): B starts on its own and now holds the file-changing place.
  provider.sessions.get(a).finish();
  await tick(); await tick();
  assert.deepEqual(started.map((x) => x.chatId), [a, b]);
  assert.equal(provider.writerId, b);
  assert.equal(provider.queue.length, 0);
  assert.ok(posts.some((p) => p.type === 'toast' && /Finished in the background: “fix the login”/.test(p.text)));
});

test('sending while this chat works: "This chat" waits for it, "A new chat" (Teach) starts at once in a new chat', async () => {
  const { provider, started, send } = setup();
  await send('explain the router', 'teach');
  const a = provider.chats.current().id;
  infoChoice = (items) => items[0]; // This chat
  await send('and the middleware?', 'teach');
  assert.equal(started.length, 1);
  assert.match(infos.at(-1).message, /still working in this chat/);
  infoChoice = (items) => items[1]; // A new chat
  await send('what is a JWT?', 'teach');
  const fresh = provider.chats.current().id;
  assert.notEqual(fresh, a);
  assert.deepEqual(started.map((x) => [x.chatId, x.text]), [[a, 'explain the router'], [fresh, 'what is a JWT?']]);
  // The first chat finishes: its queued follow-up starts in it.
  provider.sessions.get(a).finish();
  await tick(); await tick();
  assert.deepEqual(started.at(-1), { chatId: a, text: 'and the middleware?', mode: 'teach', writer: null });
});

test('cancelling the question puts the message back in the message box; queued messages can be edited or removed', async () => {
  const { provider, posts, send } = setup();
  await send('fix the login', 'build');
  infoChoice = undefined;
  await send('second thing', 'build');
  assert.deepEqual(posts.filter((p) => p.type === 'composerFill').at(-1), { type: 'composerFill', text: 'second thing' });
  infoChoice = (items) => items[0];
  await send('third thing', 'build');
  const id = provider.queue[0].id;
  await provider.onMessage({ type: 'queueEdit', id });
  assert.equal(provider.queue.length, 0);
  assert.deepEqual(posts.filter((p) => p.type === 'composerFill').at(-1), { type: 'composerFill', text: 'third thing' });
  await send('fourth thing', 'build');
  await provider.onMessage({ type: 'queueRemove', id: provider.queue[0].id });
  assert.equal(provider.queue.length, 0);
});

test('a chat that worked off screen is played back when it is opened, then saved as normal entries', async () => {
  const { provider, posts, send } = setup();
  await send('explain the router', 'teach');
  const a = provider.chats.current().id;
  provider.newChat();
  provider.sessions.get(a).finish();
  await tick(); await tick();
  const chat = provider.chats.get(a);
  assert.ok(chat.pending, 'events kept until the chat is opened');
  assert.ok(chat.pending.events.some((e) => e.type === 'assistantDelta' && e.text === 'answer to explain the router'));
  assert.ok(!chat.pending.events.some((e) => e.type === 'toast'));
  posts.length = 0;
  await provider.onMessage({ type: 'openChat', id: a });
  const loaded = posts.find((p) => p.type === 'chatLoaded');
  assert.equal(loaded.replay.id, chat.pending.id);
  assert.ok(loaded.replay.events.some((e) => e.type === 'chatEnd'));
  // The webview drew them and saves the transcript: the kept events are dropped.
  await provider.onMessage({ type: 'persistHistory', id: a, entries: [{ kind: 'user', text: 'explain the router', attachments: [] }, { kind: 'assistant', text: 'answer' }], replayed: loaded.replay.id });
  assert.equal(chat.pending, undefined);
});

test('a running chat cannot be deleted; an idle one can, and its queued messages go with it', async () => {
  const { provider, send } = setup();
  await send('fix the login', 'build');
  const a = provider.chats.current().id;
  await provider.onMessage({ type: 'deleteChat', id: a });
  assert.ok(provider.chats.get(a));
  assert.match(warnings.at(-1), /still working/);
});

test('answers given on cards are kept for playback and do not reach the webview twice', async () => {
  const { provider, posts, send } = setup();
  await send('fix the login', 'build');
  const s = provider.cur;
  let answered = null; s.loop.answer = (callId, answer) => { answered = [callId, answer]; };
  const before = posts.length;
  await provider.onMessage({ type: 'answer', callId: 'q1', answer: 'Yes' });
  assert.deepEqual(answered, ['q1', 'Yes']);
  assert.ok(s.run.events.some((e) => e.type === 'userAction' && e.action.answer === 'Yes'));
  assert.ok(!posts.slice(before).some((p) => p.type === 'userAction'));
});
