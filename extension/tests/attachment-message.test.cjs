// Attaching a picture the models cannot take used to say "Only text files and images can be
// attached", which reads like a bug to anyone looking at an image file.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const esbuild = require('esbuild');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kairo-attach-'));
const vscode = { workspace: { workspaceFolders: [{ uri: { fsPath: root } }], asRelativePath: (u) => u.fsPath }, Uri: { file: (p) => ({ fsPath: p }) }, window: {} };
const old = Module._load;
Module._load = function (r, p, i) { return r === 'vscode' ? vscode : old.call(this, r, p, i); };
const code = esbuild.buildSync({ entryPoints: [path.resolve('src/host/attachments.ts')], bundle: true, write: false, platform: 'node', format: 'cjs', external: ['vscode'] }).outputFiles[0].text;
const m = new Module(path.resolve('tests/attach-bundle.cjs'), module);
m.filename = path.resolve('tests/attach-bundle.cjs'); m.paths = module.paths; m._compile(code, m.filename);
const { fileAttachment } = m.exports;

// A minimal AVIF: the ISO-BMFF brand ftypavif, then padding with NUL bytes so it is not text.
const avif = Buffer.concat([Buffer.from([0, 0, 0, 0x1c]), Buffer.from('ftypavif'), Buffer.from([0, 0, 0, 0]), Buffer.alloc(64)]);

test('an image format the models cannot take says so, and points at PNG/JPEG', async () => {
  const file = path.join(root, 'screenshot.avif');
  fs.writeFileSync(file, avif);
  const res = await fileAttachment(file);
  assert.ok(res && 'error' in res, 'it is refused');
  assert.match(res.error, /cannot send/);
  assert.match(res.error, /PNG, JPEG, WebP and GIF/);
  assert.ok(!/Only text files/.test(res.error), 'not the misleading message');
});

test('other binary files keep the plain refusal, and PNG still attaches as an image', async () => {
  const bin = path.join(root, 'data.bin');
  fs.writeFileSync(bin, Buffer.from([0, 1, 2, 0, 4]));
  const res = await fileAttachment(bin);
  assert.match(res.error, /Only text files and images/);

  const png = path.join(root, 'ok.png');
  fs.writeFileSync(png, Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), Buffer.alloc(16)]));
  const ok = await fileAttachment(png);
  assert.equal(ok.kind, 'image');
  assert.match(ok.preview, /^data:image\/png;base64,/);
});
