// Token usage ledger: what each provider key has used, what the provider says is left, and
// user-set budgets for providers that do not report limits. Feeds GET /api/usage.
//
// Accuracy, in order of preference:
//   1. "reported"  — rate-limit headers from the provider's last response (Groq, Cerebras, Mistral…)
//   2. "budget"    — a daily budget you set, minus what this gateway counted today (estimate)
//   3. unknown     — only usage is shown
// Keys from the same provider account usually share one quota; summing keys assumes separate accounts.
import fs from 'node:fs';
import path from 'node:path';

const DATA_DIR = process.env.GATEWAY_DATA_DIR || path.resolve(process.cwd(), 'data');
const LEDGER_PATH = path.join(DATA_DIR, 'usage.json');
const BUDGETS_PATH = path.join(DATA_DIR, 'usage-budgets.json');
const KEEP_DAYS = 40;
const FLUSH_MS = 2000;

/** Daily token budgets used when you have not set your own (tokens per key per day). */
export const DEFAULT_BUDGETS = {
  cerebras: { tokensPerDay: 1_000_000 },
};

let ledger = null;
let budgets = null;
let flushTimer = null;

function today(now = Date.now()) {
  return new Date(now).toISOString().slice(0, 10);
}

function load() {
  if (ledger) return ledger;
  try {
    const raw = JSON.parse(fs.readFileSync(LEDGER_PATH, 'utf8'));
    ledger = { days: raw.days && typeof raw.days === 'object' ? raw.days : {}, limits: raw.limits && typeof raw.limits === 'object' ? raw.limits : {} };
  } catch {
    ledger = { days: {}, limits: {} };
  }
  return ledger;
}

function loadBudgets() {
  if (budgets) return budgets;
  try { budgets = JSON.parse(fs.readFileSync(BUDGETS_PATH, 'utf8')) || {}; } catch { budgets = {}; }
  return budgets;
}

function scheduleFlush() {
  if (flushTimer) return;
  flushTimer = setTimeout(() => { flushTimer = null; flushUsage(); }, FLUSH_MS);
  flushTimer.unref?.();
}

/** Write the ledger now (also called on a timer, never per request). */
export function flushUsage() {
  if (!ledger) return;
  const cutoff = today(Date.now() - KEEP_DAYS * 86400000);
  for (const day of Object.keys(ledger.days)) if (day < cutoff) delete ledger.days[day];
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(LEDGER_PATH, JSON.stringify(ledger));
  } catch (err) {
    console.error('[usage] could not save ledger:', err?.message || err);
  }
}

const emptyBucket = () => ({ prompt: 0, completion: 0, total: 0, requests: 0, estimated: 0 });

/** Count one completed request. `estimated` = the provider sent no usage, so it was guessed from text length. */
export function recordUsage({ providerId, keyId = '', modelId = '', group = '', prompt = 0, completion = 0, estimated = false, now = Date.now() }) {
  if (!providerId) return;
  const data = load();
  const day = (data.days[today(now)] ||= {});
  const key = `${providerId}|${keyId}`;
  const bucket = (day[key] ||= { ...emptyBucket(), models: {}, groups: {} });
  const p = Math.max(0, Math.round(Number(prompt) || 0));
  const c = Math.max(0, Math.round(Number(completion) || 0));
  bucket.prompt += p; bucket.completion += c; bucket.total += p + c; bucket.requests += 1;
  if (estimated) bucket.estimated += p + c;
  if (modelId) bucket.models[modelId] = (bucket.models[modelId] || 0) + p + c;
  if (group) bucket.groups[group] = (bucket.groups[group] || 0) + p + c;
  scheduleFlush();
}

/** "2m59.56s", "7.66s", "120ms", "33011.38" (seconds) → milliseconds. */
export function parseResetMs(value) {
  const s = String(value ?? '').trim();
  if (!s) return null;
  if (/^\d+(\.\d+)?$/.test(s)) return Math.round(Number(s) * 1000);
  let ms = 0; let matched = false;
  for (const [, num, unit] of s.matchAll(/(\d+(?:\.\d+)?)(ms|h|m|s)/g)) {
    matched = true;
    ms += Number(num) * (unit === 'ms' ? 1 : unit === 's' ? 1000 : unit === 'm' ? 60000 : 3600000);
  }
  return matched ? Math.round(ms) : null;
}

/** Groq's headers have no window suffix: requests are per day, tokens per minute. */
const UNSUFFIXED_WINDOWS = { groq: { requests: 'day', tokens: 'minute' } };

/**
 * Read rate-limit headers (x-ratelimit-{limit,remaining,reset}-{tokens,requests}[-{minute,hour,day,month}]).
 * Returns e.g. { tokens: { minute: {limit, remaining, resetAt} }, requests: { day: {...} } }.
 */
export function parseRateLimitHeaders(providerId, headers, now = Date.now()) {
  const get = (name) => (typeof headers?.get === 'function' ? headers.get(name) : headers?.[name]);
  const names = typeof headers?.keys === 'function' ? [...headers.keys()] : Object.keys(headers || {});
  const out = {};
  for (const raw of names) {
    const name = raw.toLowerCase();
    const m = /^x-ratelimit-(limit|remaining|reset)-(tokens|requests)(?:-(minute|hour|day|month))?$/.exec(name);
    if (!m) continue;
    const [, field, metric, suffix] = m;
    // Unsuffixed token limits follow the OpenAI convention (per minute); unsuffixed request limits are ambiguous.
    const window = suffix || UNSUFFIXED_WINDOWS[providerId]?.[metric] || (metric === 'tokens' ? 'minute' : 'window');
    const slot = ((out[metric] ||= {})[window] ||= {});
    const value = get(raw);
    if (field === 'reset') {
      const ms = parseResetMs(value);
      if (ms !== null) slot.resetAt = now + ms;
    } else {
      const n = Number(value);
      if (Number.isFinite(n)) slot[field] = n;
    }
  }
  return Object.keys(out).length ? out : null;
}

/** Remember the limits a provider reported for one key. */
export function recordRateLimits(providerId, keyId, headers, now = Date.now()) {
  const parsed = parseRateLimitHeaders(providerId, headers, now);
  if (!parsed) return;
  const data = load();
  data.limits[`${providerId}|${keyId}`] = { ...parsed, observedAt: now };
  scheduleFlush();
}

export function getBudgets() {
  return { defaults: DEFAULT_BUDGETS, custom: { ...loadBudgets() } };
}

/** Set (or clear with null) a provider's daily token budget per key. */
export function setBudget(providerId, tokensPerDay) {
  const b = loadBudgets();
  const n = Number(tokensPerDay);
  if (tokensPerDay === null || tokensPerDay === undefined || tokensPerDay === '') delete b[providerId];
  else if (Number.isFinite(n) && n >= 0 && n <= 1e12) b[providerId] = { tokensPerDay: Math.round(n) };
  else throw new Error('tokensPerDay must be a non-negative number');
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(BUDGETS_PATH, JSON.stringify(b, null, 2));
  return getBudgets();
}

function budgetFor(providerId) {
  return loadBudgets()[providerId]?.tokensPerDay ?? DEFAULT_BUDGETS[providerId]?.tokensPerDay ?? null;
}

/**
 * Per key: today's usage, what is left and how sure we are.
 * `keys` = [{ id, providerId, label, status }], `providers` = [{ id, name }], `groups` = { OPUS: [{providerId, enabled}] }.
 */
export function usageSummary({ keys = [], providers = [], groups = {}, now = Date.now() } = {}) {
  const data = load();
  const day = data.days[today(now)] || {};
  const providerName = Object.fromEntries(providers.map((p) => [p.id, p.name]));
  const byProvider = new Map();

  for (const k of keys) {
    const id = `${k.providerId}|${k.id}`;
    const used = day[id] || emptyBucket();
    const limits = data.limits[id] || null;
    const budget = budgetFor(k.providerId);

    // Daily token figure: the provider's own day window wins over a budget estimate.
    let remainingToday = null; let source = 'unknown'; let limitToday = null;
    const reportedDay = limits?.tokens?.day;
    if (reportedDay && typeof reportedDay.remaining === 'number' && (!reportedDay.resetAt || reportedDay.resetAt > now)) {
      remainingToday = reportedDay.remaining; limitToday = reportedDay.limit ?? null; source = 'reported';
    } else if (budget !== null) {
      remainingToday = Math.max(0, budget - used.total); limitToday = budget; source = 'budget';
    }
    const minute = limits?.tokens?.minute;
    const requestsDay = limits?.requests?.day;
    const row = {
      keyId: k.id,
      label: k.label || '',
      status: k.status || 'Active',
      usedToday: { prompt: used.prompt, completion: used.completion, total: used.total, requests: used.requests, estimatedTokens: used.estimated },
      remainingToday,
      limitToday,
      source,
      perMinute: minute && typeof minute.remaining === 'number' && (!minute.resetAt || minute.resetAt > now - 60000)
        ? { remaining: minute.remaining, limit: minute.limit ?? null, resetAt: minute.resetAt ?? null } : null,
      requestsLeftToday: requestsDay && typeof requestsDay.remaining === 'number' ? requestsDay.remaining : null,
      observedAt: limits?.observedAt ?? null,
    };
    const entry = byProvider.get(k.providerId) || { id: k.providerId, name: providerName[k.providerId] || k.providerId, keys: [] };
    entry.keys.push(row);
    byProvider.set(k.providerId, entry);
  }

  const providersOut = [...byProvider.values()].map((p) => {
    const usable = p.keys.filter((k) => !/invalid|disabled/i.test(k.status));
    const known = usable.filter((k) => k.remainingToday !== null);
    return {
      ...p,
      budget: budgetFor(p.id),
      totals: {
        usedToday: p.keys.reduce((s, k) => s + k.usedToday.total, 0),
        requestsToday: p.keys.reduce((s, k) => s + k.usedToday.requests, 0),
        remainingToday: known.length ? known.reduce((s, k) => s + k.remainingToday, 0) : null,
        perMinute: usable.some((k) => k.perMinute) ? {
          remaining: usable.reduce((s, k) => s + (k.perMinute?.remaining || 0), 0),
          limit: usable.every((k) => k.perMinute?.limit != null) ? usable.reduce((s, k) => s + k.perMinute.limit, 0) : null,
        } : null,
        keysCounted: known.length,
        keysTotal: usable.length,
        source: known.some((k) => k.source === 'reported') ? (known.every((k) => k.source === 'reported') ? 'reported' : 'mixed') : known.length ? 'budget' : 'unknown',
      },
    };
  }).sort((a, b) => (b.totals.usedToday - a.totals.usedToday) || a.name.localeCompare(b.name));

  // Per model tier: the providers it can route to (shared providers count in every tier that uses them).
  const tiers = Object.entries(groups).map(([group, models]) => {
    const ids = [...new Set((models || []).filter((m) => m.enabled !== false).map((m) => m.providerId))];
    const tierProviders = providersOut.filter((p) => ids.includes(p.id));
    const known = tierProviders.filter((p) => p.totals.remainingToday !== null);
    let usedToday = 0;
    for (const bucket of Object.values(day)) usedToday += bucket.groups?.[group] || 0;
    return {
      group,
      providers: ids,
      usedToday,
      remainingToday: known.length ? known.reduce((s, p) => s + p.totals.remainingToday, 0) : null,
      providersCounted: known.length,
      providersTotal: tierProviders.length,
    };
  });

  // Whole-gateway totals and the busiest models today (what was used — never a guess at what is left).
  const totals = { prompt: 0, completion: 0, total: 0, requests: 0, estimated: 0 };
  const modelUse = new Map();
  const providerUse = new Map();
  const keyLabel = Object.fromEntries(keys.map((k) => [`${k.providerId}|${k.id}`, k.label || '']));
  for (const [id, bucket] of Object.entries(day)) {
    totals.prompt += bucket.prompt || 0; totals.completion += bucket.completion || 0; totals.total += bucket.total || 0;
    totals.requests += bucket.requests || 0; totals.estimated += bucket.estimated || 0;
    const [providerId, keyId = ''] = id.split('|');
    const pu = providerUse.get(providerId) || { id: providerId, name: providerName[providerId] || providerId, total: 0, requests: 0, keys: [] };
    pu.total += bucket.total || 0; pu.requests += bucket.requests || 0;
    pu.keys.push({ keyId, label: keyLabel[id] || '', removed: !(id in keyLabel), prompt: bucket.prompt || 0, completion: bucket.completion || 0, total: bucket.total || 0, requests: bucket.requests || 0, estimated: bucket.estimated || 0 });
    providerUse.set(providerId, pu);
    for (const [modelId, tokens] of Object.entries(bucket.models || {})) {
      const k = `${providerId}|${modelId}`;
      const m = modelUse.get(k) || { providerId, provider: providerName[providerId] || providerId, modelId, tokens: 0 };
      m.tokens += tokens;
      modelUse.set(k, m);
    }
  }
  const models = [...modelUse.values()].sort((a, b) => b.tokens - a.tokens).slice(0, 15);

  // Every provider/key that was called today, including keys removed since (the per-key rows above only cover current keys).
  const usedBy = [...providerUse.values()].sort((a, b) => b.total - a.total);

  return { date: today(now), totals, models, usedBy, providers: providersOut, tiers, updatedAt: now };
}

/** Rough token estimate for text when a provider sends no usage (≈4 characters per token). */
export function estimateTokensFromText(text) {
  return Math.ceil(String(text || '').length / 4);
}

/** Test hook: forget in-memory state. */
export function _resetUsageForTests() {
  ledger = { days: {}, limits: {} };
  budgets = {};
  if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
}
