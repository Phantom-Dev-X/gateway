import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

/**
 * Failed-request capture: what the client sent, what the gateway sent to each provider, and each
 * provider's error, in one file per failed request (data/captures/, newest 30 kept). Also kept when a
 * request succeeded on a later model after an unusual provider error (see errorLog.js). Long strings
 * (file contents, base64 images) are shortened. API keys live in headers and are never recorded.
 * CAPTURE_REQUESTS=off disables it.
 */
const DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../data/captures');
const KEEP = 30;
const MAX_STR = 2000;
const pending = new Map();
const keep = new Set();

export const captureEnabled = () => String(process.env.CAPTURE_REQUESTS || '').toLowerCase() !== 'off';

export function newCaptureId() {
  if (!captureEnabled()) return '';
  const id = `${new Date().toISOString().replace(/[:.]/g, '-')}-${crypto.randomBytes(3).toString('hex')}`;
  pending.set(id, []);
  if (pending.size > 200) { const oldest = pending.keys().next().value; pending.delete(oldest); keep.delete(oldest); }
  return id;
}

/** Shorten long strings so a capture stays readable and small. */
export function shorten(value, depth = 0) {
  if (typeof value === 'string') return value.length > MAX_STR ? `${value.slice(0, 1500)}…[+${value.length - 1500} chars]` : value;
  if (Array.isArray(value)) return value.map((v) => shorten(v, depth + 1));
  if (value && typeof value === 'object' && depth < 12) {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = shorten(v, depth + 1);
    return out;
  }
  return value;
}

/** One line per message: role, string or array (with part types), tool calls. */
export function shapeOf(body) {
  const msgs = Array.isArray(body?.messages) ? body.messages : [];
  return {
    fields: Object.keys(body || {}).sort(),
    tools: Array.isArray(body?.tools) ? body.tools.length : 0,
    messages: msgs.map((m, i) => {
      const c = m?.content;
      const content = typeof c === 'string' ? `string(${c.length})`
        : Array.isArray(c) ? `ARRAY[${c.map((p) => (typeof p === 'string' ? 'string' : p?.type || typeof p)).join(',')}]`
        : c === null ? 'null' : c === undefined ? 'missing' : typeof c;
      const extra = [m?.tool_calls?.length ? `tool_calls:${m.tool_calls.length}` : '', m?.tool_call_id ? 'tool_call_id' : ''].filter(Boolean).join(' ');
      return `${i} ${m?.role || '?'}: ${content}${extra ? ` ${extra}` : ''}`;
    }),
  };
}

/** Called by the provider adapter when a provider rejects a request. */
export function recordUpstreamFailure(captureId, { providerId, modelId, status, error, body }) {
  if (!captureId || !pending.has(captureId)) return;
  pending.get(captureId).push({ provider: providerId, model: modelId, status, error: String(error || '').slice(0, 4000), sentShape: shapeOf(body), sent: shorten(body) });
}

export function discardCapture(captureId) { if (captureId) { pending.delete(captureId); keep.delete(captureId); } }

/** Ask for this request's capture to be written even if a later model succeeds (an unusual error happened). */
export function keepCapture(captureId) {
  if (!captureId || !pending.has(captureId)) return '';
  keep.add(captureId);
  return `${captureId}.json`;
}

/** At the end of a successful request: write the capture if an unusual error was seen on the way, else drop it. */
export function settleCapture(captureId, info) {
  if (!captureId) return '';
  if (!keep.has(captureId)) { pending.delete(captureId); return ''; }
  return saveCapture(captureId, info);
}

/** Write the capture for a failed request; returns the file name. */
export function saveCapture(captureId, { endpoint, requestedModel, status, summary, incoming }) {
  if (!captureId || !captureEnabled()) return '';
  const upstream = pending.get(captureId) || [];
  pending.delete(captureId);
  keep.delete(captureId);
  try {
    fs.mkdirSync(DIR, { recursive: true });
    const file = `${captureId}.json`;
    const data = { id: captureId, timestamp: new Date().toISOString(), endpoint, requestedModel, status, summary: String(summary || '').slice(0, 1000), incomingShape: shapeOf(incoming), upstream, incoming: shorten(incoming) };
    fs.writeFileSync(path.join(DIR, file), JSON.stringify(data, null, 2), 'utf8');
    const files = fs.readdirSync(DIR).filter((f) => f.endsWith('.json')).sort();
    for (const old of files.slice(0, Math.max(0, files.length - KEEP))) fs.rmSync(path.join(DIR, old), { force: true });
    return file;
  } catch (err) {
    console.error('[CAPTURE_WRITE_ERR]', err.message);
    return '';
  }
}

export function listCaptures() {
  try {
    return fs.readdirSync(DIR).filter((f) => f.endsWith('.json')).sort().reverse().map((file) => {
      try { const d = JSON.parse(fs.readFileSync(path.join(DIR, file), 'utf8')); return { file, timestamp: d.timestamp, requestedModel: d.requestedModel, status: d.status, summary: d.summary.slice(0, 200) }; }
      catch { return { file }; }
    });
  } catch { return []; }
}

export function readCapture(file) {
  if (!/^[\w.-]+\.json$/.test(file)) return null;
  try { return JSON.parse(fs.readFileSync(path.join(DIR, file), 'utf8')); } catch { return null; }
}
