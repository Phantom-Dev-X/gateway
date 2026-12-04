// Stage 6: the workspace code index — symbols, structural chunks, snippet matching, BM25 ranking,
// incremental updates, and the index-backed tools (search_files fast path, find_symbol, search_code,
// edit_file "closest block").
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const esbuild = require('esbuild');

let root, active;
const watchers = [];
const extraCommands = [];
const vscode = {
  Uri: { file: p => ({ fsPath: p }) },
  Range: class { constructor(start, end) { this.start = start; this.end = end; } },
  RelativePattern: class { constructor(base, pattern) { this.base = base; this.pattern = pattern; } },
  WorkspaceEdit: class { replace(uri, range, text) { this.uri = uri; this.text = text; } },
  window: { showInformationMessage() {} },
  workspace: {
    isTrusted: true,
    get workspaceFolders() { return [{ uri: { fsPath: root } }]; }, textDocuments: [],
    createFileSystemWatcher() {
      const w = { handlers: {}, onDidCreate(f) { this.handlers.create = f; }, onDidChange(f) { this.handlers.change = f; }, onDidDelete(f) { this.handlers.delete = f; }, dispose() {} };
      watchers.push(w); return w;
    },
    async openTextDocument(uri) { let content = fs.readFileSync(uri.fsPath, 'utf8'); active = { uri, isDirty: false, getText: () => content, positionAt: n => n, async save() { fs.writeFileSync(uri.fsPath, content); return true; }, setText: v => content = v }; return active; },
    async applyEdit(edit) { active.setText(edit.text); return true; },
  },
};
void extraCommands;
const old = Module._load; Module._load = function (r, p, i) { return r === 'vscode' ? vscode : old.call(this, r, p, i); };
function load(entry, name) {
  const code = esbuild.buildSync({ entryPoints: [path.resolve(entry)], bundle: true, write: false, platform: 'node', format: 'cjs', external: ['vscode'] }).outputFiles[0].text;
  const mod = new Module(path.resolve(`tests/${name}.cjs`), module); mod.filename = path.resolve(`tests/${name}.cjs`); mod.paths = module.paths; mod._compile(code, mod.filename);
  return mod.exports;
}
// One bundle for the tools + host service so they share the tools module state.
fs.writeFileSync(path.resolve('tests/.codeindex-entry.ts'), [
  'export * as tools from "../src/tools/index";',
  'export * as host from "../src/host/codeIndex";',
  'export * as ci from "../src/codeindex/codeIndex";',
  'export * as symbols from "../src/codeindex/symbols";',
  'export * as chunks from "../src/codeindex/chunks";',
  'export * as match from "../src/codeindex/match";',
  'export * as lexical from "../src/codeindex/lexical";',
].join('\n'));
const B = load('tests/.codeindex-entry.ts', 'codeindex-bundle');
fs.unlinkSync(path.resolve('tests/.codeindex-entry.ts'));
const { tools, host, ci, symbols, chunks, match, lexical } = B;
const run = (name, args) => tools.executeTool(name, JSON.stringify(args), async () => '', 'http://localhost:4000');

const names = (syms) => syms.map((s) => `${s.kind}:${s.container ? s.container + '.' : ''}${s.name}@${s.line}-${s.endLine}`);

/* ---------------- symbols ---------------- */

test('TypeScript: classes, methods (multi-line signatures), functions, arrow consts, types; no locals or nested helpers', () => {
  const src = [
    'import { x } from "y";',                       // 1
    '/** The auth service. */',                      // 2
    'export class AuthService {',                    // 3
    '  private cache = new Map();',                  // 4
    '  async login(',                                // 5
    '    user: string,',                             // 6
    '    opts?: { remember?: boolean },',            // 7
    '  ): Promise<void> {',                          // 8
    '    const helper = () => 1;',                   // 9
    '    if (user) { this.refresh(); }',             // 10
    '  }',                                           // 11
    '  refresh() {',                                 // 12
    '    return 1;',                                 // 13
    '  }',                                           // 14
    '}',                                             // 15
    'export const handleLogin = async (req) => {',   // 16
    '  const inner = function () {};',               // 17
    '  return inner;',                               // 18
    '};',                                            // 19
    'export interface User { id: string }',          // 20
    'export type Id = string;',                      // 21
    'function plain(a, b) {',                        // 22
    '  return a + b;',                               // 23
    '}',                                             // 24
  ].join('\n');
  const got = names(symbols.extractSymbols('src/auth.ts', src));
  for (const want of ['class:AuthService@3-15', 'method:AuthService.login@5-11', 'method:AuthService.refresh@12-14', 'function:handleLogin@16-19', 'function:plain@22-24']) assert.ok(got.includes(want), `${want} in ${got.join(', ')}`);
  assert.ok(got.some((g) => g.startsWith('interface:User@20')), got.join(', '));
  assert.ok(got.some((g) => g.startsWith('type:Id@21')), got.join(', '));
  assert.ok(!got.some((g) => /helper|inner/.test(g)), `no nested helpers: ${got.join(', ')}`);
  const login = symbols.extractSymbols('src/auth.ts', src).find((s) => s.name === 'login');
  assert.match(login.signature, /async login\(user: string, opts\?: \{ remember\?: boolean \}\): Promise<void>/);
});

test('Express routes, Python classes/decorated routes, Go methods, Rust impls, Markdown sections', () => {
  const js = "const router = express.Router();\nrouter.post('/login', async (req, res) => {\n  res.json({});\n});\napp.get(\"/users/:id\", handler);\n";
  assert.deepEqual(names(symbols.extractSymbols('routes.js', js)).filter((n) => n.startsWith('route')), ['route:POST /login@2-4', 'route:GET /users/:id@5-5']);

  const py = 'class Repo:\n    """Docs."""\n    def get(self, id):\n        def inner():\n            pass\n        return id\n\n@app.get("/items")\ndef items():\n    return []\n';
  const p = names(symbols.extractSymbols('app.py', py));
  assert.ok(p.includes('class:Repo@1-6'), p.join(', '));
  assert.ok(p.includes('method:Repo.get@3-6'), p.join(', '));
  assert.ok(p.some((x) => x.startsWith('route:GET /items@8')), p.join(', '));
  assert.ok(!p.some((x) => x.includes('inner')), p.join(', '));

  const go = 'package main\n\ntype Server struct {\n  port int\n}\n\nfunc (s *Server) Start() error {\n  return nil\n}\n\nfunc main() {\n}\n';
  const g = names(symbols.extractSymbols('main.go', go));
  assert.ok(g.some((x) => /struct:Server@3-5/.test(x)), g.join(', '));
  assert.ok(g.includes('method:Server.Start@7-9'), g.join(', '));
  assert.ok(g.includes('function:main@11-12'), g.join(', '));

  const rs = 'pub struct Cache;\nimpl Cache {\n    pub fn get(&self) -> u8 {\n        0\n    }\n}\n';
  const r = names(symbols.extractSymbols('lib.rs', rs));
  assert.ok(r.some((x) => x.startsWith('method:') && x.includes('get@3-5')), r.join(', '));

  const md = '# Title\nintro\n## Setup\nsteps\n```\n# not a heading\n```\n## Usage\nmore\n';
  const m = names(symbols.extractSymbols('README.md', md));
  assert.deepEqual(m, ['section:Title@1-9', 'section:Setup@3-7', 'section:Usage@8-9']);
});

/* ---------------- chunks ---------------- */

test('chunks follow symbol boundaries, keep doc comments, split big classes per member and window the gaps', () => {
  const lines = ['// header', '', '/** Doc for a. */', 'function a() {', '  return 1;', '}', '', 'function b() {', '  return 2;', '}'];
  const c = chunks.chunkFile(lines, symbols.extractSymbols('x.js', lines.join('\n')));
  const a = c.find((x) => x.symbol && x.symbol.name === 'a');
  assert.equal(a.start, 3, 'doc comment belongs to the function');
  assert.equal(a.end, 6);
  assert.ok(c.find((x) => x.symbol && x.symbol.name === 'b'));
  // Every line is covered by some chunk.
  for (let l = 1; l <= lines.length; l++) if (lines[l - 1].trim()) assert.ok(c.some((x) => x.start <= l && l <= x.end), `line ${l} covered`);

  const big = ['class Big {'];
  for (let m = 0; m < 6; m++) { big.push(`  m${m}() {`); for (let k = 0; k < 30; k++) big.push(`    call${m}_${k}();`); big.push('  }'); }
  big.push('}');
  const bc = chunks.chunkFile(big, symbols.extractSymbols('big.ts', big.join('\n')));
  assert.ok(bc.filter((x) => x.symbol && x.symbol.kind === 'method').length >= 6, 'per-member chunks for a big class');
  assert.ok(bc.every((x) => x.end - x.start < 130));
});

/* ---------------- matching ---------------- */

test('wsPattern matches pasted snippets despite indentation/spacing; fuzzyBlock finds drifted blocks', () => {
  const text = 'function f() {\n    if (a &&  b) {\n        return  call(a, b);\n    }\n}\n';
  const starts = match.lineStarts(text);
  const re = match.wsPattern('if (a && b) {\nreturn call(a,b);', true);
  assert.deepEqual(match.findSpans(text, starts, re), [{ start: 2, end: 3 }]);
  assert.equal(match.findSpans(text, starts, match.wsPattern('ifa', true)).length, 0, 'identifiers stay separated');

  const lines = ['x', 'const seen = cache.get(key);', 'if (seen && seen.n < 1) {', '  seen.n++;', '}', 'y'];
  const fz = match.fuzzyBlock(lines, 'const seen = cache.get(key);\nif (seen && seen.n < 3) {\n  seen.n += 1;');
  assert.equal(fz[0].start, 2);
  assert.equal(fz[0].end, 4);
  assert.ok(fz[0].score > 0.75 && fz[0].score < 1, String(fz[0].score));
  assert.deepEqual(match.fuzzyBlock(lines, 'totally unrelated\nnothing here'), []);
});

test('BM25 lexical index: identifier splitting, prefix terms, removal and compaction', () => {
  const ix = new lexical.LexicalIndex();
  ix.add(1, lexical.codeTerms('function retryWithBackoff(rateLimit) { sleep(cooldownMs) }'));
  ix.add(2, lexical.codeTerms('function renderButton(props) { return props.label }'));
  ix.add(3, lexical.codeTerms('const rate_limit_window = 60'));
  assert.deepEqual(lexical.codeTerms('rateLimit HTTPServer x2y'), ['ratelimit', 'rate', 'limit', 'httpserver', 'http', 'server', 'x2y']);
  const r = ix.search('rate limit retry');
  assert.equal(r[0].id, 1);
  assert.ok(r.some((x) => x.id === 3));
  assert.ok(!r.some((x) => x.id === 2));
  assert.equal(ix.search('cooldown')[0].id, 1, 'prefix of cooldownMs parts');
  ix.remove(1);
  assert.ok(!ix.search('retry').some((x) => x.id === 1));
  ix.compact();
  assert.equal(ix.search('rate')[0].id, 3);
});

/* ---------------- CodeIndex ---------------- */

function makeRepo() {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'kairo-ci-'));
  const w = (rel, text) => { fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), text); };
  w('src/auth/service.ts', 'export class AuthService {\n  async refreshToken(user: string) {\n    const jwt = sign(user);\n    return jwt;\n  }\n  logout() {\n    return clearSession();\n  }\n}\n');
  w('src/router/failover.js', "export function retryAfterRateLimit(provider) {\n  // wait for the cooldown, then retry\n  return sleep(provider.cooldownMs);\n}\nrouter.get('/health', (req, res) => {\n  res.send('ok');\n});\n");
  w('src/util.py', 'def parse_config(path):\n    """Read the config."""\n    return load(path)\n');
  w('tests/auth.test.js', 'test("refreshToken works", () => { refreshToken("x"); });\n');
  w('ignored/skip.js', 'export function ignoredThing() {}\n');
  w('.gitignore', 'ignored/\n');
  w('node_modules/pkg/index.js', 'function refreshToken() {}\n');
  w('package-lock.json', '{"refreshToken": true}\n');
  w('logo.png', 'binary');
  return root;
}

test('CodeIndex builds from disk honoring .gitignore/skip dirs/lockfiles and answers the query kinds', async () => {
  makeRepo();
  const idx = new ci.CodeIndex(root);
  await idx.build();
  assert.ok(idx.has('src/auth/service.ts'));
  assert.ok(!idx.has('ignored/skip.js'), '.gitignore respected');
  assert.ok(!idx.has('node_modules/pkg/index.js'));
  assert.ok(!idx.has('logo.png'));

  // Exact (case-insensitive) with enclosing symbols; source before tests.
  const g = await idx.grep({ query: 'REFRESHTOKEN' });
  assert.equal(g.mode, 'exact');
  assert.deepEqual(g.hits.map((h) => `${h.rel}:${h.line}`), ['src/auth/service.ts:2', 'tests/auth.test.js:1'], 'lockfile not searched');
  assert.equal(idx.enclosing('src/auth/service.ts', 3).name, 'refreshToken');

  // Multi-line, re-indented paste.
  const ws = await idx.grep({ query: 'const jwt = sign(user);\nreturn jwt;' });
  assert.equal(ws.mode, 'whitespace');
  assert.deepEqual([ws.hits[0].line, ws.hits[0].endLine], [3, 4]);

  // Drifted paste → closest block.
  const fz = await idx.grep({ query: 'const jwt = signToken(user);\n    return jwt;\n  }' });
  assert.equal(fz.mode, 'fuzzy');
  assert.equal(fz.hits[0].rel, 'src/auth/service.ts');

  // All words, any order.
  const words = await idx.grep({ query: 'cooldown wait retry' });
  assert.equal(words.mode, 'words');
  assert.equal(words.hits[0].line, 2);

  // Regex, dir and glob filters.
  assert.equal((await idx.grep({ query: 'return \\w+\\(', regex: true, glob: '*.ts' })).total, 1);
  assert.equal((await idx.grep({ query: 'return', dir: 'src/router' })).total, 1);
  await assert.rejects(idx.grep({ query: '(', regex: true }), /Invalid regex/);

  // Symbols: exact, Class.method, camel initials, routes, kind filter.
  assert.equal(idx.findSymbols('refreshToken')[0].symbol.container, 'AuthService');
  assert.equal(idx.findSymbols('AuthService.logout')[0].symbol.name, 'logout');
  assert.equal(idx.findSymbols('raRL')[0].symbol.name, 'retryAfterRateLimit');
  assert.equal(idx.findSymbols('GET /api/health')[0].symbol.name, 'GET /health', 'mount prefix tolerated');
  assert.equal(idx.findSymbols('parse_config', { kind: 'function' })[0].rel, 'src/util.py');
  assert.equal(idx.findFiles('failover')[0].rel, 'src/router/failover.js');

  // Concept search over chunks.
  const c = await idx.searchChunks('retry after rate limit cooldown');
  assert.equal(c[0].rel, 'src/router/failover.js');
  assert.equal(c[0].symbol.name, 'retryAfterRateLimit');
  assert.ok(c[0].preview.length >= 1);
});

test('CodeIndex updates incrementally: change, create, delete, and .gitignore edits', async () => {
  makeRepo();
  const idx = new ci.CodeIndex(root);
  await idx.build();
  fs.writeFileSync(path.join(root, 'src/util.py'), 'def parse_settings(path):\n    return 1\n');
  await idx.refresh('src/util.py');
  assert.equal(idx.findSymbols('parse_config').filter((h) => h.score >= 90).length, 0);
  assert.equal(idx.findSymbols('parse_settings')[0].symbol.line, 1);

  fs.writeFileSync(path.join(root, 'src/new.ts'), 'export function brandNew() {}\n');
  await idx.refresh('src/new.ts');
  assert.equal(idx.findSymbols('brandNew')[0].rel, 'src/new.ts');

  fs.unlinkSync(path.join(root, 'src/new.ts'));
  await idx.refresh('src/new.ts');
  assert.ok(!idx.has('src/new.ts'));
  assert.equal((await idx.grep({ query: 'brandNew' })).total, 0);

  fs.rmSync(path.join(root, 'src/router'), { recursive: true });
  await idx.refresh('src/router');
  assert.ok(!idx.has('src/router/failover.js'), 'deleted folder drops its files');
  assert.equal((await idx.searchChunks('cooldown')).length, 0);
});

test('memory budget: files over it stay indexed and searchable from disk', async () => {
  makeRepo();
  const idx = new ci.CodeIndex(root, { maxBytes: 200, maxFileBytes: 1024 * 1024, maxFiles: 1000 });
  await idx.build();
  assert.ok(idx.stats().cold > 0);
  const g = await idx.grep({ query: 'clearSession' });
  assert.equal(g.total, 1);
  assert.equal(idx.findSymbols('logout')[0].rel, 'src/auth/service.ts');
});

/* ---------------- tools (host service) ---------------- */

test('tools: search_files from the index (with miss suggestions), find_symbol with code, search_code', async () => {
  makeRepo();
  const svc = new host.CodeIndexService(root);
  await svc.rebuild();

  const a = await run('search_files', { query: 'clearSession' });
  assert.equal(a.ok, true);
  assert.match(a.output, /1 match in 1 file:\nsrc\/auth\/service\.ts\n {2}7: return clearSession\(\);\s+⟨in method AuthService\.logout 6-8⟩/);

  const pasted = await run('search_files', { query: 'const jwt = sign(user);\n      return jwt;' });
  assert.match(pasted.output, /ignoring whitespace/);
  assert.match(pasted.output, /3-4: const jwt/);

  const miss = await run('search_files', { query: 'refreshTokn(user)' });
  assert.match(miss.output, /No matches/);
  assert.match(miss.output, /Similar definitions:\n {2}method AuthService\.refreshToken — src\/auth\/service\.ts:2-5/);

  const f = await run('find_symbol', { name: 'refreshToken' });
  assert.match(f.output, /1\. method AuthService\.refreshToken — src\/auth\/service\.ts:2-5/);
  assert.match(f.output, /Code of #1[^\n]*\n2\tasync refreshToken|Code of #1[^\n]*\n2\t {2}async refreshToken/);
  const noCode = await run('find_symbol', { name: 'refreshToken', include_code: false });
  assert.doesNotMatch(noCode.output, /Code of #1/);
  const alias = await run('go_to_definition', { symbol: 'AuthService' });
  assert.match(alias.output, /class AuthService — src\/auth\/service\.ts:1-9/);
  const file = await run('find_symbol', { name: 'failover.js' });
  assert.match(file.output, /Files named like "failover\.js":\n {2}src\/router\/failover\.js/);

  const s = await run('search_code', { query: 'retry after rate limit cooldown' });
  assert.match(s.output, /1\. src\/router\/failover\.js:1-4 — function retryAfterRateLimit/);
  const legacy = await run('codebase_search', { query: 'jwt token refresh' });
  assert.match(legacy.output, /src\/auth\/service\.ts/);

  // Kairo's own writes are indexed before the next search.
  const w = await run('write_file', { path: 'src/fresh.ts', content: 'export function justWritten() { return 42; }\n' });
  assert.equal(w.ok, true, w.output);
  const fresh = await run('find_symbol', { name: 'justWritten' });
  assert.match(fresh.output, /src\/fresh\.ts:1/);

  // File watcher events (external edits) are applied before searching.
  fs.writeFileSync(path.join(root, 'src/external.ts'), 'export const fromOutside = 1;\n');
  watchers.at(-1).handlers.create({ fsPath: path.join(root, 'src/external.ts') });
  const ext = await run('search_files', { query: 'fromOutside' });
  assert.match(ext.output, /src\/external\.ts/);
  svc.dispose();
});

test('edit_file: a drifted target returns the closest block; a target from another file says where it is', async () => {
  makeRepo();
  const svc = new host.CodeIndexService(root);
  await svc.rebuild();
  const drift = await run('edit_file', { path: 'src/auth/service.ts', target: 'const jwt = signJwt(user);\nreturn jwt;', replacement: 'x' });
  assert.equal(drift.ok, false);
  assert.match(drift.output, /closest block is lines 3-4/);
  assert.match(drift.output, /3\t {4}const jwt = sign\(user\);/);

  const other = await run('edit_file', { path: 'src/util.py', target: 'return sleep(provider.cooldownMs);', replacement: 'x' });
  assert.equal(other.ok, false);
  assert.match(other.output, /That text is in another file: src\/router\/failover\.js:3/);
  svc.dispose();
});

test('read_file outlines long files from real symbol ranges', async () => {
  makeRepo();
  const lines = [];
  for (let i = 0; i < 300; i++) lines.push(`// filler ${i}`);
  lines.push('export class Late {', '  method() {', '    return 1;', '  }', '}');
  for (let i = 0; i < 150; i++) lines.push(`// more ${i}`);
  fs.writeFileSync(path.join(root, 'long.ts'), lines.join('\n'));
  const r = await run('read_file', { path: 'long.ts' });
  assert.match(r.output, /L301-305: class Late/);
  assert.match(r.output, /L302-304: method Late\.method/);
});

test('glob patterns', () => {
  assert.ok(ci.globToRegex('*.{ts,tsx}').test('a.tsx'));
  assert.ok(ci.globToRegex('src/**/*.ts').test('src/a/b/c.ts'));
  assert.ok(ci.globToRegex('src/**/*.ts').test('src/c.ts'));
  assert.ok(!ci.globToRegex('*.ts').test('a.js'));
});

/* ---------------- context: lines around hits, whole function/class/file ---------------- */

const ctxMod = load('src/codeindex/context.ts', 'codeindex-context-bundle');

test('context options: parsing, enclosing symbol choice, merging', () => {
  assert.equal(ctxMod.parseContextArgs({}), null);
  assert.deepEqual(ctxMod.parseContextArgs({ context: 5 }), { before: 5, after: 5 });
  assert.deepEqual(ctxMod.parseContextArgs({ before: '500', after: 600 }), { before: 500, after: 600 });
  assert.deepEqual(ctxMod.parseContextArgs({ expand: true }), { before: 0, after: 0, expand: 'function' });
  assert.equal(ctxMod.parseExpand('component'), 'function');
  assert.equal(ctxMod.parseExpand('whole_class'), 'class');
  assert.equal(ctxMod.parseExpand('whole file'), 'file');
  const syms = symbols.extractSymbols('a.ts', 'export class A {\n  m() {\n    go();\n  }\n}\n');
  assert.equal(ctxMod.enclosingFor(syms, 3, 3, 'function').name, 'm');
  assert.equal(ctxMod.enclosingFor(syms, 3, 3, 'class').name, 'A');
  assert.deepEqual(ctxMod.mergeRanges([{ start: 10, end: 20, hits: [15] }, { start: 18, end: 30, hits: [25] }, { start: 40, end: 41, hits: [40] }]).map((r) => [r.start, r.end, r.hits]), [[10, 30, [15, 25]], [40, 41, [40]]]);
});

function bigComponent() {
  // A component in the middle of a long file.
  const L = [];
  for (let i = 1; i <= 100; i++) L.push(`// top ${i}`);
  L.push('/** Login form. */');                         // 101
  L.push('export function LoginForm({ onSubmit }) {');  // 102
  L.push('  const [user, setUser] = useState("");');    // 103
  L.push('  const submit = () => onSubmit(user);');     // 104
  L.push('  return <form onSubmit={submit}>{user}</form>;'); // 105
  L.push('}');                                          // 106
  for (let i = 1; i <= 200; i++) L.push(`// bottom ${i}`);
  L.push('export class Store {', '  save() {', '    persist(this);', '  }', '}'); // 307-311
  fs.writeFileSync(path.join(root, 'src/Login.tsx'), L.join('\n'));
}

test('search_files: before/after lines around each hit (merged), whole function, whole file, single file', async () => {
  makeRepo(); bigComponent();
  const svc = new host.CodeIndexService(root);
  await svc.rebuild();
  try {
  const around = await run('search_files', { query: 'useState', dir: 'src/Login.tsx', before: 2, after: 3 });
  assert.match(around.output, /── src\/Login\.tsx:101-106 — match at line 103\n101\t\/\*\* Login form\. \*\/\n102\texport function LoginForm/);
  assert.match(around.output, /106\t\}$/);

  const merged = await run('search_files', { query: 'user', dir: 'src/Login.tsx', context: 1 });
  assert.match(merged.output, /── src\/Login\.tsx:102-106 — matches at lines 103, 104, 105/, 'overlapping hits share one block');

  const fn = await run('search_files', { query: 'onSubmit(user)', expand: 'function' });
  assert.match(fn.output, /── src\/Login\.tsx:101-106 \(function LoginForm 102-106\) — match at line 104/);
  assert.match(fn.output, /105\t {2}return <form/);

  const cls = await run('search_files', { query: 'persist(this)', expand: 'class' });
  assert.match(cls.output, /\(class Store 307-311\)/);

  const whole = await run('search_files', { query: 'clearSession', expand: 'file' });
  assert.match(whole.output, /── src\/auth\/service\.ts:1-10 \(whole file\)/);

  const plain = await run('search_files', { query: 'useState' });
  assert.match(plain.output, /103: const \[user, setUser\]/, 'no context options = plain hit lines');
  } finally { svc.dispose(); }
});

test('read_file: symbol, Class.method, N lines around a line, whole function/class at a line, whole file, big intervals', async () => {
  makeRepo(); bigComponent();
  const sym = await run('read_file', { path: 'src/Login.tsx', symbol: 'LoginForm' });
  assert.match(sym.output, /lines 101-106 of 311\)\nShowing: function LoginForm \(lines 102-106\)/);
  assert.match(sym.output, /101\t\/\*\* Login form\. \*\/\n102\texport function LoginForm/);

  const meth = await run('read_file', { path: 'src/auth/service.ts', symbol: 'AuthService.logout' });
  assert.match(meth.output, /lines 6-8 of 10/);

  const missing = await run('read_file', { path: 'src/auth/service.ts', symbol: 'nope' });
  assert.equal(missing.ok, false);
  assert.match(missing.output, /Definitions in this file:\n {2}L1-9: class AuthService/);

  const around = await run('read_file', { path: 'src/Login.tsx', line: 104, before: 3, after: 2 });
  assert.match(around.output, /lines 101-106 of 311\)\nShowing: 3 lines before and 2 after line 104/);

  const fn = await run('read_file', { path: 'src/Login.tsx', start_line: 104, expand: 'function' });
  assert.match(fn.output, /lines 101-106 of 311\)\nShowing: function LoginForm \(lines 102-106\), the function around line 104/);
  const cls = await run('read_file', { path: 'src/Login.tsx', start_line: 309, expand: 'class' });
  assert.match(cls.output, /lines 307-311 of 311/);
  const none = await run('read_file', { path: 'src/Login.tsx', start_line: 200, expand: 'function' });
  assert.match(none.output, /no enclosing function at line 200 — showing ±20 lines/);

  const whole = await run('read_file', { path: 'src/Login.tsx', expand: 'file' });
  assert.match(whole.output, /lines 1-311 of 311\)\nShowing: whole file/);
  assert.doesNotMatch(whole.output, /Outline of lines after/);

  // "500 lines before, 600 after" in a 3000-line file: works, cut at the budget with a continuation.
  const L = []; for (let i = 1; i <= 3000; i++) L.push(`const value${i} = ${'x'.repeat(60)};`);
  fs.writeFileSync(path.join(root, 'huge.js'), L.join('\n'));
  const big = await run('read_file', { path: 'huge.js', line: 1500, before: 500, after: 600 });
  assert.match(big.output, /lines 1000-2100 of 3000\)\nShowing: 500 lines before and 600 after line 1500/);
  assert.match(big.output, /\nOutput limit reached at line \d+|\[Output limit reached at line (\d+)/);
  const cut = Number(/Output limit reached at line (\d+)/.exec(big.output)[1]);
  assert.ok(cut > 1500 && cut < 2100, String(cut));
  assert.match(big.output, new RegExp(`"start_line":${cut + 1},"end_line":2100`));
  const small = await run('read_file', { path: 'huge.js', line: 1500, before: 10, after: 10 });
  assert.match(small.output, /lines 1490-1510 of 3000/);
  assert.doesNotMatch(small.output, /Output limit/);
});

/* ---------------- ripgrep (VS Code's Find-in-Files engine) ---------------- */

const RG_CANDIDATES = [process.env.KAIRO_TEST_RG, '/tmp/rgtest/node_modules/@vscode/ripgrep-linux-x64/bin/rg', ...(process.env.PATH || '').split(path.delimiter).map((d) => path.join(d, process.platform === 'win32' ? 'rg.exe' : 'rg'))].filter(Boolean);
const RG = RG_CANDIDATES.find((p) => { try { return fs.statSync(p).isFile(); } catch { return false; } });

test('search_files uses ripgrep while the index is not ready: .gitignore, skip dirs, lockfiles, globs, context', { skip: !RG && 'ripgrep binary not available' }, async () => {
  makeRepo(); bigComponent();
  tools.setRipgrepPath(RG);
  try {
    const a = await run('search_files', { query: 'REFRESHTOKEN' });
    assert.match(a.output, /^2 matches in 2 files:/);
    assert.match(a.output, /src\/auth\/service\.ts\n {2}2: async refreshToken\(user: string\) \{\s+⟨in method AuthService\.refreshToken 2-5⟩/);
    assert.doesNotMatch(a.output, /node_modules|package-lock|ignored\//);
    const g = await run('search_files', { query: 'return', glob: '*.py' });
    assert.match(g.output, /^1 match in 1 file:\nsrc\/util\.py/);
    const r = await run('search_files', { query: 'function (retry|Login)\\w*', regex: true });
    assert.match(r.output, /2 matches in 2 files/);
    const c = await run('search_files', { query: 'onSubmit(user)', expand: 'function' });
    assert.match(c.output, /\(function LoginForm 102-106\)/);
    // A JavaScript-only regex feature (lookahead) is not supported by ripgrep → the walk answers.
    const la = await run('search_files', { query: 'refresh(?=Token)', regex: true });
    assert.match(la.output, /2 matches in 2 files/);
    const none = await run('search_files', { query: 'definitely absent text' });
    assert.match(none.output, /No matches/);
  } finally { tools.setRipgrepPath(undefined); }
});

test('without ripgrep or the index, the walk still finds pasted multi-line snippets', async () => {
  makeRepo();
  tools.setRipgrepPath(null);
  try {
    const r = await run('search_files', { query: 'const jwt = sign(user);\n        return jwt;', after: 1 });
    assert.match(r.output, /ignoring whitespace/);
    assert.match(r.output, /── src\/auth\/service\.ts:3-5/);
  } finally { tools.setRipgrepPath(undefined); }
});
