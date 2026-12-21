// The Supabase tools Kairo (and later Claude Desktop) can use, in groups that are loaded on
// demand. Each tool says whether a call changes something (Kairo asks before changes) and what the
// approval card shows. Calls run against one project of one saved connection.
import { explainSqlError, formatSchemaMap, getSchemaMap, invalidateSchemaMap } from './schemaMap.js';
import { mgmt, runSql, storage, projectUrl, SupabaseError } from './api.js';
import { overviewSql, describeRelationSql, describeFunctionSql, listSql, LIST_KINDS, activitySql, cronInstalledSql } from './catalog.js';
import { getConnection } from './store.js';
import { sqlKind, sqlRisks, lit, ident, qualified, splitName } from './sql.js';
import { trackedChangeSql, buildRecord, describeRecord, sampleRows, recordId, migrationName as trackedName } from './track.js';

export const GROUPS = {
  database: 'see tables, columns, relations, functions, triggers, policies; read data (SQL); run any SQL change (insert/update/delete, dummy data)',
  schema: 'tracked schema changes (migrations): tables, columns, functions/RPCs, triggers, views; row level security policies; extensions; TypeScript types',
  storage: 'storage buckets and files: list, upload from the workspace, download, move, delete, signed/public URLs',
  edge_functions: 'Edge Functions: list, read, deploy from the workspace, delete',
  settings: 'project settings (auth, API, database, pooler, storage, realtime, network, SSL), Edge Function secrets, any Management API call',
  debugging: 'logs (API, Postgres, auth, storage, realtime, functions), security/performance advisors, running queries and locks'
};

const MAX_OUTPUT = 40000;
const MAX_ROWS = 200;

function cap(text) {
  const s = String(text ?? '');
  return s.length > MAX_OUTPUT ? `${s.slice(0, MAX_OUTPUT)}\n… (${s.length - MAX_OUTPUT} more characters not shown: narrow the request)` : s;
}
const json = (v) => JSON.stringify(v, null, 1);
/** First value of the first row of a catalog query. */
const scalar = (rows) => (Array.isArray(rows) && rows[0] ? Object.values(rows[0])[0] : null);

// The NAME decides, with everything that is not a letter or digit removed: `apiKey`, `serviceRoleKey`
// and `apikey` all end in "key" and used to be printed in full on the approval card (it required a
// literal "_key"). A credential-shaped VALUE is masked whatever it is called.
const SECRET_KEY = /(?:secret|password|passwd|passphrase|pass|key|token|private|credential|dsn|connectionstring|connstr)s?$/i;
const SECRET_VALUE = /^(?:eyJ[\w-]{8,}\.|sk_(?:live|test)_|pk_(?:live|test)_|ghp_|gho_|ghs_|xox[baprs]-|sbp_)/;
function maskSecrets(value) {
  if (Array.isArray(value)) return value.map(maskSecrets);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [
      k,
      typeof v === 'string' && v && (SECRET_KEY.test(String(k).replace(/[^A-Za-z0-9]/g, '')) || SECRET_VALUE.test(v)) ? '••••(set)' : maskSecrets(v),
    ]));
  }
  return value;
}

function rowsOutput(rows, what = 'Result') {
  if (!Array.isArray(rows)) return cap(json(rows));
  if (!rows.length) return `${what}: no rows.`;
  const shown = rows.slice(0, MAX_ROWS);
  return cap(`${what}: ${rows.length} row${rows.length === 1 ? '' : 's'}${rows.length > MAX_ROWS ? ` (first ${MAX_ROWS} shown; use LIMIT/OFFSET or a filter)` : ''}\n${json(shown)}`);
}

const need = (args, ...keys) => {
  const missing = keys.filter((k) => args[k] === undefined || args[k] === null || args[k] === '');
  if (missing.length) throw new SupabaseError(`Missing ${missing.join(', ')}.`, 400);
};
const p = (ref) => `/v1/projects/${encodeURIComponent(ref)}`;
const migrationName = trackedName;

/**
 * Run a database change with its backup (see track.js): one transaction that also records what it
 * changed, so Kairo can undo it. history: record it in Supabase's migration history.
 */
export async function runTracked(ctx, { sql, tool, title, history = null, extra = '', showRows = false }) {
  const t = trackedChangeSql(sql, { history });
  const rows = await runSql(ctx.connection, ctx.ref, t.sql, { fetchImpl: ctx.fetchImpl, timeoutMs: 170000 });
  const record = buildRecord({ result: Array.isArray(rows) ? rows[0] : rows, tool, title, sql, project: ctx.ref, analysis: t.analysis, historyName: history?.name });
  return { output: changeOutput(record, { extra, showRows }), record };
}

export function changeOutput(record, { extra = '', showRows = false } = {}) {
  const lines = describeRecord(record);
  const out = [extra || (lines.length ? 'Done.' : 'Done. Nothing changed: no rows or schema objects were affected.')];
  if (lines.length) out.push(lines.map((l) => `- ${l}`).join('\n'));
  if (showRows && record.rows.length) {
    const sample = sampleRows(record, 20);
    out.push(`Changed rows${record.rows.length > sample.length ? ` (first ${sample.length} of ${record.rows.length})` : ''}:\n${json(sample)}`);
  }
  if (record.notes.length) out.push(`Not covered by the backup:\n${record.notes.map((n) => `- ${n}`).join('\n')}`);
  if (record.undoable) out.push('Kairo saved a backup: the user can undo this from the Supabase changes list.');
  return cap(out.join('\n'));
}

/* ---------------- RLS policies ---------------- */

const POLICY_COMMANDS = ['all', 'select', 'insert', 'update', 'delete'];
export function policySql(a) {
  need(a, 'action', 'table');
  const table = qualified(a.table);
  const roles = Array.isArray(a.roles) && a.roles.length ? a.roles.map((r) => (r === 'public' ? 'public' : ident(r))).join(', ') : null;
  switch (a.action) {
    case 'create': {
      need(a, 'name');
      const cmd = String(a.command || 'all').toLowerCase();
      if (!POLICY_COMMANDS.includes(cmd)) throw new SupabaseError(`command must be one of ${POLICY_COMMANDS.join(', ')}.`, 400);
      if (cmd === 'insert' && a.using) throw new SupabaseError('An INSERT policy only takes with_check (not using).', 400);
      if ((cmd === 'select' || cmd === 'delete') && a.with_check) throw new SupabaseError(`A ${cmd.toUpperCase()} policy only takes using (not with_check).`, 400);
      return `create policy ${ident(a.name)} on ${table} as ${a.permissive === false ? 'restrictive' : 'permissive'} for ${cmd} to ${roles || 'public'}${a.using ? ` using (${a.using})` : ''}${a.with_check ? ` with check (${a.with_check})` : ''};`;
    }
    case 'update': {
      need(a, 'name');
      if (a.command || a.permissive !== undefined) throw new SupabaseError('A policy\'s command or permissive/restrictive type cannot be changed in place: delete it and create it again (both in one go is fine).', 400);
      const parts = [];
      if (roles || a.using || a.with_check) parts.push(`alter policy ${ident(a.name)} on ${table}${roles ? ` to ${roles}` : ''}${a.using ? ` using (${a.using})` : ''}${a.with_check ? ` with check (${a.with_check})` : ''};`);
      if (a.new_name) parts.push(`alter policy ${ident(a.name)} on ${table} rename to ${ident(a.new_name)};`);
      if (!parts.length) throw new SupabaseError('Nothing to change: give roles, using, with_check or new_name.', 400);
      return parts.join('\n');
    }
    case 'delete': need(a, 'name'); return `drop policy ${ident(a.name)} on ${table};`;
    case 'enable_rls': return `alter table ${table} enable row level security;`;
    case 'disable_rls': return `alter table ${table} disable row level security;`;
    case 'force_rls': return `alter table ${table} force row level security;`;
    default: throw new SupabaseError('action must be create, update, delete, enable_rls, disable_rls or force_rls.', 400);
  }
}

/* ---------------- settings ---------------- */

const SETTINGS = {
  auth: { path: '/config/auth', update: 'PATCH', about: 'sign-in providers, email/SMS, redirect URLs, JWT expiry, rate limits' },
  api: { path: '/postgrest', update: 'PATCH', about: 'Data API: exposed schemas, max rows, extra search path' },
  database: { path: '/config/database/postgres', update: 'PUT', about: 'Postgres settings (statement timeout, max connections, …)' },
  pooler: { path: '/config/database/pooler', update: 'PATCH', about: 'connection pooler (pool size, mode)' },
  storage: { path: '/config/storage', update: 'PATCH', about: 'storage limits and features (file size limit, image transformation)' },
  realtime: { path: '/config/realtime', update: 'PATCH', about: 'realtime limits' },
  network: { path: '/network-restrictions', update: 'POST', updatePath: '/network-restrictions/apply', about: 'allowed IP ranges for the database' },
  ssl: { path: '/ssl-enforcement', update: 'PUT', about: 'require SSL for database connections' },
  project: { path: '', about: 'project details (name, region, status, database version)' }
};
/** Areas whose update takes the same shape as get, so the old values can be put back. */
export const UNDO_AREAS = ['auth', 'api', 'database', 'pooler', 'storage', 'realtime'];

/** Backup of a settings change: the old values of the changed fields (never secret values). */
export function settingsRecord({ project, area, changes, before, undoOf }) {
  const old = {}; const kept = {}; const notes = [];
  for (const [k, v] of Object.entries(changes || {})) {
    if (SECRET_KEY.test(k)) { notes.push(`${k}: secret values are never kept in backups, so an undo leaves it as it is now.`); continue; }
    if (!before || !(k in before)) { notes.push(`${k}: its old value was not reported by Supabase, so an undo leaves it as it is now.`); continue; }
    old[k] = before[k]; kept[k] = v;
  }
  return {
    v: 1, id: recordId(), at: new Date().toISOString(), project, tool: 'supabase_settings', title: `${undoOf ? 'Undo: ' : ''}Settings: ${area}`,
    ...(undoOf ? { undoOf } : {}),
    settings: { area, old, changes: kept }, rows: [], columns: [], trash: [], ddl: [], notes, undoable: Object.keys(old).length > 0
  };
}

/** Put back the old values of a settings change. Returns the record of this undo (itself undoable). */
export async function undoSettings(ctx, rec) {
  const area = SETTINGS[rec.settings?.area];
  if (!area || !UNDO_AREAS.includes(rec.settings.area)) throw new SupabaseError('These settings cannot be undone.', 400);
  const old = rec.settings.old || {};
  if (!Object.keys(old).length) throw new SupabaseError('This change kept no old values to put back.', 400);
  let before = null;
  try { before = await mgmt(ctx.connection, 'GET', `${p(ctx.ref)}${area.path}`, undefined, ctx); } catch { before = null; }
  await mgmt(ctx.connection, area.update, `${p(ctx.ref)}${area.updatePath || area.path}`, old, ctx);
  const record = settingsRecord({ project: ctx.ref, area: rec.settings.area, changes: old, before, undoOf: rec.id });
  return { output: `Put back the old ${rec.settings.area} settings: ${Object.keys(old).join(', ')}.`, record };
}

/* ---------------- storage ---------------- */

const STORAGE_READ = ['list_buckets', 'get_bucket', 'list', 'download', 'signed_url', 'public_url'];
const STORAGE_RISKY = ['delete_bucket', 'empty_bucket', 'delete'];
const objPath = (bucket, path) => `${encodeURIComponent(bucket)}/${String(path || '').split('/').filter(Boolean).map(encodeURIComponent).join('/')}`;

async function runStorage(ctx, a) {
  need(a, 'action');
  const o = { fetchImpl: ctx.fetchImpl };
  const s = (method, path, extra = {}) => storage(ctx.connection, ctx.ref, method, path, { ...o, ...extra });
  switch (a.action) {
    case 'list_buckets': return json(await s('GET', '/bucket'));
    case 'get_bucket': need(a, 'bucket'); return json(await s('GET', `/bucket/${encodeURIComponent(a.bucket)}`));
    case 'create_bucket':
      need(a, 'bucket');
      await s('POST', '/bucket', { json: { id: a.bucket, name: a.bucket, public: !!a.public, ...(a.file_size_limit ? { file_size_limit: a.file_size_limit } : {}), ...(a.allowed_mime_types ? { allowed_mime_types: a.allowed_mime_types } : {}) } });
      return `Created bucket "${a.bucket}" (${a.public ? 'public' : 'private'}).`;
    case 'update_bucket':
      need(a, 'bucket');
      await s('PUT', `/bucket/${encodeURIComponent(a.bucket)}`, { json: { id: a.bucket, name: a.bucket, ...(a.public !== undefined ? { public: !!a.public } : {}), ...(a.file_size_limit !== undefined ? { file_size_limit: a.file_size_limit } : {}), ...(a.allowed_mime_types !== undefined ? { allowed_mime_types: a.allowed_mime_types } : {}) } });
      return `Updated bucket "${a.bucket}".`;
    case 'delete_bucket': need(a, 'bucket'); await s('DELETE', `/bucket/${encodeURIComponent(a.bucket)}`); return `Deleted bucket "${a.bucket}".`;
    case 'empty_bucket': need(a, 'bucket'); await s('POST', `/bucket/${encodeURIComponent(a.bucket)}/empty`); return `Emptied bucket "${a.bucket}".`;
    case 'list': {
      need(a, 'bucket');
      const rows = await s('POST', `/object/list/${encodeURIComponent(a.bucket)}`, { json: { prefix: a.prefix || a.path || '', limit: Math.min(Number(a.limit) || 100, 1000), offset: Number(a.offset) || 0, sortBy: { column: 'name', order: 'asc' } } });
      return rowsOutput((rows || []).map((r) => ({ name: r.name, folder: !r.id, size: r.metadata?.size, type: r.metadata?.mimetype, updated_at: r.updated_at })), `Files in ${a.bucket}/${a.prefix || a.path || ''}`);
    }
    case 'upload': {
      need(a, 'bucket', 'path');
      if (a.content_base64 === undefined && a.content === undefined) throw new SupabaseError('Give the file to upload: "file" (a workspace path) or "content" (text).', 400);
      const buf = a.content_base64 !== undefined ? Buffer.from(String(a.content_base64), 'base64') : Buffer.from(String(a.content), 'utf8');
      await s('POST', `/object/${objPath(a.bucket, a.path)}`, { raw: buf, contentType: a.content_type || 'application/octet-stream', headers: { 'x-upsert': a.upsert === false ? 'false' : 'true', 'cache-control': 'max-age=3600' } });
      return `Uploaded ${buf.length} bytes to ${a.bucket}/${a.path}.`;
    }
    case 'download': {
      need(a, 'bucket', 'path');
      const { buffer, contentType } = await s('GET', `/object/authenticated/${objPath(a.bucket, a.path)}`, { binary: true });
      const textual = /^(text\/|application\/(json|xml|javascript|sql|x-yaml|yaml|csv))/i.test(contentType);
      return textual && buffer.length <= 200000
        ? `${a.bucket}/${a.path} (${contentType}, ${buffer.length} bytes):\n${cap(buffer.toString('utf8'))}`
        : `${a.bucket}/${a.path} is ${contentType || 'binary'}, ${buffer.length} bytes (not shown as text).`;
    }
    case 'delete': {
      need(a, 'bucket');
      const paths = Array.isArray(a.paths) && a.paths.length ? a.paths : a.path ? [a.path] : [];
      if (!paths.length) throw new SupabaseError('Give path or paths to delete.', 400);
      await s('DELETE', `/object/${encodeURIComponent(a.bucket)}`, { json: { prefixes: paths } });
      return `Deleted ${paths.length} file${paths.length === 1 ? '' : 's'} from ${a.bucket}.`;
    }
    case 'move': case 'copy':
      need(a, 'bucket', 'path', 'destination');
      await s('POST', `/object/${a.action}`, { json: { bucketId: a.bucket, sourceKey: a.path, destinationKey: a.destination, ...(a.destination_bucket ? { destinationBucket: a.destination_bucket } : {}) } });
      return `${a.action === 'move' ? 'Moved' : 'Copied'} ${a.bucket}/${a.path} to ${a.destination_bucket || a.bucket}/${a.destination}.`;
    case 'signed_url': {
      need(a, 'bucket', 'path');
      const r = await s('POST', `/object/sign/${objPath(a.bucket, a.path)}`, { json: { expiresIn: Number(a.expires_in) || 3600 } });
      const url = r?.signedURL || r?.signedUrl;
      return url ? `${projectUrl(ctx.ref)}/storage/v1${url.startsWith('/') ? '' : '/'}${url}` : json(r);
    }
    case 'public_url': need(a, 'bucket', 'path'); return `${projectUrl(ctx.ref)}/storage/v1/object/public/${objPath(a.bucket, a.path)} (works only if the bucket is public)`;
    default: throw new SupabaseError(`Unknown storage action "${a.action}".`, 400);
  }
}

/* ---------------- tools ---------------- */

const str = (description) => ({ type: 'string', description });
const SCHEMAS_PARAM = { type: 'array', items: { type: 'string' }, description: 'Schemas to include (default: every schema you created, e.g. public; Supabase\'s own auth/storage/… only when named).' };

export const TOOLS = [
  {
    name: 'supabase_map', group: 'database',
    description: 'The full map of the database in one short text: every table with its real columns (types, primary keys, which can be NULL, foreign keys → table.column), RLS on/off, row estimates, functions (RPCs) with their arguments, enums and storage buckets. Call it before writing SQL or app code that reads or writes the database, and use exactly these names (a column that is not listed does not exist). For one table in depth (policies, triggers, indexes) use supabase_describe.',
    parameters: {}, required: [],
    run: async (ctx) => formatSchemaMap(await getSchemaMap(ctx.connection, ctx.ref, { fetchImpl: ctx.fetchImpl })) || 'The map could not be read. Use supabase_overview instead.'
  },
  {
    name: 'supabase_overview', group: 'database',
    description: 'Map of the connected Supabase database: schemas, tables/views (row estimates, RLS on/off, policy/trigger counts), functions (RPCs), enums, extensions, storage buckets. Call this first to learn the database.',
    parameters: { schemas: SCHEMAS_PARAM }, required: [],
    run: async (ctx, a) => cap(json(scalar(await runSql(ctx.connection, ctx.ref, overviewSql(a.schemas), { readOnly: true, fetchImpl: ctx.fetchImpl }))))
  },
  {
    name: 'supabase_describe', group: 'database',
    description: 'Everything about one table, view or function: columns (types, defaults, nullability), keys and relations (both directions), indexes, triggers, RLS policies, grants; for functions/RPCs the full source code, arguments, security definer and who may call it.',
    parameters: { name: str('Table, view or function name, optionally schema-qualified ("public.orders", "auth.users", "get_stats").'), schema: str('Schema when name is not qualified (default public).') },
    required: ['name'],
    run: async (ctx, a) => {
      const { schema, name } = splitName(a.name, a.schema || 'public');
      const o = { readOnly: true, fetchImpl: ctx.fetchImpl };
      const rel = scalar(await runSql(ctx.connection, ctx.ref, describeRelationSql(schema, name), o));
      if (rel) return cap(json(rel));
      const fns = scalar(await runSql(ctx.connection, ctx.ref, describeFunctionSql(schema, name), o));
      if (fns) return cap(json(fns));
      return `No table, view or function named ${schema}.${name}. Use supabase_overview to see what exists.`;
    }
  },
  {
    name: 'supabase_list', group: 'database',
    description: `List one kind of database object with definitions: ${LIST_KINDS.join(', ')}.`,
    parameters: { what: { type: 'string', enum: LIST_KINDS, description: 'What to list.' }, schemas: SCHEMAS_PARAM }, required: ['what'],
    run: async (ctx, a) => {
      const sql = listSql(a.what, a.schemas);
      if (!sql) throw new SupabaseError(`what must be one of ${LIST_KINDS.join(', ')}.`, 400);
      const o = { readOnly: true, fetchImpl: ctx.fetchImpl };
      if (a.what === 'cron_jobs' && !scalar(await runSql(ctx.connection, ctx.ref, cronInstalledSql, o))) return 'Scheduled jobs need the pg_cron extension, which is not enabled (supabase_extension can enable it).';
      return cap(json(scalar(await runSql(ctx.connection, ctx.ref, sql, o))));
    }
  },
  {
    name: 'supabase_query', group: 'database',
    description: 'Read data with SQL (SELECT/WITH/EXPLAIN). Runs as Supabase\'s read-only database user, so it can never change anything; no approval needed. Use LIMIT on big tables. For changes use supabase_execute or supabase_migration.',
    parameters: { sql: str('The SQL to run (schema-qualify names, e.g. public.orders).') }, required: ['sql'],
    run: async (ctx, a) => {
      try { return rowsOutput(await runSql(ctx.connection, ctx.ref, a.sql, { readOnly: true, fetchImpl: ctx.fetchImpl })); }
      catch (e) { if (/read-only transaction|permission denied/i.test(e.message)) e.message += ' (supabase_query only reads; to change data use supabase_execute)'; throw e; }
    }
  },
  {
    name: 'supabase_execute', group: 'database',
    description: 'Run SQL that changes data: insert (e.g. dummy data), update, delete, or a one-off statement. The user sees the SQL and approves it (unless they auto-allow). Kairo backs up every row it changes so the user can undo it; the result lists the changed rows (no need for RETURNING; to read data use supabase_query). Do not add BEGIN/COMMIT: it already runs as one transaction. Up to 20000 changed rows per call. DROP TABLE moves the table to Kairo\'s trash (undoable). For schema changes prefer supabase_migration. untracked: true only for statements that cannot run in a transaction (VACUUM, CREATE INDEX CONCURRENTLY); those are not backed up.',
    parameters: { sql: str('The SQL to run.'), summary: str('One plain sentence for the user: what this does and why.'), untracked: { type: 'boolean', description: 'Only for VACUUM / … CONCURRENTLY statements: run without a transaction or backup.' } }, required: ['sql', 'summary'],
    change: () => true, alwaysChanges: true, undoable: (a) => !a.untracked,
    risks: (a) => [...sqlRisks(a.sql), ...(a.untracked ? ['runs without Kairo\'s backup: it cannot be undone'] : [])],
    preview: (a) => ({ title: a.summary || 'Run SQL', detail: a.sql }),
    run: async (ctx, a) => {
      if (a.untracked) {
        if (!/^\s*(vacuum|reindex|create\s+(unique\s+)?index\s+concurrently|drop\s+index\s+concurrently|refresh\s+materialized\s+view\s+concurrently|analyze|cluster)\b/i.test(a.sql)) throw new SupabaseError('untracked is only for VACUUM, ANALYZE, CLUSTER, REINDEX and … CONCURRENTLY statements (one per call). Run other SQL normally so Kairo can back it up.', 400);
        return rowsOutput(await runSql(ctx.connection, ctx.ref, a.sql, { fetchImpl: ctx.fetchImpl, timeoutMs: 170000 }), 'Done (not backed up)');
      }
      return runTracked(ctx, { sql: a.sql, tool: 'supabase_execute', title: a.summary, history: { name: migrationName(a.summary), always: false }, showRows: true });
    }
  },
  {
    name: 'supabase_migration', group: 'schema',
    description: 'Change the schema as a tracked migration: create/alter/drop tables and columns, functions/RPCs (create or replace function …), triggers, views, indexes, enums, grants, policies. Read the current definition first (supabase_describe). Several statements in one migration are fine (no BEGIN/COMMIT). The user approves the SQL. Kairo records it in the project\'s migration history and the workspace\'s supabase/migrations folder, and saves the old definitions (and the values of dropped columns) so it can be undone; DROP TABLE moves the table to Kairo\'s trash.',
    parameters: { name: str('Short snake_case name, e.g. "add_orders_status".'), sql: str('The migration SQL.'), summary: str('One plain sentence for the user.') },
    required: ['name', 'sql', 'summary'],
    change: () => true, alwaysChanges: true, undoable: () => true, risks: (a) => sqlRisks(a.sql),
    preview: (a) => ({ title: a.summary || `Migration ${migrationName(a.name)}`, detail: `-- migration: ${migrationName(a.name)}\n${a.sql}` }),
    run: (ctx, a) => runTracked(ctx, { sql: a.sql, tool: 'supabase_migration', title: a.summary || a.name, history: { name: migrationName(a.name), always: true }, extra: `Applied migration "${migrationName(a.name)}".` })
  },
  {
    name: 'supabase_migrations', group: 'schema',
    description: 'List the migrations applied to the project (newest last).',
    parameters: {}, required: [],
    run: async (ctx) => rowsOutput(await mgmt(ctx.connection, 'GET', `${p(ctx.ref)}/database/migrations`, undefined, ctx), 'Migrations')
  },
  {
    name: 'supabase_policy', group: 'schema',
    description: 'Row level security: create, update (roles/using/with_check/rename) or delete a policy, or enable/disable/force RLS on a table. Applied as a tracked migration after the user approves. Tip: auth.uid() is the signed-in user; wrap it as (select auth.uid()) for speed.',
    parameters: {
      action: { type: 'string', enum: ['create', 'update', 'delete', 'enable_rls', 'disable_rls', 'force_rls'], description: 'What to do.' },
      table: str('Table, e.g. "public.orders".'),
      name: str('Policy name (for create/update/delete).'),
      command: { type: 'string', enum: POLICY_COMMANDS, description: 'create: which operation the policy covers (default all).' },
      roles: { type: 'array', items: { type: 'string' }, description: 'Roles, e.g. ["authenticated"] or ["anon","authenticated"] (default public = everyone).' },
      using: str('SQL condition for rows that can be seen/changed (select/update/delete/all).'),
      with_check: str('SQL condition new or changed rows must meet (insert/update/all).'),
      permissive: { type: 'boolean', description: 'create: false makes it RESTRICTIVE (default permissive).' },
      new_name: str('update: rename the policy.')
    },
    required: ['action', 'table'],
    change: () => true, alwaysChanges: true, undoable: () => true, risks: (a) => sqlRisks(policySql(a)),
    preview: (a) => ({ title: `Row level security: ${String(a.action).replace('_', ' ')} on ${a.table}${a.name ? ` (${a.name})` : ''}`, detail: policySql(a) }),
    run: (ctx, a) => {
      const name = migrationName(`policy_${a.action}_${a.table}_${a.name || ''}`);
      return runTracked(ctx, { sql: policySql(a), tool: 'supabase_policy', title: `Row level security: ${String(a.action).replace('_', ' ')} on ${a.table}${a.name ? ` (${a.name})` : ''}`, history: { name, always: true }, extra: `Applied migration "${name}".` });
    }
  },
  {
    name: 'supabase_extension', group: 'schema',
    description: 'Enable or disable a Postgres extension (see supabase_list what=extensions). Enabled into the extensions schema by default.',
    parameters: { action: { type: 'string', enum: ['enable', 'disable'] }, name: str('Extension name, e.g. "pg_trgm", "vector", "pg_cron".'), schema: str('Schema to install into (default extensions).') },
    required: ['action', 'name'],
    change: () => true, alwaysChanges: true, undoable: () => true,
    risks: (a) => (a.action === 'disable' ? [`removes the ${a.name} extension (and what depends on it)`] : []),
    sqlFor: (a) => (a.action === 'disable' ? `drop extension if exists ${ident(a.name)};` : `create extension if not exists ${ident(a.name)} with schema ${ident(a.schema || 'extensions')};`),
    preview(a) { return { title: `${a.action === 'disable' ? 'Disable' : 'Enable'} extension ${a.name}`, detail: this.sqlFor(a) }; },
    run(ctx, a) {
      const name = migrationName(`${a.action}_extension_${a.name}`);
      return runTracked(ctx, { sql: this.sqlFor(a), tool: 'supabase_extension', title: `${a.action === 'disable' ? 'Disable' : 'Enable'} extension ${a.name}`, history: { name, always: true }, extra: `Applied migration "${name}".` });
    }
  },
  {
    name: 'supabase_types', group: 'schema',
    description: 'Generate TypeScript types for the database (to save in the app, e.g. src/types/supabase.ts with write_file).',
    parameters: { schemas: { type: 'array', items: { type: 'string' }, description: 'Schemas (default ["public"]).' } }, required: [],
    run: async (ctx, a) => {
      const r = await mgmt(ctx.connection, 'GET', `${p(ctx.ref)}/types/typescript`, undefined, { ...ctx, query: { included_schemas: (a.schemas?.length ? a.schemas : ['public']).join(',') } });
      return cap(r?.types ?? json(r));
    }
  },
  {
    name: 'supabase_storage', group: 'storage',
    description: 'Storage buckets and files. Actions: list_buckets, get_bucket, create_bucket, update_bucket, delete_bucket, empty_bucket, list (files under a prefix), upload (from a workspace file or text), download (text files are shown), delete, move, copy, signed_url, public_url. Reading needs no approval; changes do.',
    parameters: {
      action: { type: 'string', enum: [...STORAGE_READ, 'create_bucket', 'update_bucket', ...STORAGE_RISKY, 'upload', 'move', 'copy'] },
      bucket: str('Bucket id.'),
      path: str('File path inside the bucket, e.g. "avatars/user1.png" (list: the folder prefix).'),
      file: str('upload: a workspace file to upload, e.g. "public/logo.png".'),
      content: str('upload: text content instead of a file.'),
      content_type: str('upload: MIME type (detected from the file name when omitted).'),
      upsert: { type: 'boolean', description: 'upload: replace an existing file (default true).' },
      paths: { type: 'array', items: { type: 'string' }, description: 'delete: several file paths.' },
      destination: str('move/copy: new path.'),
      destination_bucket: str('move/copy: other bucket (default the same).'),
      public: { type: 'boolean', description: 'create/update bucket: public (anyone with the URL can read).' },
      file_size_limit: { type: 'number', description: 'create/update bucket: max file size in bytes.' },
      allowed_mime_types: { type: 'array', items: { type: 'string' }, description: 'create/update bucket: allowed types, e.g. ["image/*"].' },
      expires_in: { type: 'number', description: 'signed_url: seconds (default 3600).' },
      prefix: str('list: folder prefix.'), limit: { type: 'number' }, offset: { type: 'number' }
    },
    required: ['action'],
    change: (a) => !STORAGE_READ.includes(a.action),
    risks: (a) => (STORAGE_RISKY.includes(a.action) ? [a.action === 'delete' ? 'deletes files' : a.action === 'empty_bucket' ? 'deletes every file in the bucket' : 'deletes the bucket'] : []),
    preview: (a) => ({
      title: `Storage: ${String(a.action).replace('_', ' ')}${a.bucket ? ` in ${a.bucket}` : ''}`,
      detail: json(Object.fromEntries(Object.entries({ ...a, content_base64: a.content_base64 !== undefined ? `(${Math.round(String(a.content_base64).length * 0.75)} bytes)` : undefined, content: typeof a.content === 'string' && a.content.length > 300 ? `${a.content.slice(0, 300)}…` : a.content }).filter(([, v]) => v !== undefined)))
    }),
    run: (ctx, a) => runStorage(ctx, a)
  },
  {
    name: 'supabase_edge_function', group: 'edge_functions',
    description: 'Edge Functions. Actions: list, get (details), deploy (from workspace files, e.g. supabase/functions/<slug>/index.ts), delete.',
    parameters: {
      action: { type: 'string', enum: ['list', 'get', 'deploy', 'delete'] },
      slug: str('Function name.'),
      files: { type: 'array', items: { type: 'string' }, description: 'deploy: workspace files of the function (the entrypoint first), e.g. ["supabase/functions/hello/index.ts"].' },
      entrypoint: str('deploy: entry file name relative to the function folder (default index.ts).'),
      verify_jwt: { type: 'boolean', description: 'deploy: require a valid user JWT (default true).' }
    },
    required: ['action'],
    change: (a) => a.action === 'deploy' || a.action === 'delete',
    risks: (a) => (a.action === 'delete' ? [`deletes the ${a.slug} Edge Function`] : []),
    preview: (a) => ({ title: `Edge Function: ${a.action} ${a.slug || ''}`.trim(), detail: a.action === 'deploy' ? `${(a.file_contents || []).map((f) => `// ${f.name} (${f.content.length} chars)`).join('\n')}\nverify_jwt: ${a.verify_jwt !== false}` : json({ slug: a.slug }) }),
    run: async (ctx, a) => {
      const base = `${p(ctx.ref)}/functions`;
      if (a.action === 'list') return rowsOutput((await mgmt(ctx.connection, 'GET', base, undefined, ctx) || []).map((f) => ({ slug: f.slug, name: f.name, status: f.status, version: f.version, verify_jwt: f.verify_jwt, updated_at: f.updated_at })), 'Edge Functions');
      need(a, 'slug');
      if (a.action === 'get') return json(await mgmt(ctx.connection, 'GET', `${base}/${encodeURIComponent(a.slug)}`, undefined, ctx));
      if (a.action === 'delete') { await mgmt(ctx.connection, 'DELETE', `${base}/${encodeURIComponent(a.slug)}`, undefined, ctx); return `Deleted Edge Function "${a.slug}".`; }
      if (a.action === 'deploy') {
        const files = Array.isArray(a.file_contents) ? a.file_contents : [];
        if (!files.length) throw new SupabaseError('Give the function files to deploy ("files": workspace paths).', 400);
        const form = new FormData();
        form.append('metadata', JSON.stringify({ name: a.slug, entrypoint_path: a.entrypoint || 'index.ts', verify_jwt: a.verify_jwt !== false }));
        for (const f of files) form.append('file', new Blob([f.content], { type: 'application/typescript' }), f.name);
        const r = await mgmt(ctx.connection, 'POST', `${base}/deploy`, undefined, { ...ctx, form, query: { slug: a.slug }, timeoutMs: 180000 });
        return `Deployed Edge Function "${a.slug}"${r?.version ? ` (version ${r.version})` : ''}.`;
      }
      throw new SupabaseError('action must be list, get, deploy or delete.', 400);
    }
  },
  {
    name: 'supabase_secrets', group: 'settings',
    description: 'Edge Function secrets (environment variables). Actions: list (names only), set (add or change), delete.',
    parameters: {
      action: { type: 'string', enum: ['list', 'set', 'delete'] },
      secrets: { type: 'array', items: { type: 'object', properties: { name: { type: 'string' }, value: { type: 'string' } }, required: ['name', 'value'] }, description: 'set: [{name, value}].' },
      names: { type: 'array', items: { type: 'string' }, description: 'delete: secret names.' }
    },
    required: ['action'],
    change: (a) => a.action !== 'list',
    risks: (a) => (a.action === 'delete' ? ['deletes secrets your Edge Functions may use'] : []),
    preview: (a) => ({ title: `Secrets: ${a.action}`, detail: a.action === 'set' ? (a.secrets || []).map((s) => `${s.name} = ••••`).join('\n') : (a.names || []).join('\n') }),
    run: async (ctx, a) => {
      const base = `${p(ctx.ref)}/secrets`;
      if (a.action === 'list') return json((await mgmt(ctx.connection, 'GET', base, undefined, ctx) || []).map((s) => s.name));
      if (a.action === 'set') { need(a, 'secrets'); await mgmt(ctx.connection, 'POST', base, a.secrets.map((s) => ({ name: s.name, value: s.value })), ctx); return `Set ${a.secrets.length} secret(s): ${a.secrets.map((s) => s.name).join(', ')}.`; }
      if (a.action === 'delete') { need(a, 'names'); await mgmt(ctx.connection, 'DELETE', base, a.names, ctx); return `Deleted ${a.names.length} secret(s).`; }
      throw new SupabaseError('action must be list, set or delete.', 400);
    }
  },
  {
    name: 'supabase_settings', group: 'settings',
    description: `Read or change project settings by area: ${Object.entries(SETTINGS).map(([k, v]) => `${k} (${v.about})`).join('; ')}. Get first, then update only the fields to change. Secret values are hidden when read.`,
    parameters: { action: { type: 'string', enum: ['get', 'update'] }, area: { type: 'string', enum: Object.keys(SETTINGS) }, changes: { type: 'object', description: 'update: only the fields to change, with the names returned by get.' } },
    required: ['action', 'area'],
    change: (a) => a.action === 'update',
    undoable: (a) => UNDO_AREAS.includes(a.area),
    risks: (a) => (a.action === 'update' && ['network', 'ssl', 'auth'].includes(a.area) ? [`changes ${a.area} settings (can lock out users or connections if wrong)`] : []),
    preview: (a) => ({ title: `Settings: update ${a.area}`, detail: json(maskSecrets(a.changes || {})) }),
    run: async (ctx, a) => {
      const area = SETTINGS[a.area];
      if (!area) throw new SupabaseError(`area must be one of ${Object.keys(SETTINGS).join(', ')}.`, 400);
      if (a.action === 'get') return cap(json(maskSecrets(await mgmt(ctx.connection, 'GET', `${p(ctx.ref)}${area.path}`, undefined, ctx))));
      if (!area.update) throw new SupabaseError(`The ${a.area} area cannot be changed here; use supabase_api.`, 400);
      need(a, 'changes');
      if (typeof a.changes !== 'object' || Array.isArray(a.changes)) throw new SupabaseError('changes must be an object of the fields to change.', 400);
      let before = null;
      if (UNDO_AREAS.includes(a.area)) {
        try { before = await mgmt(ctx.connection, 'GET', `${p(ctx.ref)}${area.path}`, undefined, ctx); } catch { before = null; }
      }
      const r = await mgmt(ctx.connection, area.update, `${p(ctx.ref)}${area.updatePath || area.path}`, a.changes, ctx);
      const output = `Updated ${a.area} settings.${r ? `\n${cap(json(maskSecrets(r)))}` : ''}`;
      if (!UNDO_AREAS.includes(a.area)) return output;
      const record = settingsRecord({ project: ctx.ref, area: a.area, changes: a.changes, before });
      return { output: record.undoable ? `${output}\nKairo saved the old values: the user can undo this from the Supabase changes list.` : output, record };
    }
  },
  {
    name: 'supabase_api', group: 'settings',
    description: 'Any Supabase Management API call for this project (anything the other tools don\'t cover, see supabase.com/docs/reference/api). Path starts with /v1/projects/{ref}/ ({ref} is filled in). GET needs no approval; other methods do.',
    parameters: { method: { type: 'string', enum: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] }, path: str('e.g. "/v1/projects/{ref}/config/auth/sso/providers".'), body: { description: 'JSON body (POST/PUT/PATCH/DELETE).' } },
    required: ['method', 'path'],
    change: (a) => String(a.method).toUpperCase() !== 'GET',
    risks: (a) => (String(a.method).toUpperCase() === 'DELETE' ? [`deletes ${a.path}`] : []),
    preview: (a) => ({ title: `Management API: ${String(a.method).toUpperCase()} ${a.path}`, detail: a.body !== undefined ? json(maskSecrets(a.body)) : '' }),
    run: async (ctx, a) => {
      const path = String(a.path).replace(/\{ref\}/g, ctx.ref).replace(/^(?!\/)/, '/');
      // The ref must be the whole path segment: `/v1/projects/abcdef` also starts with the ref of a
      // project called `abc`, so a prefix test alone would reach a DIFFERENT project's API.
      const ownPath = new RegExp(`^/v1/projects/${ctx.ref.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(/|$)`);
      if (!ownPath.test(path) || path.includes('..')) throw new SupabaseError(`Only this project's API is allowed: the path must start with /v1/projects/${ctx.ref}.`, 400);
      return cap(json(maskSecrets(await mgmt(ctx.connection, String(a.method).toUpperCase(), path, a.body, ctx))));
    }
  },
  {
    name: 'supabase_logs', group: 'debugging',
    description: 'Recent logs of one service: api (all API requests), postgres (database errors), auth, storage, realtime, edge (Edge Function requests), function (Edge Function console output). Optional search text or your own log SQL (BigQuery dialect).',
    parameters: {
      service: { type: 'string', enum: ['api', 'postgres', 'auth', 'storage', 'realtime', 'edge', 'function'] },
      minutes: { type: 'number', description: 'How far back (default 60, max 1440).' },
      search: str('Only lines containing this text.'),
      sql: str('Advanced: your own query over the log table.')
    },
    required: ['service'],
    run: async (ctx, a) => {
      const table = { api: 'edge_logs', postgres: 'postgres_logs', auth: 'auth_logs', storage: 'storage_logs', realtime: 'realtime_logs', edge: 'function_edge_logs', function: 'function_logs' }[a.service];
      if (!table) throw new SupabaseError('Unknown service.', 400);
      const minutes = Math.min(Math.max(Number(a.minutes) || 60, 1), 1440);
      const where = a.search ? ` where strpos(event_message, ${lit(String(a.search).replace(/\\/g, ''))}) > 0` : '';
      const sql = a.sql || `select timestamp, event_message from ${table}${where} order by timestamp desc limit 100`;
      const end = new Date(); const start = new Date(end.getTime() - minutes * 60000);
      const r = await mgmt(ctx.connection, 'GET', `${p(ctx.ref)}/analytics/endpoints/logs.all`, undefined, { ...ctx, query: { sql, iso_timestamp_start: start.toISOString(), iso_timestamp_end: end.toISOString() } });
      if (r?.error) throw new SupabaseError(`Log query failed: ${typeof r.error === 'string' ? r.error : json(r.error)}`, 400);
      return rowsOutput(r?.result ?? r, `${a.service} logs (last ${minutes} min)`);
    }
  },
  {
    name: 'supabase_advisors', group: 'debugging',
    description: 'Supabase\'s security or performance advisors: missing RLS, exposed functions, unindexed foreign keys, slow patterns… with how to fix each.',
    parameters: { type: { type: 'string', enum: ['security', 'performance'] } }, required: ['type'],
    run: async (ctx, a) => {
      const r = await mgmt(ctx.connection, 'GET', `${p(ctx.ref)}/advisors/${a.type === 'performance' ? 'performance' : 'security'}`, undefined, ctx);
      const lints = r?.lints ?? r;
      return Array.isArray(lints)
        ? (lints.length ? cap(json(lints.map((l) => ({ level: l.level, title: l.title, detail: l.detail, fix: l.remediation })))) : `No ${a.type} issues found.`)
        : cap(json(r));
    }
  },
  {
    name: 'supabase_activity', group: 'debugging',
    description: 'Database activity: queries (what is running now, who blocks whom), locks (Postgres locks and waits), cancel (stop one running query) or terminate (close a connection) by pid.',
    parameters: { action: { type: 'string', enum: ['queries', 'locks', 'cancel', 'terminate'] }, pid: { type: 'number', description: 'cancel/terminate: the process id from queries/locks.' } },
    required: ['action'],
    change: (a) => a.action === 'cancel' || a.action === 'terminate',
    risks: (a) => (a.action === 'terminate' ? ['closes a database connection'] : a.action === 'cancel' ? ['stops a running query'] : []),
    preview: (a) => ({ title: `${a.action === 'cancel' ? 'Cancel query' : 'Close connection'} ${a.pid}`, detail: `select pg_${a.action === 'cancel' ? 'cancel' : 'terminate'}_backend(${Number(a.pid)});` }),
    run: async (ctx, a) => {
      if (a.action === 'cancel' || a.action === 'terminate') {
        need(a, 'pid');
        const rows = await runSql(ctx.connection, ctx.ref, `select pg_${a.action === 'cancel' ? 'cancel' : 'terminate'}_backend(${Number(a.pid)}) as ok`, { fetchImpl: ctx.fetchImpl });
        return scalar(rows) ? `Done (${a.action} ${a.pid}).` : `Process ${a.pid} was not found or could not be stopped.`;
      }
      return cap(json(scalar(await runSql(ctx.connection, ctx.ref, activitySql(a.action === 'locks' ? 'locks' : 'queries'), { readOnly: true, fetchImpl: ctx.fetchImpl }))));
    }
  }
];

const BY_NAME = new Map(TOOLS.map((t) => [t.name, t]));

/** Tool definitions for clients (OpenAI function format, plus the group). */
export function toolDefinitions() {
  return {
    groups: Object.entries(GROUPS).map(([name, about]) => ({ name, about, tools: TOOLS.filter((t) => t.group === name).map((t) => t.name) })),
    tools: TOOLS.map((t) => ({ name: t.name, group: t.group, writes: t.alwaysChanges ? 'always' : t.change ? 'some' : 'never', description: t.description, parameters: { type: 'object', properties: t.parameters, required: t.required } }))
  };
}

/** What a call would do, for the approval card. Throws on bad arguments. */
export function describeCall(name, args = {}) {
  const tool = BY_NAME.get(name);
  if (!tool) throw new SupabaseError(`Unknown Supabase tool "${name}".`, 400);
  const missing = (tool.required || []).filter((k) => args[k] === undefined || args[k] === null || args[k] === '');
  if (missing.length) throw new SupabaseError(`${name} is missing ${missing.join(', ')}.`, 400);
  const change = tool.change ? !!tool.change(args) : false;
  if (!change) return { change: false, risks: [] };
  const preview = tool.preview ? tool.preview(args) : { title: name, detail: json(args) };
  return { change: true, undoable: tool.undoable ? !!tool.undoable(args) : false, risks: tool.risks ? tool.risks(args) : [], title: preview.title, detail: preview.detail };
}

export function validRef(ref) { return /^[a-z0-9]{6,40}$/.test(String(ref || '')); }

/** Run a tool against one project. Returns plain text for the model. */
export async function callTool(opts) { return (await runTool(opts)).output; }

/** Run a tool: { output (text for the model), record (the backup of a change, when one was made) }. */
export async function runTool({ connection, project, tool: name, args = {}, fetchImpl = fetch }) {
  const tool = BY_NAME.get(name);
  if (!tool) throw new SupabaseError(`Unknown Supabase tool "${name}".`, 400);
  if (connection && !getConnection(connection)) throw new SupabaseError('This workspace\'s Supabase sign-in no longer exists. Connect again in Kairo Settings → Supabase.', 400);
  if (!connection) throw new SupabaseError('No Supabase connection chosen for this workspace. Connect one in Kairo Settings → Supabase.', 400);
  if (!validRef(project)) throw new SupabaseError('No Supabase project chosen for this workspace. Pick one in Kairo Settings → Supabase.', 400);
  const call = describeCall(name, args);
  let r;
  try { r = await tool.run({ connection, ref: project, fetchImpl }, args); }
  catch (e) {
    // A name that does not exist: add the real columns / tables / functions so the next try is right.
    const sql = typeof args.sql === 'string' ? args.sql : '';
    const hint = e instanceof SupabaseError ? await explainSqlError(connection, project, sql, e.message, { fetchImpl }) : '';
    if (hint) e.message = `${e.message}\n${hint}`;
    // A failed change may still have changed the schema in part (e.g. untracked statements).
    if (call?.change) invalidateSchemaMap(project);
    throw e;
  }
  if (call?.change || r?.record) invalidateSchemaMap(project);
  return typeof r === 'string' ? { output: r } : { output: r.output, ...(r.record ? { record: r.record } : {}) };
}

/** Check the connection and project before running anything. */
export function checkTarget(connection, project) {
  if (!connection) throw new SupabaseError('No Supabase connection chosen for this workspace. Connect one in Kairo Settings → Supabase.', 400);
  if (!getConnection(connection)) throw new SupabaseError('This workspace\'s Supabase sign-in no longer exists. Connect again in Kairo Settings → Supabase.', 400);
  if (!validRef(project)) throw new SupabaseError('No Supabase project chosen for this workspace. Pick one in Kairo Settings → Supabase.', 400);
}

export { sqlKind };
