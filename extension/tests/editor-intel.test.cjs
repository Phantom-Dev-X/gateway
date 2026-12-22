// 0.16.28: the editor's errors after each edit, get_problems, find_references, symbol_info,
// package_exports, and looking inside node_modules on purpose.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const esbuild = require('esbuild');

let root;
const diag = new Map(); // abs -> vscode-like Diagnostic[]
const diagListeners = new Set();
let commandResults = {};
const openDocs = [];
class Position { constructor(line, character) { this.line = line; this.character = character; } }
class Range { constructor(a, b, c, d) { if (typeof a === 'number') { this.start = new Position(a, b); this.end = new Position(c, d); } else { this.start = a; this.end = b; } } }
const mkDoc = (abs) => {
  const text = fs.readFileSync(abs, 'utf8'); const lines = text.split(/\r?\n/);
  return { uri: { fsPath: abs, scheme: 'file', toString: () => `file://${abs}` }, getText: () => text, lineCount: lines.length, lineAt: (i) => ({ text: lines[i] }) };
};
const vscode = {
  Position, Range,
  DiagnosticSeverity: { Error: 0, Warning: 1, Information: 2, Hint: 3 },
  Uri: { file: (p) => ({ fsPath: p, scheme: 'file', toString: () => `file://${p}` }) },
  WorkspaceEdit: class { replace(uri, range, text) { this.uri = uri; this.text = text; } },
  workspace: {
    isTrusted: true,
    get workspaceFolders() { return [{ uri: { fsPath: root } }]; },
    get textDocuments() { return openDocs; },
    getConfiguration: () => ({ get: (_k, d) => d }),
    async openTextDocument(uri) {
      const doc = mkDoc(uri.fsPath);
      if (!openDocs.some((d) => d.uri.fsPath === uri.fsPath)) openDocs.push(doc);
      // The language server reports shortly after a file is opened.
      setTimeout(() => { for (const l of diagListeners) l({ uris: [vscode.Uri.file(uri.fsPath)] }); }, 30);
      return doc;
    },
  },
  languages: {
    getDiagnostics(uri) {
      if (uri) return diag.get(uri.fsPath) || [];
      return [...diag.entries()].map(([p, list]) => [vscode.Uri.file(p), list]);
    },
    onDidChangeDiagnostics(l) { diagListeners.add(l); return { dispose: () => diagListeners.delete(l) }; },
  },
  commands: { async executeCommand(cmd, ...args) { const r = commandResults[cmd]; return typeof r === 'function' ? r(...args) : r; } },
};
const old = Module._load; Module._load = function (r, p, i) { return r === 'vscode' ? vscode : old.call(this, r, p, i); };
function load(entry, name) {
  const code = esbuild.buildSync({ entryPoints: [path.resolve(entry)], bundle: true, write: false, platform: 'node', format: 'cjs', external: ['vscode'] }).outputFiles[0].text;
  const mod = new Module(path.resolve(`tests/${name}.cjs`), module); mod.filename = path.resolve(`tests/${name}.cjs`); mod.paths = module.paths; mod._compile(code, mod.filename);
  return mod.exports;
}
const problems = load('src/tools/problems.ts', 'intel-problems-bundle');
const pkgx = load('src/tools/packageExports.ts', 'intel-pkgx-bundle');
const editorTools = load('src/tools/editorTools.ts', 'intel-editor-tools-bundle');
const tools = load('src/tools/index.ts', 'intel-editor-index-bundle');
const defs = load('src/tools/definitions.ts', 'intel-editor-defs-bundle');
const perms = load('src/agent/permissions.ts', 'intel-editor-perms-bundle');
const prompts = load('src/agent/prompts.ts', 'intel-editor-prompts-bundle');
const { AgentLoop, STAGE_TOOLS } = load('src/agent/loop.ts', 'intel-editor-loop-bundle');
const run = (name, args) => tools.executeTool(name, JSON.stringify(args), async () => '', 'http://localhost:4000');

function fresh() {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'kairo-intel-'));
  diag.clear(); openDocs.length = 0; commandResults = {};
  return root;
}
const write = (rel, text) => { const abs = path.join(root, rel); fs.mkdirSync(path.dirname(abs), { recursive: true }); fs.writeFileSync(abs, text); return abs; };
const err = (line, message, code = 2304) => ({ range: new Range(line - 1, 4, line - 1, 10), severity: 0, message, code, source: 'ts' });
const P = (line, message, severity = 'error', code) => ({ line, col: 1, severity, message, ...(code ? { code } : {}) });

/* ------------------------------ pure diagnostics logic ------------------------------ */

test('newProblems matches by message, not line, and counts duplicates', () => {
  const before = [P(10, "Cannot find name 'a'."), P(12, "Cannot find name 'a'.")];
  const after = [P(11, "Cannot find name 'a'."), P(13, "Cannot find name 'a'."), P(14, "Cannot find name 'a'."), P(20, 'Type mismatch')];
  const added = problems.newProblems(before, after);
  assert.equal(added.length, 2);
  assert.deepEqual(added.map((p) => p.line), [14, 20]);
  assert.equal(problems.newProblems(after, before).length, 0);
});

test('formatEditProblems: new errors first and marked, old ones not; clean file; unknown before', () => {
  const before = [P(5, 'old problem')];
  const after = [P(5, 'old problem'), P(40, "Cannot find name 'selectedBank'.", 'error', '2304')];
  const note = problems.formatEditProblems('src/a.tsx', before, after, true);
  assert.match(note, /2 errors, 1 NEW/);
  assert.match(note, /line 40:1 error 2304: Cannot find name 'selectedBank'\.  \[new\]/);
  assert.ok(note.indexOf('line 40') < note.indexOf('line 5:'), 'new errors listed first');
  assert.match(note, /undo it/);
  const clean = problems.formatEditProblems('src/a.tsx', before, [], true);
  assert.match(clean, /no errors in src\/a\.tsx \(it had 1 before this edit\)/);
  // A language VS Code does not check itself, with no report: claim nothing.
  assert.equal(problems.formatEditProblems('main.py', [], [], false), '');
  assert.match(problems.formatEditProblems('main.py', [], [], true), /no errors/);
  const unknown = problems.formatEditProblems('src/a.tsx', null, after, true);
  assert.match(unknown, /not checked before this edit/);
  assert.doesNotMatch(unknown, /\[new\]/);
  // TS codes from the ts source get the TS prefix; the code line is shown.
  const withText = problems.formatEditProblems('src/a.ts', [], [{ ...P(2, 'bad'), code: '2551', source: 'ts' }], true, '/x/a.ts', () => '  setSelectedBank(x)  ');
  assert.match(withText, /error TS2551: bad  \[new\]\n      setSelectedBank\(x\)/);
});

test('formatEditProblems lists new errors caused in other files', () => {
  const note = problems.formatEditProblems('src/api.ts', [], [], true, '', undefined, [{ rel: 'src/page.tsx', abs: '', added: [P(9, "Module has no exported member 'verify'.")] }]);
  assert.match(note, /no errors in src\/api\.ts/);
  assert.match(note, /Also new errors in other files[\s\S]*src\/page\.tsx:\n  line 9:1 error: Module has no exported member 'verify'\./);
});

test('formatProblemList: errors first, warnings only on request, capped', () => {
  const files = [
    { rel: 'b.ts', abs: '', problems: [P(3, 'w1', 'warning'), P(1, 'e1')] },
    { rel: 'a.ts', abs: '', problems: [P(2, 'w2', 'warning')] },
  ];
  const errorsOnly = problems.formatProblemList(files, { warnings: false });
  assert.equal(errorsOnly.errors, 1); assert.equal(errorsOnly.warnings, 2);
  assert.doesNotMatch(errorsOnly.text, /w1|a\.ts/);
  const all = problems.formatProblemList(files, { warnings: true });
  assert.ok(all.text.indexOf('b.ts') < all.text.indexOf('a.ts'));
  assert.ok(all.text.indexOf('e1') < all.text.indexOf('w1'));
  const many = { rel: 'big.ts', abs: '', problems: Array.from({ length: 100 }, (_, i) => P(i + 1, `e${i}`)) };
  assert.match(problems.formatProblemList([many], { warnings: false, max: 10 }).text, /… 90 more not shown/);
});

function fakeApi() {
  const state = new Map(); const listeners = new Set(); const opened = new Set();
  let t = 0;
  const api = {
    get: (abs) => state.get(abs) || [],
    all: () => [...state.entries()].map(([abs, problems]) => ({ abs, problems })),
    onChange: (l) => { listeners.add(l); return { dispose: () => listeners.delete(l) }; },
    open: async (abs) => { if (abs.includes('missing')) throw new Error('no file'); opened.add(abs); },
    isOpen: (abs) => opened.has(abs),
    set(abs, list) { state.set(abs, list); for (const l of listeners) l([abs]); },
    opened, listeners,
    clock: { now: () => t, advance: (ms) => { t += ms; } },
  };
  return api;
}
const timing = { quietMs: 100, noReportMs: 300, maxMs: 1000, pollMs: 10, firstReportMs: 150 };

test('EditProblemTracker: waits for the report after an edit and adds the note to the result', async () => {
  const api = fakeApi(); api.opened.add('/w/a.ts');
  api.set('/w/a.ts', [P(1, 'old')]);
  api.set('/w/other.ts', []);
  const tr = new problems.EditProblemTracker(api, (a) => a.replace('/w/', ''), timing, api.clock.now);
  await tr.beforeEdit('/w/a.ts');
  const msg = { content: 'Edited a.ts' };
  tr.afterEdit('/w/a.ts', msg);
  assert.ok(tr.hasPending);
  let steps = 0;
  const sleep = async (ms) => {
    api.clock.advance(ms); steps++;
    if (steps === 3) { api.set('/w/a.ts', [P(1, 'old'), P(7, 'broken now')]); api.set('/w/other.ts', [P(2, "has no exported member 'x'")]); }
  };
  assert.equal(await tr.report(undefined, sleep), 1);
  assert.match(msg.content, /^Edited a\.ts\n\[Editor problems in a\.ts after this edit: 2 errors, 1 NEW/);
  assert.match(msg.content, /line 7:1 error: broken now  \[new\]/);
  assert.match(msg.content, /Also new errors in other files[\s\S]*other\.ts/);
  // It waited for the quiet period after the report, not just for the first event.
  assert.ok(api.clock.now() >= 30 + timing.quietMs, `waited ${api.clock.now()}`);
  assert.equal(tr.hasPending, false);
  tr.dispose();
  assert.equal(api.listeners.size, 0);
});

test('EditProblemTracker: no report means "no errors" only for built-in languages; skipped and unchecked files', async () => {
  const api = fakeApi();
  const tr = new problems.EditProblemTracker(api, (a) => a, timing, api.clock.now);
  const sleep = async (ms) => api.clock.advance(ms);
  // A file being created (does not exist yet) had no problems.
  await tr.beforeEdit('/w/missing.ts', sleep);
  const m1 = { content: 'Wrote' }; tr.afterEdit('/w/missing.ts', m1);
  await tr.report(undefined, sleep);
  assert.match(m1.content, /no errors reported yet \(the language server may still be checking[^\]]*in \/w\/missing\.ts/);
  assert.ok(api.clock.now() >= timing.noReportMs);
  // Markdown is not checked: nothing tracked, nothing added.
  await tr.beforeEdit('/w/README.md', sleep);
  const m2 = { content: 'Wrote' }; tr.afterEdit('/w/README.md', m2);
  assert.equal(tr.hasPending, false);
  assert.equal(m2.content, 'Wrote');
  // Python without a report: no claim either way.
  await tr.beforeEdit('/w/missing.py', sleep);
  const m3 = { content: 'Wrote' }; tr.afterEdit('/w/missing.py', m3);
  await tr.report(undefined, sleep);
  assert.equal(m3.content, 'Wrote');
});

test('EditProblemTracker: an unopened file is opened first so "before" is real; no API means no-op', async () => {
  const api = fakeApi();
  api.set('/w/b.ts', []);
  const tr = new problems.EditProblemTracker(api, (a) => a, timing, api.clock.now);
  let n = 0;
  const sleep = async (ms) => { api.clock.advance(ms); if (++n === 2) api.set('/w/b.ts', [P(3, 'already broken')]); };
  await tr.beforeEdit('/w/b.ts', sleep);
  assert.ok(api.opened.has('/w/b.ts'));
  const msg = { content: 'Edited' }; tr.afterEdit('/w/b.ts', msg);
  await tr.report(undefined, async (ms) => api.clock.advance(ms));
  assert.match(msg.content, /1 error, none new \(they were there before\)/);
  const none = new problems.EditProblemTracker(null, (a) => a);
  await none.beforeEdit('/w/b.ts'); none.afterEdit('/w/b.ts', msg);
  assert.equal(none.hasPending, false);
  assert.equal(await none.report(), 0);
  // A stopped request adds nothing.
  const tr2 = new problems.EditProblemTracker(api, (a) => a, timing, api.clock.now);
  await tr2.beforeEdit('/w/b.ts');
  const m2 = { content: 'Edited' }; tr2.afterEdit('/w/b.ts', m2);
  const ac = new AbortController(); ac.abort();
  assert.equal(await tr2.report(ac.signal, async (ms) => api.clock.advance(ms)), 0);
  assert.equal(m2.content, 'Edited');
});

/* ------------------------------ symbol positions ------------------------------ */

test('symbolPosition: declaration first, explicit line, n-th occurrence, helpful errors', () => {
  const text = 'import { x } from "y";\nfoo(selectedBank);\nconst [selectedBank, setSelectedBank] = useState(null);\nsetSelectedBank(selectedBank);\n';
  assert.deepEqual(editorTools.symbolPosition(text, 'selectedBank'), { line: 3, col: 8 });
  assert.deepEqual(editorTools.symbolPosition(text, 'setSelectedBank', 4), { line: 4, col: 1 });
  assert.deepEqual(editorTools.symbolPosition(text, 'selectedBank', 4), { line: 4, col: 17 }, 'whole word: not inside setSelectedBank');
  assert.match(editorTools.symbolPosition(text, 'selectedBank', 1).error, /not on line 1\. It appears on lines 2, 3, 4/);
  assert.match(editorTools.symbolPosition(text, 'nope').error, /does not appear/);
  assert.match(editorTools.symbolPosition(text, 'x', 99).error, /outside the file/);
  assert.match(editorTools.symbolPosition(text, '').error, /symbol is required/);
  assert.deepEqual(editorTools.symbolPosition('const $a = 1; $a++;', '$a', 1, 2), { line: 1, col: 15 });
});

/* ------------------------------ package_exports ------------------------------ */

function makePackages() {
  fresh();
  write('package.json', '{"name":"app"}');
  // ESM package with an exports map, types condition and export * chains.
  write('node_modules/@phosphor-icons/react/package.json', JSON.stringify({ name: '@phosphor-icons/react', version: '2.1.7', exports: { '.': { import: { types: './dist/index.d.ts', default: './dist/index.mjs' } }, './ssr': { types: './dist/ssr/index.d.ts' } } }));
  write('node_modules/@phosphor-icons/react/dist/index.d.ts', '/* export const Fake */\nexport * from "./csr";\nexport { IconContext } from "./lib/context";\nexport type { IconProps, IconWeight } from "./lib/types";\nexport * from "lodash";\n');
  write('node_modules/@phosphor-icons/react/dist/csr/index.d.ts', 'export { CircleNotch, CircleNotch as CircleNotchIcon } from "./CircleNotch";\nexport * from "./SpinnerGap";\nexport * from "./ArrowsClockwise";\n');
  write('node_modules/@phosphor-icons/react/dist/csr/SpinnerGap.d.ts', 'export declare const SpinnerGap: Icon;\n/** @deprecated */ export declare const SpinnerGapIcon: Icon;\n');
  write('node_modules/@phosphor-icons/react/dist/csr/ArrowsClockwise.d.ts', 'export declare const ArrowsClockwise: Icon;\n');
  write('node_modules/@phosphor-icons/react/dist/ssr/index.d.ts', 'export declare const SSRBase: any;\n');
  // Types only in @types, CommonJS JS.
  write('node_modules/left-pad/package.json', '{"name":"left-pad","version":"1.3.0","main":"index.js"}');
  write('node_modules/left-pad/index.js', 'module.exports = leftPad;');
  write('node_modules/@types/left-pad/package.json', '{"name":"@types/left-pad","types":"index.d.ts"}');
  write('node_modules/@types/left-pad/index.d.ts', 'declare function leftPad(s: string, n: number): string;\nexport = leftPad;\n');
  // No types at all.
  write('node_modules/plain/package.json', '{"name":"plain","version":"0.1.0"}');
  write('node_modules/plain/index.js', 'exports.alpha = 1;\nObject.defineProperty(exports, "beta", { get() {} });\nexports.__esModule = true;\n');
}

test('package_exports: follows exports/types and export * chains; filters; subpaths; @types; JS-only; errors', async () => {
  makePackages();
  const all = await pkgx.packageExports('@phosphor-icons/react', { from: root, root });
  assert.match(all.text, /^@phosphor-icons\/react 2\.1\.7: 8 exports \(from node_modules\/@phosphor-icons\/react\/dist\/index\.d\.ts\)/);
  for (const n of ['CircleNotch', 'CircleNotchIcon', 'SpinnerGap', 'SpinnerGapIcon', 'ArrowsClockwise', 'IconContext', 'IconProps', 'IconWeight']) assert.ok(all.names.includes(n), n);
  assert.ok(!all.names.includes('Fake'), 'commented-out code is ignored');
  assert.match(all.text, /IconProps \(type\)/);
  assert.match(all.text, /also re-exports everything from "lodash"/);
  const spin = await pkgx.packageExports('@phosphor-icons/react', { from: root, root, filter: 'spin circle' });
  assert.deepEqual(spin.names.sort(), ['CircleNotch', 'CircleNotchIcon', 'SpinnerGap', 'SpinnerGapIcon']);
  assert.match(spin.text, /4 match "spin" or "circle"/);
  const noHit = await pkgx.packageExports('@phosphor-icons/react', { from: root, root, filter: 'Loader' });
  assert.match(noHit.text, /No export name contains "loader"/);
  const ssr = await pkgx.packageExports('@phosphor-icons/react/ssr', { from: root, root });
  assert.deepEqual(ssr.names, ['SSRBase']);
  const lp = await pkgx.packageExports('left-pad', { from: root, root });
  assert.match(lp.text, /from @types\/left-pad /);
  assert.match(lp.text, /export = leftPad/);
  const plain = await pkgx.packageExports('plain', { from: root, root });
  assert.deepEqual(plain.names.sort(), ['alpha', 'beta']);
  assert.match(plain.text, /no type definitions/);
  assert.match((await pkgx.packageExports('not-installed', { from: root, root })).error, /not installed/);
  assert.match((await pkgx.packageExports('two words', { from: root, root })).error, /not a package name/);
  assert.deepEqual(pkgx.splitSpecifier('@a/b/c/d'), { pkg: '@a/b', sub: 'c/d' });
  assert.deepEqual(pkgx.splitSpecifier('lodash/fp'), { pkg: 'lodash', sub: 'fp' });
});

test('package_exports finds the nearest node_modules (monorepo) and runs as a tool', async () => {
  makePackages();
  write('apps/web/node_modules/only-here/package.json', '{"name":"only-here","types":"index.d.ts"}');
  write('apps/web/node_modules/only-here/index.d.ts', 'export declare function hello(): void;\n');
  write('apps/web/src/x.ts', '');
  assert.match((await pkgx.packageExports('only-here', { from: root, root })).error, /not installed/);
  const r = await run('package_exports', { package: 'only-here', from: 'apps/web/src/x.ts' });
  assert.equal(r.ok, true);
  assert.match(r.output, /1 export[\s\S]*hello/);
  const viaAlias = await run('list_exports', { package: '@phosphor-icons/react', filter: 'arrow' });
  assert.match(viaAlias.output, /ArrowsClockwise/);
});

/* ------------------------------ editor tools through executeTool ------------------------------ */

test('get_problems: a file (opened and waited for), a folder, and the workspace list', async () => {
  fresh();
  const a = write('src/a.tsx', 'line1\nsetSelectedBank(x)\n');
  const b = write('src/b.ts', 'ok\n');
  write('node_modules/lib/index.ts', 'x');
  diag.set(a, [err(2, "Cannot find name 'selectedBank'."), { ...err(1, 'unused', 6133), severity: 1 }]);
  diag.set(path.join(root, 'node_modules/lib/index.ts'), [err(1, 'library noise')]);
  const one = await run('get_problems', { path: 'src/a.tsx' });
  assert.equal(one.ok, true);
  assert.match(one.output, /^Checked src\/a\.tsx\.\n1 error \(and 1 warnings; include_warnings:true lists them\)/);
  assert.match(one.output, /line 2:5 error TS2304: Cannot find name 'selectedBank'\.\n      setSelectedBank\(x\)/);
  const withWarn = await run('get_errors', { path: 'src/a.tsx', include_warnings: true });
  assert.match(withWarn.output, /warning TS6133: unused/);
  const folder = await run('get_problems', { path: 'src' });
  assert.match(folder.output, /Checked 2 files in src\./);
  assert.ok(openDocs.some((d) => d.uri.fsPath === b));
  const ws = await run('get_problems', {});
  assert.match(ws.output, /src\/a\.tsx/);
  assert.doesNotMatch(ws.output, /library noise/, 'node_modules problems are left out of the workspace list');
  assert.match((await run('get_problems', { path: 'nope.ts' })).output, /Not found/);
});

test('find_references and symbol_info use the language server and show code', async () => {
  fresh();
  const a = write('src/a.tsx', 'const [selectedBank, setSelectedBank] = useState(null);\nsetSelectedBank(1);\nconsole.log(selectedBank);\n');
  const b = write('src/b.tsx', 'import { a } from "./a";\nsetSelectedBank(2);\n');
  const dts = write('node_modules/react/index.d.ts', 'export function useState<S>(\n  initial: S\n): [S, (v: S) => void];\nexport const other = 1;\n');
  let asked;
  commandResults['vscode.executeReferenceProvider'] = (uri, pos) => { asked = { uri: uri.fsPath, pos }; return [
    { uri: vscode.Uri.file(a), range: new Range(1, 0, 1, 15) }, { uri: vscode.Uri.file(a), range: new Range(0, 21, 0, 36) }, { uri: vscode.Uri.file(b), range: new Range(1, 0, 1, 15) }] };
  const refs = await run('find_references', { path: 'src/a.tsx', symbol: 'setSelectedBank' });
  assert.equal(refs.ok, true);
  assert.deepEqual(asked, { uri: a, pos: new Position(0, 21) });
  assert.match(refs.output, /^3 references to "setSelectedBank" in 2 files/);
  assert.match(refs.output, /src\/a\.tsx\n  1: const \[selectedBank, setSelectedBank\][^\n]*\n  2: setSelectedBank\(1\);\nsrc\/b\.tsx\n  2: setSelectedBank\(2\);/);
  assert.match((await run('find_usages', { path: 'src/a.tsx', symbol: 'nope' })).output, /does not appear/);
  commandResults['vscode.executeReferenceProvider'] = [];
  assert.match((await run('find_references', { path: 'src/a.tsx', symbol: 'selectedBank' })).output, /No references reported/);

  commandResults['vscode.executeHoverProvider'] = [{ contents: [{ value: '```ts\nfunction useState<S>(initial: S): [S, (v: S) => void]\n```' }] }];
  commandResults['vscode.executeDefinitionProvider'] = [{ targetUri: vscode.Uri.file(dts), targetRange: new Range(0, 0, 2, 26), targetSelectionRange: new Range(0, 16, 0, 24) }];
  commandResults['vscode.executeTypeDefinitionProvider'] = [];
  const info = await run('symbol_info', { path: 'src/a.tsx', symbol: 'useState', line: 1 });
  assert.equal(info.ok, true);
  assert.match(info.output, /^"useState" at src\/a\.tsx:1/);
  assert.match(info.output, /Type \(editor hover\):\n```ts\nfunction useState/);
  assert.match(info.output, /Definition: node_modules\/react\/index\.d\.ts:1\n1\texport function useState<S>\(\n2\t  initial: S\n3\t\): \[S, \(v: S\) => void\];$/m);
  assert.doesNotMatch(info.output, /other = 1/, 'the definition stops at the end of its statement');
  commandResults = {};
  assert.match((await run('hover', { path: 'src/a.tsx', symbol: 'useState' })).output, /No hover information/);
});

test('node_modules: skipped by default, searched and listed fully when asked for', async () => {
  fresh();
  write('src/app.ts', 'import { CircleNotch } from "lib";\n');
  write('node_modules/lib/package.json', '{"name":"lib"}');
  write('node_modules/lib/dist/index.d.ts', 'export declare const CircleNotch: any;\n');
  write('node_modules/lib/build/x.js', 'CircleNotch\n');
  write('node_modules/lib/node_modules/dep/index.js', 'CircleNotch\n');
  const ws = await run('search_files', { query: 'CircleNotch' });
  assert.match(ws.output, /src\/app\.ts/);
  assert.doesNotMatch(ws.output, /node_modules/);
  const lib = await run('search_files', { query: 'CircleNotch', dir: 'node_modules/lib' });
  assert.match(lib.output, /node_modules\/lib\/dist\/index\.d\.ts/);
  assert.match(lib.output, /node_modules\/lib\/build\/x\.js/);
  assert.doesNotMatch(lib.output, /lib\/node_modules\/dep/, 'a library\'s own node_modules stays skipped');
  const list = await run('list_files', { dir: 'node_modules/lib' });
  assert.match(list.output, /node_modules\/lib\/dist\//);
  assert.match(list.output, /node_modules\/lib\/build\//);
  assert.doesNotMatch(list.output, /lib\/node_modules/);
  const top = await run('list_files', {});
  assert.doesNotMatch(top.output, /node_modules/);
  const read = await run('read_file', { path: 'node_modules/lib/dist/index.d.ts' });
  assert.equal(read.ok, true);
  assert.match(read.output, /CircleNotch/);
  // pnpm links packages: a linked folder is shown (not followed).
  if (process.platform !== 'win32') {
    fs.symlinkSync(path.join(root, 'node_modules/lib'), path.join(root, 'node_modules/linked'));
    assert.match((await run('list_files', { dir: 'node_modules', depth: 1 })).output, /node_modules\/linked\/ \(link\)/);
  }
});

test('the new tools are read tools, offered everywhere a read tool is, with aliases and labels', () => {
  const names = defs.TOOL_DEFS.map((t) => t.function.name);
  for (const n of ['get_problems', 'find_references', 'symbol_info', 'package_exports']) {
    assert.ok(names.includes(n), `${n} defined`);
    assert.ok(!(n in defs.LAZY_TOOLS), `${n} always available`);
    assert.ok(perms.READ_TOOLS.has(n), `${n} is a read`);
    assert.ok(STAGE_TOOLS.has(n), `${n} available to stage executors`);
    assert.ok(defs.TOOL_EXAMPLES[n], `${n} example`);
    assert.equal(tools.isMutating(n), false);
  }
  assert.equal(defs.canonicalToolName('get_diagnostics'), 'get_problems');
  assert.equal(defs.canonicalToolName('find_usages'), 'find_references');
  assert.equal(defs.canonicalToolName('type_info'), 'symbol_info');
  assert.equal(defs.canonicalToolName('list_exports'), 'package_exports');
  assert.equal(defs.canonicalToolName('go_to_definition'), 'find_symbol');
  const auto = perms.gateTool('find_references', {}, { autoReads: true });
  assert.equal(auto.action, 'run');
  assert.equal(perms.gateTool('symbol_info', {}, { autoReads: false }).action, 'ask');
  const labels = load('src/webview/chat/toolLabels.ts', 'intel-editor-labels-bundle');
  assert.match(labels.describeTool('find_references', JSON.stringify({ path: 'src/a.tsx', symbol: 'setSelectedBank' })).label, /every use of “setSelectedBank”/);
  assert.match(labels.describeTool('package_exports', JSON.stringify({ package: '@phosphor-icons/react', filter: 'spin' })).label, /what @phosphor-icons\/react exports/);
});

test('build prompt has compact error-fixing and safe editing rules', () => {
  const build = prompts.buildSystemPrompt('proj', 'build', '', {});
  assert.match(build, /# Recovery and editor safety/);
  assert.match(build, /Use find_references before removing, renaming or changing signatures/);
  assert.match(build, /Never discard user changes; reverse only your own changes when safe/);
  assert.match(build, /package_exports/);
  assert.ok(build.length < 8000, `build prompt ${build.length}`);
  const plan = prompts.buildSystemPrompt('proj', 'plan', '', {});
  assert.doesNotMatch(plan, /# Fixing errors/);
  assert.match(plan, /find_references/, 'plan mode still learns the lookup tools');
});

/* ------------------------------ in the agent loop ------------------------------ */

test('agent loop: a write_file result gets the editor errors before the model sees it; plan mode is untouched', async () => {
  fresh();
  const target = path.join(root, 'src/new.ts');
  const bodies = [];
  const script = [[['write_file', { path: 'src/new.ts', content: 'export const a: number = "x";\n' }]]];
  const gateway = {
    url: 'http://localhost:4000', async completeTurn() {},
    async chatStream(body) {
      bodies.push(structuredClone(body));
      const step = script[bodies.length - 1];
      if (!step) return { content: 'Done.', tool_calls: [], finish_reason: 'stop' };
      return { content: '', tool_calls: step.map((c, i) => ({ id: `c${bodies.length}_${i}`, name: c[0], arguments: JSON.stringify(c[1]) })), finish_reason: 'tool_calls' };
    },
  };
  const agent = new AgentLoop({ gateway, post: () => {}, getMode: () => 'build', getRootName: () => 'w',
    getPermissions: () => ({ autoReads: true, autoEdits: true, autoTerminal: true, confirmDestructive: false, planFirst: false }) });
  // The language server reports a type error shortly after the file is written.
  vscode.workspace.openTextDocument = async (uri) => {
    if (!fs.existsSync(uri.fsPath)) throw new Error('missing');
    setTimeout(() => { diag.set(uri.fsPath, [err(1, "Type 'string' is not assignable to type 'number'.", 2322)]); for (const l of diagListeners) l({ uris: [vscode.Uri.file(uri.fsPath)] }); }, 50);
    return mkDoc(uri.fsPath);
  };
  const r = await agent.send('add a', [], 'SONNET', { turnId: 'T1' });
  assert.equal(r.error, undefined);
  assert.ok(fs.existsSync(target));
  const result = bodies[1].messages.find((m) => m.role === 'tool').content;
  assert.match(result, /^Wrote src\/new\.ts/);
  // The write is its own proof: a fingerprint plus the lines, so no other profile re-reads to check.
  assert.match(result, /SHA-256: [a-f0-9]{64}/);
  assert.match(result, /the whole file is new/);
  assert.match(result, /Do not re-read it to verify this write/);
  assert.match(result, /\[Editor problems in src\/new\.ts after this edit: 1 error, 1 NEW/);
  assert.match(result, /error TS2322: Type 'string' is not assignable to type 'number'\.  \[new\]\n      export const a: number = "x";/);
  assert.equal(diagListeners.size, 0, 'the listener is removed after the request');
});

test('a blocked grep/ls inside node_modules points to package_exports (and still to search_files/list_files)', () => {
  const shell = load('src/tools/shell.ts', 'intel-editor-shell-bundle');
  const g = shell.searchCommandRedirect('grep -r "Spinner" node_modules/@phosphor-icons/react/dist');
  assert.match(g, /search_files \{"query":"Spinner","dir":"node_modules\/@phosphor-icons\/react\/dist"\}/);
  assert.match(g, /package_exports \{"package":"@phosphor-icons\/react"\}/);
  const l = shell.searchCommandRedirect('ls node_modules/lucide-react');
  assert.match(l, /list_files \{"dir":"node_modules\/lucide-react"\}/);
  assert.match(l, /package_exports \{"package":"lucide-react"\}/);
  assert.doesNotMatch(shell.searchCommandRedirect('grep -r foo src'), /package_exports/);
});
