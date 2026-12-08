// Supabase in the agent loop: tool groups loaded on demand, approvals for changes, Plan mode
// read-only, per-project auto-allow, and workspace files turned into uploads.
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

let root;
const vscode = { workspace: { isTrusted: true, get workspaceFolders() { return [{ uri: { fsPath: root } }]; }, textDocuments: [], getConfiguration: () => ({ get: (_k, d) => d }) }, Uri: { file: (p) => ({ fsPath: p }) } };
const originalLoad = Module._load;
Module._load = function (request, parent, isMain) { if (request === 'vscode') return vscode; return originalLoad.call(this, request, parent, isMain); };
const { AgentLoop, prepareSupabaseCall } = load('src/agent/loop.ts', 'kairo-loop-supabase-bundle');
const sbTools = load('src/agent/supabaseTools.ts', 'kairo-supabase-tools-bundle');

let gatewayTools;
test.before(async () => { gatewayTools = await import(path.resolve(__dirname, '../../src/supabase/tools.js')); });

const PROJECT = { ref: 'abcdefghijklmnop', name: 'Shop' };

/** A loop with a fake gateway whose Supabase answers come from the real gateway tool module. */
function makeLoop(script, { mode = 'build', choice = { connectionId: 'sb_1', project: PROJECT, autoAllow: false }, decide = () => ({ approved: true }), permissions = {} } = {}) {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'kairo-sb-'));
  sbTools._resetSupabaseToolCache();
  const events = []; const bodies = []; const sbCalls = []; const autoAllowSet = [];
  let current = choice;
  let agent;
  const gateway = {
    url: 'http://localhost:4000',
    async completeTurn() {},
    async supabase(method, p, body) {
      sbCalls.push({ method, path: p, body: body && structuredClone(body) });
      if (p === '/tools') return { ok: true, ...gatewayTools.toolDefinitions() };
      if (p === '/describe') return { ok: true, ...gatewayTools.describeCall(body.tool, body.args) };
      if (p === '/call') return { ok: true, output: `ran ${body.tool}` };
      throw new Error(`unexpected ${p}`);
    },
    async chatStream(body) {
      bodies.push(structuredClone(body));
      const step = script[bodies.length - 1];
      if (!step) return { content: 'Done.', tool_calls: [], finish_reason: 'stop' };
      return { content: '', tool_calls: step.map((c, i) => ({ id: `c${bodies.length}_${i}`, name: c[0], arguments: JSON.stringify(c[1]) })), finish_reason: 'tool_calls' };
    },
  };
  agent = new AgentLoop({
    gateway,
    post: (m) => {
      events.push(m);
      if (m.type === 'approvalRequest') { const d = decide(m); setImmediate(() => agent.approve(m.callId, d.approved, d.scope)); }
    },
    getMode: () => mode,
    getRootName: () => 'workspace',
    getPermissions: () => ({ autoReads: true, autoEdits: true, autoTerminal: false, confirmDestructive: true, planFirst: false, ...permissions }),
    getSupabase: () => current,
    setSupabaseAutoAllow: (on) => { autoAllowSet.push(on); current = { ...current, autoAllow: on }; },
  });
  return { agent, events, bodies, sbCalls, autoAllowSet };
}
const toolNames = (body) => (body.tools || []).map((t) => t.function.name);
const loaderOf = (body) => (body.tools || []).find((t) => t.function.name === 'load_tools');
const toolResult = (body, name) => body.messages.filter((m) => m.role === 'tool').map((m) => m.content).find((c) => name.test(c));

test('groups are listed by name until loaded; reads run without asking; changes ask and "always allow" sticks to the project', async () => {
  const seen = [];
  const { agent, events, bodies, sbCalls, autoAllowSet } = makeLoop([
    [['load_tools', { names: ['supabase:database'] }]],
    [['supabase_query', { sql: 'select * from public.orders limit 5' }]],
    [['supabase_execute', { sql: "insert into public.orders(total) values (10) returning id", summary: 'Add a test order' }]],
    [['supabase_execute', { sql: "insert into public.orders(total) values (20)", summary: 'Add another' }]],
  ], { decide: (m) => { seen.push(m); return { approved: true, scope: 'project' }; } });
  const r = await agent.send('add test orders', [], 'SONNET', { turnId: 'T1' });
  assert.equal(r.error, undefined);
  // 1st call: no Supabase tool in full, groups offered in load_tools with the project named.
  assert.ok(!toolNames(bodies[0]).some((n) => n.startsWith('supabase_')));
  const loader = loaderOf(bodies[0]);
  assert.match(loader.function.description, /supabase:database/);
  assert.match(loader.function.description, /Supabase project "Shop" is connected/);
  assert.ok(loader.function.parameters.properties.names.items.enum.includes('supabase:storage'));
  // After loading: the database group in full, others still by name.
  assert.ok(toolNames(bodies[1]).includes('supabase_execute'));
  assert.ok(toolNames(bodies[1]).includes('supabase_overview'));
  assert.ok(!toolNames(bodies[1]).includes('supabase_storage'));
  assert.ok(!loaderOf(bodies[1]).function.parameters.properties.names.items.enum.includes('supabase:database'));
  assert.match(toolResult(bodies[1], /^Loaded/), /supabase:database \(supabase_overview, /);
  // The read ran without a card; the first change asked; "always allow" made the second run without one.
  assert.equal(seen.length, 1);
  assert.equal(seen[0].kind, 'supabase');
  assert.equal(seen[0].supabase.title, 'Add a test order');
  assert.equal(seen[0].supabase.project, 'Shop');
  assert.match(seen[0].supabase.detail, /insert into public.orders/);
  assert.deepEqual(autoAllowSet, [true]);
  const calls = sbCalls.filter((c) => c.path === '/call');
  assert.deepEqual(calls.map((c) => c.body.tool), ['supabase_query', 'supabase_execute', 'supabase_execute']);
  assert.deepEqual(calls[0].body, { connection: 'sb_1', project: PROJECT.ref, tool: 'supabase_query', args: { sql: 'select * from public.orders limit 5' } });
  assert.ok(!events.some((e) => e.type === 'notice'), 'no warning notices');
});

test('risky changes still ask with auto-allow on (destructive confirmation), and a denial changes nothing', async () => {
  const seen = [];
  const { agent, bodies, sbCalls } = makeLoop([
    [['supabase_execute', { sql: 'delete from public.orders', summary: 'Clear all orders' }]],
  ], { choice: { connectionId: 'sb_1', project: PROJECT, autoAllow: true }, decide: (m) => { seen.push(m); return { approved: false }; } });
  await agent.send('clear orders', [], 'SONNET', { turnId: 'T1' });
  assert.equal(seen.length, 1);
  assert.ok(seen[0].supabase.risks.some((x) => /every row/.test(x)));
  assert.ok(!sbCalls.some((c) => c.path === '/call'), 'denied: not run');
  assert.match(toolResult(bodies[1], /did not allow/), /Nothing was changed/);
});

test('auto-allow on: a safe change runs without a card', async () => {
  const seen = [];
  const { agent, sbCalls } = makeLoop([[['supabase_execute', { sql: 'update public.orders set total = 1 where id = 3', summary: 'Fix order 3' }]]],
    { choice: { connectionId: 'sb_1', project: PROJECT, autoAllow: true }, decide: (m) => { seen.push(m); return { approved: true }; } });
  await agent.send('fix', [], 'SONNET', { turnId: 'T1' });
  assert.equal(seen.length, 0);
  assert.equal(sbCalls.filter((c) => c.path === '/call').length, 1);
});

test('Plan mode reads Supabase but never changes it', async () => {
  const { agent, bodies, sbCalls } = makeLoop([
    [['load_tools', { names: ['supabase:database', 'supabase:storage'] }]],
    [['supabase_overview', {}], ['supabase_storage', { action: 'delete', bucket: 'avatars', path: 'a.png' }], ['supabase_execute', { sql: 'delete from x', summary: 'x' }]],
  ], { mode: 'plan' });
  await agent.send('look at my db', [], 'SONNET', { turnId: 'T1' });
  assert.ok(toolNames(bodies[1]).includes('supabase_overview'));
  assert.ok(toolNames(bodies[1]).includes('supabase_storage'), 'mixed tools stay (reads allowed)');
  assert.ok(!toolNames(bodies[1]).includes('supabase_execute'), 'change-only tools are not offered');
  assert.match(loaderOf(bodies[0]).function.description, /read-only/);
  assert.deepEqual(sbCalls.filter((c) => c.path === '/call').map((c) => c.body.tool), ['supabase_overview']);
  const results = bodies[2].messages.filter((m) => m.role === 'tool').map((m) => m.content).slice(-3);
  assert.equal(results[0], 'ran supabase_overview');
  assert.match(results[1], /^Plan mode is read-only: Supabase changes run only in Build mode/);
  assert.match(results[2], /^Plan mode is read-only: Supabase changes run only in Build mode/);
});

test('upload from a workspace file sends its bytes and type; files outside the workspace are refused', async () => {
  const { agent, bodies, sbCalls } = makeLoop([
    [['supabase_storage', { action: 'upload', bucket: 'public', path: 'img/logo.png', file: 'assets/logo.png' }]],
    [['supabase_storage', { action: 'upload', bucket: 'public', path: 'x', file: '../../etc/passwd' }]],
  ], { choice: { connectionId: 'sb_1', project: PROJECT, autoAllow: true } });
  fs.mkdirSync(path.join(root, 'assets'));
  fs.writeFileSync(path.join(root, 'assets', 'logo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  await agent.send('upload the logo', [], 'SONNET', { turnId: 'T1' });
  const call = sbCalls.find((c) => c.path === '/call');
  assert.equal(call.body.args.content_base64, Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString('base64'));
  assert.equal(call.body.args.content_type, 'image/png');
  assert.equal(call.body.args.file, undefined);
  assert.equal(sbCalls.filter((c) => c.path === '/call').length, 1);
  assert.match(toolResult(bodies[2], /escapes workspace/), /supabase_storage/);
  // The model's history keeps its own small arguments, not the file bytes.
  assert.ok(!JSON.stringify(bodies[2].messages).includes(call.body.args.content_base64));
});

test('Edge Function deploy reads the files with names relative to the function folder', () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'kairo-sb-'));
  fs.mkdirSync(path.join(root, 'supabase', 'functions', 'hello', 'lib'), { recursive: true });
  fs.writeFileSync(path.join(root, 'supabase', 'functions', 'hello', 'index.ts'), 'Deno.serve(() => new Response("hi"))');
  fs.writeFileSync(path.join(root, 'supabase', 'functions', 'hello', 'lib', 'x.ts'), 'export const x = 1');
  const r = sbTools.expandSupabaseFiles('supabase_edge_function', { action: 'deploy', slug: 'hello', files: ['supabase/functions/hello/index.ts', './supabase/functions/hello/lib/x.ts'] }, (p) => path.join(root, p));
  assert.deepEqual(r.args.file_contents.map((f) => f.name), ['index.ts', 'lib/x.ts']);
  assert.equal(r.args.files, undefined);
  assert.match(sbTools.expandSupabaseFiles('supabase_edge_function', { action: 'deploy', slug: 'hello', files: ['nope.ts'] }, (p) => path.join(root, p)).error, /File not found/);
  assert.match(sbTools.expandSupabaseFiles('supabase_edge_function', { action: 'deploy', slug: 'hello' }, (p) => p).error, /needs "files"/);
});

test('without a Supabase project: no Supabase tools and a clear message if one is called', async () => {
  const { agent, bodies, sbCalls } = makeLoop([[['supabase_query', { sql: 'select 1' }]]], { choice: null });
  await agent.send('query', [], 'SONNET', { turnId: 'T1' });
  assert.ok(!JSON.stringify(bodies[0].tools).includes('supabase'));
  assert.equal(sbCalls.length, 0);
  assert.match(toolResult(bodies[1], /Supabase is not connected/), /Settings → Supabase/);
});

test('plan stages get no Supabase tools', async () => {
  const { agent, bodies, sbCalls } = makeLoop([]);
  await agent.send('stage work', [], 'SONNET', { turnId: 'T1', stage: true, stageNumber: 1, allowedPaths: [] });
  assert.ok(!JSON.stringify(bodies[0].tools || []).includes('supabase'));
  assert.equal(sbCalls.length, 0);
});

test('prepareSupabaseCall keeps arguments and reports bad JSON', () => {
  assert.deepEqual(prepareSupabaseCall('supabase_query', '{"sql":"select 1"}'), { name: 'supabase_query', args: { sql: 'select 1' } });
  assert.match(prepareSupabaseCall('supabase_query', '{bad').error, /not valid JSON/);
  assert.match(prepareSupabaseCall('supabase_query', '[1]').error, /JSON object/);
});
