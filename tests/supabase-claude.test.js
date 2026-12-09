// Supabase for Claude Desktop: dashboard settings, the gateway routes and the MCP tools
// (ask first, Build mode only, backups, undo, project-folder files).
// The full round trip runs against a real Postgres when KAIRO_PGLITE points at PGlite's dist/index.js.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kairo-sbclaude-'));
process.env.KAIRO_SUPABASE_STORE = path.join(dir, 'supabase.json');
process.env.KAIRO_SUPABASE_BACKUPS = path.join(dir, 'backups');

const { saveConnection, removeConnection, readStore } = await import('../src/supabase/store.js');
const claude = await import('../src/supabase/claude.js');
const { default: router } = await import('../src/routes/supabase.js');
const { getMode, setMode } = await import('../src/utils/modeState.js');
const { SUPABASE_TOOLS, handleSupabaseTool, resetAskState } = await import('../mcp/supabase.js');
const { applySmartTokenSaver } = await import('../src/utils/tokenSaver.js');

const REF = 'abcdefghijklmnop';
const project = path.join(dir, 'my-app');
fs.mkdirSync(path.join(project, 'supabase', 'functions', 'hello'), { recursive: true });
fs.writeFileSync(path.join(project, 'supabase', 'functions', 'hello', 'index.ts'), 'Deno.serve(() => new Response("hi"))');
fs.writeFileSync(path.join(project, 'logo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
fs.writeFileSync(path.join(dir, 'secret.txt'), 'outside');
saveConnection({ id: 'sb_c', kind: 'token', label: 'Work', createdAt: '', token: 'sbp_' + 'a'.repeat(40) });

const modeBefore = getMode();
test.after(() => { setMode(modeBefore); });

/* ---------------- settings and files ---------------- */

test('dashboard settings: validated, a new sign-in clears the project, removing the sign-in clears it all', () => {
  assert.throws(() => claude.saveClaudeSettings({ connectionId: 'sb_nope' }), /Unknown Supabase sign-in/);
  assert.throws(() => claude.saveClaudeSettings({ project: { ref: REF } }), /Pick a sign-in first/);
  claude.saveClaudeSettings({ connectionId: 'sb_c' });
  assert.throws(() => claude.saveClaudeSettings({ project: { ref: 'Bad Ref!' } }), /not a Supabase project/);
  assert.throws(() => claude.saveClaudeSettings({ folder: 'relative/path' }), /full path/);
  assert.throws(() => claude.saveClaudeSettings({ folder: path.join(dir, 'missing') }), /Folder not found/);
  const s = claude.saveClaudeSettings({ project: { ref: REF, name: 'Shop' }, folder: project, autoAllow: true });
  assert.deepEqual(s, { connectionId: 'sb_c', project: { ref: REF, name: 'Shop' }, autoAllow: true, folder: path.resolve(project) });
  saveConnection({ id: 'sb_d', kind: 'token', label: 'Other', createdAt: '', token: 'sbp_' + 'b'.repeat(40) });
  assert.equal(claude.saveClaudeSettings({ connectionId: 'sb_d' }).project, null, 'switching sign-in forgets the old project');
  removeConnection('sb_d');
  assert.equal(readStore().claude, undefined);
  assert.throws(() => claude.requireClaudeProject(), /not set up for Claude Desktop/);
  claude.saveClaudeSettings({ connectionId: 'sb_c' });
  assert.throws(() => claude.requireClaudeProject(), /No Supabase project is picked/);
  claude.saveClaudeSettings({ project: { ref: REF, name: 'Shop' }, folder: project, autoAllow: false });
  assert.equal(claude.requireClaudeProject().project.ref, REF);
});

test('files come only from the chosen project folder: uploads become base64, deploys become file contents', () => {
  const up = claude.expandFiles('supabase_storage', { action: 'upload', bucket: 'b', file: 'logo.png' }, project);
  assert.equal(up.content_base64, Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString('base64'));
  assert.equal(up.content_type, 'image/png');
  assert.equal(up.path, 'logo.png');
  assert.equal(up.file, undefined);
  const dep = claude.expandFiles('supabase_edge_function', { action: 'deploy', slug: 'hello', files: ['supabase/functions/hello/index.ts'] }, project);
  assert.deepEqual(dep.file_contents, [{ name: 'index.ts', content: 'Deno.serve(() => new Response("hi"))' }]);
  assert.throws(() => claude.expandFiles('supabase_storage', { action: 'upload', file: '../secret.txt' }, project), /outside the project folder/);
  assert.throws(() => claude.expandFiles('supabase_storage', { action: 'upload', file: path.join(dir, 'secret.txt') }, project), /outside the project folder/);
  assert.throws(() => claude.expandFiles('supabase_storage', { action: 'upload', file: 'logo.png' }, ''), /none is set/);
  assert.throws(() => claude.expandFiles('supabase_storage', { action: 'upload', file: 'nope.png' }, project), /File not found/);
  assert.throws(() => claude.expandFiles('supabase_edge_function', { action: 'deploy', slug: 'hello' }, project), /needs "files"/);
  const plain = { action: 'upload', bucket: 'b', path: 'a.txt', content: 'hello' };
  assert.deepEqual(claude.expandFiles('supabase_storage', plain, project), plain, 'text uploads need no folder');
});

test('Claude Desktop gets five Supabase tools; Plan mode hides the two that change things', () => {
  assert.deepEqual(SUPABASE_TOOLS.map((t) => t.name), ['supabase_tools', 'supabase_read', 'supabase_change', 'supabase_changes', 'supabase_undo']);
  const tools = SUPABASE_TOOLS.map((t) => ({ name: `mcp__gateway__${t.name}`, description: t.description, input_schema: t.inputSchema }));
  const keep = (mode) => applySmartTokenSaver({ messages: [{ role: 'user', content: 'check my supabase tables' }], tools }, { modeOverride: mode, keepClientPrompt: true })
    .tools.map((t) => t.name.replace('mcp__gateway__', ''));
  assert.deepEqual(keep('plan'), ['supabase_tools', 'supabase_read', 'supabase_changes']);
  assert.deepEqual(keep('build'), SUPABASE_TOOLS.map((t) => t.name));
});

/* ---------------- routes + MCP tools ---------------- */

let server; let base;
const realFetch = globalThis.fetch;
const jsonRes = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
let supabaseApi = async () => jsonRes({ message: 'no fake' }, 500);
const supabaseCalls = [];

test.before(async () => {
  globalThis.fetch = async (url, init) => {
    const u = new URL(String(url));
    if (u.hostname === 'api.supabase.com') { supabaseCalls.push({ path: u.pathname, init }); return supabaseApi(u, init); }
    return realFetch(url, init);
  };
  const app = express();
  app.use(express.json({ limit: '50mb' }));
  app.use('/api/supabase', router);
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(async () => { globalThis.fetch = realFetch; await new Promise((r) => server.close(r)); });

/** A fake Claude Desktop: records what it was asked and answers with `answer`. */
function fakeClient({ elicitation = true, answer = 'accept' } = {}) {
  const asked = [];
  return {
    asked,
    getClientCapabilities: () => (elicitation ? { elicitation: {} } : {}),
    elicitInput: async (p) => {
      asked.push(p.message);
      if (answer === 'timeout') throw new Error('Request timed out');
      if (answer === 'unticked') return { action: 'accept', content: { confirm: false } };
      return answer === 'accept' ? { action: 'accept', content: { confirm: true } } : { action: answer };
    },
  };
}
const run = (name, args, client = fakeClient()) => handleSupabaseTool(name, args, { server: client, gatewayUrl: base, fetchImpl: realFetch });
const textOf = (r) => r.content[0].text;

test('routes refuse other hosts and origins', async () => {
  const r = await realFetch(`${base}/api/supabase/claude`, { headers: { origin: 'https://evil.example' } });
  assert.equal(r.status, 403);
});

test('supabase_tools lists groups, then one group with exact parameters and the project status', async () => {
  setMode('plan');
  const groups = textOf(await run('supabase_tools', {}));
  assert.match(groups, /Project: Shop \(abcdefghijklmnop\)\. Gateway mode: PLAN \(read-only/);
  for (const g of ['database', 'schema', 'storage', 'edge_functions', 'settings', 'debugging']) assert.match(groups, new RegExp(`- ${g}: `));
  const db = textOf(await run('supabase_tools', { group: 'database' }));
  assert.match(db, /## supabase_query \(read\)/);
  assert.match(db, /## supabase_execute \(change\)/);
  assert.match(db, /args schema: \{/);
  assert.equal((await run('supabase_tools', { group: 'nope' })).isError, true);
});

test('supabase_tools lists the table names (the columns come from supabase_map), or says plainly when it could not be loaded', async () => {
  const before = supabaseApi;
  try {
    supabaseApi = async () => jsonRes({ message: 'database is restarting' }, 500);
    const failed = textOf(await run('supabase_tools', {}));
    assert.match(failed, /The database map could not be loaded: .*Read the tables with supabase_read supabase_map/);
    assert.match(failed, /- database: /, 'the tool groups are still listed');
    const map = { tables: [{ schema: 'public', name: 'sellers', kind: 'table', rows: 3, rls: true, policies: 2, cols: [['id', 'uuid', false, true, true], ['store_logo', 'text', true, false, false]], fks: [] }], functions: [], enums: [], buckets: [] };
    supabaseApi = async (u) => (u.pathname.endsWith('/database/query') ? jsonRes([{ map: JSON.stringify(map) }], 201) : jsonRes({ message: 'no fake' }, 500));
    const ok = textOf(await run('supabase_tools', {}));
    assert.match(ok, /Database: Tables \(1\): sellers\. Functions \(RPC\): 0\. Storage buckets: none\./);
    assert.match(ok, /run supabase_read \{"tool": "supabase_map"\}/);
    assert.doesNotMatch(ok, /store_logo/, 'the columns are not sent every time');
    assert.match(textOf(await run('supabase_tools', { group: 'database' })), /## supabase_map \(read\)/, 'supabase_map is a read tool of the database group');
    assert.doesNotMatch(textOf(await run('supabase_tools', { group: 'database' })), /Database: Tables/, 'a group listing stays short');
  } finally { supabaseApi = before; }
});

test('changes: refused through supabase_read, refused outside Build mode, declined means nothing runs', async () => {
  supabaseCalls.length = 0;
  const args = { tool: 'supabase_execute', args: { sql: 'delete from orders', summary: 'Delete all orders' } };
  const viaRead = await run('supabase_read', args);
  assert.equal(viaRead.isError, true); assert.match(textOf(viaRead), /use supabase_change/i);
  setMode('plan');
  const planned = await run('supabase_change', args);
  assert.equal(planned.isError, true); assert.match(textOf(planned), /PLAN mode/);
  // The route refuses too, even if a client skips the MCP's check.
  const direct = await realFetch(`${base}/api/supabase/claude/call`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(args) });
  assert.equal(direct.status, 403); assert.match((await direct.json()).error, /Switch to Build mode/);
  setMode('build');
  const client = fakeClient({ answer: 'decline' });
  const declined = await run('supabase_change', args, client);
  assert.equal(declined.isError, true); assert.match(textOf(declined), /declined/);
  assert.match(client.asked[0], /Claude wants to change your Supabase project "Shop"/);
  assert.match(client.asked[0], /Delete all orders/);
  for (const answer of ['cancel', 'unticked']) assert.equal((await run('supabase_change', args, fakeClient({ answer }))).isError, true, answer);
  // No answer in time (or the app could not show it): nothing runs; later the app's own Allow card is the approval.
  const timedOut = await run('supabase_change', args, fakeClient({ answer: 'timeout' }));
  assert.equal(timedOut.isError, true); assert.match(textOf(timedOut), /got no answer[\s\S]*nothing was run/);
  assert.equal(supabaseCalls.length, 0, 'nothing reached Supabase');
  resetAskState();
});

test('not set up yet: a plain message pointing to the dashboard', async () => {
  const saved = readStore().claude;
  claude.saveClaudeSettings({ project: null });
  const r = await run('supabase_read', { tool: 'supabase_query', args: { sql: 'select 1' } });
  assert.equal(r.isError, true); assert.match(textOf(r), /gateway dashboard/);
  claude.saveClaudeSettings({ project: saved.project });
});

const PG = process.env.KAIRO_PGLITE;
const pgTest = (name, fn) => test(name, { skip: !PG && 'set KAIRO_PGLITE to run against a real Postgres' }, fn);

pgTest('round trip on real Postgres: read, ask, change with backup + migration file, list, undo, undo the undo', async () => {
  const { PGlite } = await import(PG);
  const db = new PGlite();
  await db.exec(`create role anon nologin; create role authenticated nologin; create role service_role nologin;
create schema supabase_migrations; create table supabase_migrations.schema_migrations(version text primary key, statements text[], name text);
create table public.orders(id int primary key, item text); insert into public.orders values (1,'tea'),(2,'cake');`);
  supabaseApi = async (u, init) => {
    if (u.pathname !== `/v1/projects/${REF}/database/query`) return jsonRes({ message: 'nope' }, 404);
    try { const res = await db.exec(JSON.parse(init.body).query); return jsonRes(res.at(-1)?.rows ?? [], 201); }
    catch (e) { return jsonRes({ message: `ERROR: ${e.message}` }, 400); }
  };
  const count = async () => Number((await db.query('select count(*)::int n from public.orders')).rows[0].n);
  setMode('build');

  const test1 = await (await realFetch(`${base}/api/supabase/claude/test`, { method: 'POST' })).json();
  assert.match(test1.text, /Connected to "Shop" \(Postgres [\d.]+, 1 table in public\)/);

  const read = await run('supabase_read', { tool: 'supabase_query', args: { sql: 'select item from orders order by id' } });
  assert.equal(read.isError, undefined, textOf(read)); assert.match(textOf(read), /tea/);

  const client = fakeClient();
  const del = await run('supabase_change', { tool: 'supabase_execute', args: { sql: 'delete from orders where id = 2', summary: 'Remove the cake order' } }, client);
  assert.equal(del.isError, undefined, textOf(del));
  assert.equal(client.asked.length, 1, 'asked once');
  assert.equal(await count(), 1);
  const id = /Change id: (chg_[a-z0-9_]+)/.exec(textOf(del))?.[1];
  assert.ok(id, textOf(del));
  assert.doesNotMatch(textOf(del), /Migration file|Kairo saved/, 'data changes are not migrations; the wording fits Claude Desktop');
  const backups = fs.readdirSync(process.env.KAIRO_SUPABASE_BACKUPS);
  assert.ok(backups.includes('index.json') && backups.some((f) => f.endsWith(`${id}.json`)));
  assert.match(fs.readFileSync(path.join(process.env.KAIRO_SUPABASE_BACKUPS, backups.find((f) => f.endsWith(`${id}.json`))), 'utf8'), /cake/, 'the deleted row is in the backup');

  const list = textOf(await run('supabase_changes', {}));
  assert.match(list, new RegExp(`${id} · .* · Remove the cake order`));

  const undoClient = fakeClient();
  const undo = await run('supabase_undo', { change_id: id }, undoClient);
  assert.equal(undo.isError, undefined, textOf(undo));
  assert.match(undoClient.asked[0], /Undo "Remove the cake order"/);
  assert.equal(await count(), 2, 'the row is back');
  const undoId = /Undo id: (chg_[a-z0-9_]+)/.exec(textOf(undo))?.[1];
  assert.ok(undoId);
  assert.match(textOf(await run('supabase_undo', { change_id: id })), /already undone/);
  assert.match(textOf(await run('supabase_changes', {})), new RegExp(`${id} .*UNDONE by ${undoId}`));

  // Auto-allow: no question for a normal change; Claude Desktop without the ask feature relies on its own permission card.
  claude.saveClaudeSettings({ autoAllow: true });
  const silent = fakeClient();
  assert.equal((await run('supabase_change', { tool: 'supabase_execute', args: { sql: "insert into orders values (3,'pie')", summary: 'Add a pie order' } }, silent)).isError, undefined);
  assert.equal(silent.asked.length, 0);
  // A schema change is also written to the project folder as a migration file, like the Supabase CLI.
  const ddl = await run('supabase_change', { tool: 'supabase_execute', args: { sql: 'alter table orders add column note text', summary: 'Add a note column to orders' } }, silent);
  assert.match(textOf(ddl), /Migration file: supabase\/migrations\/\d+_add_a_note_column_to_orders\.sql/);
  const migDir = path.join(project, 'supabase', 'migrations');
  assert.match(fs.readFileSync(path.join(migDir, fs.readdirSync(migDir)[0]), 'utf8'), /Applied by Claude Desktop[\s\S]*alter table orders add column note text/);
  // Risky changes still ask, even with auto-allow on.
  const risky = fakeClient({ answer: 'decline' });
  assert.equal((await run('supabase_change', { tool: 'supabase_execute', args: { sql: 'drop table orders', summary: 'Drop orders' } }, risky)).isError, true);
  assert.equal(risky.asked.length, 1);
  assert.equal(await count(), 3);
  claude.saveClaudeSettings({ autoAllow: false });
  const noAsk = fakeClient({ elicitation: false });
  assert.equal((await run('supabase_change', { tool: 'supabase_execute', args: { sql: "insert into orders values (4,'jam')", summary: 'Add a jam order' } }, noAsk)).isError, undefined);
  assert.equal(await count(), 4);

  // Undoing the undo removes the cake again.
  assert.equal((await run('supabase_undo', { change_id: undoId })).isError, undefined);
  assert.equal(Number((await db.query("select count(*)::int n from orders where item = 'cake'")).rows[0].n), 0);
  await db.close();
});
