// Supabase undo and backups (update 2). The unit tests always run. The real-Postgres tests run when
// KAIRO_PGLITE points at PGlite's dist/index.js (npm i @electric-sql/pglite in any folder):
//   KAIRO_PGLITE=/tmp/pgl/node_modules/@electric-sql/pglite/dist/index.js node --test tests/supabase-undo.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kairo-undo-'));
process.env.KAIRO_SUPABASE_STORE = path.join(dir, 'supabase.json');

const { saveConnection } = await import('../src/supabase/store.js');
const { analyzeSql, splitStatements } = await import('../src/supabase/parse.js');
const track = await import('../src/supabase/track.js');
const { runTool, settingsRecord } = await import('../src/supabase/tools.js');
const { runUndo, previewUndo } = await import('../src/supabase/undo.js');

const REF = 'abcdefghijklmnop';
saveConnection({ id: 'sb_u', kind: 'token', label: 't', createdAt: '', token: 'sbp_' + 'a'.repeat(40) });
const signed = (r) => track.signRecord(JSON.parse(JSON.stringify(r)));
const jsonRes = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/* ---------------- unit ---------------- */

test('statement splitting keeps strings, dollar quotes, comments and BEGIN ATOMIC bodies whole', () => {
  const st = splitStatements(`insert into t values ('a;b''c'); -- x; y
select $f$ ; $$ $f$; /* a /* nested ; */ b */ update t set x = E'q\\';'; create function f() returns int begin atomic select 1; select 2; end; select 1`);
  assert.equal(st.length, 5);
  assert.match(st[3].text, /^create function f\(\) returns int begin atomic select 1; select 2; end$/);
  assert.match(st[2].code, /^update t set x = E\s*''\s*$/);
  assert.match(st[1].text, /select \$f\$ ; \$\$ \$f\$$/);
  assert.equal(st[1].code, "select ''");
});

test('analysis: write targets per statement, dropped tables/columns, quoted names, refused SQL', () => {
  const a = analyzeSql(`insert into public."My ""T"""(a) values (1); update only orders o set x = 1 from b where b.id = o.id; delete from "S".t2;
merge into m using s on true when matched then delete; drop table if exists a, public.b cascade; alter table c drop column d, alter column e type int, drop constraint k;
truncate table x, y restart identity cascade`);
  assert.deepEqual(a.targets, ['public."My ""T"""', 'orders', '"S".t2', 'm']);
  assert.deepEqual(a.dropTables.map((d) => [d.names, d.ifExists, d.cascade]), [[['a', 'public.b'], true, true]]);
  assert.deepEqual(a.dropColumns, [{ table: 'c', column: 'd' }]);
  assert.deepEqual(a.alterTypes, [{ table: 'c', column: 'e' }]);
  assert.deepEqual(a.truncates, [{ names: ['x', 'y'], cascade: true }]);
  assert.match(analyzeSql('begin; delete from t; commit').problems.join(), /Remove BEGIN/);
  assert.match(analyzeSql('vacuum t').problems.join(), /cannot run inside a transaction/);
  assert.match(analyzeSql('drop schema s cascade').problems.join(), /DROP SCHEMA/);
  assert.deepEqual(analyzeSql("select 'begin; commit'; insert into t select 1").problems, []);
});

test('tracked change SQL: DROP TABLE becomes a move to the trash, capture set up before each write', () => {
  const t = track.trackedChangeSql('update a set x = 1; drop table b; insert into c values (1)', { run: 'r1' });
  assert.ok(!/^drop table b$/m.test(t.sql), 'plain drop replaced');
  assert.match(t.sql, /set schema kairo_trash/);
  const order = ['update a set x = 1', 'set schema kairo_trash', 'array[\'c\']', 'insert into c values (1)'].map((x) => t.sql.indexOf(x));
  assert.deepEqual([...order].sort((x, y) => x - y), order, 'statement order kept, capture for c right before its insert');
  assert.match(t.sql, /delete from kairo\.undo_log where run = 'r1'/);
  assert.throws(() => track.trackedChangeSql('commit'), /Remove BEGIN/);
});

test('signed backups: edited or unsigned records are refused before anything runs', async () => {
  let calls = 0;
  const fetchImpl = async () => { calls++; return jsonRes([]); };
  const rec = { v: 1, id: 'c1', project: REF, title: 'x', rows: [{ seq: 1, tbl: 'public.t', op: 'insert', new: '{"id":1}' }], columns: [], trash: [], ddl: [], notes: [], undoable: true };
  const { record, sig } = signed(rec);
  assert.ok(track.verifyRecord(record, sig));
  assert.ok(!track.verifyRecord({ ...record, title: 'y' }, sig));
  await assert.rejects(runUndo({ connection: 'sb_u', project: REF, record: { ...record, rows: [] }, sig, fetchImpl }), /edited/);
  await assert.rejects(runUndo({ connection: 'sb_u', project: REF, record, sig: 'f'.repeat(64), fetchImpl }), /edited/);
  await assert.rejects(runUndo({ connection: 'sb_u', project: 'otherproject12', record, sig, fetchImpl }), /made in project/);
  assert.equal(calls, 0);
});

test('undo steps: renames go back first, rows follow foreign keys, dependent objects of renamed tables are left alone', () => {
  const cols = (o) => Object.fromEntries(Object.entries(o).map(([k, [type, num]]) => [k, { type, notnull: false, default: null, identity: '', generated: '', num }]));
  const rec = {
    rows: [
      { seq: 1, tbl: 'public.parents', op: 'delete', old: '{"id":1}' },
      { seq: 2, tbl: 'public.kids', op: 'delete', old: '{"id":5,"parent":1}' },
      { seq: 3, tbl: 'public.parents', op: 'insert', new: '{"id":2}' },
    ],
    columns: [], trash: [],
    ddl: [
      { type: 'tables', key: 'public.a', newKey: 'public.b', change: 'renamed', before: { oid: 1, cols: cols({ x: ['int', 1] }) }, after: { oid: 1, cols: cols({ y: ['int', 1] }) } },
      { type: 'constraints', key: '1:a_pkey', change: 'changed', before: { table: 'public.a', name: 'a_pkey', def: 'PRIMARY KEY (x)' }, after: { table: 'public.b', name: 'a_pkey', def: 'PRIMARY KEY (y)' } },
    ],
  };
  const steps = track.undoSteps(rec, { fkEdges: [['public.kids', 'public.parents']] });
  const labels = steps.map((s) => s.label);
  assert.deepEqual(labels.slice(0, 2), ['Rename table public.b back to public.a', 'Rename column public.a.y back to x']);
  // The key's text changed only because of the renamed column: restored only if it still differs.
  const con = steps.filter((s) => /constraint/.test(s.label));
  assert.deepEqual(con.map((s) => s.phase), ['A', 'D']);
  assert.match(con[0].sql, /if kairo\.constraint_entry\(\(select oid from pg_catalog\.pg_constraint where conrelid = 1 and conname = 'a_pkey'\)\) is distinct from/);
  const rowLabels = labels.filter((l) => /row/.test(l));
  assert.deepEqual(rowLabels, ['Delete 1 row inserted into public.parents', 'Put back 1 row deleted from public.parents', 'Put back 1 row deleted from public.kids']);
});

test('settings backups keep old values but never secrets; undo puts the old values back', async () => {
  const rec = settingsRecord({ project: REF, area: 'auth', changes: { site_url: 'https://new', smtp_pass: 'p', jwt_exp: 60 }, before: { site_url: 'https://old', jwt_exp: 3600, smtp_pass: 'old' } });
  assert.deepEqual(rec.settings.old, { site_url: 'https://old', jwt_exp: 3600 });
  assert.ok(!JSON.stringify(rec.settings).includes('smtp_pass'), 'secret fields are not in the backup at all');
  assert.match(rec.notes.join(), /smtp_pass: secret values are never kept/);
  const sent = [];
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    if (u.pathname === `/v1/projects/${REF}/config/auth`) {
      if ((init.method || 'GET') === 'GET') return jsonRes({ site_url: 'https://new', jwt_exp: 60 });
      sent.push([init.method, JSON.parse(init.body)]);
      return jsonRes({});
    }
    return jsonRes({ message: 'nope' }, 404);
  };
  const { record, sig } = signed(rec);
  const pv = await previewUndo({ connection: 'sb_u', project: REF, record, sig, fetchImpl });
  assert.deepEqual(pv.steps.map((s) => s.label), ['Put back auth setting site_url', 'Put back auth setting jwt_exp']);
  const u = await runUndo({ connection: 'sb_u', project: REF, record, sig, fetchImpl });
  assert.deepEqual(sent, [['PATCH', { site_url: 'https://old', jwt_exp: 3600 }]]);
  assert.deepEqual(u.record.settings.old, { site_url: 'https://new', jwt_exp: 60 }, 'the undo can itself be undone');
  // settings tool records the change
  const r = await runTool({ connection: 'sb_u', project: REF, tool: 'supabase_settings', args: { action: 'update', area: 'auth', changes: { site_url: 'https://x' } }, fetchImpl });
  assert.equal(r.record.settings.old.site_url, 'https://new');
  assert.match(r.output, /undo this/);
});

/* ---------------- real Postgres (PGlite) ---------------- */

const PG = process.env.KAIRO_PGLITE;
const pgTest = (name, fn) => test(name, { skip: !PG && 'set KAIRO_PGLITE to run against a real Postgres' }, fn);
let db;
async function pg() {
  if (db) return db;
  const { PGlite } = await import(PG);
  db = new PGlite();
  await db.exec(`create role anon nologin; create role authenticated nologin; create role service_role nologin;
create schema supabase_migrations; create table supabase_migrations.schema_migrations(version text primary key, statements text[], name text);`);
  return db;
}
const fetchImpl = async (url, init) => {
  const u = new URL(url);
  if (u.pathname !== `/v1/projects/${REF}/database/query`) return jsonRes({ message: 'nope' }, 404);
  try { const res = await db.exec(JSON.parse(init.body).query); return jsonRes(res.at(-1)?.rows ?? [], 201); }
  catch (e) { return jsonRes({ message: `ERROR: ${e.message}` }, 400); }
};
const call = (tool, args) => runTool({ connection: 'sb_u', project: REF, tool, args, fetchImpl });
const undo = (rec, o = {}) => { const s = signed(rec); return runUndo({ connection: 'sb_u', project: REF, ...s, fetchImpl, ...o }); };
const preview = (rec) => { const s = signed(rec); return previewUndo({ connection: 'sb_u', project: REF, ...s, fetchImpl }); };
const q = async (sql) => (await db.query(sql)).rows;
const snap = async () => JSON.parse(JSON.stringify((await q('select kairo.snapshot() s'))[0].s, (k, v) => (k === 'num' || k === 'oid' ? undefined : v)));

pgTest('rows: insert/update/cascading delete undone exactly (big ids too), and the undo undone', async () => {
  await pg();
  await db.exec(`create table public.customers(id bigint generated by default as identity primary key, name text not null, big bigint);
create table public.orders(id serial primary key, customer_id bigint references public.customers(id) on delete cascade, total numeric(10,2) default 0);
insert into customers(name, big) values ('Ada', 9007199254740993), ('Bo', 1); insert into orders(customer_id, total) values (1, 10.5), (1, 3), (2, 7);`);
  const before = { c: await q('select * from customers order by id'), o: await q('select * from orders order by id') };
  const r = await call('supabase_execute', { sql: "insert into customers(name) values ('Cy'); update orders set total = total * 2 where customer_id = 1; delete from customers where id = 1", summary: 'mixed' });
  assert.match(r.output, /public\.customers: 1 inserted, 1 deleted/);
  assert.match(r.output, /public\.orders: 2 updated, 2 deleted/);
  const u = await undo(r.record);
  assert.match(u.output, /6 rows put back/);
  assert.deepEqual({ c: await q('select * from customers order by id'), o: await q('select * from orders order by id') }, before);
  await undo(u.record);
  assert.equal((await q('select count(*)::int n from customers'))[0].n, 2);
});

pgTest('schema: every kind of change round-trips back to the same schema and data', async () => {
  await pg();
  await db.exec(`drop table if exists orders, customers cascade;
create type public.status as enum ('new','paid');
create table public.customers(id bigint generated by default as identity primary key, name text not null, legacy text, "Odd Col" int default 5);
create table public.orders(id serial primary key, customer_id bigint references public.customers(id) on delete cascade, total numeric(10,2) default 0, st public.status default 'new', code int);
create table public.logs(id serial primary key, msg text);
insert into customers(name, legacy, "Odd Col") values ('Ada','x1',1), ('Bo','x2',2); insert into orders(customer_id,total,code) values (1, 10.5, 11), (2, 3, 22); insert into logs(msg) values ('l1'),('l2');
create view public.order_view as select o.id, c.name from orders o join customers c on c.id = o.customer_id;
create function public.add1(i int) returns int language sql as 'select i + 1';
create function public.touch() returns trigger language plpgsql as $$ begin return new; end $$;
create trigger t_touch before update on public.orders for each row execute function public.touch();
alter table customers enable row level security; create policy p_read on public.customers for select to authenticated using (true); grant select on public.customers to anon;`);
  const data = async () => ({ c: await q('select * from customers order by id'), o: await q('select * from orders order by id'), l: await q('select * from logs order by id') });
  const s0 = await snap(); const d0 = await data();
  const cases = [
    ['supabase_migration', { name: 'cols', summary: 'cols', sql: 'alter table customers drop column legacy; alter table customers rename column "Odd Col" to odd; alter table orders alter column code type text; alter table orders add column extra int default 3 not null; alter table orders drop column st;' }],
    ['supabase_migration', { name: 'ren', summary: 'ren', sql: "alter table logs rename to journal; insert into journal(msg) values ('new');" }],
    ['supabase_migration', { name: 'fp', summary: 'fp', sql: `create or replace function public.add1(i int) returns int language sql as 'select i + 100'; create function public.newfn() returns int language sql as 'select 1';
drop policy p_read on public.customers; create policy p_new on public.customers for all to authenticated using (id > 0);
drop trigger t_touch on public.orders; create trigger t_new after insert on public.orders for each row execute function public.touch();
alter table orders enable row level security; revoke select on customers from anon; grant insert on customers to authenticated; create index orders_total on orders(total);` }],
    ['supabase_execute', { summary: 'drop', sql: 'drop table customers cascade' }],
    ['supabase_execute', { summary: 'trunc', sql: 'truncate customers, logs restart identity cascade' }],
    ['supabase_migration', { name: 'newt', summary: 'newt', sql: "create table public.things(id serial primary key, n text); insert into things(n) values ('a'); insert into logs(msg) values ('x')" }],
    ['supabase_migration', { name: 'rt', summary: 'rt', sql: "drop function public.add1(int); create function public.add1(i int) returns bigint language sql as 'select i::bigint';" }],
    ['supabase_policy', { action: 'update', table: 'public.customers', name: 'p_read', using: 'false', roles: ['anon'] }],
  ];
  const noop = await call('supabase_extension', { action: 'enable', name: 'plpgsql', schema: 'pg_catalog' });
  assert.doesNotMatch(noop.output, /can undo/);
  assert.equal(noop.record.undoable, false);
  for (const [tool, args] of cases) {
    const r = await call(tool, args);
    const u = await undo(r.record);
    assert.deepEqual(await data(), d0, `${args.name || args.summary || args.action}: data`);
    assert.deepEqual(await snap(), s0, `${args.name || args.summary || args.action}: schema`);
    await undo((await undo(u.record)).record); // redo, then undo again
    assert.deepEqual(await snap(), s0, `${args.name || args.summary || args.action}: schema after redo + undo`);
  }
  const trash = await q("select count(*)::int n from pg_class c join pg_namespace n on n.oid = c.relnamespace where nspname = 'kairo_trash' and relkind = 'r'");
  assert.ok(trash[0].n >= 1, 'dropped tables stay in the trash');
  assert.ok((await q("select count(*)::int n from supabase_migrations.schema_migrations where name = 'cols'"))[0].n === 1, 'migration recorded');
  assert.ok((await q("select count(*)::int n from supabase_migrations.schema_migrations where name = 'undo_cols'"))[0].n >= 1, 'undo recorded as a migration');
});

pgTest('safety: later edits stop an undo, unsafe SQL refused, size limit, no-key duplicates', async () => {
  await pg();
  await db.exec(`create table public.items(id serial primary key, name text, qty int); insert into items(name, qty) select 'i' || g, g from generate_series(1,5) g;
create function public.f() returns int language sql as 'select 1'; create table public.nopk(a int, b text);`);
  const r = await call('supabase_execute', { sql: 'update items set qty = qty + 100 where id <= 2', summary: 'bump' });
  await db.exec('update items set qty = 999 where id = 1');
  await assert.rejects(undo(r.record), /some rows changed after this change was made/);
  assert.equal((await q('select qty from items where id = 2'))[0].qty, 102, 'nothing undone');
  await undo(r.record, { force: true });
  assert.deepEqual((await q('select qty from items where id <= 2 order by id')).map((x) => x.qty), [1, 2]);

  const m = await call('supabase_migration', { name: 'f2', summary: 'f2', sql: "create or replace function public.f() returns int language sql as 'select 2'" });
  await db.exec("create or replace function public.f() returns int language sql as 'select 3'");
  assert.match((await preview(m.record)).conflicts.join(), /function public\.f\(\) changed since/);
  await assert.rejects(undo(m.record), (e) => e.status === 409 && e.conflicts.length === 1);

  await assert.rejects(call('supabase_execute', { sql: "do $$ begin execute 'drop table public.items'; end $$", summary: 'x' }), /would delete table public\.items for good/);
  await assert.rejects(call('supabase_execute', { sql: `insert into items(name) select 'x' from generate_series(1, ${track.LIMIT_ROWS + 1})`, summary: 'big' }), /more than Kairo can back up/);
  assert.equal((await q('select count(*)::int n from items'))[0].n, 5);
  const un = await call('supabase_execute', { sql: 'create index concurrently i1 on items(name)', summary: 'x', untracked: true });
  assert.equal(un.record, undefined);

  await db.exec("insert into nopk values (1,'x'), (1,'x'), (2,'y')");
  const np = await call('supabase_execute', { summary: 'np', sql: "delete from nopk where a = 1; update nopk set b = 'z'; insert into nopk values (2,'y')" });
  await undo(np.record);
  assert.deepEqual(await q('select * from nopk order by a, b'), [{ a: 1, b: 'x' }, { a: 1, b: 'x' }, { a: 2, b: 'y' }]);
});
