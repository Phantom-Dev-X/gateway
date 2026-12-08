// Calls to Supabase: the Management API (api.supabase.com, signed in as the user) and the
// project's own Storage API (with the project's secret key, fetched through the Management API).
import { accessToken, API_BASE } from './auth.js';

export class SupabaseError extends Error {
  constructor(message, status) { super(message); this.status = status; }
}

function errorText(status, body) {
  const msg = typeof body === 'string' ? body : (body?.message || body?.error || body?.msg || (body ? JSON.stringify(body) : ''));
  if (status === 401) return 'Supabase rejected the sign-in (expired or revoked). Sign in again (Kairo Settings → Supabase, or the gateway dashboard for Claude Desktop).';
  if (status === 403) return `Supabase refused this (HTTP 403): ${String(msg).slice(0, 400) || 'the sign-in or token lacks this permission'}.`;
  if (status === 404) return `Not found (HTTP 404)${msg ? `: ${String(msg).slice(0, 300)}` : ''}. Check the project, name or path.`;
  return `Supabase error (HTTP ${status})${msg ? `: ${String(msg).slice(0, 1500)}` : ''}`;
}

async function readBody(res) {
  const text = await res.text();
  if (!text) return null;
  try { return JSON.parse(text); } catch { return text; }
}

/** Management API call. Path starts with /v1/. Retries once with a refreshed token on 401. */
export async function mgmt(connectionId, method, apiPath, body, { fetchImpl = fetch, query, form, timeoutMs = 60000 } = {}) {
  const url = new URL(apiPath, API_BASE);
  for (const [k, v] of Object.entries(query || {})) if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
  for (let attempt = 0; attempt < 2; attempt++) {
    const token = await accessToken(connectionId, { fetchImpl, force: attempt > 0 });
    const headers = { Authorization: `Bearer ${token}`, Accept: 'application/json' };
    let payload;
    if (form) payload = form;
    else if (body !== undefined) { headers['Content-Type'] = 'application/json'; payload = JSON.stringify(body); }
    const res = await fetchImpl(url.toString(), { method, headers, body: payload, signal: AbortSignal.timeout(timeoutMs) });
    if (res.status === 401 && attempt === 0) continue;
    const data = await readBody(res);
    if (!res.ok) throw new SupabaseError(errorText(res.status, data), res.status);
    return data;
  }
  throw new SupabaseError(errorText(401, null), 401);
}

export const listProjects = (conn, o) => mgmt(conn, 'GET', '/v1/projects', undefined, o);

/** Run SQL. readOnly runs it as Supabase's read-only database user (it cannot change anything). */
export function runSql(conn, ref, sql, { readOnly = false, ...o } = {}) {
  return mgmt(conn, 'POST', `/v1/projects/${encodeURIComponent(ref)}/database/query`, { query: sql, ...(readOnly ? { read_only: true } : {}) }, o);
}

/* ---------------- Storage (the project's own API) ---------------- */

const keyCache = new Map();
const KEY_TTL_MS = 10 * 60 * 1000;

/** The project's server key (secret key, or the legacy service_role key). Kept in memory only. */
export async function serviceKey(conn, ref, o = {}) {
  const cached = keyCache.get(`${conn}:${ref}`);
  if (cached && Date.now() - cached.at < KEY_TTL_MS) return cached.key;
  const keys = await mgmt(conn, 'GET', `/v1/projects/${encodeURIComponent(ref)}/api-keys`, undefined, { ...o, query: { reveal: 'true' } });
  const list = Array.isArray(keys) ? keys : [];
  const pick = list.find((k) => k.name === 'service_role' && k.api_key) || list.find((k) => k.type === 'secret' && k.api_key);
  if (!pick) throw new SupabaseError('Could not get the project\'s server key for Storage (the sign-in needs permission to read API keys).', 403);
  keyCache.set(`${conn}:${ref}`, { key: pick.api_key, at: Date.now() });
  return pick.api_key;
}

export function projectUrl(ref) { return `https://${ref}.supabase.co`; }

export async function storage(conn, ref, method, storagePath, { json, raw, contentType, headers = {}, fetchImpl = fetch, binary = false, timeoutMs = 120000 } = {}) {
  const key = await serviceKey(conn, ref, { fetchImpl });
  const h = { apikey: key, Authorization: `Bearer ${key}`, ...headers };
  let body;
  if (json !== undefined) { h['Content-Type'] = 'application/json'; body = JSON.stringify(json); }
  else if (raw !== undefined) { h['Content-Type'] = contentType || 'application/octet-stream'; body = raw; }
  const res = await fetchImpl(`${projectUrl(ref)}/storage/v1${storagePath}`, { method, headers: h, body, signal: AbortSignal.timeout(timeoutMs) });
  if (binary && res.ok) return { buffer: Buffer.from(await res.arrayBuffer()), contentType: res.headers.get('content-type') || '' };
  const data = await readBody(res);
  if (!res.ok) throw new SupabaseError(errorText(res.status, data), res.status);
  return data;
}

/** For tests. */
export function _clearKeyCache() { keyCache.clear(); }
