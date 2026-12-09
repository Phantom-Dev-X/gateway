// Supabase tools for Claude Desktop. The gateway holds the sign-in, runs the calls and keeps the
// backups; these tools only talk to it (http://localhost:4000/api/supabase/claude/…). Five small
// tools instead of dozens: the tool groups and their parameters are loaded on demand with
// supabase_tools, reads go through supabase_read, changes through supabase_change (which asks first).

const ro = { readOnlyHint: true, destructiveHint: false, openWorldHint: true };
const rw = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true };

export const SUPABASE_TOOLS = [
  {
    name: 'supabase_tools',
    description: 'Supabase (the project picked for Claude Desktop in the gateway dashboard): list the tool groups (database, schema, storage, edge_functions, settings, debugging) or, with "group", the tools of that group with their exact parameters. Call this first: without a group it also lists the database tables; supabase_map (group database) gives every table\'s real columns, keys and relations, so use those exact names and never guess column names. Then run a tool with supabase_read (reads) or supabase_change (anything that changes the project).',
    inputSchema: { type: 'object', properties: { group: { type: 'string', description: 'Group name to load, e.g. "database". Omit to list the groups.' } } },
    annotations: { title: 'Supabase: tools', ...ro },
  },
  {
    name: 'supabase_read',
    description: 'Run a Supabase tool that only reads (e.g. supabase_overview, supabase_describe, supabase_query, logs, advisors, storage list). Pass the tool name and its arguments as listed by supabase_tools. Calls that would change the project are refused here: use supabase_change.',
    inputSchema: { type: 'object', properties: { tool: { type: 'string', description: 'Tool name from supabase_tools, e.g. "supabase_query".' }, args: { type: 'object', description: 'That tool\'s arguments.', additionalProperties: true } }, required: ['tool'] },
    annotations: { title: 'Supabase: read', ...ro },
  },
  {
    name: 'supabase_change',
    description: 'Run a Supabase tool that changes the project (insert/update/delete data, migrations, functions, triggers, RLS policies, storage uploads, Edge Functions, settings). The user sees what it does and approves it first (unless they allowed changes in the dashboard). The gateway backs up rows and old definitions first, so the change can be undone (supabase_undo). Only works in Build mode. Read the current state first (supabase_read). File paths (storage upload "file", Edge Function "files") are relative to the project folder set in the dashboard.',
    inputSchema: { type: 'object', properties: { tool: { type: 'string', description: 'Tool name from supabase_tools, e.g. "supabase_execute".' }, args: { type: 'object', description: 'That tool\'s arguments (include "summary" where the tool asks for one: one plain sentence for the user).', additionalProperties: true } }, required: ['tool'] },
    annotations: { title: 'Supabase: change (asks first)', ...rw },
  },
  {
    name: 'supabase_changes',
    description: 'List the recent changes made to the Supabase project through Claude Desktop, newest first: change id, time, what changed, and whether it can be or was undone.',
    inputSchema: { type: 'object', properties: {} },
    annotations: { title: 'Supabase: changes', ...ro },
  },
  {
    name: 'supabase_undo',
    description: 'Undo one change by its change id (from supabase_changes or the change result). Shows the user the undo steps and anything changed since, and asks first. If later changes would be overwritten it stops unless the user agrees (force: true). An undo can itself be undone. Only works in Build mode.',
    inputSchema: { type: 'object', properties: { change_id: { type: 'string', description: 'e.g. "chg_lz3k9_ab12cd".' }, force: { type: 'boolean', description: 'Only after the user agreed to overwrite later changes.' } }, required: ['change_id'] },
    annotations: { title: 'Supabase: undo (asks first)', ...rw },
  },
];

export const SUPABASE_TOOL_NAMES = new Set(SUPABASE_TOOLS.map((t) => t.name));

const text = (t, isError = false) => ({ ...(isError ? { isError: true } : {}), content: [{ type: 'text', text: t }] });
const clip = (s, n) => (String(s).length > n ? `${String(s).slice(0, n)}\n… (${String(s).length - n} more characters)` : String(s));

// Claude can declare the ask feature yet fail to show it (the call then hangs or times out). After one
// such failure this session, Claude Desktop's own Allow/Deny card for the tool is the approval instead.
const ask = { broken: false };
export function resetAskState() { ask.broken = false; }
const ASK_TIMEOUT_MS = 150000;

/**
 * Ask the user in Claude Desktop (MCP elicitation). Returns 'yes' | 'no' | 'unsupported' | 'failed'.
 * Only 'yes' and 'unsupported' (the app has no ask feature: its own tool approval card applies) let a
 * change run; a timeout or error never does.
 */
async function askUser(server, message, label) {
  const caps = server?.getClientCapabilities?.();
  if (!caps?.elicitation || ask.broken) return 'unsupported';
  try {
    const r = await server.elicitInput({
      message: clip(message, 3500),
      requestedSchema: { type: 'object', properties: { confirm: { type: 'boolean', title: label, description: 'Tick to allow. Nothing runs if you decline.', default: true } }, required: ['confirm'] },
    }, { timeout: ASK_TIMEOUT_MS });
    return r?.action === 'accept' && r.content?.confirm === true ? 'yes' : 'no';
  } catch {
    ask.broken = true;
    return 'failed';
  }
}
const NO_ANSWER = 'The confirmation box got no answer (or Claude Desktop could not show it), so nothing was run. Tell the user. If they still want it, they can ask again: from now on Claude Desktop\'s own Allow/Deny card for this tool is the confirmation (choose "Allow once", not "Always allow").';

/** Handle one of the five tools. deps: { server, gatewayUrl, fetchImpl }. */
export async function handleSupabaseTool(name, args = {}, { server, gatewayUrl = 'http://localhost:4000', fetchImpl = fetch } = {}) {
  const base = `${gatewayUrl.replace(/\/+$/, '')}/api/supabase`;
  const gw = async (method, path, body) => {
    let res;
    try {
      res = await fetchImpl(`${base}${path}`, { method, headers: { Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    } catch (err) { throw new Error(`Could not reach the gateway at ${gatewayUrl} (${err.message}). Is it running (npm start)?`); }
    const data = await res.json().catch(() => null);
    if (res.status === 404 && !data?.error) throw new Error('This gateway has no Supabase support for Claude Desktop yet: update it (npm run git) and restart it (npm start).');
    if (!res.ok || data?.ok === false) throw Object.assign(new Error(String(data?.error || `Gateway error ${res.status}`)), { conflicts: data?.conflicts });
    return data;
  };

  try {
    if (name === 'supabase_tools') {
      const [defs, status] = await Promise.all([gw('GET', '/tools'), gw('GET', '/claude')]);
      const s = status.settings;
      const head = s?.project ? `Project: ${s.project.name} (${s.project.ref}). Gateway mode: ${status.mode.toUpperCase()}${status.mode === 'build' ? '' : ' (read-only: changes need Build mode)'}. Changes ${s.autoAllow ? 'run without asking (allowed in the dashboard; risky ones still ask)' : 'ask the user first'}.`
        : 'Supabase is not set up for Claude Desktop yet: the user must open the gateway dashboard (http://localhost:4000) → Connect Clients → Supabase for Claude Desktop, sign in and pick a project.';
      const group = String(args.group || '').trim();
      if (!group) {
        let map = '';
        if (s?.project) {
          // Only the table names here (cheap); the columns come from supabase_map when they are needed.
          try { const m = await gw('GET', '/claude/map?names=1'); if (m?.text) map = `\n\nDatabase: ${m.text}\nBefore writing SQL or app code that touches the database, run supabase_read {"tool": "supabase_map"} for every table's real columns, keys and relations (or supabase_describe for one table), and use exactly those names: never guess a column name.`; }
          catch (e) { map = `\n\n(The database map could not be loaded: ${String(e?.message || e).slice(0, 200)}. Read the tables with supabase_read supabase_map / supabase_describe before writing SQL.)`; }
        }
        return text(`${head}${map}\n\nTool groups (load one with supabase_tools {"group": "<name>"}):\n${defs.groups.map((g) => `- ${g.name}: ${g.about} Tools: ${g.tools.join(', ')}`).join('\n')}`);
      }
      const g = defs.groups.find((x) => x.name === group);
      if (!g) return text(`Unknown group "${group}". Groups: ${defs.groups.map((x) => x.name).join(', ')}.`, true);
      const tools = defs.tools.filter((t) => t.group === group);
      return text(`${head}\n\nGroup ${group}: ${g.about}\nRun reads with supabase_read {"tool", "args"} and changes with supabase_change {"tool", "args"}.\n\n${tools.map((t) => `## ${t.name} (${t.writes === 'never' ? 'read' : t.writes === 'always' ? 'change' : 'read or change, depending on the arguments'})\n${t.description}\nargs schema: ${JSON.stringify(t.parameters)}`).join('\n\n')}`);
    }

    if (name === 'supabase_read' || name === 'supabase_change') {
      const tool = String(args.tool || '').trim();
      const toolArgs = args.args && typeof args.args === 'object' && !Array.isArray(args.args) ? args.args : {};
      if (!tool) return text('Missing "tool" (see supabase_tools).', true);
      const d = await gw('POST', '/claude/describe', { tool, args: toolArgs });
      if (d.change && name === 'supabase_read') return text(`${tool} with these arguments changes the project, so it is not run here. Use supabase_change with the same tool and args (the user approves it).`, true);
      if (d.change) {
        if (d.mode !== 'build') return text(`The gateway is in ${String(d.mode).toUpperCase()} mode, so Supabase changes are off. Tell the user; they can switch to Build mode (/build) and ask again.`, true);
        const mustAsk = !d.autoAllow || (d.risks || []).length > 0;
        if (mustAsk) {
          const msg = `Claude wants to change your Supabase project "${d.project.name}":\n\n${d.title || tool}\n\n${clip(d.detail || '', 2400)}${(d.risks || []).length ? `\n\n⚠ ${d.risks.join('\n⚠ ')}` : ''}\n\n${d.undoable ? 'The gateway backs this up first, so it can be undone.' : 'This kind of change cannot be undone by the gateway.'}`;
          const answer = await askUser(server, msg, 'Allow this change');
          if (answer === 'no') return text('The user declined this change; nothing was run. Ask what they want instead.', true);
          if (answer === 'failed') return text(NO_ANSWER, true);
          // 'unsupported': Claude Desktop's own permission card for this tool is the approval.
        }
      }
      const r = await gw('POST', '/claude/call', { tool, args: toolArgs });
      return text(r.output || 'Done.');
    }

    if (name === 'supabase_changes') {
      const r = await gw('GET', '/claude/changes');
      if (!r.changes.length) return text(`No changes made through Claude Desktop yet in "${r.project.name}".`);
      return text(`Changes in "${r.project.name}" (newest first):\n${r.changes.map((c) => `- ${c.id} · ${c.at} · ${c.title}${c.undoneBy ? ` · UNDONE by ${c.undoneBy}` : ''}${c.undoOf ? ` · (undo of ${c.undoOf})` : ''}${!c.undoable ? ' · cannot be undone' : ''}${c.lines.length ? `\n    ${c.lines.slice(0, 6).join('\n    ')}` : ''}`).join('\n')}`);
    }

    if (name === 'supabase_undo') {
      const id = String(args.change_id || '').trim();
      if (!id) return text('Missing "change_id" (see supabase_changes).', true);
      const status = await gw('GET', '/claude');
      if (status.mode !== 'build') return text(`The gateway is in ${String(status.mode).toUpperCase()} mode, so undo (a change) is off. Tell the user; they can switch to Build mode (/build).`, true);
      const p = await gw('POST', '/claude/undo', { id, preview: true });
      const conflicts = p.conflicts || [];
      const force = args.force === true;
      const summary = `Undo "${p.title}" in Supabase project "${status.settings?.project?.name}"?\n\nSteps:\n${p.steps.slice(0, 20).map((s, i) => `${i + 1}. ${s}`).join('\n')}${p.steps.length > 20 ? `\n… ${p.steps.length - 20} more` : ''}${conflicts.length ? `\n\n⚠ Changed since: ${conflicts.join('; ')}. Undoing overwrites those later changes.` : ''}${p.notes.length ? `\n\nNotes: ${p.notes.join(' ')}` : ''}`;
      if (conflicts.length && !force) {
        const answer = await askUser(server, summary, 'Undo anyway');
        if (answer === 'no') return text('The user chose not to undo; nothing changed.', true);
        if (answer === 'failed') return text(NO_ANSWER, true);
        if (answer === 'unsupported') return text(`${summary}\n\nNot undone yet: later changes would be overwritten. Show this to the user; only if they agree, call supabase_undo again with "force": true.`, true);
        const r = await gw('POST', '/claude/undo', { id, force: true });
        return text(r.output);
      }
      if (!status.settings?.autoAllow || conflicts.length) {
        const answer = await askUser(server, summary, 'Undo this change');
        if (answer === 'no') return text('The user chose not to undo; nothing changed.', true);
        if (answer === 'failed') return text(NO_ANSWER, true);
      }
      const r = await gw('POST', '/claude/undo', { id, force });
      return text(r.output);
    }
  } catch (err) {
    const extra = err?.conflicts?.length ? `\nChanged since: ${err.conflicts.join('; ')}` : '';
    return text(`${err?.message || err}${extra}`, true);
  }
  return text(`Unknown Supabase tool ${name}.`, true);
}
