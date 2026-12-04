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
  Range: class { constructor(start,end) { this.start = start; this.end = end; } },
  WorkspaceEdit: class { replace(uri, range, text) { this.uri=uri; this.text=text; } },
  workspace: {
    get workspaceFolders() { return [{ uri: { fsPath: root } }]; }, textDocuments: [],
    async openTextDocument(uri) { let content = fs.readFileSync(uri.fsPath, 'utf8'); active = { uri, isDirty: false, getText: () => content, positionAt: n => n, async save() { fs.writeFileSync(uri.fsPath, content); return true; }, setText: v => content = v }; return active; },
    async applyEdit(edit) { active.setText(edit.text); return true; }
  }
};
const old = Module._load; Module._load = function(r,p,i) { return r === 'vscode' ? vscode : old.call(this,r,p,i); };
const code = esbuild.buildSync({ entryPoints: [path.resolve('src/tools/index.ts')], bundle: true, write: false, platform: 'node', format: 'cjs', external: ['vscode'] }).outputFiles[0].text;
const mod = new Module(path.resolve('tests/tools-bundle.cjs'), module); mod.filename=path.resolve('tests/tools-bundle.cjs'); mod.paths=module.paths; mod._compile(code,mod.filename);
const { executeTool } = mod.exports;
const run = (name,args) => executeTool(name,JSON.stringify(args),async()=>'', 'http://localhost:4000');
function setup() { root = fs.mkdtempSync(path.join(os.tmpdir(),'line-edits-')); fs.writeFileSync(path.join(root,'a.js'),'one\r\nrepeat\r\nthree\r\nrepeat\r\nend\r\n'); }
test('repeated targets can be edited only inside a unique fresh hash-verified range', async () => {
  setup(); const read = await run('read_file',{path:'a.js'}); const hash = /SHA-256: ([a-f0-9]{64})/.exec(read.output)[1];
  let result = await run('edit_file',{path:'a.js',target:'repeat',replacement:'changed'});
  assert.equal(result.ok,false); assert.match(result.output,/not unique/); assert.match(result.output,/Candidate 1 at line 2/); assert.match(result.output,/2:L4/);
  assert.doesNotMatch(result.output, /4: repeat/);
  const second = await run("find_edit_match", {path:"a.js",target:"repeat",candidate:2,expected_sha256:hash});
  assert.match(second.output, /Candidate 2 at line 4/); assert.match(second.output, /4: repeat/);
  const stale = await run("find_edit_match", {path:"a.js",target:"repeat",candidate:2,expected_sha256:"0".repeat(64)});
  assert.equal(stale.ok, false); assert.match(stale.output, /changed/);
  result = await run('edit_file',{path:'a.js',target:'repeat',replacement:'changed',start_line:4,end_line:4,expected_sha256:hash});
  assert.equal(result.ok,true); assert.equal(fs.readFileSync(path.join(root,'a.js'),'utf8'),'one\r\nrepeat\r\nthree\r\nchanged\r\nend\r\n');
  result = await run('edit_file',{path:'a.js',target:'repeat',replacement:'bad',start_line:2,end_line:2,expected_sha256:hash});
  assert.equal(result.ok,false); assert.match(result.output,/changed since/);
});
test('ambiguous range or guessed line without hash fails closed', async () => {
  setup(); const read = await run('read_file',{path:'a.js'}); const hash = /SHA-256: ([a-f0-9]{64})/.exec(read.output)[1];
  let result = await run('edit_file',{path:'a.js',target:'repeat',replacement:'bad',start_line:1,end_line:4,expected_sha256:hash});
  assert.equal(result.ok,false); assert.match(result.output,/not unique/);
  result = await run('edit_file',{path:'a.js',target:'repeat',replacement:'bad',start_line:2,end_line:2});
  assert.equal(result.ok,false); assert.match(result.output,/expected_sha256/);
});
