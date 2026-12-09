// The Supabase map: every table with its real columns (types, nullability, keys, relations),
// functions, enums and storage buckets, in a compact text the AI gets with each request. It stops the
// AI guessing column names (SELECT logo_url … → "column does not exist").
//
// Also: when SQL still names a column, table or function that does not exist, explainSqlError adds
// the real names (and the closest matches) to the error, so the next try is right.
import { runSql } from './api.js';
import { INTERNAL_SCHEMAS } from './catalog.js';
import { lit } from './sql.js';

const CACHE_MS = 5 * 60 * 1000;
const cache = new Map(); // `${connection}:${ref}` -> { at, data }

function schemaFilter(alias) {
  return `${alias}.nspname !~ '^pg_' and ${alias}.nspname not in (${INTERNAL_SCHEMAS.map(lit).join(', ')})`;
}

/** One JSON value: tables (with columns, primary key, foreign keys), functions, enums, buckets. */
export function schemaMapSql() {
  const f = schemaFilter('n');
  return `select json_build_object(
  'tables', (select coalesce(json_agg(t order by t.schema, t.name), '[]') from (
    select n.nspname as schema, c.relname as name,
      case c.relkind when 'v' then 'view' when 'm' then 'materialized view' when 'f' then 'foreign table' else 'table' end as kind,
      greatest(c.reltuples, 0)::bigint as rows, c.relrowsecurity as rls,
      (select count(*) from pg_policy p where p.polrelid = c.oid) as policies,
      (select coalesce(json_agg(json_build_array(a.attname, format_type(a.atttypid, a.atttypmod), not a.attnotnull,
          coalesce((select true from pg_constraint pk where pk.conrelid = c.oid and pk.contype = 'p' and a.attnum = any(pk.conkey)), false),
          a.atthasdef or a.attidentity <> '' or a.attgenerated <> '') order by a.attnum), '[]')
        from pg_attribute a where a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped) as cols,
      (select coalesce(json_agg(json_build_array(
          (select json_agg(a.attname order by k.i) from unnest(co.conkey) with ordinality k(n, i) join pg_attribute a on a.attrelid = co.conrelid and a.attnum = k.n),
          rn.nspname || '.' || rc.relname,
          (select json_agg(a.attname order by k.i) from unnest(co.confkey) with ordinality k(n, i) join pg_attribute a on a.attrelid = co.confrelid and a.attnum = k.n))), '[]')
        from pg_constraint co join pg_class rc on rc.oid = co.confrelid join pg_namespace rn on rn.oid = rc.relnamespace
        where co.conrelid = c.oid and co.contype = 'f') as fks
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where c.relkind in ('r','p','v','m','f') and not c.relispartition and ${f}) t),
  'functions', (select coalesce(json_agg(x order by x.schema, x.name), '[]') from (
    select n.nspname as schema, p.proname as name, pg_get_function_identity_arguments(p.oid) as args, pg_get_function_result(p.oid) as returns
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where ${f} and p.prokind in ('f','p') and not exists (select 1 from pg_depend d where d.objid = p.oid and d.deptype = 'e')) x),
  'enums', (select coalesce(json_agg(e order by e.schema, e.name), '[]') from (
    select n.nspname as schema, t.typname as name, (select json_agg(en.enumlabel order by en.enumsortorder) from pg_enum en where en.enumtypid = t.oid) as values
    from pg_type t join pg_namespace n on n.oid = t.typnamespace where t.typtype = 'e' and ${f}) e),
  'buckets', (select coalesce(json_agg(json_build_object('id', b.id, 'public', b.public) order by b.id), '[]') from storage.buckets b)
) as map`;
}

/** The first value of a /database/query result (an array of rows). */
function firstValue(rows) {
  const row = Array.isArray(rows) ? rows[0] : null;
  const v = row ? Object.values(row)[0] : null;
  if (typeof v === 'string') { try { return JSON.parse(v); } catch { return null; } }
  return v ?? null;
}

const short = (type) => String(type || '')
  .replace(/^timestamp with time zone$/, 'timestamptz').replace(/^timestamp without time zone$/, 'timestamp')
  .replace(/^character varying/, 'varchar').replace(/^double precision$/, 'float8').replace(/^boolean$/, 'bool')
  .replace(/^integer$/, 'int').replace(/^bigint$/, 'int8').replace(/^smallint$/, 'int2');
const qn = (t) => (t.schema === 'public' ? t.name : `${t.schema}.${t.name}`);

function columnText(col, fkByCol, withTypes) {
  const [name, type, nullable, pk] = col;
  const ref = fkByCol.get(name);
  return `${name}${withTypes ? ` ${short(type)}` : ''}${pk ? ' PK' : ''}${nullable && !pk ? '?' : ''}${ref ? ` → ${ref}` : ''}`;
}

function tableLine(t, withTypes) {
  const fkByCol = new Map();
  for (const [cols, target, refCols] of t.fks || []) if (cols?.length === 1) fkByCol.set(cols[0], `${String(target).replace(/^public\./, '')}.${refCols?.[0] ?? ''}`);
  const multi = (t.fks || []).filter(([cols]) => (cols?.length || 0) > 1).map(([cols, target, refCols]) => `(${cols.join(', ')}) → ${String(target).replace(/^public\./, '')}(${(refCols || []).join(', ')})`);
  const info = [t.kind !== 'table' ? t.kind : '', `~${t.rows} rows`, t.kind === 'table' ? `RLS ${t.rls ? `on, ${t.policies} polic${Number(t.policies) === 1 ? 'y' : 'ies'}` : 'OFF'}` : ''].filter(Boolean).join(', ');
  return `${qn(t)} (${info}): ${(t.cols || []).map((c) => columnText(c, fkByCol, withTypes)).join(', ')}${multi.length ? `; ${multi.join('; ')}` : ''}`;
}

/** Compact text of the map, at most maxChars (types are dropped first, then whole tables listed by name). */
export function formatSchemaMap(map, { maxChars = 9000 } = {}) {
  if (!map || !Array.isArray(map.tables)) return '';
  const tables = map.tables;
  const tail = [];
  const fns = (map.functions || []).map((f) => `${f.schema === 'public' ? f.name : `${f.schema}.${f.name}`}(${f.args || ''}) → ${f.returns}`);
  if (fns.length) tail.push(`Functions (RPC): ${fns.slice(0, 40).join('; ')}${fns.length > 40 ? `; … ${fns.length - 40} more (supabase_list functions)` : ''}`);
  const enums = (map.enums || []).map((e) => `${e.schema === 'public' ? e.name : `${e.schema}.${e.name}`}: ${(e.values || []).join(' | ')}`);
  if (enums.length) tail.push(`Enums: ${enums.join('; ')}`);
  const buckets = (map.buckets || []).map((b) => `${b.id}${b.public ? ' (public)' : ' (private)'}`);
  tail.push(`Storage buckets: ${buckets.length ? buckets.join(', ') : 'none'}`);
  const legend = 'Format: table (rows, RLS): column type, PK = primary key, ? = can be NULL, → = references table.column.';
  const build = (withTypes, full) => {
    const lines = [];
    let used = legend.length + tail.join('\n').length + 200;
    const rest = [];
    for (const t of tables) {
      const line = tableLine(t, withTypes);
      if (full || used + line.length + 1 <= maxChars) { lines.push(line); used += line.length + 1; }
      else rest.push(qn(t));
    }
    if (rest.length) lines.push(`More tables (columns not shown here; use supabase_describe): ${rest.join(', ')}`);
    return [legend, tables.length ? lines.join('\n') : 'No tables yet.', ...tail].join('\n');
  };
  const full = build(true, true);
  if (full.length <= maxChars) return full;
  const noTypes = build(false, true);
  if (noTypes.length <= maxChars) return noTypes;
  return build(false, false);
}

/**
 * Only the table names (one short line, sent with every request so the AI knows what exists).
 * The columns come from the supabase_map tool when the AI needs them.
 */
export function formatTableNames(map, { maxChars = 1500 } = {}) {
  if (!map || !Array.isArray(map.tables)) return '';
  if (!map.tables.length) return 'Tables: none yet.';
  const names = map.tables.map(qn);
  let line = `Tables (${names.length}): `;
  let shown = 0;
  for (const n of names) {
    if (line.length + n.length + 40 > maxChars) break;
    line += `${shown ? ', ' : ''}${n}`;
    shown++;
  }
  if (shown < names.length) line += `, … ${names.length - shown} more (supabase_map lists them all)`;
  const fns = (map.functions || []).length;
  const buckets = (map.buckets || []).map((b) => b.id);
  return `${line}. Functions (RPC): ${fns}. Storage buckets: ${buckets.length ? buckets.join(', ') : 'none'}.`;
}

/** The map data for a project (cached for 5 minutes; changes clear it). */
export async function getSchemaMap(connection, ref, { fetchImpl = fetch, force = false } = {}) {
  const key = `${connection}:${ref}`;
  const hit = cache.get(key);
  if (!force && hit && Date.now() - hit.at < CACHE_MS) return hit.data;
  const data = firstValue(await runSql(connection, ref, schemaMapSql(), { readOnly: true, fetchImpl, timeoutMs: 30000 }));
  if (data) cache.set(key, { at: Date.now(), data });
  return data;
}

/** Forget the map of a project after a change (or of every project). */
export function invalidateSchemaMap(ref) {
  for (const key of cache.keys()) if (!ref || key.endsWith(`:${ref}`)) cache.delete(key);
}

/* ---------------- explaining "does not exist" errors ---------------- */

function distance(a, b) {
  a = a.toLowerCase(); b = b.toLowerCase();
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return d[a.length][b.length];
}

/** Names that look like `wanted` (typo, shared word like "logo" in "store_logo"), best first. */
export function closest(wanted, names, max = 4) {
  const w = String(wanted || '').toLowerCase();
  const parts = w.split(/[_\s]+/).filter((p) => p.length >= 3 && !['url', 'id', 'the'].includes(p));
  return [...new Set(names)]
    .map((n) => {
      const l = n.toLowerCase();
      let score = distance(w, l) / Math.max(w.length, l.length, 1);
      if (l.includes(w) || w.includes(l)) score -= 0.5;
      if (parts.some((p) => l.includes(p))) score -= 0.4;
      return { n, score };
    })
    .filter((x) => x.score < 0.45)
    .sort((a, b) => a.score - b.score)
    .slice(0, max)
    .map((x) => x.n);
}

const unquote = (s) => String(s || '').replace(/"/g, '');
/** schema.table names the SQL reads or writes (FROM, JOIN, UPDATE, INTO, TABLE, DELETE FROM). */
export function referencedTables(sql) {
  const out = [];
  const re = /\b(?:from|join|update|into|table)\s+(?:only\s+)?((?:"[^"]+"|[A-Za-z_][\w$]*)(?:\s*\.\s*(?:"[^"]+"|[A-Za-z_][\w$]*))?)/gi;
  for (const m of String(sql || '').replace(/--.*$/gm, '').matchAll(re)) {
    const parts = m[1].split('.').map((p) => unquote(p.trim()));
    const ref = parts.length === 2 ? { schema: parts[0], name: parts[1] } : { schema: '', name: parts[0] };
    if (!['select', 'lateral', 'unnest', 'json_to_recordset', 'generate_series'].includes(ref.name.toLowerCase()) && !out.some((o) => o.schema === ref.schema && o.name === ref.name)) out.push(ref);
  }
  return out;
}

const findTable = (map, ref) => map.tables.find((t) => t.name === ref.name && (ref.schema ? t.schema === ref.schema : t.schema === 'public'))
  || (!ref.schema ? map.tables.find((t) => t.name === ref.name) : null);
const colList = (t) => (t.cols || []).map(([n, type, nullable, pk]) => `${n} ${short(type)}${pk ? ' PK' : ''}${nullable && !pk ? '?' : ''}`).join(', ');

/**
 * Extra lines for a Postgres "does not exist" error, from the map: the real columns of the tables in
 * the SQL (42703), the tables that exist (42P01) or the functions with that name (42883). '' when
 * the error is something else.
 */
export function explainWithMap(map, sql, message) {
  const msg = String(message || '');
  if (!map || !Array.isArray(map.tables)) return '';
  const lines = [];
  const col = /column "?([\w$.]+)"? (?:of relation "?([\w$]+)"? )?does not exist/i.exec(msg);
  const rel = !col && /relation "?([\w$."]+)"? does not exist/i.exec(msg);
  const fn = !col && !rel && /function ([\w$."]+)\(([^)]*)\) does not exist/i.exec(msg);
  if (col) {
    let missing = col[1] || '';
    const ofRel = col[2] || (missing.includes('.') ? missing.split('.').slice(-2, -1)[0] : '');
    missing = missing.split('.').pop();
    const refs = referencedTables(sql);
    const tables = [];
    if (ofRel) { const t = findTable(map, { schema: '', name: ofRel }); if (t) tables.push(t); }
    for (const r of refs) { const t = findTable(map, r); if (t && !tables.includes(t)) tables.push(t); }
    if (!tables.length) return '';
    for (const t of tables.slice(0, 4)) lines.push(`Columns of ${t.schema}.${t.name}: ${colList(t)}`);
    const near = closest(missing, tables.flatMap((t) => (t.cols || []).map((c) => c[0])));
    lines.unshift(`Kairo: "${missing}" is not a column of ${tables.slice(0, 4).map((t) => `${t.schema}.${t.name}`).join(' or ')}.${near.length ? ` Closest real columns: ${near.join(', ')}.` : ' No similar column exists, so this data may not be stored yet (ask the user before adding a column).'}`);
  } else if (rel) {
    const raw = unquote(/relation "?([\w$."]+)"?/i.exec(msg)?.[1] || '');
    const parts = raw.split('.');
    const name = parts.pop() || '';
    const schema = parts.pop() || '';
    const inSchema = map.tables.filter((t) => !schema || t.schema === schema);
    const near = closest(name, map.tables.map((t) => t.name));
    lines.push(`Kairo: there is no table or view "${raw}".${near.length ? ` Closest: ${near.map((n) => { const t = map.tables.find((x) => x.name === n); return `${t.schema}.${n}`; }).join(', ')}.` : ''}`);
    lines.push(`Tables${schema ? ` in ${schema}` : ''}: ${(inSchema.length ? inSchema : map.tables).slice(0, 60).map((t) => `${t.schema}.${t.name}`).join(', ') || 'none'}`);
  } else if (fn) {
    const name = unquote(/function ([\w$."]+)\(/i.exec(msg)?.[1] || '').split('.').pop();
    const same = (map.functions || []).filter((f) => f.name === name);
    if (same.length) lines.push(`Kairo: ${name} exists with these arguments: ${same.map((f) => `${f.schema}.${f.name}(${f.args}) → ${f.returns}`).join('; ')}. Match the argument types (add casts like ::uuid or ::text) or the named arguments.`);
    else {
      const near = closest(name, (map.functions || []).map((f) => f.name));
      lines.push(`Kairo: there is no function "${name}".${near.length ? ` Closest: ${near.join(', ')}.` : ''} Functions: ${(map.functions || []).slice(0, 40).map((f) => `${f.schema}.${f.name}(${f.args})`).join('; ') || 'none'}`);
    }
  }
  return lines.join('\n');
}

/** The extra lines for an error, fetching the map when needed. Never throws. */
export async function explainSqlError(connection, ref, sql, message, { fetchImpl = fetch } = {}) {
  if (!/does not exist/i.test(String(message || ''))) return '';
  try {
    // The map may be stale (that is often why the name was wrong): fetch it fresh.
    const map = await getSchemaMap(connection, ref, { fetchImpl, force: true });
    return explainWithMap(map, sql, message);
  } catch { return ''; }
}

/** For tests. */
export function _resetSchemaMapCache() { cache.clear(); }
