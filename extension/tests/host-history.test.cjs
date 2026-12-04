// HistoryService wiring with a mocked vscode: tool writes and editor saves land in the history,
// the AI tools (list_changes / get_diff / undo_changes / recall_history) work end to end.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const esbuild = require('esbuild');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kairo-host-ws-'));
const storage = fs.mkdtempSync(path.join(os.tmpdir(), 'kairo-host-st-'));
const listeners = { willSave: [], didSave: [] };
let active;
const vscode = {
  Uri: { file: (p) => ({ fsPath: p, scheme: 'file' }), from: (o) => o },
  Range: class { constructor(s, e) { this.start = s; this.end = e; } },
  WorkspaceEdit: class { replace(uri, range, text) { this.uri = uri; this.text = text; } },
  RelativePattern: class { constructor(b, p) { this.base = b; this.pattern = p; } },
  commands: { executeCommand: async () => {} },
  workspace: {
    get workspaceFolders() { return [{ uri: { fsPath: root } }]; }, textDocuments: [], isTrusted: true,
    getConfiguration: () => ({ get: (_k, d) => d }),
    onWillSaveTextDocument: (fn) => { listeners.willSave.push(fn); return { dispose() {} }; },
    onDidSaveTextDocument: (fn) => { listeners.didSave.push(fn); return { dispose() {} }; },
    registerTextDocumentContentProvider: () => ({ dispose() {} }),
    createFileSystemWatcher: () => ({ onDidCreate() {}, onDidChange() {}, onDidDelete() {}, dispose() {} }),
    async openTextDocument(uri) { let content = fs.readFileSync(uri.fsPath, 'utf8'); active = { uri, isDirty: false, getText: () => content, positionAt: (n) => n, async save() { fs.writeFileSync(uri.fsPath, content); return true; }, setText: (v) => (content = v) }; return active; },
    async applyEdit(edit) { active.setText(edit.text); return true; },
  },
  window: { showWarningMessage: async () => undefined },
};
const old = Module._load; Module._load = function (r, p, i) { return r === 'vscode' ? vscode : old.call(this, r, p, i); };
const code = esbuild.buildSync({
  stdin: { contents: 'export { HistoryService } from "./src/host/history"; export { executeTool } from "./src/tools/index";', resolveDir: process.cwd(), loader: 'ts' },
  bundle: true, write: false, platform: 'node', format: 'cjs', external: ['vscode'],
}).outputFiles[0].text;
const mod = new Module(path.resolve('tests/host-history-bundle.cjs'), module); mod.filename = path.resolve('tests/host-history-bundle.cjs'); mod.paths = module.paths; mod._compile(code, mod.filename);
const { HistoryService, executeTool } = mod.exports;

let turn = 't1';
const notes = [];
const chats = [{ id: 'other', title: 'Payment retries', messages: [{ role: 'user', content: 'add exponential backoff to the payment webhook retries' }, { role: 'assistant', content: 'Done, retries now back off up to 5 minutes.' }], archivedCount: 0 }];
const host = { currentChatId: () => 'c1', currentTurnId: () => turn, previousTurnId: () => 't0', historyLen: () => 0, chats: () => chats, note: (t, cp) => notes.push([t, cp]) };
const svc = new HistoryService(storage, root, host);
const run = (name, args) => executeTool(name, JSON.stringify(args), async () => '', 'http://localhost:4000');
const save = async (rel, content) => {
  const doc = { uri: { fsPath: path.join(root, rel), scheme: 'file' } };
  listeners.willSave.forEach((fn) => fn({ document: doc }));
  fs.writeFileSync(path.join(root, rel), content);
  await Promise.all(listeners.didSave.map((fn) => fn(doc)));
};

test('tool writes and saves are recorded and visible to the AI tools', async () => {
  await svc.ready;
  fs.writeFileSync(path.join(root, 'app.js'), 'const a = 1;\n');
  svc.changes.setContext({ chatId: 'c1', turnId: 't1', task: 'rename a to count' });
  await run('read_file', { path: 'app.js' });
  assert.equal((await run('edit_file', { path: 'app.js', target: 'const a = 1;', replacement: 'const count = 1;' })).ok, true);
  await new Promise((r) => setTimeout(r, 1600)); // the "Kairo is writing" guard lapses
  await save('app.js', 'const count = 1;\nconsole.log(count);\n');
  let r = await run('list_changes', { scope: 'this_request' });
  assert.match(r.output, /1 change\(s\)/); assert.match(r.output, /kairo\(edit_file\) · app\.js \+1 −1/);
  r = await run('list_changes', { scope: 'human_since_ai' });
  assert.match(r.output, /user · app\.js \+1 −0/);
  r = await run('get_diff', { scope: 'workspace', path: 'app.js' });
  assert.match(r.output, /-const a = 1;\n\+const count = 1;/); assert.match(r.output, /\+console\.log\(count\);/);
});

test('undo_changes protects the later save and reports the conflict', async () => {
  const r = await run('undo_changes', { scope: 'this_request', reason: 'rename was wrong' });
  assert.equal(r.ok, false); assert.match(r.output, /Not reverted .*app\.js — changed again later \(by you\)/);
  assert.equal(fs.readFileSync(path.join(root, 'app.js'), 'utf8'), 'const count = 1;\nconsole.log(count);\n');
  // A clean AI change is reverted, noted in chat with an undo point.
  turn = 't2'; svc.changes.setContext({ chatId: 'c1', turnId: 't2', task: 'add b' });
  assert.equal((await run('write_file', { path: 'b.js', content: 'export const b = 2;\n' })).ok, true);
  const u = await run('undo_changes', { scope: 'this_request' });
  assert.equal(u.ok, true); assert.match(u.output, /Reverted: b\.js/);
  assert.equal(fs.existsSync(path.join(root, 'b.js')), false);
  assert.equal(notes.length, 1); assert.ok(notes[0][1], 'undo checkpoint offered');
  // write_file after a restore must re-read: the model has not seen the restored state.
  const plan = await svc.planRestore(notes[0][1]);
  await svc.applyRestore(plan);
  assert.equal(fs.readFileSync(path.join(root, 'b.js'), 'utf8'), 'export const b = 2;\n');
  const w = await run('write_file', { path: 'b.js', content: 'clobber' });
  assert.equal(w.ok, false); assert.match(w.output, /Read it first/);
});

test('recall_history finds messages in other saved chats and reads around them', async () => {
  let r = await run('recall_history', { query: 'webhook backoff' });
  assert.equal(r.ok, true); assert.match(r.output, /other#0/); assert.match(r.output, /Payment retries/);
  r = await run('recall_history', { id: 'other#0' });
  assert.match(r.output, /retries now back off/);
});

test.after(() => svc.dispose());
