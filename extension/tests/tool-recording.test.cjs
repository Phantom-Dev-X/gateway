// Tools report exact before/after bytes to the change history, and never overwrite edits made since the last read.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const esbuild = require('esbuild');
let root, active;
const vscode = {
  Uri: { file: p => ({ fsPath: p }) },
  Range: class { constructor(s, e) { this.start = s; this.end = e; } },
  WorkspaceEdit: class { replace(uri, range, text) { this.uri = uri; this.text = text; } },
  workspace: {
    get workspaceFolders() { return [{ uri: { fsPath: root } }]; }, textDocuments: [],
    async openTextDocument(uri) { let content = fs.readFileSync(uri.fsPath, 'utf8'); active = { uri, isDirty: false, getText: () => content, positionAt: n => n, async save() { fs.writeFileSync(uri.fsPath, content); return true; }, setText: v => content = v }; return active; },
    async applyEdit(edit) { active.setText(edit.text); return true; },
  },
};
const old = Module._load; Module._load = function (r, p, i) { return r === 'vscode' ? vscode : old.call(this, r, p, i); };
const code = esbuild.buildSync({ entryPoints: [path.resolve('src/tools/index.ts')], bundle: true, write: false, platform: 'node', format: 'cjs', external: ['vscode'] }).outputFiles[0].text;
const mod = new Module(path.resolve('tests/tools-rec-bundle.cjs'), module); mod.filename = path.resolve('tests/tools-rec-bundle.cjs'); mod.paths = module.paths; mod._compile(code, mod.filename);
const { executeTool, setFileWriteObserver, registerExtraTool, isMutating } = mod.exports;
const run = (name, args) => executeTool(name, JSON.stringify(args), async () => '', 'http://localhost:4000');
const events = [];
setFileWriteObserver({ begin: (abs) => events.push(['begin', path.basename(abs)]), end: async (abs, before, after, tool, ok) => { events.push(['end', path.basename(abs), before && before.toString(), after && after.toString(), tool, ok]); } });
function setup() { root = fs.mkdtempSync(path.join(os.tmpdir(), 'tool-rec-')); events.length = 0; }

test('edit_file and write_file report exact before/after to the history observer', async () => {
  setup();
  fs.writeFileSync(path.join(root, 'a.txt'), 'hello world\n');
  await run('read_file', { path: 'a.txt' });
  let r = await run('edit_file', { path: 'a.txt', target: 'world', replacement: 'kairo' });
  assert.equal(r.ok, true);
  assert.deepEqual(events, [['begin', 'a.txt'], ['end', 'a.txt', 'hello world\n', 'hello kairo\n', 'edit_file', true]]);
  events.length = 0;
  r = await run('write_file', { path: 'new.txt', content: 'fresh' });
  assert.equal(r.ok, true);
  assert.deepEqual(events.at(-1), ['end', 'new.txt', null, 'fresh', 'write_file', true]);
  // Kairo just wrote it, so overwriting again is allowed without a re-read.
  r = await run('write_file', { path: 'new.txt', content: 'fresher' });
  assert.equal(r.ok, true);
});

test('write_file refuses to overwrite a file the model has not read, or one changed since it read it', async () => {
  setup();
  fs.writeFileSync(path.join(root, 'b.txt'), 'original\n');
  let r = await run('write_file', { path: 'b.txt', content: 'clobber' });
  assert.equal(r.ok, false); assert.match(r.output, /Read it first/);
  await run('read_file', { path: 'b.txt' });
  fs.writeFileSync(path.join(root, 'b.txt'), 'original\nuser line\n'); // the user edits meanwhile
  r = await run('write_file', { path: 'b.txt', content: 'clobber' });
  assert.equal(r.ok, false); assert.match(r.output, /changed after you last read it/);
  assert.equal(fs.readFileSync(path.join(root, 'b.txt'), 'utf8'), 'original\nuser line\n');
  assert.equal(events.length, 0, 'refused writes are not recorded');
});

test('edit_file keeps edits made since the last read and tells the model', async () => {
  setup();
  fs.writeFileSync(path.join(root, 'c.txt'), 'alpha\nbeta\n');
  await run('read_file', { path: 'c.txt' });
  fs.writeFileSync(path.join(root, 'c.txt'), 'alpha\nbeta\ngamma (user)\n');
  const r = await run('edit_file', { path: 'c.txt', target: 'alpha', replacement: 'ALPHA' });
  assert.equal(r.ok, true); assert.match(r.output, /changed \(probably by the user\)/);
  assert.equal(fs.readFileSync(path.join(root, 'c.txt'), 'utf8'), 'ALPHA\nbeta\ngamma (user)\n');
});

test('host tools are dispatched through the registry; undo_changes counts as mutating', async () => {
  setup();
  registerExtraTool('list_changes', async (a) => ({ ok: true, output: `scope=${a.scope}` }));
  const r = await run('list_changes', { scope: 'this_request' });
  assert.deepEqual(r, { ok: true, output: 'scope=this_request' });
  assert.equal(isMutating('undo_changes'), true);
  assert.equal(isMutating('get_diff'), false);
});
