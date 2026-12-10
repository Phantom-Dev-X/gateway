// Save-conflict protection: exercise the file tools using a VS Code-like document buffer.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const esbuild = require('esbuild');

let root, active, onOpen, onApply, onSave;
const vscode = {
  Uri: { file: p => ({ fsPath: p, scheme: 'file' }) },
  Range: class { constructor(start, end) { this.start = start; this.end = end; } },
  WorkspaceEdit: class { replace(uri, range, text) { this.uri = uri; this.text = text; } },
  workspace: {
    get workspaceFolders() { return [{ uri: { fsPath: root } }]; },
    textDocuments: [],
    async openTextDocument(uri) {
      const open = this.textDocuments.find(d => d.uri.fsPath === uri.fsPath);
      if (open) return open;
      let text = fs.readFileSync(uri.fsPath, 'utf8');
      const doc = { uri, isDirty: false, version: 1, getText: () => text, positionAt: n => n,
        setText(t) { text = t; this.isDirty = true; this.version++; },
        async save() {
          if (onSave) return onSave(this);
          fs.writeFileSync(uri.fsPath, text); this.isDirty = false; return true;
        },
      };
      active = doc;
      this.textDocuments.push(doc);
      if (onOpen) await onOpen(doc);
      return doc;
    },
    async applyEdit(edit) {
      if (onApply) return onApply(edit, active);
      active.setText(edit.text); return true;
    },
  },
};
const old = Module._load;
Module._load = function (r, p, i) { return r === 'vscode' ? vscode : old.call(this, r, p, i); };
const code = esbuild.buildSync({ entryPoints: [path.resolve('src/tools/index.ts')], bundle: true, write: false, platform: 'node', format: 'cjs', external: ['vscode'] }).outputFiles[0].text;
const mod = new Module(path.resolve('tests/save-conflicts-bundle.cjs'), module);
mod.filename = path.resolve('tests/save-conflicts-bundle.cjs'); mod.paths = module.paths; mod._compile(code, mod.filename);
const run = (name, args) => mod.exports.executeTool(name, JSON.stringify(args), async () => '', 'http://localhost:4000');
function setup() {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'kairo-save-'));
  active = onOpen = onApply = onSave = undefined;
  vscode.workspace.textDocuments.length = 0;
  fs.writeFileSync(path.join(root, 'file.ts'), 'original\n');
}
const disk = () => fs.readFileSync(path.join(root, 'file.ts'), 'utf8');
const read = () => run('read_file', { path: 'file.ts' });
const write = () => run('write_file', { path: 'file.ts', content: 'replacement\n' });
const edit = () => run('edit_file', { path: 'file.ts', target: 'original', replacement: 'edited' });

test('whole-file overwrite does not touch disk before VS Code applies its edit', async () => {
  setup(); await read();
  onApply = async (op, doc) => { assert.equal(disk(), 'original\n'); doc.setText(op.text); return true; };
  const r = await write();
  assert.equal(r.ok, true, r.output); assert.equal(disk(), 'replacement\n');
});

test('unsaved editor text is not overwritten', async () => {
  setup(); await read();
  const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(path.join(root, 'file.ts')));
  doc.setText('user work\n');
  for (const action of [write, edit]) {
    const r = await action(); assert.equal(r.ok, false); assert.match(r.output, /unsaved|safe saved baseline/i);
    assert.equal(disk(), 'original\n'); assert.equal(doc.getText(), 'user work\n');
  }
});

test('both edit and overwrite report a rejected save without replacing disk', async () => {
  for (const action of [edit, write]) {
    setup(); await read(); onSave = async () => false;
    const r = await action(); assert.equal(r.ok, false); assert.match(r.output, /could not safely save/);
    assert.equal(disk(), 'original\n'); assert.equal(active.isDirty, true);
    assert.notEqual(active.getText(), 'original\n');
  }
});

test('rejected workspace edit is not reported as saved', async () => {
  setup(); await read(); onApply = async () => false;
  const r = await write(); assert.equal(r.ok, false); assert.match(r.output, /could not apply/);
  assert.equal(disk(), 'original\n');
});

test('a disk change during document opening stops the edit without replacing it', async () => {
  setup(); await read();
  onOpen = async () => fs.writeFileSync(path.join(root, 'file.ts'), 'external work\n');
  const r = await write(); assert.equal(r.ok, false); assert.match(r.output, /changed since read/);
  assert.equal(disk(), 'external work\n'); assert.equal(active.getText(), 'original\n');
});

test('typing while an edit is applied is preserved and not automatically saved', async () => {
  setup(); await read();
  onApply = async (op, doc) => { doc.setText(op.text + 'user work\n'); return true; };
  const r = await edit(); assert.equal(r.ok, false); assert.match(r.output, /editor changed while applying/);
  assert.equal(disk(), 'original\n'); assert.match(active.getText(), /user work/); assert.equal(active.isDirty, true);
});

test('new files are created exclusively; an open missing file is not overwritten', async () => {
  setup();
  let r = await run('write_file', { path: 'new.ts', content: 'new\n' });
  assert.equal(r.ok, true); assert.equal(fs.readFileSync(path.join(root, 'new.ts'), 'utf8'), 'new\n');
  vscode.workspace.textDocuments.push({ uri: { fsPath: path.join(root, 'pending.ts') }, isDirty: false });
  r = await run('write_file', { path: 'pending.ts', content: 'x' });
  assert.equal(r.ok, false); assert.match(r.output, /already open/); assert.equal(fs.existsSync(path.join(root, 'pending.ts')), false);
});

test('read_file returns current unsaved editor text by default and saved text on request', async () => {
  setup();
  const clean = await read(); assert.equal(clean.ok, true); assert.match(clean.output, /original/);
  const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(path.join(root, 'file.ts')));
  await read(); // see clean document and record its baseline before it is edited
  doc.setText('user update\n');
  const current = await read(); assert.match(current.output, /UNSAVED editor version/); assert.match(current.output, /user update/);
  const saved = await run('read_file', { path: 'file.ts', version: 'saved' });
  assert.match(saved.output, /SAVED disk version/); assert.match(saved.output, /original/); assert.doesNotMatch(saved.output, /user update/);
  assert.equal(disk(), 'original\n'); assert.equal(doc.isDirty, true, 'reading never saves');
});

test('whitespace difference is described cautiously; batch reads respect version', async () => {
  setup();
  const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(path.join(root, 'file.ts')));
  await read(); doc.setText('original \n');
  const r = await run('read_file', { files: [{ path: 'file.ts', version: 'saved' }, { path: 'file.ts', version: 'editor' }] });
  assert.match(r.output, /differs only in whitespace characters; this can still change code or string values/);
  assert.match(r.output, /SAVED disk version/); assert.match(r.output, /UNSAVED editor version/);
});

test('safe autosave preserves user text, reports it and applies the requested edit', async () => {
  setup(); const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(path.join(root, 'file.ts')));
  await read(); doc.setText('original\nuser work\n'); await read();
  const r = await edit();
  assert.equal(r.ok, true, r.output); assert.match(r.output, /Saved your unsaved editor changes/);
  assert.equal(disk(), 'edited\nuser work\n'); assert.equal(doc.isDirty, false);
});

test('explicit safe save works after reading unsaved content; it is a mutating tool', async () => {
  setup(); const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(path.join(root, 'file.ts')));
  await read(); doc.setText('user work\n'); await read();
  assert.equal(mod.exports.isMutating('save_editor_file'), true);
  const r = await run('save_editor_file', { path: 'file.ts' });
  assert.equal(r.ok, true, r.output); assert.match(r.output, /Saved your unsaved/); assert.equal(disk(), 'user work\n');
});

test('unknown baseline, changed disk, and edits after AI read stop autosaving', async () => {
  setup(); let doc = await vscode.workspace.openTextDocument(vscode.Uri.file(path.join(root, 'file.ts')));
  doc.setText('user work\n'); await read();
  let r = await run('save_editor_file', { path: 'file.ts' });
  assert.equal(r.ok, false); assert.match(r.output, /safe saved baseline/); assert.equal(disk(), 'original\n');

  setup(); doc = await vscode.workspace.openTextDocument(vscode.Uri.file(path.join(root, 'file.ts')));
  await read(); doc.setText('user work\n'); await read(); fs.writeFileSync(path.join(root, 'file.ts'), 'external work\n');
  r = await run('save_editor_file', { path: 'file.ts' });
  assert.equal(r.ok, false); assert.match(r.output, /disk or editor changed/); assert.equal(disk(), 'external work\n'); assert.equal(doc.getText(), 'user work\n');

  setup(); doc = await vscode.workspace.openTextDocument(vscode.Uri.file(path.join(root, 'file.ts')));
  await read(); doc.setText('first edit\n'); await read(); doc.setText('newer user edit\n');
  r = await run('save_editor_file', { path: 'file.ts' });
  assert.equal(r.ok, false); assert.match(r.output, /has not been read/); assert.equal(disk(), 'original\n'); assert.equal(doc.getText(), 'newer user edit\n');
});

test('when an unsaved editor has no disk file, current text can be read but never silently created by save', async () => {
  setup();
  const uri = vscode.Uri.file(path.join(root, 'new.ts'));
  const doc = { uri, isDirty: true, version: 1, getText: () => 'unsaved new file', positionAt: n => n };
  vscode.workspace.textDocuments.push(doc);
  const current = await run('read_file', { path: 'new.ts' }); assert.equal(current.ok, true); assert.match(current.output, /UNSAVED editor version/);
  const saved = await run('read_file', { path: 'new.ts', version: 'saved' }); assert.equal(saved.ok, false);
  const r = await run('save_editor_file', { path: 'new.ts' }); assert.equal(r.ok, false); assert.equal(fs.existsSync(uri.fsPath), false);
});

test('whole-file overwrite is blocked while dirty even when safe save is possible', async () => {
  setup(); const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(path.join(root, 'file.ts')));
  await read(); doc.setText('user work\n'); await read();
  const r = await write(); assert.equal(r.ok, false); assert.match(r.output, /full-file overwrite is blocked/i);
  assert.equal(disk(), 'original\n'); assert.equal(doc.getText(), 'user work\n');
});

test('failed or intervened safe save leaves user buffer dirty and stops edits', async () => {
  for (const race of [false, true]) {
    setup(); const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(path.join(root, 'file.ts')));
    await read(); doc.setText('original\nuser work\n'); await read();
    onSave = async d => { if (race) d.setText('newer unsaved work\n'); return race; };
    const r = await edit(); assert.equal(r.ok, false); assert.match(r.output, /could not safely save/);
    assert.equal(disk(), 'original\n'); assert.equal(doc.isDirty, true);
    assert.equal(doc.getText(), race ? 'newer unsaved work\n' : 'original\nuser work\n');
  }
});

test('save tool is classified as an edit, not a read', () => {
  const bundle = esbuild.buildSync({ entryPoints: [path.resolve('src/agent/permissions.ts')], bundle: true, write: false, platform: 'node', format: 'cjs', external: ['vscode'] }).outputFiles[0].text;
  const p = new Module(path.resolve('tests/save-permissions-bundle.cjs'), module); p.filename = path.resolve('tests/save-permissions-bundle.cjs'); p.paths = module.paths; p._compile(bundle, p.filename);
  assert.equal(p.exports.EDIT_TOOLS.has('save_editor_file'), true);
  assert.equal(p.exports.READ_TOOLS.has('save_editor_file'), false);
  assert.equal(mod.exports.isMutating('save_editor_file'), true);
});

test('saved SHA is the hash of the actual file bytes and invalid UTF-8 is rejected', async () => {
  setup(); const crypto = require('node:crypto'); const bytes = Buffer.from('héllo\r\n', 'utf8');
  fs.writeFileSync(path.join(root, 'file.ts'), bytes);
  const r = await read(); assert.equal(r.ok, true); assert.match(r.output, new RegExp(crypto.createHash('sha256').update(bytes).digest('hex')));
  fs.writeFileSync(path.join(root, 'file.ts'), Buffer.from([0xff, 0xfe, 0x61]));
  const bad = await read(); assert.equal(bad.ok, false); assert.match(bad.output, /not valid UTF-8/);
});
