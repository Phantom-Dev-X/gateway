// The Supabase map (real tables and columns for the AI) and the help added to "does not exist" errors.
// The real-Postgres part needs KAIRO_PGLITE (see supabase-undo.test.js).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kairo-map-'));
process.env.KAIRO_SUPABASE_STORE = path.join(dir, 'supabase.json');

const { saveConnection } = await import('../src/supabase/store.js');
const map = await import('../src/supabase/schemaMap.js');
const { runTool } = await import('../src/supabase/tools.js');

const REF = 'abcdefghijklmnop';
saveConnection({ id: 'sb_m', kind: 'token', label: 't', createdAt: '', token: 'sbp_' + 'a'.repeat(40) });
const jsonRes = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const SAMPLE = {
  tables: [
    { schema: 'public', name: 'sellers', kind: 'table', rows: 12, rls: true, policies: 3,
      cols: [['id', 'uuid', false, true, true], ['user_id', 'uuid', false, false, false], ['business_name', 'text', false, false, false], ['store_logo', 'text', true, false, false], ['profile_image', 'text', true, false, false], ['created_at', 'timestamp with time zone', false, false, true]],
      fks: [[['user_id'], 'auth.users', ['id']]] },
    { schema: 'public', name: 'products', kind: 'table', rows: 40, rls: false, policies: 0,
      cols: [['id', 'bigint', false, true, true], ['seller_id', 'uuid', false, false, false], ['name', 'text', false, false, false], ['image_url', 'text', true, false, false]],
      fks: [[['seller_id'], 'public.sellers', ['id']]] },
    { schema: 'public', name: 'seller_stats', kind: 'view', rows: 0, rls: false, policies: 0, cols: [['seller_id', 'uuid', true, false, false], ['n', 'bigint', true, false, false]], fks: [] },
  ],
  functions: [{ schema: 'public', name: 'get_stats', args: 'p_seller uuid', returns: 'json' }],
  enums: [{ schema: 'public', name: 'order_status', values: ['pending', 'paid'] }],
  buckets: [{ id: 'store-assets', public: true }, { id: 'kyc', public: false }],
};

test('formatSchemaMap: one compact line per table with types, keys, NULL marks, relations; functions, enums, buckets', () => {
  const text = map.formatSchemaMap(SAMPLE);
  assert.match(text, /^Format: /);
  assert.match(text, /^sellers \(~12 rows, RLS on, 3 policies\): id uuid PK, user_id uuid → auth\.users\.id, business_name text, store_logo text\?, profile_image text\?, created_at timestamptz$/m);
  assert.match(text, /^products \(~40 rows, RLS OFF\): id int8 PK, seller_id uuid → sellers\.id, name text, image_url text\?$/m);
  assert.match(text, /^seller_stats \(view, ~0 rows\): seller_id uuid\?, n int8\?$/m);
  assert.match(text, /Functions \(RPC\): get_stats\(p_seller uuid\) → json/);
  assert.match(text, /Enums: order_status: pending \| paid/);
  assert.match(text, /Storage buckets: store-assets \(public\), kyc \(private\)/);
  assert.match(map.formatSchemaMap({ tables: [], functions: [], enums: [], buckets: [] }), /No tables yet\.\nStorage buckets: none/);
  assert.equal(map.formatSchemaMap(null), '');
});

test('formatSchemaMap stays under the limit: types dropped first, then tables listed by name only', () => {
  const big = { ...SAMPLE, tables: Array.from({ length: 120 }, (_, i) => ({ schema: 'public', name: `table_${i}`, kind: 'table', rows: i, rls: true, policies: 1, cols: Array.from({ length: 12 }, (_, j) => [`column_number_${j}`, 'character varying(255)', true, j === 0, false]), fks: [] })) };
  const text = map.formatSchemaMap(big, { maxChars: 9000 });
  assert.ok(text.length <= 9000 + 2000, `length ${text.length}`);
  assert.doesNotMatch(text, /varchar/, 'types dropped when too big');
  assert.match(text, /^table_0 \(~0 rows, RLS on, 1 policy\): column_number_0 PK, column_number_1\?/m);
  assert.match(text, /More tables \(columns not shown here; use supabase_describe\): .*table_119/);
  const mid = { ...SAMPLE, tables: big.tables.slice(0, 25) };
  const midText = map.formatSchemaMap(mid, { maxChars: 9000 });
  assert.doesNotMatch(midText, /More tables/, 'without types everything fits');
});

test('closest and referencedTables', () => {
  assert.deepEqual(map.closest('logo_url', ['id', 'business_name', 'store_logo', 'profile_image']), ['store_logo']);
  assert.deepEqual(map.closest('busines_name', ['id', 'business_name', 'store_logo']), ['business_name']);
  assert.deepEqual(map.closest('zzz', ['id', 'name']), []);
  assert.deepEqual(map.referencedTables('SELECT s.id FROM public.sellers s JOIN "products" p ON p.seller_id = s.id -- from x\nwhere exists (select 1 from seller_stats)'),
    [{ schema: 'public', name: 'sellers' }, { schema: '', name: 'products' }, { schema: '', name: 'seller_stats' }]);
  assert.deepEqual(map.referencedTables('update public.sellers set a = 1'), [{ schema: 'public', name: 'sellers' }]);
  assert.deepEqual(map.referencedTables('insert into products(name) values (1)'), [{ schema: '', name: 'products' }]);
});

test('explainWithMap: missing column (the logo_url case), missing table, function with other arguments', () => {
  const sql = 'SELECT id, business_name, logo_url, avatar_url FROM sellers LIMIT 10';
  const col = map.explainWithMap(SAMPLE, sql, 'Supabase error (HTTP 400): Failed to run sql query: ERROR:  42703: column "logo_url" does not exist\nLINE 1: SELECT id, business_name, logo_url, avatar_url FROM sellers LIMIT 10');
  assert.match(col, /^Kairo: "logo_url" is not a column of public\.sellers\. Closest real columns: store_logo\./);
  assert.match(col, /Columns of public\.sellers: id uuid PK, user_id uuid, business_name text, store_logo text\?, profile_image text\?, created_at timestamptz/);
  // Alias-qualified column, two tables.
  const two = map.explainWithMap(SAMPLE, 'select p.image, s.id from public.products p join public.sellers s on s.id = p.seller_id', 'ERROR: 42703: column p.image does not exist');
  assert.match(two, /"image" is not a column of public\.products or public\.sellers\. Closest real columns: image_url/);
  assert.match(two, /Columns of public\.products: .*\nColumns of public\.sellers: /);
  // INSERT: "of relation".
  const ins = map.explainWithMap(SAMPLE, 'insert into public.products(nam) values (1)', 'ERROR: 42703: column "nam" of relation "products" does not exist');
  assert.match(ins, /"nam" is not a column of public\.products\. Closest real columns: name/);
  // Nothing similar: says the data may not be stored, ask before adding.
  assert.match(map.explainWithMap(SAMPLE, 'select phone from sellers', 'column "phone" does not exist'), /No similar column exists, so this data may not be stored yet \(ask the user before adding a column\)/);
  const rel = map.explainWithMap(SAMPLE, 'select * from public.seller', 'ERROR: 42P01: relation "public.seller" does not exist');
  assert.match(rel, /^Kairo: there is no table or view "public\.seller"\. Closest: public\.sellers/);
  assert.match(rel, /Tables in public: public\.sellers, public\.products, public\.seller_stats/);
  const fn = map.explainWithMap(SAMPLE, 'select get_stats(1)', 'ERROR: 42883: function get_stats(integer) does not exist');
  assert.match(fn, /get_stats exists with these arguments: public\.get_stats\(p_seller uuid\) → json\. Match the argument types/);
  assert.match(map.explainWithMap(SAMPLE, 'select get_stat()', 'ERROR: function public.get_stat() does not exist'), /no function "get_stat"\. Closest: get_stats/);
  assert.equal(map.explainWithMap(SAMPLE, 'select 1', 'ERROR: syntax error at or near "selec"'), '');
});

test('runTool adds the real columns to the error, fetching the map fresh; changes clear the cached map', async () => {
  map._resetSchemaMapCache();
  let mapFetches = 0;
  const fetchImpl = async (url, init) => {
    const q = JSON.parse(init.body).query;
    if (/as map$/.test(q.trim())) { mapFetches++; return jsonRes([{ map: SAMPLE }], 201); }
    if (/logo_url/.test(q)) return jsonRes({ message: 'Failed to run sql query: ERROR:  42703: column "logo_url" does not exist' }, 400);
    if (/syntax/.test(q)) return jsonRes({ message: 'ERROR: 42601: syntax error at or near "syntax"' }, 400);
    return jsonRes([{ ok: 1 }], 201);
  };
  await assert.rejects(runTool({ connection: 'sb_m', project: REF, tool: 'supabase_query', args: { sql: 'select logo_url from public.sellers' }, fetchImpl }),
    (e) => /column "logo_url" does not exist\nKairo: "logo_url" is not a column of public\.sellers\. Closest real columns: store_logo\.\nColumns of public\.sellers:/.test(e.message));
  assert.equal(mapFetches, 1);
  await assert.rejects(runTool({ connection: 'sb_m', project: REF, tool: 'supabase_query', args: { sql: 'select syntax' }, fetchImpl }), (e) => !/Kairo:/.test(e.message));
  assert.equal(mapFetches, 1, 'other errors do not fetch the map');
  // Cached for the prompt; a change clears it.
  await map.getSchemaMap('sb_m', REF, { fetchImpl });
  await map.getSchemaMap('sb_m', REF, { fetchImpl });
  assert.equal(mapFetches, 1, 'the fresh map from the error is reused');
  map.invalidateSchemaMap(REF);
  await map.getSchemaMap('sb_m', REF, { fetchImpl });
  assert.equal(mapFetches, 2);
  // A change through runTool clears it as well.
  await runTool({ connection: 'sb_m', project: REF, tool: 'supabase_execute', args: { sql: 'update public.products set name = name', summary: 'x', untracked: true }, fetchImpl }).catch(() => {});
  await map.getSchemaMap('sb_m', REF, { fetchImpl });
  assert.equal(mapFetches, 3);
});

/* ---------------- against a real Postgres ---------------- */

const PG = process.env.KAIRO_PGLITE;
const pgTest = (name, fn) => test(name, { skip: !PG && 'set KAIRO_PGLITE to run against a real Postgres' }, fn);

pgTest('the map SQL runs on Postgres and the error help works with real Postgres errors', async () => {
  const { PGlite } = await import(PG);
  const db = new PGlite();
  await db.exec(`create schema auth; create table auth.users(id uuid primary key);
create schema storage; create table storage.buckets(id text primary key, public boolean default false);
insert into storage.buckets values ('store-assets', true), ('kyc', false);
create type public.order_status as enum ('pending', 'paid');
create table public.sellers(id uuid primary key, user_id uuid not null references auth.users(id), business_name text not null, store_logo text, created_at timestamptz not null default now());
alter table public.sellers enable row level security;
create policy own on public.sellers for select using (true);
create table public.products(id bigint generated always as identity primary key, seller_id uuid not null references public.sellers(id), name text not null, image_url text, status public.order_status);
create table public.pairs(a int, b int, primary key (a, b));
create table public.pair_notes(id serial primary key, a int, b int, foreign key (a, b) references public.pairs(a, b));
create view public.seller_names as select id, business_name from public.sellers;
create function public.get_stats(p_seller uuid) returns json language sql as $$ select '{}'::json $$;`);
  const fetchImpl = async (url, init) => {
    try { const res = await db.exec(JSON.parse(init.body).query); return jsonRes(res.at(-1)?.rows ?? [], 201); }
    catch (e) { return jsonRes({ message: `Failed to run sql query: ERROR:  ${e.code ? `${e.code}: ` : ''}${e.message}` }, 400); }
  };
  map._resetSchemaMapCache();
  const data = await map.getSchemaMap('sb_m', REF, { fetchImpl });
  const text = map.formatSchemaMap(data);
  assert.match(text, /^sellers \(~\d+ rows, RLS on, 1 policy\): id uuid PK, user_id uuid → auth\.users\.id, business_name text, store_logo text\?, created_at timestamptz$/m);
  assert.match(text, /^products \(~\d+ rows, RLS OFF\): id int8 PK, seller_id uuid → sellers\.id, name text, image_url text\?, status order_status\?$/m);
  assert.match(text, /^pair_notes \([^)]*\): id int PK, a int\?, b int\?; \(a, b\) → pairs\(a, b\)$/m);
  assert.match(text, /^seller_names \(view, [^)]*\): id uuid\?, business_name text\?$/m);
  assert.match(text, /get_stats\(p_seller uuid\) → json/);
  assert.match(text, /Enums: order_status: pending \| paid/);
  assert.match(text, /Storage buckets: kyc \(private\), store-assets \(public\)/);
  assert.doesNotMatch(text, /auth\.users \(|storage\.buckets \(/, 'Supabase\'s own schemas are left out');

  await assert.rejects(runTool({ connection: 'sb_m', project: REF, tool: 'supabase_query', args: { sql: 'SELECT id, business_name, logo_url, avatar_url FROM public.sellers LIMIT 10' }, fetchImpl }),
    (e) => /Kairo: "logo_url" is not a column of public\.sellers\. Closest real columns: store_logo\./.test(e.message) && /Columns of public\.sellers: id uuid PK/.test(e.message));
  await assert.rejects(runTool({ connection: 'sb_m', project: REF, tool: 'supabase_query', args: { sql: 'select * from public.seller' }, fetchImpl }),
    (e) => /there is no table or view "public\.seller"\. Closest: public\.sellers/.test(e.message));
  await assert.rejects(runTool({ connection: 'sb_m', project: REF, tool: 'supabase_query', args: { sql: 'select public.get_stats(1)' }, fetchImpl }),
    (e) => /get_stats exists with these arguments: public\.get_stats\(p_seller uuid\)/.test(e.message));
  // 0.16.30: the full map on request (supabase_map) is the same text.
  const viaTool = await runTool({ connection: 'sb_m', project: REF, tool: 'supabase_map', args: {}, fetchImpl });
  assert.equal(typeof viaTool === 'string' ? viaTool : viaTool?.text ?? viaTool?.output, text);
  await db.close();
});

test('0.16.30: only the table names go with every request (one short line); the columns come from supabase_map', () => {
  const line = map.formatTableNames(SAMPLE);
  assert.equal(line, 'Tables (3): sellers, products, seller_stats. Functions (RPC): 1. Storage buckets: store-assets, kyc.');
  assert.doesNotMatch(line, /business_name|uuid/);
  assert.equal(map.formatTableNames({ tables: [] }), 'Tables: none yet.');
  assert.equal(map.formatTableNames(null), '');
  const many = { tables: Array.from({ length: 300 }, (_, i) => ({ schema: 'public', name: `table_number_${i}` })) };
  const cut = map.formatTableNames(many);
  assert.ok(cut.length <= 1600);
  assert.match(cut, /… \d+ more \(supabase_map lists them all\)/);
});
