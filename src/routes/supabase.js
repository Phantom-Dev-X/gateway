// /api/supabase: sign in (browser or access token), list projects, describe and run Supabase tools.
// Only local programs (Kairo, Claude Desktop through the gateway, the dashboard) may call it: a
// website in the browser could otherwise reach the user's databases through the gateway.
import express from 'express';
import { startLogin, finishLogin, addToken } from '../supabase/auth.js';
import { listProjects } from '../supabase/api.js';
import { listConnections, getConnection, removeConnection } from '../supabase/store.js';
import { toolDefinitions, describeCall, runTool } from '../supabase/tools.js';
import { previewUndo, runUndo } from '../supabase/undo.js';
import { signRecord, describeRecord } from '../supabase/track.js';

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
    res.send(page('Connected to Supabase', `${esc(conn.label)}. You can close this tab and go back to VS Code to pick a project.`, true));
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

// Undo a change from its signed backup: preview: true only reports the steps and any conflicts.
router.post('/undo', async (req, res) => {
  const { connection, project, record, sig, force, preview } = req.body || {};
  try {
    if (preview) return res.json({ ok: true, ...(await previewUndo({ connection, project, record, sig })) });
    res.json(withChange(await runUndo({ connection, project, record, sig, force: force === true })));
  } catch (err) { fail(res, err); }
});

export default router;
