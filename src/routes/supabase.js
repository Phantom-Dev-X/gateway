// /api/supabase: sign in (browser or access token), list projects, describe and run Supabase tools.
// Only local programs (Kairo, Claude Desktop through the gateway, the dashboard) may call it: a
// website in the browser could otherwise reach the user's databases through the gateway.
import express from 'express';
import { startLogin, finishLogin, addToken } from '../supabase/auth.js';
import { listProjects } from '../supabase/api.js';
import { listConnections, getConnection, removeConnection } from '../supabase/store.js';
import { toolDefinitions, describeCall, runTool, checkTarget } from '../supabase/tools.js';
import { previewUndo, runUndo } from '../supabase/undo.js';
import { getSchemaMap, formatSchemaMap, formatTableNames, invalidateSchemaMap } from '../supabase/schemaMap.js';
import { signRecord, describeRecord } from '../supabase/track.js';
import { claudeSettings, saveClaudeSettings, requireClaudeProject, expandFiles, saveChange, listChanges, loadChange, markUndone } from '../supabase/claude.js';
import { getMode } from '../utils/modeState.js';

const router = express.Router();
const PORT = Number(process.env.PORT) || 4000;

/** Local callers only: no cross-site browser requests (also stops DNS-rebinding tricks). */
export function localOnly(req, res, next) {
  const origin = req.get('origin');
  const host = String(req.get('host') || '');
  const hostName = host.replace(/:\d+$/, '').replace(/^\[|\]$/g, '');
  if (!['localhost', '127.0.0.1', '::1'].includes(hostName)) return res.status(403).json({ error: 'Supabase access is only available on localhost.' });
  if (origin) {
    try {
      const o = new URL(origin);
      if (!['localhost', '127.0.0.1', '[::1]'].includes(o.hostname) || o.host !== host) return res.status(403).json({ error: 'Cross-origin access to Supabase is forbidden.' });
    } catch { return res.status(403).json({ error: 'Invalid origin.' }); }
  }
  return next();
}
router.use(localOnly);

const fail = (res, err) => res.status(err?.status && err.status >= 400 && err.status < 600 ? err.status : 500).json({ ok: false, error: String(err?.message || err), ...(err?.conflicts ? { conflicts: err.conflicts } : {}) });
/** A change's backup goes back signed ({ record, sig }), with plain summary lines for the changes list. */
const withChange = (r) => ({ ok: true, output: r.output, ...(r.record ? { change: { ...signRecord(r.record), lines: describeRecord(r.record) } } : {}) });
const redirectUri = () => `http://localhost:${PORT}/api/supabase/callback`;

router.get('/status', (req, res) => res.json({ ok: true, connections: listConnections(), redirectUri: redirectUri() }));

router.post('/login', async (req, res) => {
  try { res.json({ ok: true, ...(await startLogin(redirectUri())) }); } catch (err) { fail(res, err); }
});

const page = (title, text, ok) => `<!doctype html><meta charset="utf-8"><title>${title}</title><body style="font-family:system-ui;background:#0f1117;color:#e6e6e6;display:grid;place-items:center;height:100vh;margin:0"><div style="text-align:center;max-width:460px"><div style="font-size:42px">${ok ? '✅' : '⚠️'}</div><h2>${title}</h2><p style="color:#a0a4ad">${text}</p></div></body>`;
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

router.get('/callback', async (req, res) => {
  const { code, state, error, error_description: desc } = req.query;
  if (error) return res.status(400).send(page('Sign-in cancelled', esc(desc || error), false));
  if (!code || !state) return res.status(400).send(page('Sign-in failed', 'The link is missing its code. Start the sign-in again from Kairo.', false));
  try {
    const conn = await finishLogin(String(state), String(code));
    res.send(page('Connected to Supabase', `${esc(conn.label)}. You can close this tab and go back to VS Code (Kairo) or the gateway dashboard to pick a project.`, true));
  } catch (err) { res.status(400).send(page('Sign-in failed', esc(err.message), false)); }
});

router.post('/token', async (req, res) => {
  try {
    const conn = await addToken(req.body?.token, req.body?.label);
    res.json({ ok: true, connection: { id: conn.id, kind: conn.kind, label: conn.label } });
  } catch (err) { fail(res, Object.assign(err, { status: err.status || 400 })); }
});

router.delete('/connections/:id', (req, res) => res.json({ ok: removeConnection(req.params.id) }));

router.get('/projects', async (req, res) => {
  const id = String(req.query.connection || '');
  if (!getConnection(id)) return res.status(404).json({ ok: false, error: 'Unknown connection. Sign in again.' });
  try {
    const list = await listProjects(id);
    res.json({ ok: true, projects: (Array.isArray(list) ? list : []).map((p) => ({ ref: p.ref || p.id, name: p.name, region: p.region, status: p.status, organization: p.organization_id })) });
  } catch (err) { fail(res, err); }
});

router.get('/tools', (req, res) => res.json({ ok: true, ...toolDefinitions() }));

router.post('/describe', (req, res) => {
  try { res.json({ ok: true, ...describeCall(String(req.body?.tool || ''), req.body?.args || {}) }); } catch (err) { fail(res, err); }
});

router.post('/call', async (req, res) => {
  const { connection, project, tool, args } = req.body || {};
  try { res.json(withChange(await runTool({ connection, project, tool, args: args || {} }))); } catch (err) { fail(res, err); }
});

/** The Supabase map: real tables, columns, keys, functions, enums and buckets as compact text. */
async function mapText(connection, project, force, namesOnly = false) {
  checkTarget(connection, project);
  const data = await getSchemaMap(connection, project, { force });
  return namesOnly ? formatTableNames(data) : formatSchemaMap(data);
}
// ?names=1: only the table names (Kairo sends these with every request; the AI asks for the rest).
router.get('/map', async (req, res) => {
  try { res.json({ ok: true, text: await mapText(String(req.query.connection || ''), String(req.query.project || ''), req.query.force === '1', req.query.names === '1') }); } catch (err) { fail(res, err); }
});

// Undo a change from its signed backup: preview: true only reports the steps and any conflicts.
router.post('/undo', async (req, res) => {
  const { connection, project, record, sig, force, preview } = req.body || {};
  try {
    if (preview) return res.json({ ok: true, ...(await previewUndo({ connection, project, record, sig })) });
    const r = await runUndo({ connection, project, record, sig, force: force === true });
    invalidateSchemaMap(project);
    res.json(withChange(r));
  } catch (err) { fail(res, err); }
});

/* ---------------- Claude Desktop (its project is picked in the gateway dashboard) ---------------- */

const READ_ONLY_MODES = { plan: 'Plan', teach: 'Teach' };
/** Only Build mode changes anything, like in Kairo. */
function buildOnly() {
  const mode = getMode();
  if (READ_ONLY_MODES[mode]) throw Object.assign(new Error(`The gateway is in ${READ_ONLY_MODES[mode]} mode, so Supabase changes are off. Switch to Build mode first (type /build, or the Mode button in the gateway dashboard), then try again.`), { status: 403 });
}

router.get('/claude', (req, res) => res.json({ ok: true, settings: claudeSettings(), connections: listConnections(), mode: getMode() }));

router.put('/claude', (req, res) => {
  try { res.json({ ok: true, settings: saveClaudeSettings(req.body || {}) }); } catch (err) { fail(res, err); }
});

router.post('/claude/test', async (req, res) => {
  try {
    const s = requireClaudeProject();
    const started = Date.now();
    const out = await runTool({ connection: s.connectionId, project: s.project.ref, tool: 'supabase_query', args: { sql: "select current_setting('server_version') as postgres, (select count(*) from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and c.relkind in ('r','p')) as public_tables" } });
    const pg = /"postgres":\s*"([^"]+)"/.exec(out.output)?.[1];
    const tables = /"public_tables":\s*"?(\d+)/.exec(out.output)?.[1];
    res.json({ ok: true, text: `Connected to "${s.project.name}"${pg ? ` (Postgres ${pg.split(' ')[0]}${tables ? `, ${tables} table${tables === '1' ? '' : 's'} in public` : ''})` : ''} in ${Date.now() - started} ms.` });
  } catch (err) {
    const text = String(err?.message || err);
    fail(res, Object.assign(new Error(/paused|inactive|restoring|coming up/i.test(text) ? `${text} (Is the project paused? Restore it in the Supabase dashboard.)` : text), { status: err.status }));
  }
});

/** What a call would do, plus what Claude Desktop needs to decide whether to ask (mode, auto-allow). */
router.post('/claude/describe', (req, res) => {
  try {
    const s = requireClaudeProject();
    res.json({ ok: true, ...describeCall(String(req.body?.tool || ''), req.body?.args || {}), project: s.project, autoAllow: s.autoAllow, mode: getMode() });
  } catch (err) { fail(res, err); }
});

router.post('/claude/call', async (req, res) => {
  try {
    const s = requireClaudeProject();
    const tool = String(req.body?.tool || '');
    const args = expandFiles(tool, req.body?.args || {}, s.folder);
    if (describeCall(tool, args).change) buildOnly();
    const r = await runTool({ connection: s.connectionId, project: s.project.ref, tool, args });
    let saved = null;
    if (r.record) {
      const change = { ...signRecord(r.record), lines: describeRecord(r.record) };
      try { saved = saveChange(change, s.folder); }
      catch (e) { return res.json({ ok: true, output: `${r.output}\n(The gateway could not save the backup file, so this change can't be undone: ${e.message})` }); }
    }
    const output = String(r.output || '').replace(/\nKairo saved a backup: the user can undo this from the Supabase changes list\./, '\nThe gateway saved a backup first, so this can be undone.');
    const extra = saved ? `\nChange id: ${saved.id} (undo with supabase_undo, or in the gateway dashboard).${saved.migrationFile ? `\nMigration file: ${saved.migrationFile} (in ${s.folder})` : ''}` : '';
    res.json({ ok: true, output: `${output}${extra}`, ...(saved ? { change: saved } : {}) });
  } catch (err) { fail(res, err); }
});

router.get('/claude/map', async (req, res) => {
  try { const s = requireClaudeProject(); res.json({ ok: true, text: await mapText(s.connectionId, s.project.ref, req.query.force === '1', req.query.names === '1') }); } catch (err) { fail(res, err); }
});

router.get('/claude/changes', (req, res) => {
  try { const s = requireClaudeProject(); res.json({ ok: true, project: s.project, changes: listChanges(s.project.ref) }); } catch (err) { fail(res, err); }
});

// preview: true only reports the steps and anything changed since; force: overwrite later changes.
router.post('/claude/undo', async (req, res) => {
  try {
    const s = requireClaudeProject();
    const saved = loadChange(String(req.body?.id || ''));
    if (!saved) throw Object.assign(new Error('No saved backup with that change id (see supabase_changes).'), { status: 404 });
    if (saved.project !== s.project.ref) throw Object.assign(new Error(`That change belongs to another project (${saved.project}); pick it in the dashboard first.`), { status: 409 });
    if (saved.undoneBy) throw Object.assign(new Error(`That change was already undone (by ${saved.undoneBy}). Undo ${saved.undoneBy} to bring it back.`), { status: 409 });
    const base = { connection: s.connectionId, project: s.project.ref, record: saved.record, sig: saved.sig };
    if (req.body?.preview) {
      const p = await previewUndo(base);
      return res.json({ ok: true, title: saved.title, steps: (p.steps || []).map((x) => x.label), conflicts: p.conflicts || [], notes: p.notes || [], lines: p.lines || [] });
    }
    buildOnly();
    const r = await runUndo({ ...base, force: req.body?.force === true });
    invalidateSchemaMap(s.project.ref);
    let entry = null;
    if (r.record) {
      entry = saveChange({ ...signRecord(r.record), lines: describeRecord(r.record) }, s.folder);
      markUndone(saved.record.id, r.record.id);
    }
    res.json({ ok: true, output: `${r.output}${entry ? `\nUndo id: ${entry.id} (this undo can be undone too).` : ''}`, ...(entry ? { change: entry } : {}) });
  } catch (err) { fail(res, err); }
});

export default router;
