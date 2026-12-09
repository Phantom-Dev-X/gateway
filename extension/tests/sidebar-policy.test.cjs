// Host policy for the Kairo view: permission switches, saved chats and plan gating.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const Module = require('node:module');
const esbuild = require('esbuild');

let settings, choice, saveError, errors, warnings, writes, trusted;
const vscode = {
  ConfigurationTarget: { Global: 1 },
  Uri: { joinPath: () => ({}), file: p => ({ fsPath: p }) },
  workspace: {
    get isTrusted() { return trusted; },
    workspaceFolders: [{ name: 'workspace', uri: { fsPath: process.cwd() } }],
    onDidChangeConfiguration: () => ({ dispose() {} }),
    getConfiguration() { return {
      get(_key, fallback) { return fallback; },
      // Only user (global) values exist here; workspace values must never be read for permissions.
      inspect(key) { return { globalValue: settings[key], workspaceValue: key === 'autoApprove.terminal' ? true : undefined }; },
      async update(key, next, target) { writes.push({ key, next, target }); if (saveError) throw new Error('settings are locked'); settings[key] = next; }
    }; }
  },
  window: {
    async showWarningMessage(message, ...rest) { warnings.push({ message, modal: rest[0]?.modal === true }); return choice; },
    async showErrorMessage(message) { errors.push(message); }
  },
  commands: { executeCommand: async () => {} },
};
const oldLoad = Module._load;
Module._load = function (request, parent, isMain) { return request === 'vscode' ? vscode : oldLoad.call(this, request, parent, isMain); };
const text = esbuild.buildSync({ entryPoints: [path.resolve('src/host/KairoViewProvider.ts')], bundle: true, write: false, platform: 'node', format: 'cjs', external: ['vscode'] }).outputFiles[0].text;
const m = new Module(path.resolve('tests/kairo-view-bundle.cjs'), module); m.filename = path.resolve('tests/kairo-view-bundle.cjs'); m.paths = module.paths; m._compile(text, m.filename);
const { KairoViewProvider } = m.exports;

const mem = () => { const data = {}; return { get: (k, fallback) => data[k] ?? fallback, update: async (k, v) => { data[k] = v; } }; };
function setup() {
  settings = {}; choice = 'Allow terminal commands'; saveError = false; errors = []; warnings = []; writes = []; trusted = true;
  const provider = new KairoViewProvider({}, mem(), mem());
  const posts = []; provider.post = p => posts.push(p);
  const perms = () => posts.filter(p => p.type === 'permissions').at(-1).permissions;
  return { provider, posts, perms };
}

test('permissions ignore workspace settings: a cloned repo cannot enable terminal auto-approve', async () => {
  const { provider, perms } = setup();
  // inspect() reports workspaceValue=true for the terminal switch; only the user value may count.
  await provider.onMessage({ type: 'setPermission', key: 'autoReads', value: true });
  assert.equal(perms().autoTerminal, false);
});

test('turning terminal auto-approve on asks in a modal, saves to user settings, and turns off without asking', async () => {
  const { provider, perms } = setup();
  await provider.onMessage({ type: 'setPermission', key: 'autoTerminal', value: true });
  assert.equal(warnings.length, 1); assert.equal(warnings[0].modal, true); assert.match(warnings[0].message, /Plan mode stays read-only/);
  assert.deepEqual(writes[0], { key: 'autoApprove.terminal', next: true, target: vscode.ConfigurationTarget.Global });
  assert.equal(perms().autoTerminal, true);
  await provider.onMessage({ type: 'setPermission', key: 'autoTerminal', value: false });
  assert.equal(warnings.length, 1, 'switching to the safer value never asks');
  assert.equal(perms().autoTerminal, false);
});

test('cancelling the confirmation or a failed save never shows a false ON state', async () => {
  const { provider, perms } = setup(); choice = undefined;
  await provider.onMessage({ type: 'setPermission', key: 'autoTerminal', value: true });
  assert.equal(writes.length, 0); assert.equal(perms().autoTerminal, false);
  choice = 'Allow terminal commands'; saveError = true;
  await provider.onMessage({ type: 'setPermission', key: 'autoTerminal', value: true });
  assert.equal(perms().autoTerminal, false); assert.match(errors[0], /settings are locked/);
});

test('turning off destructive confirmation asks; safe switches save directly', async () => {
  const { provider, perms } = setup(); choice = 'Turn off confirmation';
  await provider.onMessage({ type: 'setPermission', key: 'confirmDestructive', value: false });
  assert.equal(warnings.length, 1); assert.equal(perms().confirmDestructive, false);
  await provider.onMessage({ type: 'setPermission', key: 'autoEdits', value: true });
  assert.equal(warnings.length, 1); assert.equal(perms().autoEdits, true);
});

test('enabling terminal auto-approve in an untrusted workspace warns that commands stay blocked', async () => {
  const { provider } = setup(); trusted = false;
  await provider.onMessage({ type: 'setPermission', key: 'autoTerminal', value: true });
  assert.ok(warnings.some(w => /trust this workspace/.test(w.message)));
});

test('new chat saves the old conversation and opening it restores model context', async () => {
  settings = {}; trusted = true; warnings = [];
  const provider = new KairoViewProvider({}, mem(), mem());
  const sent = []; provider.view = { webview: { postMessage: msg => { sent.push(msg); } } };
  const id = provider.chats.current().id;
  await provider.onMessage({ type: 'persistHistory', id, entries: [{ kind: 'user', text: 'Original question', attachments: [] }] });
  provider.cur.loop.restoreConversation([{ role: 'user', content: 'Original question' }, { role: 'assistant', content: 'Original answer' }], []);
  provider.postFrom(provider.cur, { type: 'chatEnd' });
  provider.newChat();
  const newId = provider.chats.current().id; assert.notEqual(newId, id);
  assert.deepEqual(provider.cur.loop.conversationSnapshot().messages, []);
  await provider.onMessage({ type: 'openChat', id });
  assert.equal(provider.chats.current().id, id);
  assert.equal(provider.cur.loop.conversationSnapshot().messages[1].content, 'Original answer');
  assert.ok(sent.some(m => m.type === 'chatLoaded' && m.id === id && m.entries[0]?.text === 'Original question'));
});

test('a new chat opens while a task is running; the running chat keeps working and stays in the list', () => {
  const { provider } = setup();
  const before = provider.chats.current().id;
  const busy = provider.cur;
  Object.defineProperty(busy.loop, 'isBusy', { get: () => true });
  provider.newChat();
  assert.notEqual(provider.chats.current().id, before);
  assert.equal(warnings.length, 0);
  assert.ok(provider.chats.get(before), 'the running chat is kept even though it has no messages yet');
  assert.equal(provider.sessions.get(before), busy, 'its agent is not replaced');
});

test('pending plan decision blocks new messages until an option is chosen', async () => {
  const { provider, posts } = setup();
  provider.cur.loop.hasDraftPlan = true;
  let sends = 0; provider.cur.loop.send = async () => { sends++; };
  await provider.onMessage({ type: 'send', text: 'hello', attachments: [], model: 'SONNET' });
  assert.equal(sends, 0); assert.match(posts.filter(p => p.type === 'chatEnd').at(-1).error, /choose an option on the plan/);
  await provider.onMessage({ type: 'discussPlan' });
  await provider.onMessage({ type: 'send', text: 'hello', attachments: [], model: 'SONNET' });
  assert.equal(sends, 1);
});

test('unknown models are ignored; the default model is Optus (OPUS)', async () => {
  const { provider } = setup();
  assert.equal(provider.model, 'OPUS');
  await provider.onMessage({ type: 'setModel', model: 'GPT-9' });
  assert.equal(provider.model, 'OPUS');
  await provider.onMessage({ type: 'setModel', model: 'HAIKU' });
  assert.equal(provider.model, 'HAIKU');
});
