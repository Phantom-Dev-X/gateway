// Signing in to Supabase: the browser flow (OAuth 2.1 with PKCE and dynamic client registration,
// the same one Supabase's MCP uses) or a personal access token pasted by the user.
import crypto from 'node:crypto';
import { getConnection, newId, readStore, saveConnection, writeStore } from './store.js';

export const AUTH_SERVER = 'https://api.supabase.com';
export const API_BASE = 'https://api.supabase.com';
/** Everything the user can do in a project: Kairo asks before each change anyway. */
export const SCOPES = ['organizations:read', 'projects:read', 'projects:write', 'database:read', 'database:write', 'analytics:read', 'secrets:read', 'edge_functions:read', 'edge_functions:write', 'environment:read', 'environment:write', 'storage:read', 'storage:write'];
const PENDING_TTL_MS = 10 * 60 * 1000;
const pending = new Map();

let metadataCache = null;
async function metadata(fetchImpl) {
  if (metadataCache) return metadataCache;
  const fallback = {
    authorization_endpoint: `${AUTH_SERVER}/v1/oauth/authorize`,
    token_endpoint: `${AUTH_SERVER}/v1/oauth/token`,
    registration_endpoint: `${AUTH_SERVER}/platform/oauth/apps/register`
  };
  try {
    const res = await fetchImpl(`${AUTH_SERVER}/.well-known/oauth-authorization-server`, { signal: AbortSignal.timeout(10000) });
    if (res.ok) {
      const m = await res.json();
      if (m?.authorization_endpoint && m?.token_endpoint) { metadataCache = { ...fallback, ...m }; return metadataCache; }
    }
  } catch { /* use the documented endpoints */ }
  return fallback;
}

const b64url = (buf) => Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

async function registeredClient(redirectUri, fetchImpl) {
  const data = readStore();
  if (data.clients[redirectUri]?.clientId) return data.clients[redirectUri];
  const m = await metadata(fetchImpl);
  const res = await fetchImpl(m.registration_endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({
      client_name: 'Kairo (local AI gateway)',
      redirect_uris: [redirectUri],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'client_secret_post',
      scope: SCOPES.join(' ')
    }),
    signal: AbortSignal.timeout(15000)
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body.client_id) throw new Error(`Supabase did not register the sign-in app (HTTP ${res.status}${body.message || body.error_description ? `: ${body.message || body.error_description}` : ''}).`);
  const client = { clientId: body.client_id, clientSecret: body.client_secret || '' };
  const fresh = readStore();
  fresh.clients[redirectUri] = client;
  writeStore(fresh);
  return client;
}

/** Start a browser sign-in: returns the Supabase page to open. */
export async function startLogin(redirectUri, { fetchImpl = fetch } = {}) {
  const now = Date.now();
  for (const [k, v] of pending) if (now - v.createdAt > PENDING_TTL_MS) pending.delete(k);
  const m = await metadata(fetchImpl);
  const client = await registeredClient(redirectUri, fetchImpl);
  const verifier = b64url(crypto.randomBytes(32));
  const challenge = b64url(crypto.createHash('sha256').update(verifier).digest());
  const state = b64url(crypto.randomBytes(16));
  pending.set(state, { verifier, redirectUri, client, createdAt: now });
  const url = new URL(m.authorization_endpoint);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', client.clientId);
  url.searchParams.set('redirect_uri', redirectUri);
  url.searchParams.set('code_challenge', challenge);
  url.searchParams.set('code_challenge_method', 'S256');
  url.searchParams.set('state', state);
  url.searchParams.set('scope', SCOPES.join(' '));
  return { url: url.toString(), state };
}

export function loginPending(state) { return pending.has(state); }

async function tokenRequest(params, fetchImpl) {
  const m = await metadata(fetchImpl);
  const res = await fetchImpl(m.token_endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: new URLSearchParams(params).toString(),
    signal: AbortSignal.timeout(15000)
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body.access_token) throw new Error(`Supabase sign-in failed (HTTP ${res.status}${body.error_description || body.message ? `: ${body.error_description || body.message}` : ''}).`);
  return body;
}

/** The browser came back with a code: exchange it and save the connection. */
export async function finishLogin(state, code, { fetchImpl = fetch } = {}) {
  const p = pending.get(state);
  if (!p) throw new Error('This sign-in link expired or was already used. Start the sign-in again.');
  pending.delete(state);
  const t = await tokenRequest({ grant_type: 'authorization_code', code, redirect_uri: p.redirectUri, code_verifier: p.verifier, client_id: p.client.clientId, ...(p.client.clientSecret ? { client_secret: p.client.clientSecret } : {}) }, fetchImpl);
  const conn = {
    id: newId('sb'),
    kind: 'oauth',
    label: 'Supabase account',
    createdAt: new Date().toISOString(),
    clientId: p.client.clientId,
    clientSecret: p.client.clientSecret,
    accessToken: t.access_token,
    refreshToken: t.refresh_token || '',
    expiresAt: t.expires_in ? Date.now() + Number(t.expires_in) * 1000 : null
  };
  try {
    const orgs = await fetchImpl(`${API_BASE}/v1/organizations`, { headers: { Authorization: `Bearer ${conn.accessToken}` }, signal: AbortSignal.timeout(10000) });
    if (orgs.ok) {
      const list = await orgs.json();
      if (Array.isArray(list) && list.length) conn.label = `Supabase: ${list.map((o) => o.name).filter(Boolean).slice(0, 3).join(', ')}`;
    }
  } catch { /* the label is cosmetic */ }
  return saveConnection(conn);
}

/** Save a pasted personal access token after checking that it works. */
export async function addToken(token, label, { fetchImpl = fetch } = {}) {
  const value = String(token || '').trim();
  if (!/^sbp_[A-Za-z0-9_]{20,}$/.test(value)) throw new Error('That does not look like a Supabase access token (it starts with "sbp_"). Create one in Supabase: Account → Access Tokens.');
  const res = await fetchImpl(`${API_BASE}/v1/projects`, { headers: { Authorization: `Bearer ${value}` }, signal: AbortSignal.timeout(15000) });
  if (res.status === 401) throw new Error('Supabase rejected this token (it may be expired or revoked).');
  if (!res.ok) throw new Error(`Supabase could not check the token (HTTP ${res.status}).`);
  return saveConnection({ id: newId('sb'), kind: 'token', label: String(label || '').trim().slice(0, 60) || 'Access token', createdAt: new Date().toISOString(), token: value });
}

/** A valid bearer token for a connection, refreshing a browser sign-in when it expired. */
export async function accessToken(connectionId, { fetchImpl = fetch, force = false } = {}) {
  const conn = getConnection(connectionId);
  if (!conn) throw Object.assign(new Error('This Supabase connection no longer exists. Sign in again (Kairo Settings → Supabase, or the gateway dashboard for Claude Desktop).'), { status: 404 });
  if (conn.kind === 'token') return conn.token;
  const fresh = conn.accessToken && (!conn.expiresAt || conn.expiresAt - Date.now() > 60_000);
  if (fresh && !force) return conn.accessToken;
  if (!conn.refreshToken) throw Object.assign(new Error('The Supabase sign-in expired. Sign in again (Kairo Settings → Supabase, or the gateway dashboard for Claude Desktop).'), { status: 401 });
  const t = await tokenRequest({ grant_type: 'refresh_token', refresh_token: conn.refreshToken, client_id: conn.clientId, ...(conn.clientSecret ? { client_secret: conn.clientSecret } : {}) }, fetchImpl);
  conn.accessToken = t.access_token;
  if (t.refresh_token) conn.refreshToken = t.refresh_token;
  conn.expiresAt = t.expires_in ? Date.now() + Number(t.expires_in) * 1000 : null;
  saveConnection(conn);
  return conn.accessToken;
}

/** For tests. */
export function _resetAuthState() { pending.clear(); metadataCache = null; }
