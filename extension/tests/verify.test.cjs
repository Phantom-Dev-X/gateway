// 0.16.33: every project has a way to verify a change (.kairo/verify.txt). After code changes it
// must pass before Kairo may say the work is done; with nothing to build, Kairo finds a check.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const esbuild = require('esbuild');

function load(entry, name) {
  const code = esbuild.buildSync({ entryPoints: [path.resolve(entry)], bundle: true, write: false, platform: 'node', format: 'cjs', external: ['vscode'] }).outputFiles[0].text;
  const m = new Module(path.resolve(`tests/${name}.cjs`), module); m.filename = path.resolve(`tests/${name}.cjs`); m.paths = module.paths; m._compile(code, m.filename);
  return m.exports;
}
let root = os.tmpdir();
const vscode = { workspace: { isTrusted: true, get workspaceFolders() { return [{ uri: { fsPath: root } }]; }, textDocuments: [], getConfiguration: () => ({ get: (_k, d) => d }) }, Uri: { file: (p) => ({ fsPath: p }) } };
const originalLoad = Module._load;
Module._load = function (request, parent, isMain) { if (request === 'vscode') return vscode; return originalLoad.call(this, request, parent, isMain); };
const verify = load('src/agent/verify.ts', 'kairo-verify-bundle');
const { AgentLoop, finalCheckPrompt, notVerifiedLine } = load('src/agent/loop.ts', 'kairo-verify-loop-bundle');

const tmp = (files) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kairo-verify-'));
  for (const [rel, text] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true }); fs.writeFileSync(path.join(dir, rel), text); }
  return dir;
};

test('detectVerify: the project\'s own build first, then a type check script, Cargo/Go, a TypeScript project, else nothing', () => {
  assert.deepEqual(verify.detectVerify(tmp({ 'package.json': JSON.stringify({ scripts: { build: 'tsc -b && vite build', lint: 'oxlint' } }), 'pnpm-lock.yaml': '' })), ['npm run build'], 'npm runs the script whatever the package manager');
  assert.deepEqual(verify.detectVerify(tmp({ 'package.json': JSON.stringify({ scripts: { typecheck: 'tsc --noEmit', start: 'node bot.js' } }) })), ['npm run typecheck']);
  assert.deepEqual(verify.detectVerify(tmp({ 'package.json': JSON.stringify({ scripts: { build: 'x' } }), '.pnp.cjs': '' })), ['yarn run build']);
  assert.deepEqual(verify.detectVerify(tmp({ 'Cargo.toml': '' })), ['cargo build']);
  assert.deepEqual(verify.detectVerify(tmp({ 'go.mod': '' })), ['go build ./...']);
  assert.deepEqual(verify.detectVerify(tmp({ 'package.json': JSON.stringify({ devDependencies: { typescript: '5' } }), 'tsconfig.json': '{ "files": [], "references": [{ "path": "./tsconfig.app.json" }] }' })), ['npx tsc -b'], 'a bare tsc would check nothing');
  assert.deepEqual(verify.detectVerify(tmp({ 'package.json': JSON.stringify({ devDependencies: { typescript: '5' } }), 'tsconfig.json': '{ "compilerOptions": {} }' })), ['npx tsc --noEmit']);
  assert.deepEqual(verify.detectVerify(tmp({ 'package.json': JSON.stringify({ scripts: { start: 'node bot.js' } }), 'bot.js': '' })), [], 'a bot: nothing to build');
});

test('loadVerify / saveVerify: the file wins; comments ignored; an emptied file means "find a check"', () => {
  const dir = tmp({ 'package.json': JSON.stringify({ scripts: { build: 'x' } }) });
  assert.deepEqual(verify.loadVerify(dir), { commands: ['npm run build'], source: 'detected' });
  assert.ok(verify.saveVerify(dir, ['npm run build', 'npm test'], 'Set by hand.'));
  const text = fs.readFileSync(path.join(dir, '.kairo/verify.txt'), 'utf8');
  assert.match(text, /^# Kairo: how to check a change in this project\./); assert.match(text, /# Set by hand\./);
  assert.deepEqual(verify.loadVerify(dir), { commands: ['npm run build', 'npm test'], source: 'file' });
  fs.writeFileSync(path.join(dir, '.kairo/verify.txt'), '# nothing\n');
  assert.deepEqual(verify.loadVerify(dir), { commands: [], source: 'none' });
  assert.ok(verify.isTrivialCheck('echo ok')); assert.ok(verify.isTrivialCheck('true')); assert.ok(verify.isTrivialCheck('exit 0'));
  assert.ok(!verify.isTrivialCheck('node --check bot.js')); assert.ok(!verify.isTrivialCheck('npm test'));
});

test('verifyHits: the same script through any package manager, also in a && chain; not a different script', () => {
  const v = ['npm run build'];
  for (const c of ['npm run build', 'pnpm build', 'pnpm run build', 'yarn build', 'bun run build', 'npm run lint && npm run build', '  npm   run build ']) assert.deepEqual(verify.verifyHits(c, v), v, c);
  for (const c of ['npm run lint', 'npx tsc', 'npm run build:docs', 'cd web && npm run build', 'pnpm install']) assert.deepEqual(verify.verifyHits(c, v), [], c);
  assert.deepEqual(verify.verifyHits('cd web && pnpm build', ['cd web && npm run build']), ['cd web && npm run build']);
  assert.deepEqual(verify.verifyHits('node --check bot.js', ['node --check bot.js']), ['node --check bot.js']);
});

test('final check note and the "Not verified" line name the project\'s verify command', () => {
  assert.match(finalCheckPrompt('needed', ['npm run build']), /verify command has not passed since your last edit: `npm run build`[\s\S]*Other checks \(lint, a bare tsc\) do not replace it/);
  assert.match(finalCheckPrompt('needed', []), /no saved verify command[\s\S]*"verify": true/);
  assert.match(finalCheckPrompt('failed', ['npm run build'], 'npm run build'), /The last check \(`npm run build`\) failed[\s\S]*must pass/);
  assert.match(finalCheckPrompt('needed'), /Run the project's existing checks now/, 'no verify info: the old note');
  assert.match(notVerifiedLine('needed', 'npm run lint', ['npm run build']), /Not verified:\*\* this project's check \(`npm run build`\) did not pass/);
});

function makeAgent(script, perms = {}) {
  const events = []; const bodies = [];
  const gateway = {
    url: 'http://localhost:4000', async completeTurn() {},
    async chatStream(body, onDelta) {
      bodies.push(JSON.parse(JSON.stringify(body)));
      const step = script[bodies.length - 1];
      if (!step) { onDelta('Done, all verified.'); return { content: 'Done, all verified.', tool_calls: [], finish_reason: 'stop' }; }
      return { content: '', tool_calls: step.map((c, i) => ({ id: `c${bodies.length}_${i}`, name: c[0], arguments: JSON.stringify(c[1]) })), finish_reason: 'tool_calls' };
    },
  };
  const agent = new AgentLoop({ gateway, post: (m) => events.push(m), getMode: () => 'build', getRootName: () => 'workspace', autoApproveMs: 10,
    getPermissions: () => ({ autoReads: true, autoEdits: true, autoTerminal: false, confirmDestructive: true, autoReview: false, ...perms }) });
  return { agent, events, bodies };
}

test('agent: a passing lint does not count; the build must pass. .kairo/verify.txt is written at the first code change', async () => {
  root = tmp({ 'package.json': JSON.stringify({ name: 'shop', scripts: { build: 'node -e "process.exit(0)"', lint: 'node -e "process.exit(0)"' } }) });
  const { agent, events, bodies } = makeAgent([
    [['write_file', { path: 'src/tags.ts', content: 'export default 1;\n' }]],
    [['run_command', { command: 'npm run lint' }]],
    undefined, // "Done" → the final check names npm run build
    [['run_command', { command: 'npm run build' }]],
  ]);
  await agent.send('save the tags', [], 'SONNET', { turnId: 'V1' });
  assert.match(bodies[0].messages[0].content, /This project's verify command: `npm run build`/, 'named in the system prompt');
  assert.equal(fs.readFileSync(path.join(root, '.kairo/verify.txt'), 'utf8').split('\n').filter((l) => l && !l.startsWith('#')).join(), 'npm run build');
  const reminder = bodies[3].messages.at(-1).content;
  assert.match(reminder, /verify command has not passed since your last edit: `npm run build`/, 'lint passed, but the build had not run');
  const shown = events.filter((e) => e.type === 'assistantDelta').map((e) => e.text).join('');
  assert.doesNotMatch(shown, /Not verified/, 'the build passed in the end');
  assert.ok(!events.filter((e) => e.type === 'chatEnd').at(-1).error);
});

test('agent: the build never ran → the answer ends with "Not verified" naming it', async () => {
  root = tmp({ 'package.json': JSON.stringify({ scripts: { build: 'node -e "process.exit(0)"', lint: 'node -e "process.exit(0)"' } }) });
  const { agent, events } = makeAgent([
    [['write_file', { path: 'src/a.ts', content: 'x\n' }]],
    [['run_command', { command: 'npm run lint' }]],
  ]);
  await agent.send('change a', [], 'SONNET', { turnId: 'V2' });
  const shown = events.filter((e) => e.type === 'assistantDelta').map((e) => e.text).join('');
  assert.match(shown, /Not verified:\*\* this project's check \(`npm run build`\) did not pass after the last change/);
});

test('agent: a bot with nothing to build: Kairo picks a check with "verify": true, and it is saved when it passes (echo never counts)', async () => {
  root = tmp({ 'package.json': JSON.stringify({ scripts: { start: 'node bot.js' } }), 'bot.js': 'console.log(1)\n' });
  const { agent, events, bodies } = makeAgent([
    [['write_file', { path: 'lib/greet.js', content: 'module.exports = () => 2;\n' }]],
    [['run_command', { command: 'echo ok', verify: true }]],
    undefined,
    [['run_command', { command: 'node --check bot.js', verify: true }]],
  ], { autoTerminal: true });
  await agent.send("fix the bot", [], "SONNET", { turnId: "V3" });
  assert.match(bodies[0].messages[0].content, /No verify command is saved for this project yet/);
  assert.match(bodies[3].messages.at(-1).content, /no saved verify command[\s\S]*"verify": true/, 'echo did not count');
  const saved = fs.readFileSync(path.join(root, '.kairo/verify.txt'), 'utf8');
  assert.match(saved, /Chosen by Kairo/); assert.match(saved, /\nnode --check bot\.js\n/);
  assert.ok(events.some((e) => e.type === 'notice' && /Saved how to check this project: node --check bot\.js/.test(e.text)));
  const shown = events.filter((e) => e.type === 'assistantDelta').map((e) => e.text).join('');
  assert.doesNotMatch(shown, /Not verified/);
  // Next request: the saved check is the verify command.
  assert.deepEqual(verify.loadVerify(root).commands, ['node --check bot.js']);
});

test('final check reminders guide the model to inspect editor diagnostics and report checks separately', () => {
  for (const [state, verify] of [['needed', undefined], ['needed', []], ['needed', ['npm run build']], ['failed', ['npm run build']]]) {
    const note = finalCheckPrompt(state, verify, 'npm run build');
    assert.match(note, /get_problems on each edited source file/);
    assert.match(note, /report remaining errors or unavailable reports honestly/);
    assert.match(note, /Report each check's actual status separately/);
    assert.match(note, /do not infer build, UI, lint or test success from a type check/);
  }
});

/* ---------------- projects with no build system ---------------- */

test('a hand-written site gets a real check: node --check for its JavaScript', () => {
  const os = require('node:os');
  const fsx = require('node:fs');
  const pathx = require('node:path');
  const root = fsx.mkdtempSync(pathx.join(os.tmpdir(), 'kairo-static-'));
  fsx.writeFileSync(pathx.join(root, 'index.html'), '<!doctype html>');
  fsx.writeFileSync(pathx.join(root, 'app.js'), 'const a = 1;');
  const cmd = verify.fallbackCheckCommand(root, ['index.html', 'app.js', 'styles.css']);
  assert.match(cmd, /^node --check "app\.js"/, cmd);
  // Nothing checkable changed → no invented command.
  assert.equal(verify.fallbackCheckCommand(root, ['index.html', 'styles.css']), '');
});

test('installed TypeScript is used for a TSX project with no build script', () => {
  const os = require('node:os');
  const fsx = require('node:fs');
  const pathx = require('node:path');
  const root = fsx.mkdtempSync(pathx.join(os.tmpdir(), 'kairo-tsx-'));
  fsx.mkdirSync(pathx.join(root, 'node_modules', '.bin'), { recursive: true });
  fsx.writeFileSync(pathx.join(root, 'node_modules', '.bin', 'tsc'), '');
  assert.equal(verify.fallbackCheckCommand(root, ['src/App.tsx']), 'npx --no-install tsc --noEmit');
  // No TypeScript installed and only TSX changed: nothing truthful to run.
  const bare = fsx.mkdtempSync(pathx.join(os.tmpdir(), 'kairo-tsx-bare-'));
  assert.equal(verify.fallbackCheckCommand(bare, ['src/App.tsx']), '');
});
