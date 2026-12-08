// What a piece of SQL does, for approvals: read only, a change, or a risky change.
// It is a guide for the approval card, not the safety net: reads always run as Supabase's
// read-only database user, and every change asks unless the user turned on auto-allow.

/** SQL without comments and with string/identifier contents blanked out. */
export function stripSql(sql) {
  let out = '';
  const s = String(sql || '');
  for (let i = 0; i < s.length;) {
    const two = s.slice(i, i + 2);
    if (two === '--') { const j = s.indexOf('\n', i); i = j < 0 ? s.length : j; continue; }
    if (two === '/*') { const j = s.indexOf('*/', i + 2); i = j < 0 ? s.length : j + 2; out += ' '; continue; }
    const dollar = s.slice(i).match(/^\$[A-Za-z_]*\$/);
    if (dollar) { const tag = dollar[0]; const j = s.indexOf(tag, i + tag.length); out += " '' "; i = j < 0 ? s.length : j + tag.length; continue; }
    const c = s[i];
    if (c === "'" || c === '"') {
      let j = i + 1;
      while (j < s.length) { if (s[j] === c) { if (s[j + 1] === c) { j += 2; continue; } break; } j++; }
      out += c === "'" ? " '' " : ' x ';
      i = j + 1; continue;
    }
    out += c; i++;
  }
  return out;
}

export function statements(sql) {
  return stripSql(sql).split(';').map((x) => x.replace(/\s+/g, ' ').trim()).filter(Boolean);
}

const READ_START = /^(select|with|show|explain|table|values)\b/i;
const WRITE_WORD = /\b(insert|update|delete|merge|truncate|drop|alter|create|grant|revoke|comment|copy|call|do|refresh|reindex|vacuum|cluster|lock|notify|set|reset|discard|security|import)\b/i;

/** 'read' when every statement only reads; otherwise 'change'. */
export function sqlKind(sql) {
  const list = statements(sql);
  if (!list.length) return 'read';
  for (const st of list) {
    if (!READ_START.test(st)) return 'change';
    if (/^select\b[\s\S]*\binto\b/i.test(st) && !/\binto\s*\(/i.test(st)) return 'change';
    if (/^explain\b[\s\S]*\banalyze\b/i.test(st) && WRITE_WORD.test(st.replace(/^explain\b[^(]*?(\([^)]*\))?/i, ''))) return 'change';
    if (/^with\b/i.test(st) && /\b(insert|update|delete|merge)\b/i.test(st)) return 'change';
  }
  return 'read';
}

/** Reasons a change is risky (data loss or security), empty when it isn't. */
export function sqlRisks(sql) {
  const risks = [];
  for (const st of statements(sql)) {
    if (/^drop\b/i.test(st)) risks.push(`drops something (${st.slice(0, 60)})`);
    else if (/^truncate\b/i.test(st)) risks.push('empties a table (TRUNCATE)');
    else if (/^delete\b/i.test(st) && !/\bwhere\b/i.test(st)) risks.push('deletes every row of a table (DELETE without WHERE)');
    else if (/^update\b/i.test(st) && !/\bwhere\b/i.test(st)) risks.push('changes every row of a table (UPDATE without WHERE)');
    else if (/^alter\s+table\b[\s\S]*\bdrop\b/i.test(st)) risks.push('drops a column or constraint');
    else if (/\bdisable\s+row\s+level\s+security\b/i.test(st)) risks.push('turns off row level security (anyone with the API key could read the table)');
    else if (/^(revoke|grant)\b[\s\S]*\b(anon|authenticated|public)\b/i.test(st)) risks.push('changes what app users are allowed to do');
    else if (/\b(pg_terminate_backend|pg_cancel_backend)\b/i.test(st)) risks.push('stops a running query or connection');
  }
  return [...new Set(risks)];
}

/** An SQL string literal. */
export function lit(value) { return `'${String(value).replace(/'/g, "''")}'`; }
/** An SQL identifier (quoted when needed). */
export function ident(name) {
  const s = String(name);
  return /^[a-z_][a-z0-9_]*$/.test(s) ? s : `"${s.replace(/"/g, '""')}"`;
}
/** "schema.table" → quoted parts; a bare name gets the default schema. */
export function qualified(name, schema = 'public') {
  const s = String(name).trim();
  const m = s.match(/^("?)([^".]+)\1\.("?)([^"]+)\3$/);
  return m ? `${ident(m[2])}.${ident(m[4])}` : `${ident(schema)}.${ident(s.replace(/^"|"$/g, ''))}`;
}
export function splitName(name, schema = 'public') {
  const s = String(name).trim().replace(/"/g, '');
  const i = s.indexOf('.');
  return i > 0 ? { schema: s.slice(0, i), name: s.slice(i + 1) } : { schema, name: s };
}
