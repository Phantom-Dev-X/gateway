// Tests for the prompting / tool-robustness / reasoning-streaming upgrade.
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
  Range: class { constructor(start, end) { this.start = start; this.end = end; } },
  WorkspaceEdit: class { replace(uri, range, text) { this.uri = uri; this.text = text; } },
  workspace: {
    isTrusted: true,
    get workspaceFolders() { return [{ uri: { fsPath: root } }]; }, textDocuments: [],
    async openTextDocument(uri) { let content = fs.readFileSync(uri.fsPath, 'utf8'); active = { uri, isDirty: false, getText: () => content, positionAt: n => n, async save() { fs.writeFileSync(uri.fsPath, content); return true; }, setText: v => content = v }; return active; },
    async applyEdit(edit) { active.setText(edit.text); return true; }
  }
};
const old = Module._load; Module._load = function (r, p, i) { return r === 'vscode' ? vscode : old.call(this, r, p, i); };
function load(entry, name) {
  const code = esbuild.buildSync({ entryPoints: [path.resolve(entry)], bundle: true, write: false, platform: 'node', format: 'cjs', external: ['vscode'] }).outputFiles[0].text;
  const mod = new Module(path.resolve(`tests/${name}.cjs`), module); mod.filename = path.resolve(`tests/${name}.cjs`); mod.paths = module.paths; mod._compile(code, mod.filename);
  return mod.exports;
}
const tools = load('src/tools.ts', 'intel-tools-bundle');
const reasoning = load('src/reasoning.ts', 'intel-reasoning-bundle');
const prompts = load('src/prompts.ts', 'intel-prompts-bundle');
const gatewayMod = load('src/gateway.ts', 'intel-gateway-bundle');
const run = (name, args) => tools.executeTool(name, typeof args === 'string' ? args : JSON.stringify(args), async () => '', 'http://localhost:4000');

function setup() {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-intel-'));
  fs.mkdirSync(path.join(root, 'src', 'components'), { recursive: true });
  fs.writeFileSync(path.join(root, 'src', 'app.js'), 'const port = 3000;\nfunction start() {\n    return port;\n}\nmodule.exports = { start };\n');
  fs.writeFileSync(path.join(root, 'src', 'components', 'Button.tsx'), 'export function Button() {\n  return <button>Click</button>;\n}\n');
  fs.writeFileSync(path.join(root, 'win.js'), 'line one\r\nline two\r\nline three\r\n');
  const long = []; for (let i = 1; i <= 600; i++) long.push(i === 450 ? 'export function deepHelper() {' : `// line ${i}`);
  fs.writeFileSync(path.join(root, 'big.ts'), long.join('\n'));
  fs.mkdirSync(path.join(root, 'node_modules', 'x'), { recursive: true });
  fs.writeFileSync(path.join(root, 'node_modules', 'x', 'index.js'), 'function start() {}');
}

/* ---------------- reasoning extraction ---------------- */

test('think tags are separated from visible text even when split across chunks', () => {
  const s = new reasoning.ThinkTagSplitter();
  const parts = ['Hello <th', 'ink>I should read', ' app.js</thi', 'nk>Done', ' <thought>more</thought>!'];
  let text = '', thinking = '';
  for (const p of parts) { const r = s.push(p); text += r.text; thinking += r.thinking; }
  const f = s.flush(); text += f.text; thinking += f.thinking;
  assert.equal(text, 'Hello Done !');
  assert.equal(thinking, 'I should read app.jsmore');
});

test('a lone "<" that is not a tag is not swallowed', () => {
  const s = new reasoning.ThinkTagSplitter();
  let text = s.push('if (a <').text; text += s.push(' b) {}').text; text += s.flush().text;
  assert.equal(text, 'if (a < b) {}');
});

test('reasoning is read from every provider field name', () => {
  assert.equal(reasoning.reasoningFromDelta({ reasoning_content: 'a' }), 'a');
  assert.equal(reasoning.reasoningFromDelta({ reasoning: 'b' }), 'b');
  assert.equal(reasoning.reasoningFromDelta({ reasoning_details: [{ type: 'reasoning.text', text: 'c' }] }), 'c');
  assert.equal(reasoning.reasoningFromDelta({ reasoning: 'd', reasoning_details: [{ text: 'd' }] }), 'd', 'no double counting');
  assert.equal(reasoning.reasoningFromDelta({ content: 'x' }), '');
});

test('gateway display tag is stripped from history text', () => {
  assert.equal(reasoning.stripGatewayTag('*[BUILD | SONNET -> Groq / qwen]*\n\nAll done.'), 'All done.');
  assert.equal(reasoning.stripGatewayTag('No tag here'), 'No tag here');
});

test('chatStream streams reasoning separately and keeps Gemini extra_content on tool calls', async () => {
  const chunks = [
    { choices: [{ delta: { reasoning: 'Need to look at app.js. ' } }] },
    { choices: [{ delta: { content: '*[BUILD | SONNET -> x]*\n\n<think>check port</think>Reading.' } }] },
    { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', function: { name: 'read_file', arguments: '{"pa' }, extra_content: { google: { thought_signature: 'sig' } } }] } }] },
    { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'th":"src/app.js"}' } }] }, finish_reason: 'tool_calls' }] },
  ];
  const sse = chunks.map(c => `data: ${JSON.stringify(c)}\n\n`).join('') + 'data: [DONE]\n\n';
  const realFetch = global.fetch;
  global.fetch = async () => new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  try {
    const gw = new gatewayMod.GatewayClient('http://localhost:4000');
    let visible = '', thoughts = '';
    const r = await gw.chatStream({ model: 'SONNET', messages: [], stream: true }, t => visible += t, undefined, t => thoughts += t);
    assert.equal(thoughts, 'Need to look at app.js. check port');
    assert.match(visible, /Reading\.$/);
    assert.ok(!visible.includes('check port'));
    assert.equal(r.tool_calls[0].arguments, '{"path":"src/app.js"}');
    assert.deepEqual(r.tool_calls[0].extra_content, { google: { thought_signature: 'sig' } });
    assert.equal(r.reasoning, thoughts);
  } finally { global.fetch = realFetch; }
});

/* ---------------- tool robustness ---------------- */

test('read_file on a directory returns its listing instead of a dead-end error', async () => {
  setup();
  const r = await run('read_file', { path: 'src' });
  assert.equal(r.ok, true);
  assert.match(r.output, /is a DIRECTORY/);
  assert.match(r.output, /src\/app\.js/);
});

test('list_files on a file says to use read_file', async () => {
  setup();
  const r = await run('list_files', { dir: 'src/app.js' });
  assert.equal(r.ok, false);
  assert.match(r.output, /is a FILE/);
});

test('missing files get "did you mean" suggestions', async () => {
  setup();
  const r = await run('read_file', { path: 'app.js' });
  assert.equal(r.ok, false);
  assert.match(r.output, /Did you mean: src\/app\.js/);
});

test('small files are read whole; long files get a range plus an outline', async () => {
  setup();
  const small = await run('read_file', { path: 'src/app.js' });
  assert.match(small.output, /lines 1-6 of 6/);
  const big = await run('read_file', { path: 'big.ts' });
  assert.match(big.output, /lines 1-250 of 600/);
  assert.match(big.output, /L450: export function deepHelper/);
});

test('hallucinated tool names and parameter aliases are repaired', async () => {
  setup();
  const a = await run('cat', { file_path: 'src/app.js' });
  assert.equal(a.ok, true); assert.match(a.output, /const port/);
  const b = await run('functions.grep', { pattern: 'function start', include: '*.js' });
  assert.equal(b.ok, true); assert.match(b.output, /src\/app\.js/); assert.ok(!b.output.includes('node_modules'));
  const c = await run('read_file', { path: 'big.ts', start_line: '450', end_line: '451' });
  assert.match(c.output, /lines 450-451 of 600/);
  const d = await run('ls', { path: 'src' });
  assert.equal(d.ok, true); assert.match(d.output, /components\//);
});

test('root-relative and workspace-name-prefixed paths are resolved', async () => {
  setup();
  const a = await run('read_file', { path: '/src/app.js' });
  assert.equal(a.ok, true);
  const b = await run('read_file', { path: `${path.basename(root)}/src/app.js` });
  assert.equal(b.ok, true);
  const c = await run('read_file', { path: './src/app.js' });
  assert.equal(c.ok, true);
});

test('unknown tools, bad JSON and missing params return actionable errors', async () => {
  setup();
  const a = await run('teleport', {});
  assert.match(a.output, /Unknown tool "teleport". Available tools: read_file/);
  const b = await run('read_file', '{"path": "src/app.js",}');
  assert.equal(b.ok, true, 'trailing comma is repaired');
  const c = await run('read_file', '{path: src}');
  assert.match(c.output, /Invalid JSON arguments for read_file.*\{"path":"src\/app.ts"\}/);
  const d = await run('edit_file', { path: 'src/app.js' });
  assert.match(d.output, /missing required parameter\(s\): target, replacement/);
});

test('search_files supports regex, case-insensitivity, dir and brace globs', async () => {
  setup();
  const a = await run('search_files', { query: 'BUTTON', dir: 'src' });
  assert.match(a.output, /Button\.tsx/);
  const b = await run('search_files', { query: 'function (start|Button)', regex: true, glob: '*.{js,tsx}' });
  assert.match(b.output, /2 matches in 2 files/);
  const c = await run('search_files', { query: 'definitely not present anywhere' });
  assert.match(c.output, /No matches/);
  assert.match(c.output, /shorter/);
});

test('edit_file matches CRLF files and strips pasted line-number prefixes', async () => {
  setup();
  const a = await run('edit_file', { path: 'win.js', target: 'line one\nline two', replacement: 'line 1\nline 2' });
  assert.equal(a.ok, true, a.output);
  assert.equal(fs.readFileSync(path.join(root, 'win.js'), 'utf8'), 'line 1\r\nline 2\r\nline three\r\n');
  const b = await run('edit_file', { path: 'src/app.js', target: '1\tconst port = 3000;', replacement: 'const port = 8080;' });
  assert.equal(b.ok, true, b.output);
  assert.match(fs.readFileSync(path.join(root, 'src/app.js'), 'utf8'), /const port = 8080;/);
});

test('edit_file reports a whitespace-insensitive near match with the exact text to copy', async () => {
  setup();
  const r = await run('edit_file', { path: 'src/app.js', target: 'function start() {\nreturn port;\n}', replacement: 'x' });
  assert.equal(r.ok, false);
  assert.match(r.output, /target not found exactly — whitespace\/indentation differs/);
  assert.match(r.output, /lines 2-4/);
  assert.match(r.output, / {4}return port;/);
});

/* ---------------- prompt ---------------- */

test('system prompt teaches workflow, tool choice, thinking, and includes the environment', async () => {
  setup();
  const env = await prompts.collectEnvironment('proj');
  assert.match(env, /<environment>[\s\S]*src\/[\s\S]*app\.js[\s\S]*<\/environment>/);
  assert.ok(!env.includes('node_modules'));
  const build = prompts.buildSystemPrompt('proj', 'build', 'Use tabs.', { environment: env });
  for (const needle of ['# Workflow', '<think>', 'NEVER call read_file on a folder', 'search_files {"query"', 'Never repeat a call', '# Editing standards', 'BUILD MODE', '<environment>', 'Use tabs.']) {
    assert.ok(build.includes(needle), `missing: ${needle}`);
  }
  const plan = prompts.buildSystemPrompt('proj', 'plan', '', {});
  assert.match(plan, /PLAN MODE \(read-only\)/);
  assert.ok(!plan.includes('# Editing standards'));
  assert.ok(!plan.includes('inspect_image'), 'image guidance only when images are attached');
  // Kept compact for small-TPM free tiers (rough 4 chars/token).
  assert.ok(prompts.buildSystemPrompt('proj', 'build', '', {}).length < 9000);
});

/* ---------------- mandatory thinking ---------------- */

test('prompt makes the thinking block mandatory on every response, even for native reasoners', () => {
  const p = prompts.buildSystemPrompt('proj', 'build', '', {});
  assert.match(p, /Response format \(MANDATORY for every response\)/);
  assert.match(p, /including responses that only call tools/);
  assert.match(p, /Goal:[\s\S]*Known:[\s\S]*Missing:[\s\S]*Next:/);
  assert.match(p, /Even if you have built-in reasoning, still write this block/);
});

test('native reasoning and <think> text form ONE continuous thought before the answer', async () => {
  const chunks = [
    { choices: [{ delta: { reasoning: 'native thought. ' } }] },
    { choices: [{ delta: { content: '*[BUILD | SONNET -> m]*\n\n<think>Goal: x\nNext: answer</think>\n\nThe answer.' } }] },
    { choices: [{ delta: {}, finish_reason: 'stop' }] },
  ];
  const realFetch = global.fetch;
  global.fetch = async () => new Response(chunks.map(c => `data: ${JSON.stringify(c)}\n\n`).join(''), { status: 200 });
  try {
    const events = [];
    const gw = new gatewayMod.GatewayClient('http://x');
    const r = await gw.chatStream({ model: 'S', messages: [], stream: true }, t => events.push(['text', t]), undefined, t => events.push(['think', t]));
    const firstText = events.findIndex(e => e[0] === 'text');
    assert.ok(events.slice(firstText).every(e => e[0] === 'text'), 'no visible text between thought parts');
    assert.equal(events.filter(e => e[0] === 'think').map(e => e[1]).join(''), 'native thought. Goal: x\nNext: answer');
    assert.equal(r.content, '*[BUILD | SONNET -> m]*\n\nThe answer.', 'model label kept, placed before the answer');
  } finally { global.fetch = realFetch; }
});

test('tool-call-only responses with a thought show no stray label text', async () => {
  const chunks = [
    { choices: [{ delta: { content: '*[BUILD | SONNET -> m]*\n\n<think>Next: read app.js</think>' } }] },
    { choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'read_file', arguments: '{"path":"a"}' } }] }, finish_reason: 'tool_calls' }] },
  ];
  const realFetch = global.fetch;
  global.fetch = async () => new Response(chunks.map(c => `data: ${JSON.stringify(c)}\n\n`).join(''), { status: 200 });
  try {
    let visible = '';
    const r = await new gatewayMod.GatewayClient('http://x').chatStream({ model: 'S', messages: [], stream: true }, t => visible += t, undefined, () => {});
    assert.equal(visible, '');
    assert.equal(r.reasoning, 'Next: read app.js');
  } finally { global.fetch = realFetch; }
});

test('think reminder is added to the outgoing request only, and escalates after a skipped thought', async () => {
  const loopMod = load('src/loop.ts', 'intel-loop-bundle');
  setup();
  const bodies = [];
  let n = 0;
  const gateway = {
    url: 'http://localhost:4000', async completeTurn() {},
    async chatStream(body, onDelta, signal, onReasoning) {
      bodies.push(structuredClone(body));
      n++;
      if (n === 1) return { content: '', reasoning: '', tool_calls: [{ id: 't1', name: 'read_file', arguments: '{"path":"src/app.js"}' }], finish_reason: 'tool_calls' };
      onReasoning?.('Goal: done'); return { content: 'Done.', reasoning: 'Goal: done', tool_calls: [], finish_reason: 'stop' };
    }
  };
  const events = [];
  const agent = new loopMod.AgentLoop(gateway, m => events.push(m), () => 'build', () => 'proj', () => '');
  const result = await agent.send('Read app.js', [], 'SONNET');
  assert.equal(result.error, undefined);
  const firstLast = bodies[0].messages.at(-1);
  assert.match(firstLast.content, /^Read app\.js\n\n<system-reminder>Start your response with the <think> block/);
  const secondLast = bodies[1].messages.at(-1);
  assert.equal(secondLast.role, 'tool');
  assert.match(secondLast.content, /skipped the mandatory <think> block/);
  const history = agent.conversationSnapshot().messages;
  assert.ok(!JSON.stringify(history).includes('system-reminder'), 'reminders never persist in history');
  assert.ok(events.some(e => e.type === 'thinkingDelta') && events.some(e => e.type === 'thinkingDone'));
});
