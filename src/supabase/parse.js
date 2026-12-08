// Reading SQL well enough to back it up: which tables a change writes to, which tables it drops
// (they go to the trash schema instead), which columns it drops or retypes (their values are saved
// first), and statements that cannot run inside Kairo's tracked transaction.

const IDENT = String.raw`(?:"(?:[^"]|"")+"|[A-Za-z_][A-Za-z0-9_$]*)`;
const QNAME = String.raw`${IDENT}(?:\s*\.\s*${IDENT})?`;

/**
 * Split SQL into statements, keeping each statement's original text. `code` is the same text
 * without comments and with string/dollar-quoted contents blanked ('' ), quoted identifiers kept.
 * Semicolons inside strings, dollar quotes, comments and BEGIN ATOMIC … END bodies don't split.
 */
export function splitStatements(sql) {
  const s = String(sql || '');
  const out = [];
  let start = 0; let code = '';
  const push = (end) => {
    const text = s.slice(start, end).trim();
    const c = code.replace(/\s+/g, ' ').trim();
    if (c) out.push({ text, code: c });
    code = '';
  };
  for (let i = 0; i < s.length;) {
    const two = s.slice(i, i + 2);
    if (two === '--') { const j = s.indexOf('\n', i); i = j < 0 ? s.length : j; code += ' '; continue; }
    if (two === '/*') {
      // Postgres block comments nest.
      let depth = 1; let j = i + 2;
      while (j < s.length && depth) { if (s.startsWith('/*', j)) { depth++; j += 2; } else if (s.startsWith('*/', j)) { depth--; j += 2; } else j++; }
      i = j; code += ' '; continue;
    }
    const dollar = s[i] === '$' ? /^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/.exec(s.slice(i, i + 64)) : null;
    if (dollar && !/[A-Za-z0-9_]/.test(s[i - 1] || '')) {
      const tag = dollar[0]; const j = s.indexOf(tag, i + tag.length);
      code += " '' "; i = j < 0 ? s.length : j + tag.length; continue;
    }
    const c = s[i];
    if (c === "'" || c === '"') {
      // E'…' strings may escape quotes with a backslash.
      const escaped = c === "'" && /[eE]/.test(s[i - 1] || '') && !/[A-Za-z0-9_]/.test(s[i - 2] || '');
      let j = i + 1;
      while (j < s.length) {
        if (escaped && s[j] === '\\') { j += 2; continue; }
        if (s[j] === c) { if (s[j + 1] === c) { j += 2; continue; } break; }
        j++;
      }
      code += c === "'" ? " '' " : s.slice(i, j + 1);
      i = j + 1; continue;
    }
    if (c === ';') {
      // CREATE FUNCTION … BEGIN ATOMIC stmt; stmt; END
      const opened = (code.match(/\bbegin\s+atomic\b/gi) || []).length;
      if (opened && !/\bend\s*$/i.test(code.trim())) { code += c; i++; continue; }
      push(i); start = i + 1; i++; continue;
    }
    code += c; i++;
  }
  push(s.length);
  return out;
}

/** Split on commas that are not inside parentheses. */
function topLevelCommas(text) {
  const parts = []; let depth = 0; let cur = '';
  for (const ch of text) {
    if (ch === '(') depth++;
    if (ch === ')') depth--;
    if (ch === ',' && depth === 0) { parts.push(cur.trim()); cur = ''; continue; }
    cur += ch;
  }
  if (cur.trim()) parts.push(cur.trim());
  return parts;
}

const re = (src, flags = 'gi') => new RegExp(src, flags);
/** A name as written, minus spaces outside double quotes ("public . orders" → public.orders). */
const lower = (name) => name.replace(/"(?:[^"]|"")*"|\s+/g, (m) => (m.startsWith('"') ? m : ''));

/**
 * What a change does, for tracking. Names are returned as written (quotes kept), so Postgres
 * resolves them exactly as it resolves the user's SQL (to_regclass).
 */
export function analyzeSql(sql) {
  const statements = splitStatements(sql);
  const result = {
    statements,
    targets: new Set(),
    truncates: [],
    dropTables: [],
    dropColumns: [],
    alterTypes: [],
    hasDdl: false,
    callsFunctions: false,
    problems: [],
  };
  statements.forEach((st, index) => {
    const c = st.code;
    const info = st.info = { targets: new Set(), truncates: [], dropColumns: [], alterTypes: [] };
    const head = c.toLowerCase();
    if (/^(begin|start\s+transaction|commit|end|rollback|abort|savepoint|release|prepare\s+transaction)\b/.test(head)) {
      result.problems.push('Remove BEGIN/COMMIT/ROLLBACK/SAVEPOINT: Kairo already runs the whole change as one transaction (so it can back it up and undo it).');
    }
    if (/^(vacuum|reindex\b.*\bconcurrently|create\s+(unique\s+)?index\s+concurrently|drop\s+index\s+concurrently|refresh\s+materialized\s+view\s+concurrently|alter\s+system|create\s+database|drop\s+database)\b/.test(head) || /\bconcurrently\b/.test(head) && /^(create|drop|reindex)\b/.test(head)) {
      result.problems.push(`"${st.text.slice(0, 60)}" cannot run inside a transaction. Run it on its own with supabase_execute and "untracked": true (it changes no rows, so nothing needs backing up).`);
    }
    if (/^drop\s+schema\b/.test(head) && /\bcascade\b/.test(head)) {
      result.problems.push('DROP SCHEMA … CASCADE would delete every table in it with no way back. Drop its tables first (they go to Kairo\'s trash and can be undone), then drop the empty schema.');
    }
    if (/^drop\s+owned\b/.test(head)) result.problems.push('DROP OWNED cannot be undone; drop the objects one by one instead.');
    if (/^(create|alter|drop|comment|grant|revoke|security\s+label)\b/.test(head) || /^do\b/.test(head) || /^(reindex|cluster)\b/.test(head)) result.hasDdl = true;
    if (/^(select|call|do|perform)\b/.test(head) && !/^select\b[^;]*\binto\b/.test(head)) result.callsFunctions = true;

    for (const m of c.matchAll(re(String.raw`\binsert\s+into\s+(${QNAME})`))) info.targets.add(lower(m[1]));
    for (const m of c.matchAll(re(String.raw`\bmerge\s+into\s+(${QNAME})`))) info.targets.add(lower(m[1]));
    for (const m of c.matchAll(re(String.raw`\bdelete\s+from\s+(?:only\s+)?(${QNAME})`))) info.targets.add(lower(m[1]));
    for (const m of c.matchAll(re(String.raw`\bupdate\s+(?:only\s+)?(${QNAME})(?:\s+(?:as\s+)?(${IDENT}))?\s+set\b`))) {
      if (!/^set$/i.test(m[1])) info.targets.add(lower(m[1]));
    }
    for (const t of info.targets) result.targets.add(t);
    // INSERT … ON CONFLICT DO UPDATE writes to the INSERT table (already a target).

    const trunc = re(String.raw`^truncate\s+(?:table\s+)?(.*?)(?:\s+(restart|continue)\s+identity)?(?:\s+(cascade|restrict))?$`, 'i').exec(c);
    if (trunc) {
      const names = topLevelCommas(trunc[1]).map((n) => lower(n.replace(/^only\s+/i, '').replace(/\s*\*$/, '')));
      info.truncates.push({ names, cascade: /cascade/i.test(trunc[3] || '') });
      result.truncates.push(...info.truncates);
    }

    const drop = re(String.raw`^drop\s+table\s+(if\s+exists\s+)?(.*?)(?:\s+(cascade|restrict))?$`, 'i').exec(c);
    if (drop) {
      result.dropTables.push({ index, ifExists: !!drop[1], cascade: /cascade/i.test(drop[3] || ''), names: topLevelCommas(drop[2]).map(lower) });
    }

    const alter = re(String.raw`^alter\s+table\s+(?:if\s+exists\s+)?(?:only\s+)?(${QNAME})\s*\*?\s+(.*)$`, 'i').exec(c);
    if (alter) {
      const table = lower(alter[1]);
      for (const action of topLevelCommas(alter[2])) {
        const dc = re(String.raw`^drop\s+(?:column\s+)?(?:if\s+exists\s+)?(${IDENT})(?:\s+(?:cascade|restrict))?$`, 'i').exec(action);
        if (dc && !/^(constraint|default|not|identity|expression)$/i.test(dc[1])) info.dropColumns.push({ table, column: dc[1] });
        const at = re(String.raw`^alter\s+(?:column\s+)?(${IDENT})\s+(?:set\s+data\s+)?type\b`, 'i').exec(action);
        if (at) info.alterTypes.push({ table, column: at[1] });
      }
    }
  });
  for (const st of statements) {
    st.info.targets = [...st.info.targets];
    result.dropColumns.push(...st.info.dropColumns);
    result.alterTypes.push(...st.info.alterTypes);
  }
  result.targets = [...result.targets];
  result.problems = [...new Set(result.problems)];
  return result;
}

/** A name as SQL text inside a string literal: identifiers keep their quotes. */
export const unquote = (ident) => (/^".*"$/.test(ident) ? ident.slice(1, -1).replace(/""/g, '"') : ident.toLowerCase());
