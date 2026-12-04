import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Provider error log for bug hunting: data/error-log.json (newest 100 kept).
 * Every provider rejection the gateway saw is recorded, even when the next model then answered,
 * EXCEPT the everyday ones: rate limits / quota (429), overload and outages (502, 503, 504, 529,
 * Cloudflare 52x), timeouts and network drops (no HTTP status), and context-window overflows.
 * Each entry links the request capture (data/captures/) when one was taken. API keys are never written.
 * ERROR_LOG=off disables it.
 */
const FILE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../data/error-log.json');
const KEEP = 100;
const COMMON_STATUSES = new Set([408, 425, 429, 502, 503, 504, 520, 521, 522, 523, 524, 529]);
const COMMON_KINDS = new Set(['rate_limit', 'context', 'transient_network']);

export const errorLogEnabled = () => String(process.env.ERROR_LOG || '').toLowerCase() !== 'off';

/** True for failures that are routine and not worth logging (see header). */
export function isCommonFailure(status, kind) {
  if (kind === 'stream_error' || kind === 'tool_call_rejected') return false;
  if (COMMON_KINDS.has(kind)) return true;
  if (!status) return true;
  return COMMON_STATUSES.has(Number(status));
}

function readAll() {
  try {
    const parsed = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    return Array.isArray(parsed) ? parsed : [];
  } catch { return []; }
}

/** Record one provider error unless it is a common one. Returns true when written. */
export function recordProviderError({ group, provider, providerId, model, modelId, keyLabel, status, kind, error, capture, stagePlan, movedOn }) {
  if (!errorLogEnabled() || isCommonFailure(status, kind)) return false;
  try {
    const entries = readAll();
    entries.push({
      timestamp: new Date().toISOString(),
      group,
      provider: provider || providerId,
      model: modelId || model,
      keyLabel: keyLabel || undefined,
      status: status || undefined,
      kind,
      movedOn: movedOn === undefined ? undefined : Boolean(movedOn),
      stagePlan: stagePlan ? true : undefined,
      capture: capture || undefined,
      error: String(error || '').slice(0, 4000)
    });
    fs.mkdirSync(path.dirname(FILE), { recursive: true });
    fs.writeFileSync(FILE, JSON.stringify(entries.slice(-KEEP), null, 2), 'utf8');
    return true;
  } catch (err) {
    console.error('[ERROR_LOG_WRITE_ERR]', err.message);
    return false;
  }
}

/** Newest first. */
export function readProviderErrors(limit = KEEP) {
  return readAll().reverse().slice(0, limit);
}

export function clearProviderErrors() {
  try { fs.rmSync(FILE, { force: true }); return true; } catch { return false; }
}
