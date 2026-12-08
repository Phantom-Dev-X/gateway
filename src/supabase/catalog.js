// Read-only catalog queries: how Kairo learns a project's database (tables, columns, relations,
// functions, triggers, row level security policies, locks…). Each returns one JSON value.
import { lit } from './sql.js';

/** Schemas Supabase manages itself; hidden unless asked for by name. */
export const INTERNAL_SCHEMAS = ['auth', 'storage', 'realtime', '_realtime', 'extensions', 'graphql', 'graphql_public', 'vault', 'pgsodium', 'pgsodium_masks', 'supabase_functions', 'supabase_migrations', 'net', 'cron', 'pgbouncer', '_analytics', 'information_schema', 'pgmq', 'topology', 'tiger', 'tiger_data', 'kairo', 'kairo_trash'];

/** SQL condition on a namespace alias: the requested schemas, or every user schema. */
function schemaFilter(alias, schemas) {
  if (Array.isArray(schemas) && schemas.length) return `${alias}.nspname in (${schemas.map(lit).join(', ')})`;
  return `${alias}.nspname !~ '^pg_' and ${alias}.nspname not in (${INTERNAL_SCHEMAS.map(lit).join(', ')})`;
}

export function overviewSql(schemas) {
  const f = schemaFilter('n', schemas);
  return `select json_build_object(
  'schemas', (select coalesce(json_agg(n.nspname order by n.nspname), '[]') from pg_namespace n where ${f}),
  'tables', (select coalesce(json_agg(t order by t.schema, t.name), '[]') from (
    select n.nspname as schema, c.relname as name,
      case c.relkind when 'r' then 'table' when 'p' then 'table' when 'v' then 'view' when 'm' then 'materialized view' when 'f' then 'foreign table' end as kind,
      greatest(c.reltuples, 0)::bigint as rows_estimate,
      c.relrowsecurity as rls_enabled,
      (select count(*) from pg_policy p where p.polrelid = c.oid) as policies,
      (select count(*) from pg_attribute a where a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped) as columns,
      (select count(*) from pg_trigger tg where tg.tgrelid = c.oid and not tg.tgisinternal) as triggers,
      obj_description(c.oid, 'pg_class') as comment
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where c.relkind in ('r','p','v','m','f') and ${f}) t),
  'functions', (select coalesce(json_agg(x order by x.schema, x.name), '[]') from (
    select n.nspname as schema, p.proname as name, pg_get_function_identity_arguments(p.oid) as args,
      pg_get_function_result(p.oid) as returns, l.lanname as language, p.prosecdef as security_definer
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace join pg_language l on l.oid = p.prolang
    where ${f} and p.prokind in ('f','p') and not exists (select 1 from pg_depend d where d.objid = p.oid and d.deptype = 'e')) x),
  'enums', (select coalesce(json_agg(e order by e.schema, e.name), '[]') from (
    select n.nspname as schema, t.typname as name, (select json_agg(en.enumlabel order by en.enumsortorder) from pg_enum en where en.enumtypid = t.oid) as values
    from pg_type t join pg_namespace n on n.oid = t.typnamespace where t.typtype = 'e' and ${f}) e),
  'extensions', (select coalesce(json_agg(x.extname order by x.extname), '[]') from pg_extension x),
  'storage_buckets', (select coalesce(json_agg(json_build_object('id', b.id, 'public', b.public) order by b.id), '[]') from storage.buckets b)
) as overview`;
}

/** Everything about one table or view: columns, keys, relations, indexes, triggers, policies. */
export function describeRelationSql(schema, name) {
  const rel = `(select c.oid from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = ${lit(schema)} and c.relname = ${lit(name)})`;
  return `with r as ${rel}
select case when (select count(*) from r) = 0 then null else json_build_object(
  'name', ${lit(`${schema}.${name}`)},
  'kind', (select case c.relkind when 'r' then 'table' when 'p' then 'partitioned table' when 'v' then 'view' when 'm' then 'materialized view' when 'f' then 'foreign table' else c.relkind::text end from pg_class c where c.oid = (select oid from r)),
  'comment', obj_description((select oid from r), 'pg_class'),
  'rows_estimate', (select greatest(c.reltuples, 0)::bigint from pg_class c where c.oid = (select oid from r)),
  'rls_enabled', (select c.relrowsecurity from pg_class c where c.oid = (select oid from r)),
  'rls_forced', (select c.relforcerowsecurity from pg_class c where c.oid = (select oid from r)),
  'columns', (select coalesce(json_agg(json_build_object(
      'name', a.attname, 'type', format_type(a.atttypid, a.atttypmod), 'nullable', not a.attnotnull,
      'default', pg_get_expr(d.adbin, d.adrelid), 'identity', nullif(a.attidentity, ''), 'generated', nullif(a.attgenerated, ''),
      'comment', col_description(a.attrelid, a.attnum)) order by a.attnum), '[]')
    from pg_attribute a left join pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum
    where a.attrelid = (select oid from r) and a.attnum > 0 and not a.attisdropped),
  'constraints', (select coalesce(json_agg(json_build_object('name', co.conname,
      'type', case co.contype when 'p' then 'primary key' when 'f' then 'foreign key' when 'u' then 'unique' when 'c' then 'check' when 'x' then 'exclusion' else co.contype::text end,
      'definition', pg_get_constraintdef(co.oid)) order by co.contype, co.conname), '[]')
    from pg_constraint co where co.conrelid = (select oid from r)),
  'referenced_by', (select coalesce(json_agg(json_build_object('table', co.conrelid::regclass::text, 'name', co.conname, 'definition', pg_get_constraintdef(co.oid))), '[]')
    from pg_constraint co where co.confrelid = (select oid from r) and co.contype = 'f'),
  'indexes', (select coalesce(json_agg(pg_get_indexdef(i.indexrelid) order by i.indexrelid), '[]') from pg_index i where i.indrelid = (select oid from r)),
  'triggers', (select coalesce(json_agg(json_build_object('name', t.tgname, 'enabled', t.tgenabled <> 'D', 'definition', pg_get_triggerdef(t.oid)) order by t.tgname), '[]')
    from pg_trigger t where t.tgrelid = (select oid from r) and not t.tgisinternal),
  'policies', (select coalesce(json_agg(json_build_object('name', p.policyname, 'command', p.cmd, 'permissive', p.permissive, 'roles', p.roles, 'using', p.qual, 'with_check', p.with_check) order by p.policyname), '[]')
    from pg_policies p where p.schemaname = ${lit(schema)} and p.tablename = ${lit(name)}),
  'grants', (select coalesce(json_agg(json_build_object('role', g.grantee, 'privilege', g.privilege_type)), '[]')
    from information_schema.role_table_grants g where g.table_schema = ${lit(schema)} and g.table_name = ${lit(name)} and g.grantee in ('anon', 'authenticated', 'service_role')),
  'view_definition', (select pg_get_viewdef((select oid from r), true) where (select c.relkind from pg_class c where c.oid = (select oid from r)) in ('v', 'm'))
) end as relation`;
}

/** The full source of every function (RPC) with this name, plus how it runs. */
export function describeFunctionSql(schema, name) {
  return `select coalesce(json_agg(json_build_object(
  'name', n.nspname || '.' || p.proname, 'args', pg_get_function_identity_arguments(p.oid), 'returns', pg_get_function_result(p.oid),
  'language', l.lanname, 'security_definer', p.prosecdef,
  'volatility', case p.provolatile when 'i' then 'immutable' when 's' then 'stable' else 'volatile' end,
  'callable_by', (select coalesce(json_agg(r.rolname), '[]') from pg_roles r where r.rolname in ('anon', 'authenticated', 'service_role') and has_function_privilege(r.oid, p.oid, 'execute')),
  'used_by_triggers', (select coalesce(json_agg(t.tgrelid::regclass::text || ': ' || t.tgname), '[]') from pg_trigger t where t.tgfoid = p.oid),
  'definition', pg_get_functiondef(p.oid))), 'null'::json) as functions
from pg_proc p join pg_namespace n on n.oid = p.pronamespace join pg_language l on l.oid = p.prolang
where p.proname = ${lit(name)} and n.nspname = ${lit(schema)} and p.prokind in ('f', 'p')`;
}

/** Lists of one kind of object. */
export function listSql(what, schemas) {
  const f = schemaFilter('n', schemas);
  switch (what) {
    case 'functions':
      return `select coalesce(json_agg(x order by x.schema, x.name), '[]') from (select n.nspname as schema, p.proname as name, pg_get_function_identity_arguments(p.oid) as args, pg_get_function_result(p.oid) as returns, l.lanname as language, p.prosecdef as security_definer
        from pg_proc p join pg_namespace n on n.oid = p.pronamespace join pg_language l on l.oid = p.prolang where ${f} and p.prokind in ('f','p') and not exists (select 1 from pg_depend d where d.objid = p.oid and d.deptype = 'e')) x`;
    case 'triggers':
      return `select coalesce(json_agg(x order by x.table, x.name), '[]') from (select n.nspname || '.' || c.relname as table, t.tgname as name, t.tgenabled <> 'D' as enabled, pg_get_triggerdef(t.oid) as definition
        from pg_trigger t join pg_class c on c.oid = t.tgrelid join pg_namespace n on n.oid = c.relnamespace where not t.tgisinternal and ${f}) x`;
    case 'policies':
      return `select coalesce(json_agg(x order by x.table, x.name), '[]') from (select p.schemaname || '.' || p.tablename as table, p.policyname as name, p.cmd as command, p.permissive, p.roles, p.qual as using, p.with_check
        from pg_policies p join pg_namespace n on n.nspname = p.schemaname where ${f}) x`;
    case 'views':
      return `select coalesce(json_agg(x order by x.name), '[]') from (select n.nspname || '.' || c.relname as name, case c.relkind when 'v' then 'view' else 'materialized view' end as kind, pg_get_viewdef(c.oid, true) as definition
        from pg_class c join pg_namespace n on n.oid = c.relnamespace where c.relkind in ('v','m') and ${f}) x`;
    case 'indexes':
      return `select coalesce(json_agg(x order by x.table, x.name), '[]') from (select n.nspname || '.' || (select tc.relname from pg_class tc where tc.oid = i.indrelid) as table, ic.relname as name, pg_get_indexdef(i.indexrelid) as definition, i.indisunique as unique
        from pg_index i join pg_class ic on ic.oid = i.indexrelid join pg_namespace n on n.oid = ic.relnamespace where ${f}) x`;
    case 'enums':
      return `select coalesce(json_agg(x order by x.name), '[]') from (select n.nspname || '.' || t.typname as name, (select json_agg(e.enumlabel order by e.enumsortorder) from pg_enum e where e.enumtypid = t.oid) as values
        from pg_type t join pg_namespace n on n.oid = t.typnamespace where t.typtype = 'e' and ${f}) x`;
    case 'extensions':
      return `select coalesce(json_agg(x order by x.installed desc, x.name), '[]') from (select a.name, a.default_version, a.installed_version, a.installed_version is not null as installed, x.extnamespace::regnamespace::text as schema, a.comment
        from pg_available_extensions a left join pg_extension x on x.extname = a.name) x`;
    case 'schemas':
      return `select coalesce(json_agg(json_build_object('name', n.nspname, 'internal', n.nspname = any(array[${INTERNAL_SCHEMAS.map(lit).join(', ')}])) order by n.nspname), '[]') from pg_namespace n where n.nspname !~ '^pg_'`;
    case 'roles':
      return `select coalesce(json_agg(json_build_object('name', r.rolname, 'login', r.rolcanlogin, 'superuser', r.rolsuper, 'bypass_rls', r.rolbypassrls) order by r.rolname), '[]') from pg_roles r where r.rolname !~ '^pg_'`;
    case 'cron_jobs':
      // Postgres checks table names before running, so cron.job may only be named when pg_cron exists (see cronInstalledSql).
      return `select coalesce(json_agg(json_build_object('id', j.jobid, 'name', j.jobname, 'schedule', j.schedule, 'command', j.command, 'active', j.active) order by j.jobid), '[]') from cron.job j`;
    case 'webhooks':
      return `select coalesce(json_agg(x), '[]') from (select t.tgrelid::regclass::text as table, t.tgname as name, pg_get_triggerdef(t.oid) as definition from pg_trigger t join pg_proc p on p.oid = t.tgfoid join pg_namespace pn on pn.oid = p.pronamespace where pn.nspname = 'supabase_functions' and p.proname = 'http_request') x`;
    case 'realtime':
      return `select coalesce(json_agg(json_build_object('publication', pt.pubname, 'table', pt.schemaname || '.' || pt.tablename)), '[]') from pg_publication_tables pt where pt.pubname = 'supabase_realtime'`;
    default:
      return null;
  }
}
export const cronInstalledSql = `select exists (select 1 from pg_extension where extname = 'pg_cron') as installed`;
export const LIST_KINDS = ['functions', 'triggers', 'policies', 'views', 'indexes', 'enums', 'extensions', 'schemas', 'roles', 'cron_jobs', 'webhooks', 'realtime'];

/** Running queries and locks: who is blocking whom. */
export function activitySql(what) {
  if (what === 'locks') {
    return `select coalesce(json_agg(x), '[]') from (select l.pid, a.usename as user, l.locktype, l.mode, l.granted, l.relation::regclass::text as relation,
      pg_blocking_pids(l.pid) as blocked_by, now() - a.query_start as running_for, left(a.query, 300) as query
      from pg_locks l join pg_stat_activity a on a.pid = l.pid where a.datname = current_database() and a.pid <> pg_backend_pid()
      order by l.granted, a.query_start limit 200) x`;
  }
  return `select coalesce(json_agg(x), '[]') from (select a.pid, a.usename as user, a.application_name as app, a.state, a.wait_event_type, a.wait_event,
    pg_blocking_pids(a.pid) as blocked_by, now() - a.query_start as running_for, left(a.query, 500) as query
    from pg_stat_activity a where a.datname = current_database() and a.pid <> pg_backend_pid() and a.backend_type = 'client backend'
    order by a.query_start nulls last limit 100) x`;
}
