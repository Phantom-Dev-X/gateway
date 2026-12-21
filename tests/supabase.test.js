import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kairo-sb-'));
process.env.KAIRO_SUPABASE_STORE = path.join(dir, 'supabase.json');

const { startLogin, finishLogin, addToken, accessToken, _resetAuthState } = await import('../src/supabase/auth.js');
const { readStore, listConnections, removeConnection, saveConnection } = await import('../src/supabase/store.js');
const { _clearKeyCache } = await import('../src/supabase/api.js');
const { sqlKind, sqlRisks, qualified } = await import('../src/supabase/sql.js');
const { TOOLS, toolDefinitions, describeCall, callTool, policySql } = await import('../src/supabase/tools.js');
const { localOnly } = await import('../src/routes/supabase.js');

const TOKEN = 'sbp_' + 'a'.repeat(40);
const jsonRes = (body, status = 200, headers = {}) => new Response(body === null ? null : JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

/** Fake Supabase: records calls, answers by URL. */
function fakeSupabase(handler) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    const call = { url: u, method: init.method || 'GET', headers: init.headers || {}, body: init.body };
    calls.push(call);
    return handler(call) ?? jsonRes({ message: `unhandled ${u.pathname}` }, 404);
  };
  return { calls, fetchImpl };
}

test('pasted token: format checked, verified, stored with mode 0600, never listed', async () => {
  await assert.rejects(addToken('not-a-token', 'x', { fetchImpl: async () => jsonRes([]) }), /starts with "sbp_"/);
  await assert.rejects(addToken(TOKEN, 'x', { fetchImpl: async () => jsonRes({}, 401) }), /rejected this token/);
  const sb = fakeSupabase(({ url, headers }) => (url.pathname === '/v1/projects' && headers.Authorization === `Bearer ${TOKEN}` ? jsonRes([]) : null));
  const conn = await addToken(TOKEN, 'Work', { fetchImpl: sb.fetchImpl });
  assert.equal(conn.kind, 'token');
  if (process.platform !== 'win32') assert.equal(fs.statSync(process.env.KAIRO_SUPABASE_STORE).mode & 0o777, 0o600);
  const listed = JSON.stringify(listConnections());
  assert.ok(!listed.includes(TOKEN), 'token must never be listed');
  assert.equal(await accessToken(conn.id), TOKEN);
  assert.ok(removeConnection(conn.id));
});

test('browser sign-in: PKCE + registered client, code exchange, refresh when expired', async () => {
  _resetAuthState();
  let tokenCalls = 0;
  const sb = fakeSupabase(({ url, method, body }) => {
    if (url.pathname.startsWith('/.well-known/')) return jsonRes({ authorization_endpoint: 'https://api.supabase.com/v1/oauth/authorize', token_endpoint: 'https://api.supabase.com/v1/oauth/token', registration_endpoint: 'https://api.supabase.com/platform/oauth/apps/register' });
    if (url.pathname === '/platform/oauth/apps/register' && method === 'POST') return jsonRes({ client_id: 'client-1', client_secret: 'csecret' }, 201);
    if (url.pathname === '/v1/oauth/token') {
      tokenCalls++;
      const p = new URLSearchParams(body);
      if (p.get('grant_type') === 'authorization_code') {
        assert.equal(p.get('code'), 'the-code');
        assert.ok(p.get('code_verifier')?.length >= 43);
        return jsonRes({ access_token: 'at-1', refresh_token: 'rt-1', expires_in: 1 });
      }
      assert.equal(p.get('grant_type'), 'refresh_token');
      assert.equal(p.get('refresh_token'), 'rt-1');
      return jsonRes({ access_token: 'at-2', refresh_token: 'rt-2', expires_in: 3600 });
    }
    if (url.pathname === '/v1/organizations') return jsonRes([{ name: 'Acme' }]);
    return null;
  });
  const { url, state } = await startLogin('http://localhost:4000/api/supabase/callback', { fetchImpl: sb.fetchImpl });
  const u = new URL(url);
  assert.equal(u.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(u.searchParams.get('client_id'), 'client-1');
  assert.equal(u.searchParams.get('state'), state);
  const conn = await finishLogin(state, 'the-code', { fetchImpl: sb.fetchImpl });
  assert.equal(conn.label, 'Supabase: Acme');
  await assert.rejects(finishLogin(state, 'the-code', { fetchImpl: sb.fetchImpl }), /expired or was already used/);
  // expires_in 1s minus refresh margin → refresh on use
  assert.equal(await accessToken(conn.id, { fetchImpl: sb.fetchImpl }), 'at-2');
  assert.equal(tokenCalls, 2);
  assert.ok(!JSON.stringify(listConnections()).includes('at-2'));
  // the registered client is reused for the next sign-in
  const regs = sb.calls.filter((c) => c.url.pathname === '/platform/oauth/apps/register').length;
  await startLogin('http://localhost:4000/api/supabase/callback', { fetchImpl: sb.fetchImpl });
  assert.equal(sb.calls.filter((c) => c.url.pathname === '/platform/oauth/apps/register').length, regs);
  removeConnection(conn.id);
});

test('sql classification and risks', () => {
  assert.equal(sqlKind('select 1; -- delete from x'), 'read');
  assert.equal(sqlKind("select 'drop table x'"), 'read');
  assert.equal(sqlKind('with d as (delete from t returning *) select * from d'), 'change');
  assert.equal(sqlKind('insert into t values (1)'), 'change');
  assert.ok(sqlRisks('delete from public.orders').some((r) => /every row|WHERE/i.test(r)));
  assert.ok(sqlRisks('drop table public.orders').length > 0);
  assert.deepEqual(sqlRisks('update t set a = 1 where id = 2').filter((r) => /every row/i.test(r)), []);
  assert.equal(qualified('orders'), 'public.orders');
  assert.equal(qualified('auth.users'), 'auth.users');
  assert.equal(qualified('My Table'), 'public."My Table"');
});

test('tool definitions are complete and grouped', () => {
  const defs = toolDefinitions();
  assert.ok(defs.groups.length >= 6);
  const names = new Set();
  for (const t of defs.tools) {
    assert.match(t.name, /^supabase_[a-z_]+$/);
    assert.ok(!names.has(t.name)); names.add(t.name);
    assert.ok(t.description.length > 20);
    for (const r of t.parameters.required) assert.ok(t.parameters.properties[r], `${t.name} requires undefined ${r}`);
  }
  for (const g of defs.groups) assert.ok(g.tools.length > 0, `${g.name} empty`);
  assert.equal(TOOLS.length, defs.tools.length);
  const writes = Object.fromEntries(defs.tools.map((t) => [t.name, t.writes]));
  assert.equal(writes.supabase_execute, 'always');
  assert.equal(writes.supabase_policy, 'always');
  assert.equal(writes.supabase_storage, 'some');
  assert.equal(writes.supabase_query, 'never');
  assert.equal(writes.supabase_overview, 'never');
});

test('describeCall: reads need no approval, changes show SQL and risks', () => {
  assert.deepEqual(describeCall('supabase_query', { sql: 'select 1' }), { change: false, risks: [] });
  const d = describeCall('supabase_execute', { sql: 'delete from public.orders', summary: 'Clear orders' });
  assert.equal(d.change, true);
  assert.equal(d.title, 'Clear orders');
  assert.match(d.detail, /delete from public.orders/);
  assert.ok(d.risks.length > 0);
  assert.equal(describeCall('supabase_storage', { action: 'list', bucket: 'a' }).change, false);
  assert.equal(describeCall('supabase_storage', { action: 'upload', bucket: 'a', path: 'x.txt', content: 'hi' }).change, true);
  assert.equal(describeCall('supabase_settings', { action: 'get', area: 'auth' }).change, false);
  assert.equal(describeCall('supabase_api', { method: 'GET', path: '/v1/projects/{ref}' }).change, false);
  assert.equal(describeCall('supabase_api', { method: 'PATCH', path: '/v1/projects/{ref}/config/auth', body: {} }).change, true);
  assert.throws(() => describeCall('supabase_execute', { summary: 'x' }), /missing sql/);
  assert.throws(() => describeCall('supabase_nope', {}), /Unknown/);
  const s = describeCall('supabase_secrets', { action: 'set', secrets: [{ name: 'STRIPE_KEY', value: 'sk_live_123' }] });
  assert.ok(!s.detail.includes('sk_live_123'), 'secret value must not appear on the card');
  // camelCase key names hid secrets in plain text on the card (and so in the saved transcript).
  const api = describeCall('supabase_api', { method: 'POST', path: '/v1/projects/{ref}/config', body: {
    apiKey: 'sk_live_AAA', authToken: 'bbb', serviceRoleKey: 'ccc', connectionString: 'ddd',
    jwtSecret: 'eee', region: 'eu-west-1', tables: 3, note: 'eyJhbGciOiJIUzI1NiJ9.payload.sig',
  } });
  for (const leaked of ['sk_live_AAA', 'bbb', 'ccc', 'ddd', 'eee', 'payload.sig']) assert.ok(!api.detail.includes(leaked), `leaked ${leaked}`);
  assert.match(api.detail, /eu-west-1/, 'ordinary values are still shown');
  assert.match(api.detail, /"tables": 3/, 'numbers are unchanged');
});

test('policy SQL', () => {
  assert.equal(policySql({ action: 'create', table: 'orders', name: 'own rows', command: 'select', roles: ['authenticated'], using: '(select auth.uid()) = user_id' }),
    'create policy "own rows" on public.orders as permissive for select to authenticated using ((select auth.uid()) = user_id);');
  assert.equal(policySql({ action: 'delete', table: 'public.orders', name: 'p1' }), 'drop policy p1 on public.orders;');
  assert.equal(policySql({ action: 'enable_rls', table: 'orders' }), 'alter table public.orders enable row level security;');
  assert.match(policySql({ action: 'update', table: 'orders', name: 'p1', using: 'true', new_name: 'p2' }), /alter policy p1 on public.orders using \(true\);\nalter policy p1 on public.orders rename to p2;/);
  assert.throws(() => policySql({ action: 'create', table: 'orders', name: 'p', command: 'insert', using: 'true' }), /with_check/);
  assert.throws(() => policySql({ action: 'update', table: 'orders', name: 'p', command: 'select' }), /delete it and create/);
});

test('callTool runs SQL read-only for reads, migrations for schema, storage with the server key', async () => {
  _clearKeyCache();
  const conn = saveConnection({ id: 'sb_test1', kind: 'token', label: 't', createdAt: '', token: TOKEN });
  const ref = 'abcdefghijklmnop';
  const sb = fakeSupabase(({ url, method, body, headers }) => {
    if (url.hostname === 'api.supabase.com') {
      assert.equal(headers.Authorization, `Bearer ${TOKEN}`);
      if (url.pathname === `/v1/projects/${ref}/database/query`) {
        const b = JSON.parse(body);
        if (/^select pg_terminate/.test(b.query)) return jsonRes([{ ok: true }], 201);
        if (b.query.startsWith('select json_build_object')) return jsonRes([{ overview: { tables: [{ name: 'orders' }] } }], 201);
        if (b.read_only) return jsonRes([{ id: 1 }, { id: 2 }], 201);
        // Changes run with their backup: the last statement returns what was changed.
        if (b.query.includes('delete from kairo.undo_log')) return jsonRes([{ kairo: { log: /insert into public.orders/.test(b.query) ? [{ seq: 1, kind: 'insert', tbl: 'public.orders', old: null, new: '{"id":9}', info: null }] : [{ seq: 1, kind: 'migration', info: { version: '20261204000000' } }], after: null } }], 201);
        return jsonRes([{ id: 9 }], 201);
      }
      if (url.pathname === `/v1/projects/${ref}/database/migrations` && method === 'POST') return jsonRes({}, 200);
      if (url.pathname === `/v1/projects/${ref}/api-keys`) return jsonRes([{ name: 'anon', api_key: 'anon-key' }, { name: 'service_role', api_key: 'srv-key' }]);
      if (url.pathname === `/v1/projects/${ref}/config/auth`) return jsonRes({ site_url: 'https://x', external_google_secret: 'g-secret', jwt_exp: 3600 });
      if (url.pathname === `/v1/projects/${ref}/advisors/security`) return jsonRes({ lints: [{ level: 'ERROR', title: 'RLS disabled', detail: 'public.orders', remediation: 'enable it' }] });
      if (url.pathname === `/v1/projects/${ref}/analytics/endpoints/logs.all`) return jsonRes({ result: [{ timestamp: 1, event_message: 'boom' }] });
    }
    if (url.hostname === `${ref}.supabase.co`) {
      assert.equal(headers.apikey, 'srv-key');
      if (url.pathname === '/storage/v1/object/avatars/me%20too/a.png' && method === 'POST') return jsonRes({ Key: 'avatars/me too/a.png' });
      if (url.pathname === '/storage/v1/bucket') return jsonRes([{ id: 'avatars', public: false }]);
    }
    return null;
  });
  const run = (tool, args) => callTool({ connection: conn.id, project: ref, tool, args, fetchImpl: sb.fetchImpl });

  const ov = await run('supabase_overview', {});
  assert.match(ov, /orders/);
  const q = await run('supabase_query', { sql: 'select id from public.orders' });
  assert.match(q, /2 rows/);
  const qCall = sb.calls.filter((c) => c.url.pathname.endsWith('/database/query')).at(-1);
  assert.equal(JSON.parse(qCall.body).read_only, true);

  const ex = await run('supabase_execute', { sql: 'insert into public.orders default values returning id', summary: 'x' });
  assert.match(ex, /"id": 9/);
  assert.match(ex, /public\.orders: 1 inserted \(1 row backed up\)/);
  const exBody = JSON.parse(sb.calls.at(-1).body);
  assert.equal(exBody.read_only, undefined);
  assert.match(exBody.query, /create trigger zz_kairo_capture/);

  assert.match(await run('supabase_migration', { name: 'Add Orders Status!', sql: 'alter table public.orders add column status text;', summary: 'x' }), /add_orders_status/);
  const migBody = JSON.parse(sb.calls.at(-1).body).query;
  assert.match(migBody, /insert into supabase_migrations\.schema_migrations\(version, name, statements\) values \(v, 'add_orders_status'/);
  assert.match(migBody, /alter table public\.orders add column status text;/);

  assert.match(await run('supabase_storage', { action: 'upload', bucket: 'avatars', path: 'me too/a.png', content_base64: Buffer.from('PNG').toString('base64'), content_type: 'image/png' }), /Uploaded 3 bytes/);
  const up = sb.calls.at(-1);
  assert.equal(up.headers['Content-Type'], 'image/png');
  assert.equal(up.headers['x-upsert'], 'true');
  assert.match(await run('supabase_storage', { action: 'list_buckets' }), /avatars/);
  assert.equal(sb.calls.filter((c) => c.url.pathname.endsWith('/api-keys')).length, 1, 'server key cached');

  const auth = await run('supabase_settings', { action: 'get', area: 'auth' });
  assert.ok(!auth.includes('g-secret') && auth.includes('(set)'));
  assert.match(await run('supabase_advisors', { type: 'security' }), /RLS disabled/);
  const logs = await run('supabase_logs', { service: 'postgres', search: "it's" });
  assert.match(logs, /boom/);
  assert.match(sb.calls.at(-1).url.searchParams.get('sql'), /from postgres_logs where strpos\(event_message, 'it''s'\) > 0/);
  assert.match(await run('supabase_activity', { action: 'terminate', pid: 42 }), /Done/);

  await assert.rejects(run('supabase_api', { method: 'GET', path: '/v1/projects/otherproject123/secrets' }), /Only this project/);
  // A longer ref that merely starts with this one is a different project: `/v1/projects/abcdefghijklmnop` + "x".
  await assert.rejects(run('supabase_api', { method: 'GET', path: `/v1/projects/${ref}x/secrets` }), /Only this project/);
  await assert.rejects(run('supabase_api', { method: 'GET', path: `/v1/projects/${ref}-other/keys` }), /Only this project/);
  await assert.rejects(run('supabase_api', { method: 'GET', path: '/v1/organizations' }), /Only this project/);
  await assert.rejects(callTool({ connection: conn.id, project: 'Bad Ref!', tool: 'supabase_overview', args: {}, fetchImpl: sb.fetchImpl }), /No Supabase project chosen/);
  await assert.rejects(callTool({ connection: 'sb_gone', project: ref, tool: 'supabase_overview', args: {}, fetchImpl: sb.fetchImpl }), /no longer exists/);
  removeConnection(conn.id);
});

test('expired sign-in: one retry with a forced refresh, then a plain error', async () => {
  const conn = saveConnection({ id: 'sb_test2', kind: 'token', label: 't', createdAt: '', token: TOKEN });
  let n = 0;
  const fetchImpl = async () => { n++; return jsonRes({ message: 'JWT expired' }, 401); };
  await assert.rejects(callTool({ connection: conn.id, project: 'abcdefghijklmnop', tool: 'supabase_migrations', args: {}, fetchImpl }), /Sign in again/);
  assert.equal(n, 2);
  removeConnection(conn.id);
});

test('localOnly guard blocks other sites and non-local hosts', () => {
  const run = (headers) => {
    let status = 0; let passed = false;
    const req = { get: (h) => headers[h.toLowerCase()] };
    const res = { status(s) { status = s; return this; }, json() { return this; } };
    localOnly(req, res, () => { passed = true; });
    return passed ? 'pass' : status;
  };
  assert.equal(run({ host: 'localhost:4000' }), 'pass');
  assert.equal(run({ host: '127.0.0.1:4000', origin: 'http://127.0.0.1:4000' }), 'pass');
  assert.equal(run({ host: 'localhost:4000', origin: 'https://evil.example' }), 403);
  assert.equal(run({ host: 'localhost:4000', origin: 'http://localhost:5173' }), 403);
  assert.equal(run({ host: 'evil.example:4000' }), 403);
  assert.equal(run({ host: 'localhost:4000', origin: 'null' }), 403);
});

test('store never holds tokens in the public view after cleanup', () => {
  assert.equal(readStore().connections.length, 0);
});
