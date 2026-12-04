// 0.16.0: batch reads, "announce without acting" auto-continue, stream-error retry hint, history math.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const esbuild = require('esbuild');

let root;
const vscode = {
  Uri: { file: (p) => ({ fsPath: p }) },
  workspace: { isTrusted: true, get workspaceFolders() { return [{ uri: { fsPath: root } }]; }, textDocuments: [] },
};
const old = Module._load; Module._load = function (r, p, i) { return r === 'vscode' ? vscode : old.call(this, r, p, i); };
function load(entry, name) {
  const code = esbuild.buildSync({ entryPoints: [path.resolve(entry)], bundle: true, write: false, platform: 'node', format: 'cjs', external: ['vscode'] }).outputFiles[0].text;
  const m = new Module(path.resolve(`tests/${name}.cjs`), module); m.filename = path.resolve(`tests/${name}.cjs`); m.paths = module.paths; m._compile(code, m.filename);
  return m.exports;
}
const tools = load('src/tools/index.ts', 'cont-tools-bundle');
const announce = load('src/agent/announce.ts', 'cont-announce-bundle');
const loopMod = load('src/agent/loop.ts', 'cont-loop-bundle');
const turns = load('src/host/turns.ts', 'cont-turns-bundle');
const labels = load('src/webview/chat/toolLabels.ts', 'cont-labels-bundle');
const defs = load('src/tools/definitions.ts', 'cont-defs-bundle');
const run = (name, args) => tools.executeTool(name, JSON.stringify(args), async () => '', 'http://localhost:4000');

function setup() {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'kairo-cont-'));
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.writeFileSync(path.join(root, 'src', 'a.js'), 'const a = 1;\nfunction alpha() {\n  return a;\n}\n');
  fs.writeFileSync(path.join(root, 'src', 'b.ts'), 'export class Beta {\n  run() { return 2; }\n}\nexport function gamma() {\n  return 3;\n}\n');
  const long = []; for (let i = 1; i <= 900; i++) long.push(`// filler line ${i} ${'x'.repeat(60)}`);
  fs.writeFileSync(path.join(root, 'src', 'long.ts'), long.join('\n'));
}

/* ---------------- batch reads ---------------- */

test('read_file reads several files, ranges and symbols in one call', async () => {
  setup();
  const r = await run('read_file', { files: [{ path: 'src/a.js' }, { path: 'src/b.ts', symbol: 'gamma' }, { path: 'src/long.ts', start_line: 10, end_line: 12 }] });
  assert.equal(r.ok, true);
  assert.match(r.output, /===== src\/a\.js =====/);
  assert.match(r.output, /function alpha/);
  assert.match(r.output, /===== src\/b\.ts · symbol gamma =====/);
  assert.match(r.output, /return 3/);
  assert.match(r.output, /===== src\/long\.ts · from line 10 =====/);
  assert.match(r.output, /filler line 11/);
  assert.doesNotMatch(r.output, /filler line 13 /);
});

test('batch reads accept bare paths, report failures per file, and cap the batch', async () => {
  setup();
  const r = await run('read_file', { files: ['src/a.js', 'src/missing.js'] });
  assert.equal(r.ok, true, 'one success is enough');
  assert.match(r.output, /===== src\/missing\.js — FAILED =====/);
  const all = await run('read_file', { files: ['src/nope1.js', 'src/nope2.js'] });
  assert.equal(all.ok, false);
  const many = await run('read_file', { files: Array.from({ length: 12 }, () => 'src/a.js') });
  assert.match(many.output, /2 more files were not read: at most 10 per call/);
  // A `path` array (common model habit) works the same way.
  const arr = await run('read_file', { path: ['src/a.js', 'src/b.ts'] });
  assert.match(arr.output, /===== src\/b\.ts =====/);
});

test('a long file in a batch is cut with the exact call that continues it', async () => {
  setup();
  const r = await run('read_file', { files: Array.from({ length: 10 }, () => ({ path: 'src/long.ts', expand: 'file' })) });
  assert.match(r.output, /cut to share the batch budget — continue with \{"path":"src\/long\.ts","start_line":\d+\}/);
  assert.ok(r.output.length < 80000);
});

test('read_file schema advertises `files` and single reads still work', async () => {
  setup();
  const def = defs.TOOL_DEFS.find((t) => t.function.name === 'read_file');
  assert.equal(def.function.parameters.properties.files.type, 'array');
  assert.match(def.function.description, /SEVERAL files/);
  const single = await run('read_file', { path: 'src/a.js' });
  assert.equal(single.ok, true);
  assert.doesNotMatch(single.output, /=====/);
  assert.equal(labels.describeTool('read_file', JSON.stringify({ files: [{ path: 'src/a.js' }, 'src/b.ts'] })).label, 'Reading 2 files');
  assert.equal(labels.describeTool('read_file', JSON.stringify({ path: 'src/a.js' })).label, 'Reading src/a.js');
});

/* ---------------- announce without acting ---------------- */

test('replies that only announce work are detected', () => {
  for (const t of [
    "I'll dig into the webview code to see how the working notes are rendered.",
    'Let me check the gateway adapter first.',
    'Okay, now I need to look at main.ts and conversation.ts.',
    'Got it. I’m going to inspect the tool definitions next:',
    'First, let me read the loop…',
    'Understood — the issue is in the UI.\n\nNext I will investigate how notesDelta creates cards.',
  ]) assert.equal(announce.looksLikeAnnouncement(t), true, t);
});

test('answers, plans, questions and long replies are not announcements', () => {
  for (const t of [
    'The bug is in notesDelta: it creates a new card each time notes is null.',
    'Should I also move the copy button to the bottom?',
    "Let me know if you'd like me to change anything else.",
    'Let me know if you want me to check the tests too.',
    'If you like, I can also look at the CSS next.',
    "I'll leave the styling as it is.",
    '1. Read main.ts\n2. Fix notesDelta\n3. Add tests\n4. Build',
    '```ts\nconst x = 1;\n```\nI will check this next.',
    'I will look into it. ' + 'Detail. '.repeat(120),
    '',
  ]) assert.equal(announce.looksLikeAnnouncement(t), false, t);
  assert.match(announce.autoContinueNote(true), /^\[Kairo auto-continue\].*draft plan/);
  assert.match(announce.autoContinueNote(false), /continue the task/);
});

test('auto-continue notes are not counted as user requests in history math', () => {
  const note = { role: 'user', content: announce.autoContinueNote(true) };
  assert.equal(turns.isRequestStart({ role: 'user', content: 'fix the bug' }), true);
  assert.equal(turns.isRequestStart(note), false);
  const msgs = [];
  for (let i = 0; i < 8; i++) msgs.push({ role: 'user', content: `request ${i}` }, { role: 'assistant', content: "I'll check." }, note, { role: 'assistant', content: 'done' });
  // 8 real requests, keep 7: the cut is at the start of request 1, not at a note.
  const cut = turns.chooseArchiveCut(msgs, 7);
  assert.equal(msgs[cut].content, 'request 1');
});

/* ---------------- stream-error retry ---------------- */

test('a hallucinated-tool-call failure gets a hint listing the real tools; other errors do not', () => {
  const toolsList = [{ function: { name: 'read_file' } }, { function: { name: 'search_files' } }];
  const hint = loopMod.streamRetryHint('Gateway stream error: all generated tool calls were hallucinated. Try updating tool definitions', toolsList);
  assert.match(hint, /do not exist/);
  assert.match(hint, /read_file, search_files/);
  assert.equal(loopMod.streamRetryHint('Gateway stream error: upstream timeout', toolsList), '');
});

/* ---------------- loose thinking tags ---------------- */

const reasoning = load('src/gateway/reasoning.ts', 'cont-reasoning-bundle');
const streamAll = (pieces) => {
  const s = new reasoning.ThinkTagSplitter(); let text = ''; let thinking = '';
  for (const p of pieces) { const r = s.push(p); text += r.text; thinking += r.thinking; }
  const f = s.flush(); return { text: text + f.text, thinking: thinking + f.thinking };
};

test('thinking tags with invisible characters, odd case, spaces or HTML entities are still thinking', () => {
  const body = 'Goal: casual greeting.\nNext: answer now.';
  for (const [open, close] of [
    ['<\u200bthink>', '<\u200b/think>'],
    ['<Think>', '</Think>'],
    ['< think >', '</ think >'],
    ['&lt;think&gt;', '&lt;/think&gt;'],
    ['<\ufeffthinking>', '</thinking\u200b>'],
    ['<THOUGHT>', '</thought>'],
  ]) {
    const full = `${open}\n${body}\n${close}\nHey! Ready when you are.`;
    const whole = streamAll([full]);
    assert.equal(whole.text.trim(), 'Hey! Ready when you are.', JSON.stringify(open));
    assert.equal(whole.thinking.trim(), body);
    // Split at every position: tags cut across chunks must still be recognised.
    for (let i = 1; i < full.length; i++) {
      const r = streamAll([full.slice(0, i), full.slice(i)]);
      assert.equal(r.text.trim(), 'Hey! Ready when you are.', `${JSON.stringify(open)} split at ${i}`);
    }
  }
});

test('ordinary text with < and & is not held back or swallowed', () => {
  const pieces = ['if (a < b && c > d) return x & y; ', 'use <div> and &amp; here; ', 'the <thinker> class', ' ends <'];
  const r = streamAll(pieces);
  assert.equal(r.text, pieces.join(''));
  assert.equal(r.thinking, '');
  // A lone "<" at the end of a chunk is released as soon as the next chunk shows it is not a tag.
  const s = new reasoning.ThinkTagSplitter();
  assert.equal(s.push('a <').text, 'a ');
  assert.equal(s.push(' b').text, '< b');
  assert.deepEqual(reasoning.splitThinking('<\u200bthink>x</think>Answer'), { text: 'Answer', thinking: 'x' });
});

test('file references become tappable text: ranges, dotfiles, inline code; not URLs or library names', () => {
  const { linkText, renderMarkdown } = load('src/webview/core/markdown.ts', 'md-links');
  const html = linkText('.gitignore:1-18 ignores data/config.json; see src/utils/debugLog.js:12-35 and package.json:12');
  assert.match(html, /data-file="\.gitignore" data-line="1" data-end="18"/);
  assert.match(html, /data-file="data\/config\.json"/);
  assert.match(html, /data-file="src\/utils\/debugLog\.js" data-line="12" data-end="35"/);
  assert.match(html, /data-file="package\.json" data-line="12" title/);
  assert.equal(linkText('Built on Node.js, see http://workspace-map.md, version 0.16.3').includes('fileref'), false);
  assert.equal(linkText('<b>x.ts</b>').includes('<b>'), false, 'text is escaped');
  const md = renderMarkdown('Run `git rm --cached data/mode.json`\n\n```\ncat data/mode.json\n```');
  assert.equal((md.match(/class="fileref"/g) || []).length, 1, 'inline code links, code blocks do not');
});

test('git_info answers tracked / ignored / status / log read-only, and refuses unsafe input', async () => {
  const { gitInfo, buildGitArgs } = load('src/tools/git.ts', 'git-info');
  const { execFileSync } = require('node:child_process');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kairo-git-'));
  const git = (...a) => execFileSync('git', a, { cwd: dir });
  git('init', '-q'); git('config', 'user.email', 't@t'); git('config', 'user.name', 't');
  fs.mkdirSync(path.join(dir, 'data'));
  fs.writeFileSync(path.join(dir, '.gitignore'), 'data/mode.json\n');
  fs.writeFileSync(path.join(dir, 'data', 'mode.json'), '{}');
  fs.writeFileSync(path.join(dir, 'data', 'memory-archive.json'), '{}');
  fs.writeFileSync(path.join(dir, 'app.js'), '1');
  git('add', '.gitignore', 'app.js', 'data/memory-archive.json'); git('commit', '-qm', 'first');
  const indexBefore = fs.statSync(path.join(dir, '.git', 'index')).mtimeMs;

  const tracked = await gitInfo({ action: 'tracked', paths: ['data'] }, dir);
  assert.equal(tracked.ok, true); assert.match(tracked.output, /data\/memory-archive\.json/); assert.doesNotMatch(tracked.output, /mode\.json/);
  const ignored = await gitInfo({ action: 'ignored', paths: ['data/mode.json', 'data/memory-archive.json'] }, dir);
  assert.match(ignored.output, /data\/mode\.json: ignored \(rule "data\/mode\.json" at \.gitignore:1\)/);
  assert.match(ignored.output, /data\/memory-archive\.json: NOT ignored/);
  const none = await gitInfo({ action: 'ignored', paths: ['app.js'] }, dir);
  assert.equal(none.ok, true, 'check-ignore exit 1 is an answer');
  fs.writeFileSync(path.join(dir, 'app.js'), '2');
  assert.match((await gitInfo({ action: 'status' }, dir)).output, /M app\.js/);
  assert.match((await gitInfo({ action: 'log' }, dir)).output, /first/);
  assert.match((await gitInfo({ action: 'show', ref: 'HEAD:app.js' }, dir)).output, /^1/);
  assert.equal(fs.statSync(path.join(dir, '.git', 'index')).mtimeMs, indexBefore, 'status did not rewrite the index');

  for (const bad of [{ action: 'push' }, { action: 'log', ref: '--output=/tmp/x' }, { action: 'tracked', paths: ['../etc'] }, { action: 'diff', ref: 'HEAD;rm -rf .' }, { action: 'ignored' }, { action: 'show', ref: '-p' }]) {
    assert.ok('error' in buildGitArgs(bad), JSON.stringify(bad));
  }
  assert.equal((await gitInfo({ action: 'status' }, os.tmpdir())).ok, false);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('Plan mode runs inspection commands and refuses ones that change things (including package scripts)', () => {
  const { planModeCommandBlock } = load('src/tools/shell.ts', 'plan-cmds');
  const scripts = { git: 'git reset --hard && git pull', test: 'node --test tests/', build: 'node esbuild.mjs', clean: 'rm -rf out' };
  for (const ok of ['git status', 'git log --oneline -5', 'git diff --stat', 'git ls-files data', 'git check-ignore -v data/mode.json', 'git branch -a', 'git tag -l', 'git config --get user.name',
    'npm test', 'npm run build', 'npx tsc --noEmit', 'node --version', 'ls -la data', 'dir', 'cat package.json', 'grep -rn "a > b" src', 'npm test 2>&1', 'git status > /dev/null', 'git fetch --dry-run']) {
    assert.equal(planModeCommandBlock(ok, scripts), null, ok);
  }
  for (const bad of ['git add .', 'git commit -m x', 'git rm --cached data/mode.json', 'git reset --hard', 'git pull', 'git push', 'git checkout main', 'git stash', 'git branch -D old', 'git tag v1',
    'git config user.name x', 'rm -rf node_modules', 'ls && rm x', 'mv a b', 'mkdir x', 'echo hi > a.txt', 'git log >> log.txt', 'sed -i s/a/b/ f', 'npm install', 'pnpm add zod', 'pip install x',
    'Remove-Item x', 'npm run git', 'npm run clean', 'yarn clean', 'find . -name "*.tmp" -delete', 'cat list | xargs rm', 'curl -o x https://e.x', 'echo x | tee f']) {
    assert.ok(planModeCommandBlock(bad, scripts), bad);
  }
  assert.match(planModeCommandBlock('npm run git', scripts), /"git" script .* changes git state/);
});

test('Plan mode command tiers: inspection runs, arbitrary code asks, changes are refused', () => {
  const { planModeCommandCheck } = load('src/tools/shell.ts', 'plan-tiers');
  const scripts = { git: 'git reset --hard && git pull', test: 'node --test tests/' };
  for (const c of ['git status && git log --oneline -3', 'git ls-files data | wc -l', 'npx tsc --noEmit', 'node --version', 'ls data', 'npm ls zod']) assert.equal(planModeCommandCheck(c, scripts).action, 'run', c);
  for (const c of ['node evil.js', 'npm test', 'python script.py', 'git remote add x y', 'git remote -v', 'npx something']) assert.equal(planModeCommandCheck(c, scripts).action, 'ask', c);
  for (const c of ['npm run git', 'git rm --cached x', 'rm -rf out']) assert.equal(planModeCommandCheck(c, scripts).action, 'block', c);
});
