// Workspace intelligence: the local scanner, the Markdown map, the AI overview validation and the
// WorkspaceMapService (saved map, prompt section, workspace_map tool) with a mocked vscode.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const esbuild = require('esbuild');

const vscode = {
  Uri: { file: (p) => ({ fsPath: p, scheme: 'file' }) },
  RelativePattern: class { constructor(b, p) { this.base = b; this.pattern = p; } },
  commands: { executeCommand: async () => {} },
  workspace: {
    workspaceFolders: [],
    getConfiguration: () => ({ get: (_k, d) => d }),
    createFileSystemWatcher: () => ({ onDidCreate() {}, onDidChange() {}, onDidDelete() {}, dispose() {} }),
  },
  window: { showSaveDialog: async () => undefined, showInformationMessage: async () => undefined },
};
const old = Module._load; Module._load = function (r, p, i) { return r === 'vscode' ? vscode : old.call(this, r, p, i); };
const code = esbuild.buildSync({
  stdin: {
    contents: 'export * from "./src/workspace/scanner"; export * from "./src/workspace/mapWriter"; export { WorkspaceMapService } from "./src/host/workspaceMap"; export { executeTool } from "./src/tools/index";',
    resolveDir: process.cwd(), loader: 'ts',
  },
  bundle: true, write: false, platform: 'node', format: 'cjs', external: ['vscode'],
}).outputFiles[0].text;
const mod = new Module(path.resolve('tests/workspace-map-bundle.cjs'), module); mod.filename = path.resolve('tests/workspace-map-bundle.cjs'); mod.paths = module.paths; mod._compile(code, mod.filename);
const W = mod.exports;

/** A small Express + React-ish project. */
function makeProject() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kairo-map-ws-'));
  const put = (rel, text) => { fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), text); };
  put('package.json', JSON.stringify({ name: 'shop', description: 'A tiny shop API with a web client.', type: 'module', main: 'src/server.js', scripts: { start: 'node src/server.js', test: 'node --test', lint: 'eslint .' }, dependencies: { express: '^4' } }));
  put('pnpm-lock.yaml', '');
  put('README.md', '# Shop\n\nThis repository contains the shop API server and the small web client that talks to it.\n');
  put('src/server.js', "import express from 'express';\nimport orders from './routes/orders.js';\nconst app = express();\n// app.get('/commented-out', x)\napp.get('/health', (q, r) => r.json({ ok: true }));\napp.use('/api/orders', orders);\napp.listen(3000);\n");
  put('src/routes/orders.js', "import { Router } from 'express';\nconst r = Router();\n/* r.post('/fake', h) */\nr.get('/', list);\nr.post('/:id/pay', pay);\nexport default r;\n");
  put('src/services/payments.js', 'export async function charge() {}\n');
  put('web/index.html', '<!doctype html>');
  put('web/app.js', 'console.log(1)');
  put('tests/orders.test.js', "import test from 'node:test';");
  put('node_modules/express/index.js', 'module.exports = {}');
  put('.gitignore', 'secret/\n');
  put('secret/keys.js', 'export const k = 1');
  return root;
}

test('scanner finds structure, entry points, routes (not in comments), scripts and checks', async () => {
  const root = makeProject();
  const phases = [];
  const f = await W.scanWorkspace(root, (p) => { phases.push(p); });
  assert.deepEqual(phases, [0, 1, 2, 3]);
  const folders = f.folders.map((d) => d.path);
  for (const want of ['src', 'web', 'tests']) assert.ok(folders.includes(want), `folder ${want} in ${folders}`);
  assert.ok(!folders.some((d) => d.startsWith('node_modules') || d.startsWith('secret')), 'skips node_modules and ignored dirs');
  assert.ok(f.stack.includes('Express'), `stack ${f.stack}`);
  assert.ok(f.entryPoints.some((e) => e.file === 'src/server.js'));
  const routes = f.routes.map((r) => `${r.method} ${r.route}`);
  assert.ok(routes.includes('GET /health'), routes.join(', '));
  assert.ok(routes.some((r) => r.endsWith('/:id/pay')), routes.join(', '));
  assert.ok(!routes.some((r) => /commented-out|fake/.test(r)), 'commented routes are ignored');
  assert.ok(f.scripts.some((s) => s.name === 'test'));
  assert.ok(f.checks.some((c) => c.command === 'pnpm test'), JSON.stringify(f.checks));
  assert.ok(f.conventions.some((c) => /pnpm/.test(c)));
});

test('fingerprint ignores content edits but changes with structure', async () => {
  const root = makeProject();
  const a = await W.scanWorkspace(root);
  fs.appendFileSync(path.join(root, 'src/services/payments.js'), '// more code\n');
  const b = await W.scanWorkspace(root);
  assert.equal(a.fingerprint, b.fingerprint);
  fs.mkdirSync(path.join(root, 'src/jobs')); fs.writeFileSync(path.join(root, 'src/jobs/nightly.js'), 'x');
  const c = await W.scanWorkspace(root);
  assert.notEqual(a.fingerprint, c.fingerprint);
});

test('stripComments removes JS and Python comments but keeps strings', () => {
  const js = W.stripComments("const u = 'http://x';\n// app.get('/a')\n/* app.get('/b') */\napp.get('/c')", 'a.js');
  assert.ok(js.includes("'http://x'") && js.includes("/c") && !js.includes("'/a'") && !js.includes("'/b'"));
  const py = W.stripComments("# @app.get('/a')\n@app.get('/b')", 'a.py');
  assert.ok(!py.includes("'/a'") && py.includes("'/b'"));
});

test('parseNarrative validates JSON and drops unknown folders', async () => {
  const f = await W.scanWorkspace(makeProject());
  assert.equal(W.parseNarrative('not json', f), null);
  assert.equal(W.parseNarrative('{"overview":""}', f), null);
  const n = W.parseNarrative('<think>hm</think>*[CHAT | HAIKU -> p / m]* Sure: {"overview":"Shop API.","areas":[{"path":"src/","purpose":"Server code"},{"path":"made/up","purpose":"x"}],"notes":["Uses pnpm"]}', f, 'm1');
  assert.equal(n.overview, 'Shop API.');
  assert.deepEqual(n.areas, [{ path: 'src', purpose: 'Server code' }]);
  assert.deepEqual(n.notes, ['Uses pnpm']);
  assert.equal(n.model, 'm1');
});

test('renderMap / compactMap / mapSection / summarize', async () => {
  const f = await W.scanWorkspace(makeProject());
  const md = W.renderMap(f, null, 'shop');
  for (const h of ['## Overview', '## Structure and feature areas', '## Entry points', '## APIs and services', '## Scripts and checks', '## Conventions']) assert.ok(md.includes(h), h);
  assert.ok(md.includes('A tiny shop API'), 'falls back to the package description without AI');
  const small = W.compactMap(f, null, 600);
  assert.ok(small.length <= 600);
  assert.ok(W.mapSection(md, 'entry points').startsWith('## Entry points'));
  assert.equal(W.mapSection(md, 'nonexistent'), null);
  const s = W.summarize(f, null, 1, 2);
  assert.equal(s.firstEntry, 'src/server.js');
  assert.ok(s.routes >= 3 && s.scripts === 3 && s.aiWritten === false);
});

test('WorkspaceMapService: analyze with progress, save, reload, prompt, tool, forget', async () => {
  const root = makeProject();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kairo-map-st-'));
  const posts = [];
  const gateway = { complete: async () => ({ text: '{"overview":"Shop API and web client.","areas":[{"path":"web","purpose":"Browser client"}],"notes":[]}', model: 'haiku-x' }) };
  const svc = new W.WorkspaceMapService(dir, root, 'shop', gateway, (m) => posts.push(m), () => false);
  await svc.ready;
  assert.deepEqual(svc.view(), { status: 'none' });
  assert.equal(svc.promptSection(), '');
  const noMap = await W.executeTool('workspace_map', '{}', async () => '', 'http://x');
  assert.match(noMap.output || noMap.content || JSON.stringify(noMap), /not been mapped|no saved|Analyze/i);

  await svc.analyze();
  const progress = posts.filter((m) => m.type === 'mapProgress').map((m) => m.phase);
  assert.deepEqual(progress, [0, 1, 2, 3, 4]);
  const done = posts.find((m) => m.type === 'mapState');
  assert.equal(done.status, 'ready');
  assert.equal(done.summary.aiWritten, true);
  assert.ok(fs.existsSync(path.join(dir, 'map.json')) && fs.existsSync(path.join(dir, 'workspace-map.md')));
  assert.ok(!fs.readdirSync(root).some((n) => /map/i.test(n)), 'nothing is written into the repository');
  assert.match(svc.promptSection(), /# Workspace map[\s\S]*Shop API and web client/);
  svc.dispose();

  // A new session (e.g. after reload) reuses the saved map without scanning again.
  const again = new W.WorkspaceMapService(dir, root, 'shop', { complete: async () => { throw new Error('should not be called'); } }, () => {}, () => false);
  await again.ready;
  assert.equal(again.view().status, 'ready');
  const sec = await W.executeTool('workspace_map', '{"section":"entry points"}', async () => '', 'http://x');
  assert.match(JSON.stringify(sec), /src\/server\.js/);
  await again.forget();
  assert.equal(again.view().status, 'none');
  assert.ok(!fs.existsSync(path.join(dir, 'map.json')));
  again.dispose();
});

test('WorkspaceMapService: the map is still built when the AI overview fails', async () => {
  const root = makeProject();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kairo-map-st-'));
  const posts = [];
  const svc = new W.WorkspaceMapService(dir, root, 'shop', { complete: async () => { throw new Error('gateway down'); } }, (m) => posts.push(m), () => false);
  const origWarn = console.warn; console.warn = () => {};
  try { await svc.analyze(); } finally { console.warn = origWarn; }
  const done = posts.find((m) => m.type === 'mapState');
  assert.equal(done.status, 'ready');
  assert.equal(done.summary.aiWritten, false);
  assert.match(svc.markdown(), /A tiny shop API/);
  svc.dispose();
});

test('WorkspaceMapService: background refresh is quiet and only reports structural changes', async () => {
  const root = makeProject();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kairo-map-st-'));
  let posts = [];
  let aiCalls = 0;
  const gateway = { complete: async () => { aiCalls++; return { text: '{"overview":"Shop.","areas":[],"notes":[]}', model: 'm' }; } };
  const svc = new W.WorkspaceMapService(dir, root, 'shop', gateway, (m) => posts.push(m), () => true);
  await svc.analyze();
  const first = JSON.parse(fs.readFileSync(path.join(dir, 'map.json'), 'utf8'));
  assert.equal(aiCalls, 1);

  // Content-only change: nothing structural → no message, map untouched.
  posts = [];
  fs.appendFileSync(path.join(root, 'web/app.js'), '\n// tweak');
  await svc['track'](svc['run'](true), false);
  assert.equal(posts.length, 0);

  // New route + folder: quiet update (no progress), flagged as background; AI not re-run within 30 min.
  fs.mkdirSync(path.join(root, 'src/jobs')); fs.writeFileSync(path.join(root, 'src/jobs/nightly.js'), 'x');
  const bg = svc['track'](svc['run'](true), false);
  assert.equal(svc.view().status, 'ready', 'a background refresh does not show as mapping');
  await bg;
  assert.equal(posts.some((m) => m.type === 'mapProgress'), false);
  const upd = posts.find((m) => m.type === 'mapState');
  assert.equal(upd.background, true);
  assert.equal(upd.status, 'ready');
  assert.equal(aiCalls, 1);
  const second = JSON.parse(fs.readFileSync(path.join(dir, 'map.json'), 'utf8'));
  assert.equal(second.createdAt, first.createdAt);
  assert.ok(second.facts.folders.some((d) => d.path === 'src/jobs'));

  // Analyze pressed while a background refresh runs: it waits, then reports a visible result.
  posts = [];
  svc['track'](svc['run'](true), false);
  await svc.analyze();
  assert.deepEqual(posts.filter((m) => m.type === 'mapProgress').map((m) => m.phase), [0, 1, 2, 3, 4]);
  assert.equal(posts.filter((m) => m.type === 'mapState' && !m.background).length, 1);
  assert.equal(svc.view().status, 'ready');
  svc.dispose();
});
