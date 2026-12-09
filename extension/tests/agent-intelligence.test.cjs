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
const tools = load('src/tools/index.ts', 'intel-tools-bundle');
const reasoning = load('src/gateway/reasoning.ts', 'intel-reasoning-bundle');
const prompts = load('src/agent/prompts.ts', 'intel-prompts-bundle');
const gatewayMod = load('src/gateway/client.ts', 'intel-gateway-bundle');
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
  assert.match(big.output, /L450: function deepHelper — export function deepHelper\(\)/);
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
  assert.match(plan, /PLAN MODE \(no changes\)/);
  assert.match(plan, /run_command for commands that only look at things/);
  assert.ok(!plan.includes('# Editing standards'));
  assert.ok(!plan.includes('inspect_image'), 'image guidance only when images are attached');
  // Accuracy comes first (the user's rule): this is only a guard against accidental bloat, not a
  // target to compress the prompt to.
  assert.ok(prompts.buildSystemPrompt('proj', 'build', '', {}).length < 20000);
  // 0.16.33: Build mode works step by step: no second-opinion rule for Kairo (the button stays).
  for (const m of ['build', 'plan', 'teach']) assert.doesNotMatch(prompts.buildSystemPrompt('proj', m, '', {}), /second_opinion|# Second opinion/);
  // The project's verify command is named in bold (Build only); unknown → Kairo finds one and saves it.
  const withVerify = prompts.buildSystemPrompt('proj', 'build', '', { verify: ['npm run build'] });
  assert.match(withVerify, /\*\*This project's verify command: `npm run build` \(from \.kairo\/verify\.txt\)\. After you change code it must pass before you say the work is done\.\*\*/);
  assert.match(withVerify, /a bare `npx tsc` checks nothing/);
  assert.match(prompts.buildSystemPrompt('proj', 'build', '', { verify: [] }), /\*\*No verify command is saved for this project yet\*\*[\s\S]*"verify": true/);
  assert.doesNotMatch(prompts.buildSystemPrompt('proj', 'build', '', {}), /verify command/);
  assert.doesNotMatch(prompts.buildSystemPrompt('proj', 'plan', '', { verify: ['npm run build'] }), /verify command/);
});

test('prompt makes the agent codebase-aware: callers, conventions, checks, evidence, early stop, self-review', () => {
  const build = prompts.buildSystemPrompt('proj', 'build', '', {});
  for (const needle of ['# Understanding the codebase', 'find every caller', 'match its conventions', 'Ground everything in evidence', '# Context gathering', 'Stop when you can name the exact', '# Verification and self-review', 'never weaken or delete tests', '# Judgment', 'state the assumption', '<example>', 'Keep going until the task is fully resolved']) {
    assert.ok(build.includes(needle), `missing: ${needle}`);
  }
  const plan = prompts.buildSystemPrompt('proj', 'plan', '', {});
  assert.ok(plan.includes('# Understanding the codebase') && plan.includes('Trace the real call path'));
  assert.ok(!plan.includes('# Verification and self-review'), 'read-only modes get no edit/verify rules');
  assert.ok(!plan.includes('propose_plan'), 'the example adapts to plan mode');
  // Per-turn data comes after the stable instructions, project rules before the environment.
  const withData = prompts.buildSystemPrompt('proj', 'build', 'Use tabs.', { projectRules: '<project_rules>\nR\n</project_rules>', environment: '<environment>\nE\n</environment>' });
  assert.ok(withData.indexOf('# Gateway memory') < withData.indexOf('<project_rules>'));
  assert.ok(withData.indexOf('<project_rules>') < withData.indexOf('<environment>\nE'));
  assert.ok(withData.indexOf('<environment>\nE') < withData.indexOf('Use tabs.'));
});

test('project rules: AGENTS.md / CLAUDE.md / .kairo/rules are loaded, deduplicated, capped and cached', () => {
  const rules = load('src/agent/projectRules.ts', 'intel-rules-bundle');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kairo-rules-'));
  try {
    assert.equal(rules.loadProjectRules(dir), '');
    fs.writeFileSync(path.join(dir, 'AGENTS.md'), '# Rules\nRun npm test before finishing.\n');
    fs.writeFileSync(path.join(dir, 'CLAUDE.md'), '# Rules\nRun npm test before finishing.\n'); // duplicate copy
    fs.mkdirSync(path.join(dir, '.kairo', 'rules'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.kairo', 'rules', 'style.md'), 'Use tabs.');
    let text = rules.loadProjectRules(dir);
    assert.match(text, /^<project_rules>[\s\S]*## AGENTS\.md\n# Rules\nRun npm test[\s\S]*## \.kairo\/rules\/style\.md\nUse tabs\.[\s\S]*<\/project_rules>$/);
    assert.ok(!text.includes('## CLAUDE.md'), 'identical copies are included once');
    fs.writeFileSync(path.join(dir, '.cursorrules'), 'x'.repeat(20000));
    text = rules.loadProjectRules(dir);
    assert.match(text, /## \.cursorrules[\s\S]*truncated — read_file \.cursorrules/);
    assert.ok(text.length < rules.RULES_BUDGET + 600, 'total is capped');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/* ---------------- mandatory thinking ---------------- */

test('prompt makes thinking mandatory, adaptive (no double thinking) and uncapped', () => {
  const p = prompts.buildSystemPrompt('proj', 'build', '', {});
  assert.match(p, /Response format \(MANDATORY for every response\)/);
  assert.match(p, /including responses that only call tools/);
  assert.match(p, /Goal:[\s\S]*Known:[\s\S]*Missing:[\s\S]*Next:/);
  assert.match(p, /built-in reasoning\/thinking channel, that IS your thinking[\s\S]*do NOT repeat it in a <think> block/);
  assert.match(p, /Think as much as the step needs/);
  assert.ok(!/2-8 lines/.test(p), 'no length cap on thinking');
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
    assert.equal(r.content, 'The answer.', 'routing label removed from the visible answer');
    assert.equal(r.route.group, 'SONNET', 'routing label parsed into the route (shown as the model chip)');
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
  const loopMod = load('src/agent/loop.ts', 'intel-loop-bundle');
  setup();
  const bodies = [];
  let n = 0;
  const gateway = {
    url: 'http://localhost:4000', async completeTurn() {},
    async chatStream(body, onDelta, signal, onReasoning) {
      bodies.push(structuredClone(body));
      n++;
      if (n === 1) return { content: '', reasoning: '', nativeReasoning: false, tool_calls: [{ id: 't1', name: 'read_file', arguments: '{"path":"src/app.js"}' }], finish_reason: 'tool_calls' };
      onReasoning?.('Goal: done'); return { content: 'Done.', reasoning: 'Goal: done', nativeReasoning: false, tool_calls: [], finish_reason: 'stop' };
    }
  };
  const events = [];
  const agent = new loopMod.AgentLoop({ gateway, post: m => events.push(m), getMode: () => 'build', getRootName: () => 'proj' });
  const result = await agent.send('Read app.js', [], 'SONNET');
  assert.equal(result.error, undefined);
  const firstLast = bodies[0].messages.at(-1);
  assert.match(firstLast.content, /^Read app\.js\n\n<system-reminder>Think first — in your built-in reasoning if you have it, otherwise in a <think> block/);
  const secondLast = bodies[1].messages.at(-1);
  assert.equal(secondLast.role, 'tool');
  assert.match(secondLast.content, /skipped the mandatory thinking. Start THIS response with a <think> block/);
  const history = agent.conversationSnapshot().messages;
  assert.ok(!JSON.stringify(history).includes('system-reminder'), 'reminders never persist in history');
  assert.ok(events.some(e => e.type === 'thinkingDelta') && events.some(e => e.type === 'thinkingDone'));
});

/* ---------------- adaptive thinking ---------------- */

test('gateway client tells native reasoning apart from written <think> blocks', async () => {
  const realFetch = global.fetch;
  const stream = chunks => async () => new Response(chunks.map(c => `data: ${JSON.stringify(c)}\n\n`).join(''), { status: 200 });
  try {
    global.fetch = stream([{ choices: [{ delta: { reasoning: 'built-in thought' } }] }, { choices: [{ delta: { content: 'Hi' }, finish_reason: 'stop' }] }]);
    let r = await new gatewayMod.GatewayClient('http://x').chatStream({ model: 'S', messages: [], stream: true }, () => {}, undefined, () => {});
    assert.equal(r.nativeReasoning, true);
    global.fetch = stream([{ choices: [{ delta: { content: '<think>Goal: x</think>Hi' }, finish_reason: 'stop' }] }]);
    r = await new gatewayMod.GatewayClient('http://x').chatStream({ model: 'S', messages: [], stream: true }, () => {}, undefined, () => {});
    assert.equal(r.nativeReasoning, false);
    assert.equal(r.reasoning, 'Goal: x');
  } finally { global.fetch = realFetch; }
});

test('models with built-in reasoning are not asked for a second <think> block, and it is remembered per group', async () => {
  const loopMod = load('src/agent/loop.ts', 'intel-loop-native-bundle');
  setup();
  const bodies = [];
  let n = 0;
  const gateway = {
    url: 'http://localhost:4000', async completeTurn() {},
    async chatStream(body, onDelta, signal, onReasoning) {
      bodies.push(structuredClone(body)); n++;
      onReasoning?.('native'); 
      if (n === 1) return { content: '', reasoning: 'native', nativeReasoning: true, tool_calls: [{ id: 'r1', name: 'read_file', arguments: '{"path":"src/app.js"}' }], finish_reason: 'tool_calls' };
      return { content: 'Done.', reasoning: 'native', nativeReasoning: true, tool_calls: [], finish_reason: 'stop' };
    }
  };
  const agent = new loopMod.AgentLoop({ gateway, post: () => {}, getMode: () => 'plan', getRootName: () => 'proj' });
  await agent.send('Read app.js', [], 'OPUS');
  assert.match(bodies[1].messages.at(-1).content, /built-in reasoning \(no separate <think> block needed\)/);
  await agent.send('Again', [], 'OPUS');
  assert.match(bodies[2].messages.at(-1).content, /no separate <think> block needed/, 'second message starts already knowing');
  await agent.send('Other group', [], 'HAIKU');
  assert.match(bodies[3].messages.at(-1).content, /otherwise in a <think> block/, 'other groups are not assumed');
});

/* ---------------- research → plan → approval → act ---------------- */

function planAgent(script, { autoPlans = false, mode = 'build', planFirst = true } = {}) {
  const loopMod = load('src/agent/loop.ts', 'intel-loop-plan-bundle');
  const bodies = []; const events = []; let n = 0;
  const gateway = {
    url: 'http://localhost:4000', async completeTurn() {},
    async chatStream(body) {
      bodies.push(structuredClone(body));
      const step = script[n++];
      if (!step) return { content: 'Done.', reasoning: 'Goal: done', tool_calls: [], finish_reason: 'stop' };
      return { content: '', reasoning: 'Goal: x', tool_calls: step.map((c, i) => ({ id: `c${n}_${i}`, name: c[0], arguments: JSON.stringify(c[1]) })), finish_reason: 'tool_calls' };
    }
  };
  const agent = new loopMod.AgentLoop({ gateway, post: m => events.push(m), getMode: () => mode, getRootName: () => 'proj', getPermissions: () => ({ autoReads: true, autoEdits: autoPlans, autoTerminal: false, confirmDestructive: true, planFirst }), autoApproveMs: 10 });
  return { agent, bodies, events, toolMsgs: () => agent.conversationSnapshot().messages.filter(m => m.role === 'tool').map(m => m.content) };
}
const EDIT = ['edit_file', { path: 'src/app.js', target: 'const port = 3000;', replacement: 'const port = 4000;' }];
const PLAN = ['propose_plan', { summary: 'Change the port.', steps: ['src/app.js: set port to 4000'], files: ['src/app.js'] }];
const waitFor = async (pred) => { for (let i = 0; i < 200 && !pred(); i++) await new Promise(r => setTimeout(r, 5)); assert.ok(pred(), 'condition not reached'); };

test('build mode: editing before a plan is blocked, and the prompt/tools teach research → plan → act', async () => {
  setup();
  const { agent, bodies, toolMsgs } = planAgent([[EDIT]]);
  await agent.send('Change the port', [], 'SONNET');
  assert.match(toolMsgs()[0], /^Blocked: no accepted plan yet/);
  assert.match(fs.readFileSync(path.join(root, 'src', 'app.js'), 'utf8'), /3000/, 'file untouched');
  assert.ok(bodies[0].tools.some(t => t.function.name === 'propose_plan'));
  assert.match(bodies[0].messages[0].content, /# Workflow \(research → plan → act\)/);
  assert.match(bodies[0].messages.at(-1).content, /Before any file edit: research, then propose_plan/);
});

test('plan mode and staged builds do not get propose_plan', () => {
  assert.ok(!prompts.buildSystemPrompt('proj', 'plan', '', {}).includes('propose_plan'));
  assert.ok(!prompts.buildSystemPrompt('proj', 'build', '', { stage: true }).includes('research → plan → act'));
});

test('a read-only plan is shown and continues automatically without waiting', async () => {
  setup();
  const { agent, events, toolMsgs } = planAgent([[['propose_plan', { summary: 'Explain the server.', steps: ['read src/app.js'], files: [] }]], [['read_file', { path: 'src/app.js' }]]]);
  const r = await agent.send('Explain app.js', [], 'SONNET');
  assert.equal(r.error, undefined);
  const card = events.find(e => e.type === 'planProposal');
  assert.equal(card.kind, 'read'); assert.equal(card.status, 'read');
  assert.match(toolMsgs()[0], /only reads, so no approval is needed/);
  assert.ok(!events.some(e => e.type === 'toolStart' && e.name === 'propose_plan'), 'plan has its own card, not a tool row');
});

test('an editing plan waits for approval; a file outside the plan gets a one-click card (deny keeps it untouched)', async () => {
  setup();
  const { agent, events, toolMsgs } = planAgent([[PLAN], [EDIT, ['write_file', { path: 'src/other.js', content: 'x' }]]]);
  const running = agent.send('Change the port', [], 'SONNET');
  await waitFor(() => events.some(e => e.type === 'planProposal'));
  const card = events.find(e => e.type === 'planProposal');
  assert.equal(card.status, 'pending'); assert.deepEqual(card.files, ['src/app.js']);
  await new Promise(r => setTimeout(r, 20));
  assert.equal(toolMsgs().length, 0, 'nothing runs while waiting');
  agent.decidePlan(card.callId, true);
  await waitFor(() => events.some(e => e.type === 'approvalRequest'));
  const extra = events.find(e => e.type === 'approvalRequest');
  assert.equal(extra.kind, 'planFile'); assert.equal(extra.path, 'src/other.js');
  agent.approve(extra.callId, false);
  const r = await running;
  assert.equal(r.error, undefined);
  const out = toolMsgs();
  assert.match(out[0], /The user APPROVED the plan[\s\S]*Files: src\/app\.js/);
  assert.ok(!/Blocked/.test(out[1]), out[1]);
  assert.match(fs.readFileSync(path.join(root, 'src', 'app.js'), 'utf8'), /4000/);
  assert.match(out[2], /did not allow editing src\/other\.js[\s\S]*not in the approved plan/);
  assert.ok(!fs.existsSync(path.join(root, 'src', 'other.js')));
  assert.equal(events.filter(e => e.type === 'planProposal').length, 1, 'no second plan');
});

test('allowing an extra file lets the plan continue, and later edits of it do not ask again', async () => {
  setup();
  const OTHER1 = ['write_file', { path: 'src/other.js', content: 'one' }];
  const OTHER2 = ['write_file', { path: 'src/other.js', content: 'two' }];
  const { agent, events, toolMsgs } = planAgent([[PLAN], [EDIT, OTHER1], [OTHER2]], { autoPlans: true });
  const running = agent.send('Change the port', [], 'SONNET');
  await waitFor(() => events.some(e => e.type === 'approvalRequest'));
  agent.approve(events.find(e => e.type === 'approvalRequest').callId, true);
  const r = await running;
  assert.equal(r.error, undefined);
  assert.equal(events.filter(e => e.type === 'approvalRequest').length, 1, 'asked once for the file');
  assert.equal(fs.readFileSync(path.join(root, 'src', 'other.js'), 'utf8'), 'two');
  assert.ok(toolMsgs().every(m => !/Blocked|did not allow/.test(m)));
});

test('plan first OFF (default): Build edits without a plan; with auto-approve edits off each file asks once', async () => {
  setup();
  const EDIT2 = ['edit_file', { path: 'src/app.js', target: 'const port = 4000;', replacement: 'const port = 5000;' }];
  const { agent, bodies, events, toolMsgs } = planAgent([[EDIT], [EDIT2], [['write_file', { path: 'src/new.js', content: 'n' }]]], { planFirst: false });
  const running = agent.send('Change the port', [], 'SONNET');
  await waitFor(() => events.some(e => e.type === 'approvalRequest'));
  const first = events.find(e => e.type === 'approvalRequest');
  assert.equal(first.kind, 'file'); assert.equal(first.path, 'src/app.js');
  agent.approve(first.callId, true);
  await waitFor(() => events.filter(e => e.type === 'approvalRequest').length === 2);
  const second = events.filter(e => e.type === 'approvalRequest')[1];
  assert.equal(second.path, 'src/new.js', 'the second edit of app.js did not ask again');
  agent.approve(second.callId, false);
  const r = await running;
  assert.equal(r.error, undefined);
  assert.match(fs.readFileSync(path.join(root, 'src', 'app.js'), 'utf8'), /5000/);
  assert.ok(!fs.existsSync(path.join(root, 'src', 'new.js')));
  assert.match(toolMsgs()[2], /did not allow editing src\/new\.js/);
  assert.ok(!events.some(e => e.type === 'planProposal'));
  assert.ok(!bodies[0].tools.some(t => t.function.name === 'propose_plan'), 'no propose_plan tool');
  assert.doesNotMatch(bodies[0].messages[0].content, /research → plan → act/);
});

test('plan first OFF with auto-approve edits ON: Build edits after a short countdown, no clicks needed', async () => {
  setup();
  const { agent, events } = planAgent([[EDIT]], { planFirst: false, autoPlans: true });
  const r = await agent.send('Change the port', [], 'SONNET');
  assert.equal(r.error, undefined);
  const card = events.find(e => e.type === 'approvalRequest');
  assert.equal(card.kind, 'file');
  const countdown = events.find(e => e.type === 'approvalCountdown' && e.callId === card.callId);
  assert.ok(countdown && countdown.until > 0, 'the card counted down');
  assert.ok(events.some(e => e.type === 'autoApproved' && e.callId === card.callId), 'then went ahead by itself');
  assert.ok(!events.some(e => e.type === 'planProposal'));
  assert.match(fs.readFileSync(path.join(root, 'src', 'app.js'), 'utf8'), /4000/);
});

test('requesting changes sends the feedback back; rejecting blocks edits', async () => {
  setup();
  const { agent, events, toolMsgs } = planAgent([[PLAN], [PLAN], [EDIT]]);
  const running = agent.send('Change the port', [], 'SONNET');
  await waitFor(() => events.filter(e => e.type === 'planProposal').length === 1);
  agent.decidePlan(events.filter(e => e.type === 'planProposal')[0].callId, false, 'Use 5000 instead');
  await waitFor(() => events.filter(e => e.type === 'planProposal').length === 2);
  agent.decidePlan(events.filter(e => e.type === 'planProposal')[1].callId, false);
  await running;
  const out = toolMsgs();
  assert.match(out[0], /asked for changes: "Use 5000 instead"[\s\S]*call propose_plan again/);
  assert.match(out[1], /rejected the plan. Do not edit any files/);
  assert.match(out[2], /^Blocked: no accepted plan yet/);
  assert.match(fs.readFileSync(path.join(root, 'src', 'app.js'), 'utf8'), /3000/);
});

test('with auto-approve on, an editing plan is shown, counts down and is carried out without a click', async () => {
  setup();
  const { agent, events, toolMsgs } = planAgent([[PLAN], [EDIT]], { autoPlans: true });
  const r = await agent.send('Change the port', [], 'SONNET');
  assert.equal(r.error, undefined);
  const plan = events.find(e => e.type === 'planProposal');
  assert.equal(plan.status, 'pending');
  assert.ok(events.some(e => e.type === 'approvalCountdown' && e.callId === plan.callId && e.until));
  assert.ok(events.some(e => e.type === 'autoApproved' && e.callId === plan.callId));
  assert.match(toolMsgs()[0], /auto-approved/);
  assert.match(fs.readFileSync(path.join(root, 'src', 'app.js'), 'utf8'), /4000/);
  assert.match(prompts.buildSystemPrompt('proj', 'build', '', { autoPlans: true, planFirst: true }), /auto-approve on/);
});

test('stopping while a plan waits unblocks the loop without editing', async () => {
  setup();
  const { agent, events } = planAgent([[PLAN], [EDIT]]);
  const running = agent.send('Change the port', [], 'SONNET');
  await waitFor(() => events.some(e => e.type === 'planProposal'));
  agent.stop();
  const r = await running;
  assert.equal(r.error, undefined);
  assert.match(fs.readFileSync(path.join(root, 'src', 'app.js'), 'utf8'), /3000/);
});

test('propose_plan arguments from weak models are repaired; bad plans get actionable errors', () => {
  const p = tools.prepareToolCall('create_plan', JSON.stringify({ description: 'Fix it', plan: '1. edit a\n2. test', files_to_change: 'src/a.ts, src/b.ts' }));
  assert.equal(p.name, 'propose_plan');
  assert.equal(p.error, undefined);
  assert.deepEqual(p.args.steps, ['edit a', 'test']);
  assert.deepEqual(p.args.files, ['src/a.ts', 'src/b.ts']);
  const loopMod = load('src/agent/loop.ts', 'intel-loop-parse-bundle');
  assert.match(loopMod.parsePlanProposal(JSON.stringify({ summary: 'x', steps: [], files: [] })).error, /1-30 concrete steps/);
  assert.match(loopMod.parsePlanProposal(JSON.stringify({ summary: 'x', steps: ['a'], files: ['src/*.ts'] })).error, /no wildcards/);
  assert.deepEqual(loopMod.parsePlanProposal(JSON.stringify({ summary: 'x', steps: ['a'], files: ['./src\\a.ts'] })).plan.files, ['src/a.ts']);
});
