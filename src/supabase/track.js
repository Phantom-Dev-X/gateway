// Tracked changes: every database change Kairo makes runs as one transaction that also backs it
// up, so it can be undone.
//   rows      a temporary trigger on each table the SQL writes to (and on tables a cascading delete
//             reaches) records every inserted, updated and deleted row; TRUNCATE copies rows first
//   columns   values of columns that are dropped or change type are saved first
//   tables    DROP TABLE moves the table to the kairo_trash schema instead (with its data); SQL that
//             would still delete a table for good (e.g. inside a DO block) is stopped
//   schema    a snapshot of tables/columns, functions, triggers, policies, views, indexes,
//             constraints, RLS, grants, enums and extensions before and after; the difference is
//             what undo reverts
// The backup comes back in the same response (the last statement). Nothing stays in the database
// except the kairo (helpers) and kairo_trash schemas, which the Data API cannot reach.
// Postgres runs a multi-statement query as one transaction: any error rolls everything back.
import crypto from 'node:crypto';
import { lit } from './sql.js';
import { analyzeSql } from './parse.js';
import { INTERNAL_SCHEMAS } from './catalog.js';
import { signingKey } from './store.js';

export const LIMIT_ROWS = 20000;
export const LIMIT_BYTES = 25 * 1024 * 1024;
const VERSION = 'kairo-undo-1';

const block = (run, body) => `do $kairo_${run}$\n${body}\n$kairo_${run}$`;
const R = (run) => lit(run);

/** Kairo's helper schema (created once per project, recreated when this version changes). */
export function setupSql() {
  const internal = INTERNAL_SCHEMAS.map(lit).join(', ');
  const f = '$kairo_fn$';
  return [
    'create schema if not exists kairo',
    'create schema if not exists kairo_trash',
    `do $kairo_setup$ begin
  if coalesce(obj_description('kairo'::regnamespace, 'pg_namespace'), '') = ${lit(VERSION)} and to_regclass('kairo.undo_log') is not null then return; end if;
  revoke all on schema kairo, kairo_trash from public;
  begin execute 'revoke all on schema kairo, kairo_trash from anon, authenticated'; exception when undefined_object then null; end;
  create table if not exists kairo.undo_log (run text not null, seq bigserial primary key, kind text not null, tbl text, old_row jsonb, new_row jsonb, info jsonb);
  revoke all on kairo.undo_log from public;
  comment on schema kairo_trash is 'Kairo: tables dropped through Kairo, kept so the drop can be undone. Drop a table in this schema to delete it for good.';

  create or replace function kairo.qname(r oid) returns text language sql stable set search_path = '' as ${f}
    select format('%I.%I', n.nspname, c.relname) from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid = c.relnamespace where c.oid = r
  ${f};

  create or replace function kairo.capture() returns trigger language plpgsql set search_path = '' as ${f}
  declare r text := current_setting('kairo.run', true);
  begin
    if r is null or r = '' then return null; end if;
    insert into kairo.undo_log(run, kind, tbl, old_row, new_row)
    values (r, lower(tg_op), format('%I.%I', tg_table_schema, tg_table_name),
            case when tg_op in ('UPDATE', 'DELETE') then to_jsonb(old) end,
            case when tg_op in ('UPDATE', 'INSERT') then to_jsonb(new) end);
    return null;
  end ${f};

  -- SQL that matches table alias x to a JSON row: by primary key, or the whole row without one.
  create or replace function kairo.match_sql(t regclass, src text) returns text language plpgsql stable set search_path = '' as ${f}
  declare m text;
  begin
    select string_agg(format('x.%1$I is not distinct from (pg_catalog.jsonb_populate_record(null::%2$s, %3$s)).%1$I', a.attname, t, src), ' and ' order by k.ord) into m
      from pg_catalog.pg_index i cross join lateral unnest(i.indkey::int2[]) with ordinality k(attnum, ord)
      join pg_catalog.pg_attribute a on a.attrelid = i.indrelid and a.attnum = k.attnum
     where i.indrelid = t and i.indisprimary;
    return coalesce(m, format('to_jsonb(x) = %s', src));
  end ${f};

  -- Undo a batch of captured rows ([{old, new}]). Rows changed since are left alone unless force.
  create or replace function kairo.undo_rows(t regclass, op text, rows jsonb, force boolean) returns integer language plpgsql set search_path = '' as ${f}
  declare keys text[]; cols text; vals text; sets text; n integer := 0; m integer := 0; c record; mx bigint; e jsonb;
  begin
    select array_agg(k) into keys from jsonb_object_keys(rows->0->(case op when 'insert' then 'new' else 'old' end)) k;
    select string_agg(format('%I', a.attname), ', ' order by a.attnum), string_agg(format('r.%I', a.attname), ', ' order by a.attnum)
      into cols, vals from pg_catalog.pg_attribute a
     where a.attrelid = t and a.attnum > 0 and not a.attisdropped and a.attgenerated = '' and a.attname::text = any(keys);
    select string_agg(format('%1$I = r.%1$I', a.attname), ', ' order by a.attnum) into sets from pg_catalog.pg_attribute a
     where a.attrelid = t and a.attnum > 0 and not a.attisdropped and a.attgenerated = '' and a.attidentity <> 'a' and a.attname::text = any(keys);
    if not exists (select 1 from pg_catalog.pg_index where indrelid = t and indisprimary) then
      -- No primary key: identical rows are possible, so each backed-up row touches exactly one row.
      for e in select value from jsonb_array_elements(rows) loop
        if op = 'insert' then
          execute format('delete from %1$s where ctid = (select x.ctid from %1$s x where to_jsonb(x) = $1 limit 1)', t) using e->'new';
        elsif op = 'update' then
          if sets is null then m := 1; else
            execute format('update %1$s x set %2$s from jsonb_populate_record(null::%1$s, $1) r where x.ctid = (select y.ctid from %1$s y where to_jsonb(y) = $2 limit 1)', t, sets) using e->'old', e->'new';
            get diagnostics m = row_count;
          end if;
        else
          execute format('insert into %1$s (%2$s) overriding system value select %3$s from jsonb_populate_record(null::%1$s, $1) r', t, cols, vals) using e->'old';
        end if;
        if op <> 'update' then get diagnostics m = row_count; end if;
        n := n + m;
      end loop;
      return n;
    end if;
    if op = 'insert' then
      execute format('delete from %s x using jsonb_array_elements($1) e(j) where %s and ($2 or to_jsonb(x) @> (e.j->''new''))', t, kairo.match_sql(t, 'e.j->''new''')) using rows, force;
      get diagnostics n = row_count;
    elsif op = 'update' then
      if sets is null then return jsonb_array_length(rows); end if;
      execute format('update %1$s x set %2$s from jsonb_array_elements($1) e(j) cross join lateral jsonb_populate_record(null::%1$s, e.j->''old'') r where %3$s and ($2 or to_jsonb(x) @> (e.j->''new''))', t, sets, kairo.match_sql(t, 'e.j->''new''')) using rows, force;
      get diagnostics n = row_count;
    elsif op = 'delete' then
      execute format('insert into %1$s (%2$s) overriding system value select %3$s from jsonb_array_elements($1) e(j) cross join lateral jsonb_populate_record(null::%1$s, e.j->''old'') r where not exists (select 1 from %1$s x where %4$s)', t, cols, vals, kairo.match_sql(t, 'e.j->''old''')) using rows;
      get diagnostics n = row_count;
      if force and sets is not null then
        execute format('update %1$s x set %2$s from jsonb_array_elements($1) e(j) cross join lateral jsonb_populate_record(null::%1$s, e.j->''old'') r where %3$s and to_jsonb(x) is distinct from (e.j->''old'')', t, sets, kairo.match_sql(t, 'e.j->''old''')) using rows;
        get diagnostics m = row_count;
        n := n + m;
      end if;
      -- id counters must stay ahead of the rows put back (TRUNCATE … RESTART IDENTITY resets them)
      for c in select a.attname, pg_catalog.pg_get_serial_sequence(t::text, a.attname) s from pg_catalog.pg_attribute a
                where a.attrelid = t and a.attnum > 0 and not a.attisdropped loop
        continue when c.s is null;
        execute format('select max(%I)::bigint from %s', c.attname, t) into mx;
        if mx is not null and mx > coalesce(pg_catalog.pg_sequence_last_value(c.s::regclass), 0) then perform pg_catalog.setval(c.s, mx, true); end if;
      end loop;
    end if;
    return n;
  end ${f};

  -- Put saved column values back ([{pk: {...}, v: value}]).
  create or replace function kairo.restore_column(t regclass, col text, rows jsonb) returns integer language plpgsql set search_path = '' as ${f}
  declare n integer;
  begin
    execute format('update %1$s x set %2$I = (jsonb_populate_record(null::%1$s, jsonb_build_object(%3$L, e.j->''v''))).%2$I from jsonb_array_elements($1) e(j) where %4$s', t, col, col, kairo.match_sql(t, 'e.j->''pk''')) using rows;
    get diagnostics n = row_count;
    return n;
  end ${f};

  -- The app's own triggers stay quiet while rows are put back exactly as they were.
  create or replace function kairo.pause_triggers(t regclass) returns text[] language plpgsql set search_path = '' as ${f}
  declare names text[]; i integer;
  begin
    select array_agg(tgname::text) into names from pg_catalog.pg_trigger where tgrelid = t and not tgisinternal and tgenabled = 'O' and tgname <> 'zz_kairo_capture';
    if names is null then return '{}'; end if;
    for i in 1 .. array_length(names, 1) loop execute format('alter table %s disable trigger %I', t, names[i]); end loop;
    return names;
  end ${f};

  -- One entry per object, as the snapshot stores it (undo compares an object with its old entry).
  create or replace function kairo.grants(o oid) returns jsonb language sql stable set search_path = '' as ${f}
    select coalesce((select jsonb_object_agg(r, p) from (
      select g.grantee::regrole::text r, jsonb_agg(distinct g.privilege_type) p from pg_catalog.pg_class c cross join lateral aclexplode(c.relacl) g
       where c.oid = o and g.grantee <> 0 and g.grantee::regrole::text in ('anon', 'authenticated', 'service_role') group by 1) x), '{}')
  ${f};
  create or replace function kairo.view_entry(o oid) returns jsonb language sql stable set search_path = '' as ${f}
    select jsonb_build_object('kind', c.relkind::text, 'grants', kairo.grants(c.oid),
      'def', format('create %s %s%s as %s', case c.relkind when 'm' then 'materialized view' else 'view' end, kairo.qname(c.oid),
        case when c.reloptions is not null then format(' with (%s)', array_to_string(c.reloptions, ', ')) else '' end,
        rtrim(pg_get_viewdef(c.oid, true), ';' || chr(10) || ' ')))
    from pg_catalog.pg_class c where c.oid = o
  ${f};
  create or replace function kairo.trigger_entry(o oid) returns jsonb language sql stable set search_path = '' as ${f}
    select jsonb_build_object('table', kairo.qname(t.tgrelid), 'name', t.tgname, 'def', pg_get_triggerdef(t.oid), 'enabled', t.tgenabled::text) from pg_catalog.pg_trigger t where t.oid = o
  ${f};
  create or replace function kairo.policy_entry(o oid) returns jsonb language sql stable set search_path = '' as ${f}
    select jsonb_build_object('table', kairo.qname(p.polrelid), 'name', p.polname,
      'def', format('create policy %I on %s as %s for %s to %s%s%s', p.polname, kairo.qname(p.polrelid),
        case when p.polpermissive then 'permissive' else 'restrictive' end,
        case p.polcmd when 'r' then 'select' when 'a' then 'insert' when 'w' then 'update' when 'd' then 'delete' else 'all' end,
        (select string_agg(case when r = 0 then 'public' else quote_ident(r::regrole::text) end, ', ') from unnest(p.polroles) r),
        coalesce(' using (' || pg_get_expr(p.polqual, p.polrelid) || ')', ''),
        coalesce(' with check (' || pg_get_expr(p.polwithcheck, p.polrelid) || ')', '')))
    from pg_catalog.pg_policy p where p.oid = o
  ${f};
  create or replace function kairo.index_entry(o oid) returns jsonb language sql stable set search_path = '' as ${f}
    select jsonb_build_object('table', kairo.qname(i.indrelid), 'def', pg_get_indexdef(i.indexrelid)) from pg_catalog.pg_index i where i.indexrelid = o
  ${f};
  create or replace function kairo.constraint_entry(o oid) returns jsonb language sql stable set search_path = '' as ${f}
    select jsonb_build_object('table', kairo.qname(k.conrelid), 'name', k.conname, 'type', k.contype::text, 'def', pg_get_constraintdef(k.oid)) from pg_catalog.pg_constraint k where k.oid = o
  ${f};

  create or replace function kairo.snapshot() returns jsonb language sql stable set search_path = '' as ${f}
  with us as (select n.oid, n.nspname from pg_catalog.pg_namespace n where n.nspname !~ '^pg_' and n.nspname not in (${internal}))
  select jsonb_build_object(
    'tables', (select coalesce(jsonb_object_agg(format('%I.%I', us.nspname, c.relname), jsonb_build_object(
        'oid', c.oid, 'rls', c.relrowsecurity, 'force', c.relforcerowsecurity, 'grants', kairo.grants(c.oid),
        'cols', (select coalesce(jsonb_object_agg(a.attname, jsonb_build_object('type', format_type(a.atttypid, a.atttypmod), 'notnull', a.attnotnull,
            'default', pg_get_expr(d.adbin, d.adrelid), 'identity', a.attidentity::text, 'generated', a.attgenerated::text, 'num', a.attnum)), '{}')
          from pg_catalog.pg_attribute a left join pg_catalog.pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum
          where a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped))), '{}')
      from pg_catalog.pg_class c join us on us.oid = c.relnamespace where c.relkind in ('r', 'p')),
    'views', (select coalesce(jsonb_object_agg(format('%I.%I', us.nspname, c.relname), kairo.view_entry(c.oid)), '{}')
      from pg_catalog.pg_class c join us on us.oid = c.relnamespace where c.relkind in ('v', 'm')),
    'functions', (select coalesce(jsonb_object_agg(format('%I.%I(%s)', us.nspname, p.proname, pg_get_function_identity_arguments(p.oid)),
        jsonb_build_object('def', pg_get_functiondef(p.oid), 'kind', p.prokind::text)), '{}')
      from pg_catalog.pg_proc p join us on us.oid = p.pronamespace
      where p.prokind in ('f', 'p') and not exists (select 1 from pg_catalog.pg_depend d where d.classid = 'pg_proc'::regclass and d.objid = p.oid and d.deptype = 'e')),
    'triggers', (select coalesce(jsonb_object_agg(t.tgrelid::text || ':' || t.tgname, kairo.trigger_entry(t.oid)), '{}')
      from pg_catalog.pg_trigger t join pg_catalog.pg_class c on c.oid = t.tgrelid
      where not t.tgisinternal and t.tgname <> 'zz_kairo_capture'
        and (c.relnamespace in (select oid from us) or t.tgrelid in (select to_regclass(x) from unnest(array['auth.users', 'storage.objects', 'storage.buckets']) x))),
    'policies', (select coalesce(jsonb_object_agg(p.polrelid::text || ':' || p.polname, kairo.policy_entry(p.oid)), '{}')
      from pg_catalog.pg_policy p join pg_catalog.pg_class c on c.oid = p.polrelid join pg_catalog.pg_namespace n on n.oid = c.relnamespace
      where c.relnamespace in (select oid from us) or n.nspname = 'storage'),
    'indexes', (select coalesce(jsonb_object_agg(format('%I.%I', us.nspname, ic.relname), kairo.index_entry(i.indexrelid)), '{}')
      from pg_catalog.pg_index i join pg_catalog.pg_class ic on ic.oid = i.indexrelid join us on us.oid = ic.relnamespace
      where not exists (select 1 from pg_catalog.pg_constraint k where k.conindid = i.indexrelid and k.contype in ('p', 'u', 'x'))),
    'constraints', (select coalesce(jsonb_object_agg(k.conrelid::text || ':' || k.conname, kairo.constraint_entry(k.oid)), '{}')
      from pg_catalog.pg_constraint k join us on us.oid = k.connamespace where k.conrelid <> 0 and k.contype in ('p', 'u', 'f', 'c', 'x')),
    'enums', (select coalesce(jsonb_object_agg(format('%I.%I', us.nspname, t.typname), (select jsonb_agg(e.enumlabel order by e.enumsortorder) from pg_catalog.pg_enum e where e.enumtypid = t.oid)), '{}')
      from pg_catalog.pg_type t join us on us.oid = t.typnamespace where t.typtype = 'e'),
    'extensions', (select coalesce(jsonb_object_agg(x.extname, jsonb_build_object('schema', x.extnamespace::regnamespace::text, 'version', x.extversion)), '{}') from pg_catalog.pg_extension x)
  )
  ${f};

  revoke all on all functions in schema kairo from public;
  comment on schema kairo is ${lit(VERSION)};
end $kairo_setup$`,
  ];
}

/** After the change: no table deleted for good, triggers removed, size within what can be saved. */
function finishBlock(run) {
  return block(run, `declare r record; n bigint; sz bigint; gone text; snap jsonb;
begin
  select info into snap from kairo.undo_log where run = ${R(run)} and kind = 'before';
  if snap is not null then
    select string_agg(k, ', ') into gone from jsonb_object_keys(snap->'tables') k
     where not exists (select 1 from pg_catalog.pg_class c where c.oid = (snap->'tables'->k->>'oid')::oid);
    if gone is not null then
      raise exception 'Kairo stopped this change: it would delete table % for good, in a way Kairo cannot back up (for example inside a DO block or a function). Nothing was changed. Use a plain DROP TABLE statement instead: Kairo then keeps the table in its trash so the drop can be undone.', gone;
    end if;
  end if;
  for r in select (info->>'oid')::oid as oid from kairo.undo_log where run = ${R(run)} and kind = 'tracked' loop
    if exists (select 1 from pg_catalog.pg_class where oid = r.oid) then
      execute format('drop trigger if exists zz_kairo_capture on %s', r.oid::regclass);
    end if;
  end loop;
  select count(*), coalesce(sum(octet_length(coalesce(old_row::text, '')) + octet_length(coalesce(new_row::text, ''))), 0) into n, sz
    from kairo.undo_log where run = ${R(run)} and kind in ('insert', 'update', 'delete', 'column');
  if n > ${LIMIT_ROWS} or sz > ${LIMIT_BYTES} then
    raise exception 'Kairo stopped this change: it changes % rows (% MB), more than Kairo can back up for undo (${LIMIT_ROWS} rows or ${LIMIT_BYTES / 1048576} MB). Nothing was changed. Split it into smaller batches, for example with a WHERE on id ranges.', n, round(sz / 1048576.0, 1);
  end if;
end`);
}

/** Temporary capture triggers on the tables the SQL writes to, plus tables reached by cascading deletes/updates. */
function captureBlock(run, targets) {
  const list = targets.filter((t) => !/^"?kairo"?\s*\./i.test(t));
  if (!list.length) return null;
  return block(run, `declare t text; rel regclass; base oid[] := '{}'; k "char"; sch text;
begin
  foreach t in array array[${list.map(lit).join(', ')}]::text[] loop
    rel := to_regclass(t);
    if rel is null then continue; end if;  -- created by this change: undo removes the whole table
    select c.relkind, n.nspname into k, sch from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid = c.relnamespace where c.oid = rel;
    if sch = 'kairo' then continue; end if;
    if k not in ('r', 'p') then
      insert into kairo.undo_log(run, kind, tbl, info) values (${R(run)}, 'untracked', kairo.qname(rel), jsonb_build_object('reason', 'rows changed through a view or foreign table are not backed up'));
      continue;
    end if;
    base := base || rel::oid;
  end loop;
  for rel in with recursive s(oid) as (
      select unnest(base)
      union select c.conrelid from pg_catalog.pg_constraint c join s on c.confrelid = s.oid
       where c.contype = 'f' and (c.confdeltype in ('c', 'n', 'd') or c.confupdtype in ('c', 'n', 'd')))
    select oid::regclass from s loop
    if exists (select 1 from kairo.undo_log where run = ${R(run)} and kind = 'tracked' and (info->>'oid')::oid = rel::oid) then continue; end if;
    begin
      execute format('drop trigger if exists zz_kairo_capture on %s', rel);
      execute format('create trigger zz_kairo_capture after insert or update or delete on %s for each row execute function kairo.capture()', rel);
      insert into kairo.undo_log(run, kind, tbl, info) values (${R(run)}, 'tracked', kairo.qname(rel), jsonb_build_object('oid', rel::oid));
      if exists (select 1 from pg_catalog.pg_trigger where tgrelid = rel and not tgisinternal and tgenabled <> 'D' and tgname <> 'zz_kairo_capture') then
        insert into kairo.undo_log(run, kind, tbl, info) values (${R(run)}, 'untracked', kairo.qname(rel), jsonb_build_object('reason', 'its own triggers may change other tables; those changes are not backed up'));
      end if;
    exception when others then
      insert into kairo.undo_log(run, kind, tbl, info) values (${R(run)}, 'untracked', kairo.qname(rel), jsonb_build_object('reason', sqlerrm));
    end;
  end loop;
end`);
}

/** TRUNCATE fires no row triggers: copy the rows first (CASCADE also empties tables that reference them). */
function truncateBlock(run, truncates) {
  if (!truncates.length) return null;
  const arr = (names) => `array[${names.map(lit).join(', ') || "''"}]::text[]`;
  return block(run, `declare rel regclass; base oid[] := '{}'; casc oid[] := '{}'; t text;
begin
  foreach t in array ${arr(truncates.filter((x) => !x.cascade).flatMap((x) => x.names))} loop rel := to_regclass(nullif(t, '')); if rel is not null then base := base || rel::oid; end if; end loop;
  foreach t in array ${arr(truncates.filter((x) => x.cascade).flatMap((x) => x.names))} loop rel := to_regclass(nullif(t, '')); if rel is not null then casc := casc || rel::oid; end if; end loop;
  for rel in with recursive s(oid) as (select unnest(casc) union select c.conrelid from pg_catalog.pg_constraint c join s on c.confrelid = s.oid where c.contype = 'f')
    select oid::regclass from s union select unnest(base)::regclass loop
    execute format('insert into kairo.undo_log(run, kind, tbl, old_row, info) select %L, ''delete'', %L, to_jsonb(x), ''{"truncate": true}'' from %s x', ${R(run)}, kairo.qname(rel), rel);
  end loop;
end`);
}

/** Save the values of columns about to be dropped or retyped (needs a primary key to put them back). */
function columnBlock(run, columns) {
  if (!columns.length) return null;
  const items = columns.map((c) => `array[${lit(c.table)}, ${lit(c.column)}]`).join(', ');
  return block(run, `declare item text[]; rel regclass; col name; pairs text;
begin
  foreach item slice 1 in array array[${items}]::text[] loop
    rel := to_regclass(item[1]);
    if rel is null then continue; end if;
    col := case when item[2] ~ '^".*"$' then replace(substr(item[2], 2, length(item[2]) - 2), '""', '"') else lower(item[2]) end;
    if not exists (select 1 from pg_catalog.pg_attribute where attrelid = rel and attname = col and attnum > 0 and not attisdropped) then continue; end if;
    if exists (select 1 from kairo.undo_log where run = ${R(run)} and kind = 'column' and tbl = kairo.qname(rel) and info->>'column' = col) then continue; end if;
    select string_agg(format('%L, x.%I', a.attname, a.attname), ', ') into pairs
      from pg_catalog.pg_index i join pg_catalog.pg_attribute a on a.attrelid = i.indrelid and a.attnum = any(i.indkey)
     where i.indrelid = rel and i.indisprimary;
    if pairs is null then
      insert into kairo.undo_log(run, kind, tbl, info) values (${R(run)}, 'untracked', kairo.qname(rel), jsonb_build_object('reason', format('the values of column %s were not saved (the table has no primary key)', col)));
      continue;
    end if;
    execute format('insert into kairo.undo_log(run, kind, tbl, info, old_row) select %L, ''column'', %L, jsonb_build_object(''column'', %L), jsonb_build_object(''pk'', jsonb_build_object(%s), ''v'', to_jsonb(x.%I)) from %s x',
      ${R(run)}, kairo.qname(rel), col, pairs, col, rel);
  end loop;
end`);
}

/** DROP TABLE: move the table to kairo_trash instead. CASCADE removes dependent views/foreign keys (the snapshot keeps their definitions). */
function trashBlock(run, drop, stamp) {
  return block(run, `declare t text; rel regclass; deps text; v record; newname text; k "char"; sch text;
begin
  foreach t in array array[${drop.names.map(lit).join(', ')}]::text[] loop
    rel := to_regclass(t);
    if rel is null then
      ${drop.ifExists ? 'continue;' : "raise exception 'table \"%\" does not exist', t;"}
    end if;
    select c.relkind, n.nspname into k, sch from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid = c.relnamespace where c.oid = rel;
    if k not in ('r', 'p') then raise exception '"%" is not a table', t; end if;
    if sch = 'kairo_trash' then
      execute format('drop table %s${drop.cascade ? ' cascade' : ''}', rel);
      insert into kairo.undo_log(run, kind, tbl, info) values (${R(run)}, 'purged', t, '{}');
      continue;
    end if;
    select string_agg(x, ', ') into deps from (
      select format('constraint %I on %s', c.conname, kairo.qname(c.conrelid)) x from pg_catalog.pg_constraint c where c.contype = 'f' and c.confrelid = rel and c.conrelid <> rel
      union all
      select distinct format('view %s', kairo.qname(r.ev_class)) from pg_catalog.pg_depend d join pg_catalog.pg_rewrite r on r.oid = d.objid
       where d.classid = 'pg_rewrite'::regclass and d.refobjid = rel and r.ev_class <> rel) y;
    if deps is not null then
      ${drop.cascade ? '' : "raise exception 'cannot drop table % because other objects depend on it (%). Use DROP TABLE ... CASCADE to drop them too.', t, deps;"}
      for v in with recursive dv(oid, depth) as (
          select r.ev_class, 1 from pg_catalog.pg_depend d join pg_catalog.pg_rewrite r on r.oid = d.objid
           where d.classid = 'pg_rewrite'::regclass and d.refobjid = rel and r.ev_class <> rel
          union
          select r.ev_class, dv.depth + 1 from dv join pg_catalog.pg_depend d on d.refobjid = dv.oid and d.classid = 'pg_rewrite'::regclass
            join pg_catalog.pg_rewrite r on r.oid = d.objid where r.ev_class <> dv.oid and dv.depth < 20)
        select x.oid, max(x.depth) depth, c.relkind from dv x join pg_catalog.pg_class c on c.oid = x.oid group by x.oid, c.relkind order by 2 desc loop
        execute format('drop %s if exists %s', case v.relkind when 'm' then 'materialized view' else 'view' end, kairo.qname(v.oid));
      end loop;
      for v in select c.conname, c.conrelid from pg_catalog.pg_constraint c where c.contype = 'f' and c.confrelid = rel and c.conrelid <> rel loop
        execute format('alter table %s drop constraint %I', v.conrelid::regclass, v.conname);
      end loop;
    end if;
    newname := left((select relname from pg_catalog.pg_class where oid = rel), 40) || '__' || ${lit(stamp)};
    insert into kairo.undo_log(run, kind, tbl, info) values (${R(run)}, 'trash', kairo.qname(rel), '{}');
    execute format('alter table %s rename to %I', rel, newname);
    execute format('alter table %s set schema kairo_trash', rel);
    update kairo.undo_log set info = jsonb_build_object('trashed', kairo.qname(rel)) where seq = (select max(seq) from kairo.undo_log where run = ${R(run)} and kind = 'trash');
  end loop;
end`);
}

/** Record the change in Supabase's migration history (what the dashboard and the CLI read). */
function historyBlock(run, version, name, sql, always) {
  return block(run, `declare v text := ${lit(version)};
begin
  if to_regclass('supabase_migrations.schema_migrations') is null then return; end if;
  ${always ? '' : `if (select info from kairo.undo_log where run = ${R(run)} and kind = 'before') = kairo.snapshot() then return; end if;`}
  while exists (select 1 from supabase_migrations.schema_migrations where version = v) loop v := (v::numeric + 1)::text; end loop;
  begin
    insert into supabase_migrations.schema_migrations(version, name, statements) values (v, ${lit(name)}, array[${lit(sql)}]);
  exception when undefined_column then
    insert into supabase_migrations.schema_migrations(version) values (v);
  end;
  insert into kairo.undo_log(run, kind, info) values (${R(run)}, 'migration', jsonb_build_object('version', v));
end`);
}

// Rows come back as JSON text so big numbers (bigint ids) keep every digit.
const finalSql = (run, snapshot) => `with d as (delete from kairo.undo_log where run = ${R(run)} returning seq, kind, tbl, old_row, new_row, info)
select jsonb_build_object('log', coalesce((select jsonb_agg(jsonb_build_object('seq', seq, 'kind', kind, 'tbl', tbl, 'old', old_row::text, 'new', new_row::text, 'info', info) order by seq) from d), '[]'::jsonb),
  'after', ${snapshot ? 'kairo.snapshot()' : 'null'}) as kairo`;

export const newRun = () => crypto.randomBytes(8).toString('hex');
export const recordId = () => `chg_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
/** 20261204153012 (UTC), the Supabase CLI's migration version format. */
export const migrationVersion = (d = new Date()) => d.toISOString().replace(/\D/g, '').slice(0, 14);
export const migrationName = (s) => String(s || 'kairo_change').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 60) || 'kairo_change';

/**
 * The SQL that runs a change together with its backup. Throws (status 400) for SQL that cannot be
 * tracked. history: { name, always } records it in Supabase's migration history (always, or only
 * when the schema changed). extraTargets: more tables whose rows to back up.
 */
export function trackedChangeSql(sql, { run = newRun(), history = null, now = new Date(), extraTargets = [], historySql } = {}) {
  const a = analyzeSql(sql);
  if (a.problems.length) throw Object.assign(new Error(a.problems.join(' ')), { status: 400 });
  if (!a.statements.length) throw Object.assign(new Error('The SQL is empty.'), { status: 400 });
  const snapshot = a.hasDdl || !!history;
  const stamp = `${migrationVersion(now)}_${run.slice(0, 4)}`;
  const dropAt = new Map(a.dropTables.map((d) => [d.index, d]));
  // Backups are set up right before each statement that needs them: a table renamed or created
  // earlier in the same change is found under the name the statement uses.
  const userParts = a.statements.flatMap((st, i) => [
    columnBlock(run, [...st.info.dropColumns, ...st.info.alterTypes]),
    truncateBlock(run, st.info.truncates),
    captureBlock(run, st.info.targets),
    dropAt.has(i) ? trashBlock(run, dropAt.get(i), stamp) : st.text,
  ]);
  const parts = [
    ...setupSql(),
    `select set_config('kairo.run', ${R(run)}, true)`,
    snapshot ? `insert into kairo.undo_log(run, kind, info) values (${R(run)}, 'before', kairo.snapshot())` : null,
    captureBlock(run, extraTargets),
    ...userParts,
    `select set_config('kairo.run', '', true)`,
    finishBlock(run),
    history ? historyBlock(run, migrationVersion(now), history.name, historySql ?? sql, !!history.always) : null,
    finalSql(run, snapshot),
  ].filter(Boolean);
  return { sql: parts.join(';\n') + ';', run, analysis: a, snapshot };
}

/* ---------------- the backup record ---------------- */

const KINDS = ['tables', 'views', 'functions', 'triggers', 'policies', 'indexes', 'constraints', 'enums', 'extensions'];
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/** What changed in the schema: [{type, key, change: added|removed|changed|renamed, before, after, newKey?}]. */
export function diffSnapshots(before, after) {
  const out = [];
  if (!before || !after) return out;
  for (const type of KINDS) {
    const b = before[type] || {}; const a = after[type] || {};
    for (const key of Object.keys(b)) {
      if (!(key in a)) out.push({ type, key, change: 'removed', before: b[key] });
      else if (!same(b[key], a[key])) out.push({ type, key, change: 'changed', before: b[key], after: a[key] });
    }
    for (const key of Object.keys(a)) if (!(key in b)) out.push({ type, key, change: 'added', after: a[key] });
  }
  // A renamed (or moved) table keeps its oid: one entry, not "removed" plus "added".
  for (const r of out.filter((d) => d.type === 'tables' && d.change === 'removed')) {
    const i = out.findIndex((d) => d.type === 'tables' && d.change === 'added' && d.after.oid === r.before.oid);
    if (i >= 0) { r.change = 'renamed'; r.after = out[i].after; r.newKey = out[i].key; out.splice(i, 1); }
  }
  return out;
}

/** Column differences, with renames found by column number. */
export function columnDiff(bc = {}, ac = {}) {
  const renamed = [];
  for (const [name, c] of Object.entries(bc)) {
    if (name in ac) continue;
    const to = Object.entries(ac).find(([n, x]) => !(n in bc) && x.num === c.num);
    if (to) renamed.push([name, to[0]]);
  }
  const renamedFrom = new Map(renamed); const renamedTo = new Set(renamed.map((r) => r[1]));
  const removed = Object.keys(bc).filter((n) => !(n in ac) && !renamedFrom.has(n));
  const added = Object.keys(ac).filter((n) => !(n in bc) && !renamedTo.has(n));
  const changed = Object.keys(bc).filter((n) => !removed.includes(n)).filter((n) => {
    const now = ac[renamedFrom.get(n) ?? n];
    return !same({ ...bc[n], num: 0 }, { ...now, num: 0 });
  });
  return { renamed, removed, added, changed, afterName: (n) => renamedFrom.get(n) ?? n, nowOf: (n) => ac[renamedFrom.get(n) ?? n] };
}

const tableOf = (entry) => entry.before?.table ?? entry.after?.table;
const keyOf = (d) => (['policies', 'triggers', 'constraints'].includes(d.type) ? `${(d.before || d.after).name} on ${tableOf(d)}` : d.key);
const parse = (text) => { try { return text == null ? undefined : JSON.parse(text); } catch { return undefined; } };

function sign(record) { return crypto.createHmac('sha256', signingKey()).update(JSON.stringify(record)).digest('hex'); }
export function signRecord(record) { return { record, sig: sign(record) }; }
export function verifyRecord(record, sig) {
  if (!record || typeof sig !== 'string' || !/^[0-9a-f]{64}$/.test(sig)) return false;
  const want = Buffer.from(sign(record), 'hex');
  return crypto.timingSafeEqual(want, Buffer.from(sig, 'hex'));
}

/** Turn the change's response into the record Kairo saves (and later hands back to undo). */
export function buildRecord({ result, tool, title, sql, migrationSql, project, analysis, historyName, undoOf }) {
  const k = result?.kairo ?? (Array.isArray(result) ? result[0]?.kairo : undefined) ?? result;
  const log = Array.isArray(k?.log) ? k.log : [];
  const before = log.find((e) => e.kind === 'before')?.info;
  const trash = log.filter((e) => e.kind === 'trash').map((e) => ({ table: e.tbl, trashed: e.info?.trashed }));
  const trashed = new Set(trash.map((t) => t.table));
  const ddl = diffSnapshots(before, k?.after).map((d) => (d.type === 'tables' && d.change === 'removed' && trashed.has(d.key) ? { ...d, trashed: true } : d));
  const rows = log.filter((e) => ['insert', 'update', 'delete'].includes(e.kind))
    .map((e) => ({ seq: e.seq, tbl: e.tbl, op: e.kind, ...(e.old != null ? { old: e.old } : {}), ...(e.new != null ? { new: e.new } : {}), ...(e.info?.truncate ? { truncate: true } : {}) }));
  const columns = [];
  for (const e of log.filter((x) => x.kind === 'column')) {
    let c = columns.find((x) => x.tbl === e.tbl && x.column === e.info?.column);
    if (!c) columns.push(c = { tbl: e.tbl, column: e.info?.column, rows: [] });
    c.rows.push(e.old);
  }
  const notes = [];
  for (const e of log.filter((x) => x.kind === 'untracked')) notes.push(`${e.tbl}: ${e.info?.reason || 'not backed up'}`);
  for (const e of log.filter((x) => x.kind === 'purged')) notes.push(`${e.tbl} was deleted for good (it was already in Kairo's trash).`);
  for (const d of ddl) {
    if (d.type === 'enums' && d.change === 'changed' && (d.after || []).length > (d.before || []).length) notes.push(`New values of type ${d.key} stay after an undo (Postgres can't remove enum values).`);
    if (d.type === 'tables' && (d.change === 'changed' || d.change === 'renamed')) {
      for (const col of columnDiff(d.before.cols, d.after.cols).removed) {
        if (!columns.some((c) => c.column === col && (c.tbl === d.key || c.tbl === d.newKey))) notes.push(`The values of column ${col} of ${d.key} were not saved; an undo brings the column back empty.`);
      }
    }
  }
  if (analysis?.callsFunctions) notes.push('Rows changed by functions or DO blocks in this SQL (outside the tables it writes to directly) are not backed up.');
  const results = log.filter((e) => e.kind === 'result').map((e) => e.info);
  const migration = log.find((e) => e.kind === 'migration')?.info;
  const record = {
    v: 1,
    id: recordId(),
    at: new Date().toISOString(),
    project,
    tool,
    title: String(title || tool).slice(0, 200),
    sql,
    ...(undoOf ? { undoOf } : {}),
    ...(migration ? { migration: { version: migration.version, name: historyName, sql: migrationSql ?? sql } } : {}),
    rows,
    columns,
    trash,
    ddl,
    notes: [...new Set(notes)],
    ...(results.length ? { results } : {}),
  };
  record.undoable = rows.length > 0 || columns.length > 0 || trash.length > 0 || ddl.some((d) => !(d.type === 'enums' && d.change === 'changed'));
  return record;
}

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const TYPE_WORD = { tables: 'table', views: 'view', functions: 'function', triggers: 'trigger', policies: 'policy', indexes: 'index', constraints: 'constraint', enums: 'type', extensions: 'extension' };

/** Plain lines for the model, the changes list and the undo card. */
export function describeRecord(rec) {
  const lines = [];
  if (rec.settings) lines.push(`Changed ${rec.settings.area} settings: ${Object.keys(rec.settings.changes || {}).join(', ')}`);
  const counts = new Map();
  for (const r of rec.rows || []) {
    const c = counts.get(r.tbl) || { insert: 0, update: 0, delete: 0 };
    c[r.op]++; counts.set(r.tbl, c);
  }
  for (const [tbl, c] of counts) {
    const parts = [c.insert && `${c.insert} inserted`, c.update && `${c.update} updated`, c.delete && `${c.delete} deleted`].filter(Boolean);
    lines.push(`${tbl}: ${parts.join(', ')} (${plural(c.insert + c.update + c.delete, 'row')} backed up)`);
  }
  for (const t of rec.trash || []) lines.push(`Dropped table ${t.table}: kept in the trash as ${t.trashed}`);
  const trashed = new Set((rec.trash || []).map((t) => t.table));
  for (const d of rec.ddl || []) {
    if (d.trashed || (d.change === 'removed' && trashed.has(d.before?.table) && d.type !== 'constraints') || (d.type === 'constraints' && trashed.has(d.before?.table))) continue;
    if (d.type === 'tables' && (d.change === 'changed' || d.change === 'renamed')) {
      const cd = columnDiff(d.before.cols, d.after.cols);
      const bits = [d.change === 'renamed' && `renamed to ${d.newKey}`, cd.added.length && `added column${cd.added.length > 1 ? 's' : ''} ${cd.added.join(', ')}`,
        cd.removed.length && `removed column${cd.removed.length > 1 ? 's' : ''} ${cd.removed.join(', ')}`, ...cd.renamed.map(([a, b]) => `renamed column ${a} to ${b}`),
        cd.changed.length && `changed column${cd.changed.length > 1 ? 's' : ''} ${cd.changed.join(', ')}`, d.before.rls !== d.after.rls && `row level security ${d.after.rls ? 'on' : 'off'}`,
        d.before.force !== d.after.force && `forced RLS ${d.after.force ? 'on' : 'off'}`, !same(d.before.grants, d.after.grants) && 'changed grants'].filter(Boolean);
      lines.push(`Table ${d.key}: ${bits.join('; ') || 'changed'}`);
    } else lines.push(`${d.change === 'added' ? 'Added' : d.change === 'removed' ? 'Removed' : 'Changed'} ${TYPE_WORD[d.type]} ${keyOf(d)}`);
  }
  if (rec.migration) lines.push(`Recorded as migration ${rec.migration.version}_${rec.migration.name}`);
  return lines;
}

/** Up to n changed rows (new values, or old values for deletes) to show the model, like RETURNING. */
export function sampleRows(rec, n = 20) {
  return (rec.rows || []).slice(0, n).map((r) => ({ table: r.tbl, op: r.op, row: parse(r.op === 'delete' ? r.old : r.new) }));
}

/* ---------------- undo ---------------- */

export const quoteIdent = (name) => `"${String(name).replace(/"/g, '""')}"`;
const sqlText = (s) => `'${String(s).replace(/'/g, "''")}'`;
const splitKey = (key) => {
  const m = /^((?:"(?:[^"]|"")+"|[^".]+))\.((?:"(?:[^"]|"")+"|[^".]+))$/.exec(key);
  return m ? { schema: m[1], name: m[2] } : { schema: 'public', name: key };
};
const bareName = (q) => (/^".*"$/.test(q) ? q.slice(1, -1).replace(/""/g, '"') : q);
const relKind = (v) => (v?.kind === 'm' ? 'materialized view' : 'view');
const seqOf = (def) => /^nextval\('((?:[^']|'')+)'::regclass\)$/.exec(def || '')?.[1]?.replace(/''/g, "'");
function dollar(text) {
  let t = 'kairo_q'; let i = 0;
  while (text.includes(`$${t}$`)) t = `kairo_q${++i}`;
  return `$${t}$${text}$${t}$`;
}
function grantSql(key, before, after) {
  const roles = new Set([...Object.keys(before || {}), ...Object.keys(after || {})]);
  return [...roles].map((r) => [`revoke all on table ${key} from ${quoteIdent(r)}`, before?.[r]?.length ? `grant ${before[r].join(', ')} on table ${key} to ${quoteIdent(r)}` : null].filter(Boolean).join(';\n')).join(';\n');
}
const jsonArray = (texts) => `[${texts.join(',')}]`;

/** DO block with a dollar tag that does not occur in its body. */
function doBlock(body) {
  let t = 'kairo_c'; let i = 0;
  while (body.includes(`$${t}$`)) t = `kairo_c${++i}`;
  return `do $${t}$ begin\n${body}\nend $${t}$`;
}
const exec = (...stmts) => stmts.filter(Boolean).map((x) => `  execute ${dollar(x)};`).join('\n');
/** SQL for an object's entry as it is now (same shape as the snapshot), found by its key. */
function currentEntry(d) {
  const [oid, ...rest] = String(d.key).split(':');
  const name = sqlText(rest.join(':'));
  switch (d.type) {
    case 'triggers': return `kairo.trigger_entry((select oid from pg_catalog.pg_trigger where tgrelid = ${Number(oid)} and tgname = ${name}))`;
    case 'policies': return `kairo.policy_entry((select oid from pg_catalog.pg_policy where polrelid = ${Number(oid)} and polname = ${name}))`;
    case 'constraints': return `kairo.constraint_entry((select oid from pg_catalog.pg_constraint where conrelid = ${Number(oid)} and conname = ${name}))`;
    case 'indexes': return `kairo.index_entry(to_regclass(${sqlText(d.key)})::oid)`;
    case 'views': return `kairo.view_entry(to_regclass(${sqlText(d.key)})::oid)`;
    default: throw new Error(`no entry for ${d.type}`);
  }
}
/**
 * Restore a changed object only if it still differs from its old version once renames are back
 * (a renamed table or column changes how its policies, triggers, keys and views are written).
 */
const ifStillChanged = (d, body) => doBlock(`  if ${currentEntry(d)} is distinct from ${sqlText(JSON.stringify(d.before))}::jsonb then\n${body}\n  end if;`);

/**
 * Compare the project now with the state right after the change. Anything changed since is a
 * conflict (undo would overwrite later work), unless the user undoes anyway.
 */
export function ddlConflicts(rec, current) {
  const out = [];
  if (!current) return out;
  for (const d of rec.ddl || []) {
    if (d.trashed) continue;
    const label = `${TYPE_WORD[d.type]} ${keyOf(d)}`;
    if (d.change === 'removed') { if ((current[d.type] || {})[d.key] !== undefined && d.type !== 'tables') out.push(`${label} exists again`); continue; }
    if (d.type === 'tables' && d.change === 'renamed') {
      if (current.tables?.[d.key]) out.push(`a new table ${d.key} exists, so ${d.newKey} can't take its old name back`);
    }
    const now = (current[d.type] || {})[d.newKey ?? d.key];
    if (now === undefined) { out.push(`${label} no longer exists`); continue; }
    if (d.type === 'tables') {
      if (d.change === 'added') continue;
      const cd = columnDiff(d.before.cols, d.after.cols);
      const touched = new Set([...cd.changed.map(cd.afterName), ...cd.added, ...cd.renamed.map((r) => r[1])]);
      for (const c of touched) if (!same(d.after.cols[c], now.cols?.[c])) out.push(`column ${c} of ${d.newKey ?? d.key} changed since`);
      for (const c of cd.removed) if (now.cols?.[c]) out.push(`column ${c} of ${d.newKey ?? d.key} exists again`);
      if (d.before.rls !== d.after.rls && now.rls !== d.after.rls) out.push(`row level security of ${d.key} changed since`);
    } else if (!same(now, d.after)) out.push(`${label} changed since`);
  }
  for (const t of rec.trash || []) if (current.tables?.[t.table]) out.push(`a new table ${t.table} exists, so the dropped one can't take its name back`);
  return [...new Set(out)];
}

/** Tables in an order where each comes after the tables it points to (parentsFirst) or before them. */
function orderTables(tables, edges, parentsFirst) {
  const set = new Set(tables);
  const deps = new Map(tables.map((t) => [t, new Set()]));
  for (const [child, parent] of edges) {
    if (child === parent || !set.has(child) || !set.has(parent)) continue;
    if (parentsFirst) deps.get(child).add(parent); else deps.get(parent).add(child);
  }
  const out = []; const left = [...tables];
  while (left.length) {
    const i = left.findIndex((t) => [...deps.get(t)].every((d) => out.includes(d)));
    out.push(...left.splice(i >= 0 ? i : 0, 1)); // a cycle keeps the original order
  }
  return out;
}

/**
 * Rows to undo, newest first, in segments of one operation (a row seen twice starts a new
 * segment). Within a segment each table is one batch, ordered by foreign keys: rows put back go
 * parents first, rows removed go children first. edges: [[child table, parent table]].
 */
function rowBatches(rows, edges = []) {
  const segments = []; let seg = null;
  for (const r of [...rows].sort((a, b) => (b.seq ?? 0) - (a.seq ?? 0))) {
    const key = `${r.tbl}\0${r.op === 'insert' ? r.new : r.old}`;
    if (!seg || seg.op !== r.op || seg.seen.has(key)) { seg = { op: r.op, seen: new Set(), byTable: new Map() }; segments.push(seg); }
    seg.seen.add(key);
    if (!seg.byTable.has(r.tbl)) seg.byTable.set(r.tbl, []);
    seg.byTable.get(r.tbl).push(`{"old":${r.old ?? 'null'},"new":${r.new ?? 'null'}}`);
  }
  const batches = [];
  for (const s of segments) {
    const order = s.op === 'update' ? [...s.byTable.keys()] : orderTables([...s.byTable.keys()], edges, s.op === 'delete');
    for (const tbl of order) batches.push({ tbl, op: s.op, rows: s.byTable.get(tbl) });
  }
  return batches;
}

/** Foreign keys between tables ([[child, parent]]), so rows are put back in a working order. */
export const FK_EDGES_SQL = `select format('%I.%I', cn.nspname, c.relname) as child, format('%I.%I', pn.nspname, p.relname) as parent
from pg_catalog.pg_constraint k join pg_catalog.pg_class c on c.oid = k.conrelid join pg_catalog.pg_namespace cn on cn.oid = c.relnamespace
join pg_catalog.pg_class p on p.oid = k.confrelid join pg_catalog.pg_namespace pn on pn.oid = p.relnamespace where k.contype = 'f'`;

/** The undo steps in the order they run: [{phase, label, sql}] (row steps carry {rows} instead). */
export function undoSteps(rec, { fkEdges = [] } = {}) {
  const steps = [];
  const add = (phase, label, sql, extra = {}) => steps.push({ phase, label, sql, ...extra });
  const later = [];
  const ddl = (rec.ddl || []).filter((d) => !d.trashed);
  const addedTables = new Set(ddl.filter((d) => d.type === 'tables' && d.change === 'added').map((d) => d.key));
  const removedTables = new Set([...(rec.trash || []).map((t) => t.table), ...ddl.filter((d) => d.type === 'tables' && d.change === 'removed').map((d) => d.key)]);
  const renamedTables = new Map(ddl.filter((d) => d.type === 'tables' && d.change === 'renamed').map((d) => [d.newKey, d.key]));
  const onGoneTable = (d) => { const t = tableOf(d); return !!t && (addedTables.has(t) || removedTables.has(t) || addedTables.has(d.after?.table)); };
  // Policies, triggers, constraints and indexes move with a renamed table: once it has its old name
  // back they refer to it by that name, and the ones that only moved need nothing.
  const renamedBack = (obj) => {
    if (!obj?.table || !renamedTables.has(obj.table)) return obj;
    const from = obj.table; const to = renamedTables.get(from);
    return JSON.parse(JSON.stringify(obj).split(JSON.stringify(from).slice(1, -1)).join(JSON.stringify(to).slice(1, -1)));
  };
  const ddlAll = ddl.map((d) => (d.after && ['policies', 'triggers', 'constraints', 'indexes'].includes(d.type) ? { ...d, after: renamedBack(d.after) } : d))
    .filter((d) => !(d.change === 'changed' && d.after && same(d.before, d.after)));
  const of = (type, change) => ddlAll.filter((d) => d.type === type && d.change === change && !onGoneTable(d));
  const saved = new Map((rec.columns || []).map((c) => [`${renamedTables.get(c.tbl) ?? c.tbl}\0${c.column}`, c]));
  const restoreValues = (key, col) => {
    const s = saved.get(`${key}\0${col}`);
    if (s) add('A', `Put back the values of ${key}.${col}`, `select kairo.restore_column(${sqlText(key)}::regclass, ${sqlText(col)}, ${sqlText(jsonArray(s.rows))}::jsonb)`);
    return !!s;
  };

  // A: bring back what was removed, renamed or changed
  for (const d of of('tables', 'renamed')) {
    const from = splitKey(d.newKey); const to = splitKey(d.key);
    const moved = from.schema !== to.schema;
    add('A', `Rename table ${d.newKey} back to ${d.key}`, [moved ? `alter table ${d.newKey} set schema ${to.schema}` : null,
      from.name !== to.name ? `alter table ${to.schema}.${from.name} rename to ${to.name}` : null].filter(Boolean).join(';\n'));
  }
  for (const d of of('extensions', 'removed')) add('A', `Re-enable extension ${d.key}`, `create extension if not exists ${quoteIdent(d.key)} with schema ${d.before.schema}`);
  for (const t of [...(rec.trash || [])].reverse()) {
    const { schema, name } = splitKey(t.table);
    add('A', `Bring back table ${t.table} from the trash`, `alter table ${t.trashed} set schema ${schema};\nalter table ${schema}.${splitKey(t.trashed).name} rename to ${name}`);
  }
  for (const d of of('enums', 'removed')) add('A', `Recreate type ${d.key}`, `create type ${d.key} as enum (${d.before.map(sqlText).join(', ')})`);
  for (const d of ddl.filter((x) => x.type === 'tables' && (x.change === 'changed' || x.change === 'renamed'))) {
    const key = d.key; const bc = d.before.cols || {}; const cd = columnDiff(bc, d.after.cols);
    for (const [from, to] of cd.renamed) add('A', `Rename column ${key}.${to} back to ${from}`, `alter table ${key} rename column ${quoteIdent(to)} to ${quoteIdent(from)}`);
    for (const col of cd.removed) {
      const c = bc[col]; const q = quoteIdent(col); const seq = seqOf(c.default);
      let def = `${q} ${c.type}`;
      if (c.generated === 's' && c.default) def += ` generated always as (${c.default}) stored`;
      else if (c.identity) def += ' generated by default as identity';
      else if (c.default && !seq) def += ` default ${c.default}`;
      add('A', `Add back column ${col} of ${key}`, [seq ? `create sequence if not exists ${seq}` : null, `alter table ${key} add column ${def}`].filter(Boolean).join(';\n'));
      const had = restoreValues(key, col);
      if (seq) {
        add('A', `Restore the counter of ${key}.${col}`, `alter table ${key} alter column ${q} set default ${c.default};\nalter sequence ${seq} owned by ${key}.${q};\nselect setval(${sqlText(seq)}, greatest(coalesce((select max(${q}) from ${key}), 0), 1), (select max(${q}) is not null from ${key}))`);
      }
      if (c.identity && had) add('A', `Restore the counter of ${key}.${col}`, `select setval(pg_get_serial_sequence(${sqlText(key)}, ${sqlText(col)}), greatest(coalesce((select max(${q}) from ${key}), 0), 1), (select max(${q}) is not null from ${key}))`);
      if (c.identity === 'a') later.push(['D', `Restore identity of ${key}.${col}`, `alter table ${key} alter column ${q} set generated always`]);
      if (c.notnull) later.push(['D', `Make ${key}.${col} required again`, `alter table ${key} alter column ${q} set not null`]);
    }
    for (const col of cd.changed) {
      const c = bc[col]; const a = cd.nowOf(col); const q = quoteIdent(col);
      if (c.type !== a.type) {
        const hasBackup = saved.has(`${key}\0${col}`);
        add('A', `Change ${key}.${col} back to ${c.type}`, [a.default ? `alter table ${key} alter column ${q} drop default` : null, a.notnull ? `alter table ${key} alter column ${q} drop not null` : null,
          `alter table ${key} alter column ${q} type ${c.type} using ${hasBackup ? 'null' : `${q}::${c.type}`}`].filter(Boolean).join(';\n'));
        restoreValues(key, col);
        if (c.default && !c.identity && c.generated !== 's') add('A', `Restore the default of ${key}.${col}`, `alter table ${key} alter column ${q} set default ${c.default}`);
        if (c.notnull) later.push(['D', `Make ${key}.${col} required again`, `alter table ${key} alter column ${q} set not null`]);
        continue;
      }
      if (c.default !== a.default && !c.identity && c.generated !== 's') add('A', `Restore the default of ${key}.${col}`, c.default ? `alter table ${key} alter column ${q} set default ${c.default}` : `alter table ${key} alter column ${q} drop default`);
      if (c.notnull !== a.notnull) {
        if (c.notnull) later.push(['D', `Make ${key}.${col} required again`, `alter table ${key} alter column ${q} set not null`]);
        else add('A', `Make ${key}.${col} optional again`, `alter table ${key} alter column ${q} drop not null`);
      }
      if (c.identity !== a.identity) add('A', `Restore identity of ${key}.${col}`, c.identity ? (a.identity ? `alter table ${key} alter column ${q} set generated ${c.identity === 'a' ? 'always' : 'by default'}` : `alter table ${key} alter column ${q} add generated ${c.identity === 'a' ? 'always' : 'by default'} as identity`) : `alter table ${key} alter column ${q} drop identity if exists`);
    }
    if (d.before.rls !== d.after.rls) add('A', `Row level security ${d.before.rls ? 'on' : 'off'} for ${key}`, `alter table ${key} ${d.before.rls ? 'enable' : 'disable'} row level security`);
    if (d.before.force !== d.after.force) add('A', `Forced RLS ${d.before.force ? 'on' : 'off'} for ${key}`, `alter table ${key} ${d.before.force ? 'force' : 'no force'} row level security`);
    if (!same(d.before.grants, d.after.grants)) add('A', `Restore grants on ${key}`, grantSql(key, d.before.grants, d.after.grants));
  }
  for (const d of [...of('functions', 'removed'), ...of('functions', 'changed')]) {
    add('A', `${d.change === 'removed' ? 'Recreate' : 'Restore the old version of'} function ${d.key}`, d.change === 'removed' ? d.before.def
      : `do $kairo_fn$ begin\n  execute ${dollar(d.before.def)};\nexception when invalid_function_definition or invalid_object_definition or duplicate_function then\n  execute ${dollar(`drop ${d.before.kind === 'p' ? 'procedure' : 'function'} ${d.key}`)};\n  execute ${dollar(d.before.def)};\nend $kairo_fn$`);
  }
  const viewSql = (d) => [d.before.def, ...Object.entries(d.before.grants || {}).map(([role, privs]) => `grant ${privs.join(', ')} on ${d.key} to ${quoteIdent(role)}`)];
  const triggerSql = (d) => [d.before.def, d.before.enabled === 'D' ? `alter table ${d.before.table} disable trigger ${quoteIdent(d.before.name)}` : null].filter(Boolean);
  for (const d of of('views', 'removed')) add('A', `Recreate view ${d.key}`, viewSql(d).join(';\n'));
  for (const d of of('views', 'changed')) add('A', `Restore view ${d.key}`, ifStillChanged(d, exec(`drop ${relKind(d.before)} if exists ${d.key}`, ...viewSql(d))));
  for (const d of of('indexes', 'removed')) add('A', `Recreate index ${d.key}`, d.before.def);
  for (const d of of('indexes', 'changed')) add('A', `Restore index ${d.key}`, ifStillChanged(d, exec(`drop index if exists ${d.key}`, d.before.def)));
  for (const d of of('policies', 'removed')) add('A', `Recreate policy ${keyOf(d)}`, d.before.def);
  for (const d of of('policies', 'changed')) add('A', `Restore policy ${keyOf(d)}`, ifStillChanged(d, exec(`drop policy if exists ${quoteIdent(d.before.name)} on ${d.before.table}`, d.before.def)));
  for (const d of of('triggers', 'removed')) add('A', `Recreate trigger ${keyOf(d)}`, triggerSql(d).join(';\n'));
  for (const d of of('triggers', 'changed')) add('A', `Restore trigger ${keyOf(d)}`, ifStillChanged(d, exec(`drop trigger if exists ${quoteIdent(d.before.name)} on ${d.before.table}`, ...triggerSql(d))));
  // A changed constraint is removed now and added back (phase D) once the data is back.
  for (const d of of('constraints', 'changed')) {
    add('A', `Remove the new version of constraint ${keyOf(d)}`, ifStillChanged(d, `${exec(`alter table ${d.before.table} drop constraint if exists ${quoteIdent(d.before.name)}`)}\n  perform set_config(${sqlText(`kairo.readd_${d.key.split(':')[0]}`)}, coalesce(current_setting(${sqlText(`kairo.readd_${d.key.split(':')[0]}`)}, true), '') || ${sqlText(`|${d.before.name}|`)}, true);`));
  }

  // B: rows, newest first
  const rows = (rec.rows || []).map((r) => (renamedTables.has(r.tbl) ? { ...r, tbl: renamedTables.get(r.tbl) } : r));
  const edges = fkEdges.map(([c, p]) => [renamedTables.get(c) ?? c, renamedTables.get(p) ?? p]);
  for (const b of rowBatches(rows, edges)) {
    const tbl = b.tbl;
    add('B', `${b.op === 'insert' ? 'Delete' : b.op === 'update' ? 'Restore' : 'Put back'} ${plural(b.rows.length, 'row')} ${b.op === 'insert' ? 'inserted into' : b.op === 'update' ? 'updated in' : 'deleted from'} ${tbl}`, null, { tbl, op: b.op, rows: b.rows });
  }

  // C: remove what was added
  for (const d of of('triggers', 'added')) add('C', `Remove trigger ${keyOf(d)}`, `drop trigger if exists ${quoteIdent(d.after.name)} on ${d.after.table}`);
  for (const d of of('policies', 'added')) add('C', `Remove policy ${keyOf(d)}`, `drop policy if exists ${quoteIdent(d.after.name)} on ${d.after.table}`);
  for (const d of of('views', 'added')) add('C', `Remove view ${d.key}`, `drop ${relKind(d.after)} if exists ${d.key}`);
  for (const d of of('indexes', 'added')) add('C', `Remove index ${d.key}`, `drop index if exists ${d.key}`);
  for (const d of of('constraints', 'added')) add('C', `Remove constraint ${keyOf(d)}`, `alter table ${d.after.table} drop constraint if exists ${quoteIdent(d.after.name)}`);
  for (const d of ddl.filter((x) => x.type === 'tables' && (x.change === 'changed' || x.change === 'renamed'))) {
    for (const col of columnDiff(d.before.cols, d.after.cols).added) add('C', `Remove column ${col} from ${d.key}`, `alter table ${d.key} drop column if exists ${quoteIdent(col)}`);
  }
  for (const key of addedTables) add('C', `Move new table ${key} to Kairo's trash`, `drop table if exists ${key} cascade`);
  for (const d of of('functions', 'added')) add('C', `Remove function ${d.key}`, `drop ${d.after.kind === 'p' ? 'procedure' : 'function'} if exists ${d.key}`);
  for (const d of of('enums', 'added')) add('C', `Remove type ${d.key}`, `drop type if exists ${d.key}`);
  for (const d of of('extensions', 'added')) add('C', `Disable extension ${d.key}`, `drop extension if exists ${quoteIdent(d.key)}`);

  // D: constraints and NOT NULL once the data is back
  for (const r of later) add(...r);
  for (const d of of('constraints', 'removed')) add('D', `Recreate constraint ${keyOf(d)}`, `alter table ${d.before.table} add constraint ${quoteIdent(d.before.name)} ${d.before.def}`);
  for (const d of of('constraints', 'changed')) {
    const setting = sqlText(`kairo.readd_${d.key.split(':')[0]}`);
    add('D', `Restore constraint ${keyOf(d)}`, doBlock(`  if position(${sqlText(`|${d.before.name}|`)} in coalesce(current_setting(${setting}, true), '')) > 0 then\n${exec(`alter table ${d.before.table} add constraint ${quoteIdent(d.before.name)} ${d.before.def}`)}\n  end if;`));
  }
  return steps;
}

/**
 * The SQL that undoes a record, itself run as a tracked change (so the undo can be undone too).
 * Rows changed since the change stop the undo unless force.
 */
export function undoSql(rec, { run = newRun(), force = false, now = new Date(), fkEdges = [] } = {}) {
  const steps = undoSteps(rec, { fkEdges });
  const rowSteps = steps.filter((s) => s.rows);
  const tables = [...new Set(rowSteps.map((s) => s.tbl))];
  const body = [];
  const schemaSql = [];
  for (const s of steps.filter((x) => x.phase === 'A')) { body.push(s.sql); schemaSql.push(s.sql); }
  if (rowSteps.length) {
    body.push(block(run, `declare t text;
begin
  foreach t in array array[${tables.map(lit).join(', ')}]::text[] loop
    begin
      insert into kairo.undo_log(run, kind, tbl, info) values (${R(run)}, 'paused', t, jsonb_build_object('names', to_jsonb(kairo.pause_triggers(t::regclass))));
    exception when others then null;
    end;
  end loop;
end`));
    let expected = 0;
    for (const s of rowSteps) {
      expected += s.rows.length;
      body.push(`insert into kairo.undo_log(run, kind, info) select ${R(run)}, 'result', jsonb_build_object('label', ${lit(s.label)}, 'expected', ${s.rows.length}, 'done', kairo.undo_rows(${lit(s.tbl)}::regclass, ${lit(s.op)}, ${lit(jsonArray(s.rows))}::jsonb, ${force ? 'true' : 'false'}))`);
    }
    body.push(block(run, `declare r record; n text;
begin
  for r in select tbl, info from kairo.undo_log where run = ${R(run)} and kind = 'paused' loop
    for n in select jsonb_array_elements_text(r.info->'names') loop
      execute format('alter table %s enable trigger %I', r.tbl::regclass, n);
    end loop;
  end loop;
  delete from kairo.undo_log where run = ${R(run)} and kind = 'paused';
end`));
    if (!force) {
      body.push(block(run, `declare bad text;
begin
  select string_agg(format('%s (%s of %s)', info->>'label', (info->>'expected')::int - (info->>'done')::int, info->>'expected'), '; ') into bad
    from kairo.undo_log where run = ${R(run)} and kind = 'result' and (info->>'done')::int < (info->>'expected')::int;
  if bad is not null then
    raise exception 'Undo stopped: some rows changed after this change was made, so undoing would overwrite newer data: %. Nothing was undone. Choose "Undo anyway" to overwrite them.', bad;
  end if;
end`));
    }
  }
  for (const s of steps.filter((x) => x.phase === 'C' || x.phase === 'D')) { body.push(s.sql); schemaSql.push(s.sql); }
  if (!body.length) throw Object.assign(new Error('This change has nothing Kairo can undo.'), { status: 400 });
  const historyName = migrationName(`undo_${rec.migration?.name || rec.title || 'change'}`);
  const migrationSql = schemaSql.length ? `${schemaSql.join(';\n')};` : null;
  const tracked = trackedChangeSql(body.join(';\n'), {
    run, now, extraTargets: tables,
    history: migrationSql ? { name: historyName, always: false } : null,
    historySql: migrationSql ?? undefined,
  });
  return { ...tracked, steps, historyName, migrationSql };
}
