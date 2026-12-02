const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const Module = require('node:module');
const esbuild = require('esbuild');
let value, choice, saveError, errors, warnings, writes;
const vscode = {
  ConfigurationTarget: { Global: 1 },
  workspace: {
    isTrusted: true, workspaceFolders: [{ name: 'workspace' }],
    getConfiguration() { return {
      get(_key, fallback) { return fallback; },
      inspect() { return { globalValue: value }; },
      async update(key, next, target) { writes.push({ key, next, target }); if (saveError) throw new Error('settings are locked'); value = next; }
    }; }
  },
  window: {
    async showWarningMessage(message) { warnings.push(message); return choice; },
    async showErrorMessage(message) { errors.push(message); }
  }
};
const oldLoad = Module._load;
Module._load = function(request, parent, isMain) { return request === 'vscode' ? vscode : oldLoad.call(this, request, parent, isMain); };
const text = esbuild.buildSync({ entryPoints: [path.resolve('src/sidebar.ts')], bundle: true, write: false, platform: 'node', format: 'cjs', external: ['vscode'] }).outputFiles[0].text;
const m = new Module(path.resolve('tests/sidebar-bundle.cjs'), module); m.filename = path.resolve('tests/sidebar-bundle.cjs'); m.paths = module.paths; m._compile(text, m.filename);
const { StudioSidebarProvider } = m.exports;
function setup() {
  value = false; choice = 'Enable Auto Shell'; saveError = false; errors = []; warnings = []; writes = [];
  const provider = new StudioSidebarProvider({}, { get: (_key, fallback) => fallback, update: async () => {} }); const posts = []; provider.post = p => posts.push(p);
  return { provider, posts };
}
test('auto shell confirmation saves ON and next click saves OFF', async () => {
  const { provider, posts } = setup();
  await provider.onMessage({ type: 'toggleAutoShell' });
  assert.equal(value, true); assert.equal(posts.at(-1).enabled, true);
  assert.match(warnings[0], /Plan mode/); assert.equal(writes[0].target, vscode.ConfigurationTarget.Global);
  await provider.onMessage({ type: 'toggleAutoShell' });
  assert.equal(value, false); assert.equal(posts.at(-1).enabled, false); assert.equal(warnings.length, 1);
});
test('cancel and failed setting update never show a false ON state', async () => {
  const { provider, posts } = setup(); choice = undefined;
  await provider.onMessage({ type: 'toggleAutoShell' });
  assert.equal(value, false); assert.equal(writes.length, 0); assert.equal(posts.at(-1).enabled, false);
  choice = 'Enable Auto Shell'; saveError = true;
  await provider.onMessage({ type: 'toggleAutoShell' });
  assert.equal(value, false); assert.equal(posts.at(-1).enabled, false); assert.match(errors[0], /settings are locked/);
});
test('new chat saves the old conversation and opening it restores model context', async () => {
  const mem = () => { const data = {}; return { get: (k, fallback) => data[k] ?? fallback, update: async (k, v) => { data[k] = v; } }; };
  const global = mem(), workspace = mem(); const provider = new StudioSidebarProvider({}, global, workspace);
  const sent = []; provider.view = { webview: { postMessage: msg => { sent.push(msg); } } };
  const id = provider.chats.current().id;
  await provider.onMessage({ type:'persistHistory', id, entries:[{ kind:'user', text:'Original question', attachments:[] }] });
  provider.loop.restoreConversation([{role:'user',content:'Original question'},{role:'assistant',content:'Original answer'}], []);
  provider.post({type:'chatEnd'});
  provider.newChat();
  const newId = provider.chats.current().id; assert.notEqual(newId,id);
  assert.deepEqual(provider.loop.conversationSnapshot().messages,[]);
  await provider.onMessage({type:'openChat',id});
  assert.equal(provider.chats.current().id,id);
  assert.equal(provider.loop.conversationSnapshot().messages[1].content,'Original answer');
  assert.ok(sent.some(m => m.type === 'chatLoaded' && m.id === id && m.entries[0]?.text === 'Original question'));
});
test('pending plan decision blocks new messages until discussion is chosen', async () => {
  const {provider, posts} = setup();
  provider.loop.hasDraftPlan = true;
  let sends = 0; provider.loop.send = async () => { sends++; };
  await provider.onMessage({type:'send',text:'hello',attachments:[],model:'SONNET'});
  assert.equal(sends, 0); assert.match(posts.at(-1).error, /answer the plan/);
  await provider.onMessage({type:'discussPlan'});
  await provider.onMessage({type:'send',text:'hello',attachments:[],model:'SONNET'});
  assert.equal(sends, 1);
});
