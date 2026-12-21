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

let root, active;
const vscode = {
  Uri: { file: (p) => ({ fsPath: p }) },
  Range: class { constructor(start, end) { this.start = start; this.end = end; } },
  WorkspaceEdit: class { replace(uri, range, text) { this.uri = uri; this.text = text; } },
  workspace: {
    isTrusted: true, get workspaceFolders() { return [{ uri: { fsPath: root } }]; }, textDocuments: [],
    getConfiguration: () => ({ get: (_k, d) => d }),
    async openTextDocument(uri) {
      let content = fs.readFileSync(uri.fsPath, 'utf8');
      active = { uri, isDirty: false, getText: () => content, positionAt: n => n,
        setText(value) { content = value; }, async save() { fs.writeFileSync(uri.fsPath, content); return true; } };
      return active;
    },
    async applyEdit(edit) { active.setText(edit.text); return true; },
  },
};
const originalLoad = Module._load;
Module._load = function (request, parent, isMain) { if (request === 'vscode') return vscode; return originalLoad.call(this, request, parent, isMain); };
const { AgentLoop, prepareSupabaseCall } = load('src/agent/loop.ts', 'kairo-loop-supabase-bundle');
const sbTools = load('src/agent/supabaseTools.ts', 'kairo-supabase-tools-bundle');

let gatewayTools;
test.before(async () => { gatewayTools = await import(path.resolve(__dirname, '../../src/supabase/tools.js')); });

const PROJECT = { ref: 'abcdefghijklmnop', name: 'Shop' };

/** A loop with a fake gateway whose Supabase answers come from the real gateway tool module. */
function makeLoop(script, { mode = 'build', choice = { connectionId: 'sb_1', project: PROJECT, autoAllow: false }, decide = () => ({ approved: true }), permissions = {}, call, saveChange, complete, onEvent } = {}) {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'kairo-sb-'));
  sbTools._resetSupabaseToolCache();
  const events = []; const bodies = []; const sbCalls = []; const autoAllowSet = [];
  let current = choice;
  let agent;
  const gateway = {
    url: 'http://localhost:4000',
    async completeTurn() {},
    ...(complete ? { complete } : {}),
    async supabase(method, p, body) {
      sbCalls.push({ method, path: p, body: body && structuredClone(body) });
      if (p === '/tools') return { ok: true, ...gatewayTools.toolDefinitions() };
      if (p === '/describe') return { ok: true, ...gatewayTools.describeCall(body.tool, body.args) };
      if (p === '/call') return call ? call(body) : { ok: true, output: `ran ${body.tool}` };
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
      if (onEvent) setImmediate(() => onEvent(m, agent));
      if (m.type === 'approvalRequest') { const d = decide(m); if (d) setImmediate(() => agent.approve(m.callId, d.approved, d.scope, d.feedback)); }
    },
    getMode: () => mode,
    getRootName: () => 'workspace',
    getPermissions: () => ({ autoReads: true, autoEdits: true, autoTerminal: false, confirmDestructive: true, planFirst: false, ...permissions }),
    getSupabase: () => current,
    setSupabaseAutoAllow: (on) => { autoAllowSet.push(on); current = { ...current, autoAllow: on }; },
    autoApproveMs: 10,
    ...(saveChange ? { saveSupabaseChange: (c) => saveChange(c, root) } : {}),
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
  ], { decide: (m) => { seen.push(m); return seen.length === 1 ? { approved: true, scope: 'project' } : null; } });
  const r = await agent.send('add test orders', [], 'SONNET', { turnId: 'T1' });
  assert.equal(r.error, undefined);
  // 1st call: only supabase_map in full (needed before any database work), groups offered in load_tools with the project named.
  assert.deepEqual(toolNames(bodies[0]).filter((n) => n.startsWith('supabase_')), ['supabase_map']);
  const loader = loaderOf(bodies[0]);
  assert.match(loader.function.description, /supabase:database/);
  assert.match(loader.function.description, /Supabase project "Shop" is connected/);
  assert.ok(loader.function.parameters.properties.names.items.enum.includes('supabase:storage'));
  // After loading: the database group in full, others still by name.
  assert.ok(toolNames(bodies[1]).includes('supabase_execute'));
  assert.ok(toolNames(bodies[1]).includes('supabase_overview'));
  assert.ok(!toolNames(bodies[1]).includes('supabase_storage'));
  assert.ok(!loaderOf(bodies[1]).function.parameters.properties.names.items.enum.includes('supabase:database'));
  assert.match(toolResult(bodies[1], /^Loaded/), /supabase:database \(supabase_map, supabase_overview, /);
  // The read ran without a card; the first change asked; "always allow" made the second go ahead after a countdown.
  assert.equal(seen.length, 2);
  assert.ok(!events.some((e) => e.type === 'autoApproved' && e.callId === seen[0].callId), 'the first was allowed by hand');
  assert.ok(events.some((e) => e.type === 'autoApproved' && e.callId === seen[1].callId), 'the second went ahead by itself');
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

test('auto-allow on: a safe change shows its card and runs after the countdown without a click', async () => {
  const seen = [];
  const { agent, events, sbCalls } = makeLoop([[['supabase_execute', { sql: 'update public.orders set total = 1 where id = 3', summary: 'Fix order 3' }]]],
    { choice: { connectionId: 'sb_1', project: PROJECT, autoAllow: true }, decide: (m) => { seen.push(m); return null; } });
  await agent.send('fix', [], 'SONNET', { turnId: 'T1' });
  assert.equal(seen.length, 1, 'the card is shown');
  assert.ok(events.some((e) => e.type === 'approvalCountdown' && e.callId === seen[0].callId && e.until));
  assert.ok(events.some((e) => e.type === 'autoApproved' && e.callId === seen[0].callId));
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

const { SupabaseChanges } = load('src/host/supabaseChanges.ts', 'kairo-supabase-changes-bundle');
const change = (id, extra = {}) => ({
  record: { v: 1, id, at: '2026-12-04T10:00:00.000Z', project: PROJECT.ref, tool: 'supabase_migration', title: 'Add status', undoable: true, notes: [], rows: [], ...extra },
  sig: 'a'.repeat(64), lines: ['Table public.orders: added column status'],
});

test('changes are backed up in the workspace: backup file kept out of git, migration file, card says it can be undone', async () => {
  const cards = [];
  const { agent, bodies } = makeLoop([
    [['load_tools', { names: ['supabase:schema'] }]],
    [['supabase_migration', { name: 'add_status', sql: 'alter table public.orders add column status text;', summary: 'Add a status column' }]],
  ], {
    decide: (m) => { cards.push(m); return { approved: true }; },
    call: () => ({ ok: true, output: 'Applied migration "add_status".', change: change('chg_test_1', { migration: { version: '20261204100000', name: 'add_status', sql: 'alter table public.orders add column status text;' } }) }),
    saveChange: (c, r) => new SupabaseChanges(() => r).save(c).then((x) => (x && x.migrationFile ? `Migration file: ${x.migrationFile}` : '')),
  });
  const r = await agent.send('add a status column', [], 'SONNET', { turnId: 'T9' });
  assert.equal(r.error, undefined);
  assert.equal(cards[0].supabase.undoable, true);
  assert.match(toolResult(bodies.at(-1), /add_status/), /Migration file: supabase\/migrations\/20261204100000_add_status\.sql/);
  const dir = path.join(root, '.kairo/db-backups');
  assert.match(fs.readFileSync(path.join(dir, '.gitignore'), 'utf8'), /^\*$/m);
  const files = fs.readdirSync(dir).filter((f) => /chg_test_1\.json$/.test(f));
  assert.equal(files.length, 1);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, files[0]), 'utf8')).sig, 'a'.repeat(64));
  const mig = fs.readFileSync(path.join(root, 'supabase/migrations/20261204100000_add_status.sql'), 'utf8');
  assert.match(mig, /^-- Add status\n-- Applied by Kairo to project abcdefghijklmnop/);
  assert.match(mig, /alter table public\.orders add column status text;\n$/);
});

test('a failed backup save does not hide that the change happened', async () => {
  const { agent, bodies } = makeLoop([
    [['load_tools', { names: ['supabase:database'] }]],
    [['supabase_execute', { sql: 'delete from public.orders where id = 1', summary: 'Remove order 1' }]],
  ], {
    call: () => ({ ok: true, output: 'Done.', change: change('chg_test_2') }),
    saveChange: async () => { throw new Error('disk full'); },
  });
  await agent.send('remove order 1', [], 'SONNET', { turnId: 'T10' });
  const out = toolResult(bodies.at(-1), /disk full/);
  assert.match(out, /^Done\.\n\(Kairo could not save the backup file, so this change can't be undone from Kairo: disk full\)/);
});

test('changes list: newest first per project, undo and undo-of-undo states, bad ids refused, migration files never overwritten', async () => {
  const r = fs.mkdtempSync(path.join(os.tmpdir(), 'kairo-chg-'));
  const store = new SupabaseChanges(() => r);
  await store.save(change('chg_mka1_0a1b2c'));
  await store.save({ ...change('chg_mkb2_0a1b2c'), record: { ...change('chg_mkb2_0a1b2c').record, project: 'otherprojectxx' } });
  await store.save(change('chg_mkc3_0a1b2c', { title: 'Second', migration: { version: '20261204100001', name: 'x', sql: 'select 1;' } }));
  fs.writeFileSync(path.join(r, 'supabase/migrations/20261204100001_x.sql'), 'mine');
  await store.save(change('chg_mkc4_0a1b2c', { migration: { version: '20261204100001', name: 'x', sql: 'select 2;' } }));
  assert.equal(fs.readFileSync(path.join(r, 'supabase/migrations/20261204100001_x.sql'), 'utf8'), 'mine');
  let list = await store.list(PROJECT.ref);
  assert.deepEqual(list.map((c) => c.id), ['chg_mkc4_0a1b2c', 'chg_mkc3_0a1b2c', 'chg_mka1_0a1b2c']);
  assert.deepEqual(list[2].lines, ['Table public.orders: added column status']);
  await store.save(change('chg_mku5_0a1b2c', { undoOf: 'chg_mka1_0a1b2c', title: 'Undo: Add status' }));
  await store.markUndone('chg_mka1_0a1b2c', 'chg_mku5_0a1b2c');
  list = await store.list(PROJECT.ref);
  assert.equal(list.find((c) => c.id === 'chg_mka1_0a1b2c').undoneBy, 'chg_mku5_0a1b2c');
  assert.equal(list.find((c) => c.id === 'chg_mku5_0a1b2c').undoOf, 'chg_mka1_0a1b2c');
  await store.markUndone('chg_mku5_0a1b2c', 'chg_mkr6_0a1b2c'); // undoing the undo brings the change back
  list = await store.list(PROJECT.ref);
  assert.equal(list.find((c) => c.id === 'chg_mka1_0a1b2c').undoneBy, undefined);
  assert.equal((await store.load('chg_mka1_0a1b2c')).sig, 'a'.repeat(64));
  assert.equal(await store.load('../../etc/passwd'), null);
  assert.equal(await store.save({ record: { id: '../evil' }, sig: 'x' }), null);
});

// ---- 0.16.27: second try after a failure, results on approved cards, second opinion ----
const sqlFromCall = (body) => String(body.args && body.args.sql || '');

test('a change that failed: the card says so, and the next try says "Try 2", the error and what changed', async () => {
  const bad = "update public.seller_bank_accounts set is_primary = true where seller_id = auth.uid() order by created_at limit 1";
  const good = "update public.seller_bank_accounts set is_primary = true where id = (select id from public.seller_bank_accounts where seller_id = auth.uid() order by created_at limit 1)";
  let calls = 0;
  const { agent, events, bodies } = makeLoop([
    [['load_tools', { names: ['supabase:database'] }]],
    [['supabase_execute', { sql: bad, summary: 'Make the oldest account primary' }]],
    [['supabase_execute', { sql: good, summary: 'Make the oldest account primary' }]],
  ], { permissions: { autoReview: false }, call: (body) => { calls++; if (/order by created_at limit 1$/.test(sqlFromCall(body))) throw new Error('syntax error at or near "order"'); return { ok: true, output: 'UPDATE 1' }; } });
  const r = await agent.send('make the oldest bank account primary', [], 'SONNET', { turnId: 'T9' });
  assert.equal(r.error, undefined);
  assert.equal(calls, 2);
  const cards = events.filter((e) => e.type === 'approvalRequest');
  assert.equal(cards.length, 2);
  assert.equal(cards[0].supabase.retry, undefined, 'the first try is not a retry');
  const retry = cards[1].supabase.retry;
  assert.ok(retry, 'the second card is marked as a new try');
  assert.equal(retry.attempt, 2);
  assert.match(retry.error, /syntax error at or near "order"/);
  assert.ok(retry.changes.some((c) => c.op === '-' && /order by created_at limit 1$/.test(c.text)), 'shows the removed line');
  assert.ok(retry.changes.some((c) => c.op === '+' && /where id = \(select id/.test(c.text)), 'shows the added line');
  const results = events.filter((e) => e.type === 'approvalResult');
  assert.equal(results.length, 2, 'each approved card gets its result');
  assert.equal(results[0].callId, cards[0].callId);
  assert.equal(results[0].ok, false);
  assert.match(results[0].text, /syntax error/);
  assert.equal(results[1].ok, true);
  // The model is told too (nothing saved, fix and retry).
  assert.match(toolResult(bodies[2], /failed/), /nothing from it was saved/);
});

test('a later change after a success is not marked as a retry', async () => {
  let n = 0;
  const { agent, events } = makeLoop([
    [['load_tools', { names: ['supabase:database'] }]],
    [['supabase_execute', { sql: "insert into public.orders(total) values (1)", summary: 'one' }]],
    [['supabase_execute', { sql: "insert into public.orders(total) values (2)", summary: 'two' }]],
    [['supabase_execute', { sql: "insert into public.orders(total) values (3)", summary: 'three' }]],
  ], { permissions: { autoReview: false }, call: () => { n++; if (n === 1) throw new Error('boom'); return { ok: true, output: 'ok' }; } });
  await agent.send('add orders', [], 'SONNET', { turnId: 'T10' });
  const cards = events.filter((e) => e.type === 'approvalRequest');
  assert.equal(cards.length, 3);
  assert.equal(cards[1].supabase.retry.attempt, 2);
  assert.equal(cards[2].supabase.retry, undefined, 'the try after a success starts fresh');
});

test('sensitive SQL keeps approval and gets one background review only after the completed turn', async () => {
  const sql = 'create function public.f() returns int language sql security definer as $$ select 1 $$';
  const calls = [];
  const { agent, events, sbCalls } = makeLoop([
    [['load_tools', { names: ['supabase:database'] }]],
    [['supabase_execute', { sql, summary: 'Add function' }]],
  ], {
    decide: () => ({ approved: true }),
    complete: async (model, messages) => { calls.push({ model, messages }); return { text: '{"verdict":"issues","summary":"Check caller authorization.","issues":[{"severity":"high","problem":"Definer has no caller check","fix":"Verify auth.uid()"}]}' }; },
  });
  await agent.send('add function safely', [], 'OPUS', { turnId: 'T11' });
  await new Promise((r) => setImmediate(r));
  const card = events.find((e) => e.type === 'approvalRequest');
  assert.equal(card.review, undefined);
  assert.ok(sbCalls.some((c) => c.path === '/call'), 'approval remains required and the approved action ran');
  assert.equal(calls.length, 1); assert.equal(calls[0].model, 'SONNET');
  assert.match(calls[0].messages[1].content, /security definer/i);
  assert.ok(events.findIndex((e) => e.type === 'chatEnd') < events.findIndex((e) => e.type === 'turnReview' && e.review.status === 'running'));
  assert.equal(events.find((e) => e.type === 'turnReview' && e.review.status === 'done').review.verdict, 'issues');
  assert.ok(!events.some((e) => e.type === 'reviewResult'), 'no automatic per-step review');
});

test('second opinion: off for ordinary changes, on demand from the button, errors are shown, finished cards refuse', async () => {
  let reviewed = 0; let callId;
  const { agent, events } = makeLoop([
    [['load_tools', { names: ['supabase:database'] }]],
    [['supabase_execute', { sql: "insert into public.orders(total) values (10)", summary: 'Add a test order' }]],
  ], {
    permissions: { autoReview: false },
    decide: () => null,
    complete: async () => { reviewed++; if (reviewed === 1) throw new Error('all models failed'); return { text: '{"verdict":"ok","summary":"Fine.","issues":[]}' }; },
    onEvent: async (m, agent) => {
      if (m.type === 'approvalRequest') { callId = m.callId; await agent.review(m.callId); await agent.review(m.callId); agent.approve(m.callId, true); }
    },
  });
  await agent.send('add a test order', [], 'SONNET', { turnId: 'T12' });
  const card = events.find((e) => e.type === 'approvalRequest');
  assert.equal(card.review, undefined, 'an ordinary insert is not reviewed automatically');
  const results = events.filter((e) => e.type === 'reviewResult' && e.status !== 'running');
  assert.equal(results[0].status, 'error');
  assert.match(results[0].error, /all models failed/);
  assert.equal(results[1].status, 'done');
  assert.equal(results[1].verdict, 'ok');
  assert.ok(events.filter((e) => e.type === 'reviewResult' && e.status === 'running').every((e) => /Optus/.test(e.model)), 'SONNET work is reviewed by Optus');
  await agent.review(callId);
  assert.match(events.filter((e) => e.type === 'reviewResult').pop().error, /no longer waiting/);
});

test('second opinion setting off: nothing is reviewed automatically', async () => {
  const { agent, events } = makeLoop([
    [['load_tools', { names: ['supabase:database'] }]],
    [['supabase_execute', { sql: "drop table public.old_orders", summary: 'Drop old orders' }]],
  ], { permissions: { autoReview: false }, complete: async () => { throw new Error('should not be called'); } });
  await agent.send('drop old orders', [], 'SONNET', { turnId: 'T13' });
  assert.equal(events.find((e) => e.type === 'approvalRequest').review, undefined);
  assert.equal(events.filter((e) => e.type === 'reviewResult').length, 0);
});

test('0.16.31: no review starts by itself unless Kairo asks; the Second opinion button works on terminal and file cards', async () => {
  let reviews = 0;
  const { agent, events } = makeLoop([
    [['run_command', { command: 'git push --force origin main' }]],
    [['write_file', { path: 'src/payments/charge.ts', content: 'export const charge = (amount) => amount;\n' }]],
  ], {
    permissions: { autoEdits: false, autoReview: false },
    decide: () => null,
    complete: async () => { reviews++; return { text: '{"verdict":"ok","issues":[]}' }; },
    onEvent: (m, agent) => {
      // The user taps "Second opinion", reads the verdict, then denies.
      if ((m.type === 'terminalRequest' && m.status === 'pending') || m.type === 'approvalRequest') void agent.review(m.callId);
      if (m.type === 'reviewResult' && m.status === 'done') agent.approve(m.callId, false);
    },
  });
  await agent.send('push my work and add a charge helper', [], 'SONNET', { turnId: 'T14' });
  const term = events.find((e) => e.type === 'terminalRequest');
  const file = events.find((e) => e.type === 'approvalRequest');
  assert.equal(term.review, undefined, 'Kairo did not ask: nothing started by itself');
  assert.equal(file.kind, 'file'); assert.equal(file.review, undefined);
  assert.equal(reviews, 2, 'both reviews came from the button');
  for (const id of [term.callId, file.callId]) {
    const done = events.find((e) => e.type === 'reviewResult' && e.callId === id && e.status === 'done');
    assert.equal(done.verdict, 'ok'); assert.equal(done.asked, undefined);
  }
});

test('0.16.33: Build mode works step by step: "second_opinion" from Kairo is ignored; the button still reviews (thinking first, only findings go back)', async () => {
  const calls = [];
  const { agent, events, bodies } = makeLoop([
    [['run_command', { command: 'npm run migrate', second_opinion: true, second_opinion_focus: 'does it drop the old column?' }]],
  ], {
    permissions: { autoReview: false },
    decide: () => null,
    complete: async (_g, messages, opts) => {
      calls.push({ messages, opts });
      return { thinking: 'NATIVE-THOUGHTS about the column', text: '<think>INLINE-THOUGHTS</think>{"verdict":"issues","summary":"It drops a column.","issues":[{"severity":"high","problem":"Drops images.url","fix":"Copy it first"}]}' };
    },
    onEvent: (m, agent) => {
      if (m.type === 'terminalRequest' && m.status === 'pending') setTimeout(() => { assert.equal(calls.length, 0, 'nothing started by itself'); agent.review(m.callId); }, 30);
      if (m.type === 'reviewResult' && m.status === 'done') agent.approve(m.callId, false, 'once', `A second reviewer checked this change and found problems. Fix ALL of them:\n1. [high] ${m.issues[0].problem} Fix: ${m.issues[0].fix}`);
    },
  });
  await agent.send('move the images', [], 'SONNET', { turnId: 'T16' });
  const term = events.find((e) => e.type === 'terminalRequest');
  assert.equal(term.status, 'pending');
  const running = events.find((e) => e.type === 'reviewResult' && e.status === 'running');
  assert.equal(running.asked, undefined, 'Kairo did not ask: the user pressed the button');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].opts.reasoning, true); assert.equal(calls[0].opts.maxTokens, 12000);
  assert.doesNotMatch(calls[0].messages[1].content, /look closely at/);
  const done = events.find((e) => e.type === 'reviewResult' && e.status === 'done');
  assert.equal(done.verdict, 'issues');
  assert.match(done.thinking, /NATIVE-THOUGHTS/); assert.match(done.thinking, /INLINE-THOUGHTS/);
  const result = bodies[1].messages.filter((m) => m.role === 'tool').map((m) => m.content).join('\n');
  assert.match(result, /Drops images\.url/);
  assert.doesNotMatch(result, /THOUGHTS/, 'the thinking never reaches Kairo');
});

test('0.16.33: auto-approve terminal just counts down: "second_opinion" no longer holds it for a review', async () => {
  let reviews = 0;
  const { agent, events } = makeLoop([
    [['run_command', { command: 'echo one', second_opinion: true }]],
    [['run_command', { command: 'echo two' }]],
  ], {
    permissions: { autoTerminal: true },
    decide: () => null,
    complete: async () => { reviews++; return { text: '{"verdict":"ok","summary":"Fine.","issues":[]}' }; },
  });
  await agent.send('run both', [], 'SONNET', { turnId: 'T17' });
  const [one, two] = events.filter((e) => e.type === 'terminalRequest');
  assert.equal(one.status, 'countdown'); assert.equal(two.status, 'countdown');
  assert.ok(events.some((e) => e.type === 'autoApproved' && e.callId === one.callId));
  assert.ok(events.some((e) => e.type === 'autoApproved' && e.callId === two.callId));
  assert.equal(reviews, 1, 'one review starts after the completed turn');
  assert.ok(!events.some((e) => e.type === 'reviewResult'));
  assert.ok(events.findIndex((e) => e.type === 'chatEnd') < events.findIndex((e) => e.type === 'turnReview'));
});

test('0.16.33: plans get the second opinion: a finalized plan is reviewed by itself (setting on); re-shown or paused plans are not', async () => {
  const calls = [];
  const { agent, events } = makeLoop([], {
    mode: 'plan',
    complete: async (_g, messages) => { calls.push(messages); return { text: '{"verdict":"issues","summary":"Misses the importers.","issues":[{"severity":"high","problem":"SellersInfo.tsx imports it with {}","fix":"Update the import"}]}' }; },
  });
  const plan = { title: 'Tags', stages: [{ group: 'SONNET', title: 'Save tags', summary: 'business_tags', prompt: 'Edit SellerSettingsService.ts', files: ['src/a.ts'] }] };
  agent.postPlanReady(plan, false, true);
  const ready = events.find((e) => e.type === 'planReady');
  assert.match(ready.reviewId, /^plan-final-/); assert.equal(ready.review, 'auto');
  for (let i = 0; i < 100 && !events.some((e) => e.type === 'reviewResult' && e.status === 'done'); i++) await new Promise((r) => setTimeout(r, 10));
  const done = events.find((e) => e.type === 'reviewResult' && e.status === 'done');
  assert.equal(done.callId, ready.reviewId); assert.equal(done.verdict, 'issues');
  assert.match(calls[0][0].content, /SECOND OPINION on a plan/);
  assert.match(calls[0][1].content, /The plan \(staged plan\): Tags[\s\S]*Stage 1 \(SONNET\): Save tags[\s\S]*src\/a\.ts/);
  events.length = 0;
  agent.postPlanReady(plan);
  const again = events.find((e) => e.type === 'planReady');
  assert.match(again.reviewId, /^plan-final-/, 'the button still works');
  assert.equal(again.review, undefined);
  assert.equal(calls.length, 1);
  events.length = 0;
  agent.postPlanReady(plan, true);
  assert.equal(events.find((e) => e.type === 'planReady').reviewId, undefined);
});

test('0.16.33: the setting off: a finalized plan is not reviewed by itself', async () => {
  let reviews = 0;
  const { agent, events } = makeLoop([], { mode: 'plan', permissions: { autoReview: false }, complete: async () => { reviews++; return { text: '{"verdict":"ok","summary":"","issues":[]}' }; } });
  agent.postPlanReady({ title: 'T', stages: [{ group: 'HAIKU', title: 's', summary: '', prompt: 'p', files: [] }] }, false, true);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(events.find((e) => e.type === 'planReady').review, undefined);
  assert.equal(reviews, 0);
});

test('0.16.31: auto-approve edits count down once per file; "Wait, I\'ll decide" stops it until you choose', async () => {
  const { agent, events } = makeLoop([
    [['write_file', { path: 'src/a.js', content: 'one' }]],
    [['write_file', { path: 'src/a.js', content: 'two' }]],
    [['write_file', { path: 'src/b.js', content: 'b' }]],
  ], {
    permissions: { autoEdits: true },
    decide: () => null,
    onEvent: (m, agent) => {
      if (m.type === 'approvalRequest' && /b\.js/.test(m.path || '')) agent.holdApproval(m.callId);
      if (m.type === 'approvalCountdown' && /stopped for this one/.test(m.held || '')) agent.approve(m.callId, true);
    },
  });
  await agent.send('write files', [], 'SONNET', { turnId: 'T18' });
  const cards = events.filter((e) => e.type === 'approvalRequest');
  assert.deepEqual(cards.map((c) => c.path), ['src/a.js', 'src/b.js'], 'the second edit of a.js did not count down again');
  assert.ok(events.some((e) => e.type === 'autoApproved' && e.callId === cards[0].callId));
  assert.ok(!events.some((e) => e.type === 'autoApproved' && e.callId === cards[1].callId), 'held: only the user approved it');
  assert.equal(fs.readFileSync(path.join(root, 'src', 'a.js'), 'utf8'), 'two');
  assert.equal(fs.readFileSync(path.join(root, 'src', 'b.js'), 'utf8'), 'b');
});

test('0.16.31: Stop during a countdown: nothing is approved afterwards', async () => {
  const { agent, events } = makeLoop([[['write_file', { path: 'src/stop.js', content: 'x' }]]], {
    permissions: { autoEdits: true },
    decide: () => null,
    onEvent: (m, agent) => { if (m.type === 'approvalCountdown' && m.until) agent.stop(); },
  });
  await agent.send('write', [], 'SONNET', { turnId: 'T19' });
  await new Promise((r) => setTimeout(r, 40));
  assert.ok(!events.some((e) => e.type === 'autoApproved'));
  assert.ok(!fs.existsSync(path.join(root, 'src', 'stop.js')));
});

test('an incomplete review gets a fresh, concise review of the original change', async () => {
  const calls = [];
  const { agent, events } = makeLoop([
    [['supabase_execute', { sql: 'delete from public.orders where total = 0', summary: 'Remove empty orders' }]],
  ], {
    permissions: { autoReview: false },
    decide: () => null,
    complete: async (_g, messages) => {
      calls.push(messages);
      return calls.length === 1
        ? { text: 'We need to review the change: it deletes rows {where total = 0}. Potential issues: no backup… (pages of notes)' }
        : { text: '{"verdict":"issues","summary":"It deletes orders without a backup.","issues":[{"severity":"high","problem":"No backup","fix":"Copy the rows first"}]}' };
    },
    onEvent: (m, agent) => { if (m.type === 'approvalRequest') void agent.review(m.callId); if (m.type === 'reviewResult' && m.status === 'done') agent.approve(m.callId, false); },
  });
  await agent.send('clean up empty orders', [], 'SONNET', { turnId: 'T15' });
  const done = events.find((e) => e.type === 'reviewResult' && e.status === 'done');
  assert.equal(calls.length, 2);
  assert.match(calls[1][1].content, /delete from public.orders/);
  assert.doesNotMatch(calls[1][1].content, /pages of notes/);
  assert.equal(done.verdict, 'issues');
  assert.equal(done.summary, 'It deletes orders without a backup.');
});

test('incomplete second opinion retries the original change; a second cutoff remains unclear and holds the countdown', async () => {
  const requests = [];
  const { agent, events, sbCalls } = makeLoop([
    [['supabase_execute', { sql: 'create function public.f() returns int language sql security definer as $$ select 1 $$', summary: 'Create function' }]],
  ], {
    choice: { connectionId: 'sb_1', project: PROJECT, autoAllow: true },
    permissions: { confirmDestructive: false, autoReview: false },
    decide: () => null,
    complete: async (model, messages) => {
      requests.push(messages);
      return { text: '{"verdict":"ok","issues":[]}', finishReason: 'length' };
    },
    onEvent: (m, agent) => { if (m.type === 'approvalRequest') void agent.review(m.callId); if (m.type === 'reviewResult' && m.status === 'done') agent.approve(m.callId, false); },
  });
  await agent.send('create function safely', [], 'SONNET', { turnId: 'incomplete-review' });
  assert.equal(requests.length, 2);
  assert.match(requests[1][1].content, /security definer/i);
  const result = events.find((e) => e.type === 'reviewResult' && e.status === 'done');
  assert.equal(result.verdict, 'unclear');
  assert.doesNotMatch(result.thinking || '', /"verdict"/);
  assert.ok(!events.some((e) => e.type === 'autoApproved'));
  assert.ok(!sbCalls.some((c) => c.path === '/call'));
});

test('after-turn review does not block the next Build turn and keeps each turn isolated', async () => {
  let resolveFirst;
  const requests = [];
  const { agent, events } = makeLoop([], {
    complete: async (_model, messages) => {
      requests.push(messages);
      if (requests.length === 1) return new Promise((r) => { resolveFirst = r; });
      return { text: '{"verdict":"ok","summary":"Limited context.","issues":[]}' };
    },
  });
  await agent.send('first task', [], 'SONNET', { turnId: 'first' });
  assert.equal(agent.isBusy, false);
  await agent.send('second task', [], 'OPUS', { turnId: 'second' });
  assert.equal(agent.isBusy, false);
  assert.equal(requests.length, 2);
  assert.match(requests[0][1].content, /first task/);
  assert.doesNotMatch(requests[0][1].content, /second task/);
  resolveFirst({ text: '{"verdict":"ok","summary":"First review.","issues":[]}' });
  await new Promise((r) => setImmediate(r));
  assert.equal(events.filter((e) => e.type === 'turnReview' && e.review.status === 'done').length, 2);
  assert.equal(events.find((e) => e.type === 'turnReview' && e.review.turnId === 'first' && e.review.status === 'done').review.summary, 'First review.');
});

test('after-turn review retries truncated JSON but never turns two cutoffs into OK', async () => {
  let count = 0;
  const { agent, events } = makeLoop([], { complete: async () => { count++; return { text: '{"verdict":"ok","issues":[]}', finishReason: 'length' }; } });
  await agent.send('task', [], 'SONNET', { turnId: 'cutoff' });
  await new Promise((r) => setImmediate(r));
  assert.equal(count, 2);
  const review = events.find((e) => e.type === 'turnReview' && e.review.status === 'done').review;
  assert.equal(review.verdict, 'unclear');
  assert.doesNotMatch(review.summary, /"verdict"/);
});

test('stopped or Plan-mode requests do not start a Build after-turn review', async () => {
  let count = 0;
  const plan = makeLoop([], { mode: 'plan', complete: async () => { count++; return { text: '{}' }; } });
  await plan.agent.send('plan only', [], 'SONNET', { turnId: 'plan' });
  assert.ok(!plan.events.some((e) => e.type === 'turnReview'));
  const stopped = makeLoop([[['supabase_execute', { sql: 'delete from orders', summary: 'delete' }]]], {
    decide: () => null,
    complete: async () => { count++; return { text: '{}' }; },
    onEvent: (m, agent) => { if (m.type === 'approvalRequest') agent.stop(); },
  });
  await stopped.agent.send('delete', [], 'SONNET', { turnId: 'stopped' });
  assert.ok(!stopped.events.some((e) => e.type === 'turnReview'));
  assert.equal(count, 0);
});

test('Plan mode can inspect Supabase and show a database-only draft without executing a change', async () => {
  const draft = {
    title: 'Fix order status trigger',
    overview: 'Inspect the update path and fix the verified trigger safely.',
    findings: ['public.protect_order_status references an unresolved relation.'],
    risks: ['Confirm who may change order_status and whether the save changes it.'],
    steps: [{ title: 'Verify and repair the trigger', detail: 'Inspect public.orders and public.protect_order_status; preserve the intended authorization. Use normal Build mode and configured approval for any database migration.' }],
  };
  const { agent, events, bodies, sbCalls } = makeLoop([
    [['load_tools', { names: ['supabase:database'] }]],
    [['supabase_describe', { name: 'public.orders' }]],
    [['offer_plan_finalization', draft]],
  ], { mode: 'plan' });
  await agent.send('Please fix the order error', [], 'SONNET', { turnId: 'plan-db' });
  assert.ok(sbCalls.some((c) => c.path === '/call' && c.body.tool === 'supabase_describe'));
  assert.ok(!sbCalls.some((c) => c.path === '/call' && /execute|migration/.test(c.body.tool)));
  assert.equal(events.find((e) => e.type === 'draftPlan').draft.title, draft.title);
  const firstText = bodies[0].messages.map((m) => m.content || '').join('\n');
  assert.match(firstText, /once you have enough verified evidence, call offer_plan_finalization/);
  assert.match(firstText, /database changes use normal Build mode/);
  const description = bodies[0].tools.find((t) => t.function.name === 'offer_plan_finalization').function.description;
  assert.match(description, /Database-only plans may name verified database objects/);
  const last = bodies.at(-1).messages.at(-1).content;
  assert.doesNotMatch(last, /once you have enough verified evidence, call offer_plan_finalization/, 'do not ask for the card again after it was offered');
});

test('manual draft review carries actual function signatures without private results or new database calls', async () => {
  const received = [];
  const draft = { title:'Fix anonymous orders', overview:'Keep seller ownership', findings:['Inspect customer trigger'], risks:[], steps:[{title:'Update trigger',detail:'Handle blank phone'}] };
  const { agent, events, sbCalls } = makeLoop([
    [['load_tools', {names:['supabase:database']}]],
    [['supabase_describe',{name:'public.recalculate_seller_customer'}]],
    [['supabase_query',{sql:'select customer_phone from public.orders'}]],
    [['offer_plan_finalization',draft]],
  ], { mode:'plan', call: async body => ({output: body.tool === 'supabase_describe' ? JSON.stringify([{name:'public.recalculate_seller_customer',args:'p_seller_id uuid, p_phone_number text',returns:'void',definition:'PRIVATE FUNCTION BODY'}]) : 'PRIVATE CUSTOMER RECORD'}),
    complete: async (_group,messages) => {received.push(messages);return {text:JSON.stringify({verdict:'issues',summary:'Verify the caller',issues:[{severity:'medium',problem:'Caller needs inspection',fix:'Inspect trigger',evidence:'Signature metadata only'}]})};} });
  await agent.send('Keep anonymous orders and seller ID', [], 'SONNET', {turnId:'review-evidence'});
  const card = events.find(e => e.type === 'draftPlan'); assert.ok(card);
  const before = sbCalls.filter(c=>c.path==='/call').length;
  await agent.review(card.reviewId);
  assert.equal(sbCalls.filter(c=>c.path==='/call').length,before,'review does not make more database calls');
  assert.match(received[0][1].content,/p_seller_id uuid, p_phone_number text/);
  assert.doesNotMatch(received[0][1].content,/PRIVATE FUNCTION BODY|PRIVATE CUSTOMER RECORD/);
  assert.match(received[0][0].content,/omission is not proof/);
  const result = events.find(e=>e.type==='reviewResult' && e.status==='done');
  assert.equal(result.issues[0].evidence,'Signature metadata only');
});

test('a symlink inside the workspace is never uploaded or deployed', () => {
  // A cloned repo can hold assets/logo.png -> ~/.ssh/id_rsa. These bytes would leave the machine.
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-link-'));
  const secret = path.join(root, 'outside.txt');
  fs.writeFileSync(secret, 'PRIVATE');
  fs.writeFileSync(path.join(root, 'real.png'), 'png');
  try { fs.symlinkSync(secret, path.join(root, 'link.png')); } catch { return; } // Windows without privilege
  const up = sbTools.expandSupabaseFiles('supabase_storage', { action: 'upload', file: 'link.png', bucket: 'b' }, (p) => path.join(root, p));
  assert.match(up.error, /symbolic link/);
  assert.equal(up.args, undefined, 'nothing was expanded for sending');
  const ok = sbTools.expandSupabaseFiles('supabase_storage', { action: 'upload', file: 'real.png', bucket: 'b' }, (p) => path.join(root, p));
  assert.equal(ok.error, undefined);
  assert.equal(Buffer.from(ok.args.content_base64, 'base64').toString(), 'png');
  const dep = sbTools.expandSupabaseFiles('supabase_edge_function', { action: 'deploy', slug: 'f', files: ['link.png'] }, (p) => path.join(root, p));
  assert.match(dep.error, /symbolic link/);
});

test('a file that changes while the change waits for approval is not sent', async () => {
  // The card describes the file as it was read; the user then approves minutes later. Uploading
  // whatever is on disk by then would send bytes nobody looked at.
  const { agent, sbCalls } = makeLoop([[['supabase_storage', { action: 'upload', file: 'logo.png', bucket: 'b' }]]], {
    decide: () => { fs.writeFileSync(path.join(root, 'logo.png'), 'NEW BYTES'); return { approved: true }; },
  });
  fs.writeFileSync(path.join(root, 'logo.png'), 'OLD BYTES');
  await agent.send('upload it', [], 'SONNET', { turnId: 'T1' });
  assert.equal(sbCalls.filter((c) => c.path === '/call').length, 0, 'the call was not sent');
});
