import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';

process.env.GATEWAY_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-'));
const ledger = await import('../src/utils/usageLedger.js');

const keys = [
  { id: 'g1', providerId: 'gemini', label: 'main' }, { id: 'g2', providerId: 'gemini', label: 'second' },
  { id: 'q1', providerId: 'groq', label: 'groq' }, { id: 'c1', providerId: 'cerebras', label: 'cb' },
];
const providers = [{ id: 'gemini', name: 'Google Gemini' }, { id: 'groq', name: 'Groq' }, { id: 'cerebras', name: 'Cerebras' }];
const groups = { OPUS: [{ providerId: 'gemini' }, { providerId: 'cerebras' }], HAIKU: [{ providerId: 'groq', enabled: true }, { providerId: 'gemini', enabled: false }] };

test('reset strings parse in every provider format', () => {
  assert.equal(ledger.parseResetMs('2m59.56s'), 179560);
  assert.equal(ledger.parseResetMs('7.66s'), 7660);
  assert.equal(ledger.parseResetMs('120ms'), 120);
  assert.equal(ledger.parseResetMs('33011.5'), 33011500);
  assert.equal(ledger.parseResetMs(''), null);
});

test('Groq unsuffixed headers map to requests/day and tokens/minute; suffixed headers keep their window', () => {
  const now = 1_000_000;
  const groq = ledger.parseRateLimitHeaders('groq', new Headers({ 'x-ratelimit-limit-tokens': '6000', 'x-ratelimit-remaining-tokens': '5800', 'x-ratelimit-reset-tokens': '2s', 'x-ratelimit-remaining-requests': '990', 'content-type': 'x' }), now);
  assert.deepEqual(groq.tokens.minute, { limit: 6000, remaining: 5800, resetAt: now + 2000 });
  assert.equal(groq.requests.day.remaining, 990);
  const cb = ledger.parseRateLimitHeaders('cerebras', { 'x-ratelimit-remaining-tokens-day': '900000', 'x-ratelimit-limit-tokens-day': '1000000' }, now);
  assert.deepEqual(cb.tokens.day, { remaining: 900000, limit: 1000000 });
  assert.equal(ledger.parseRateLimitHeaders('gemini', new Headers({ 'content-type': 'x' })), null);
  // Other providers: unsuffixed token limits follow OpenAI (per minute); unsuffixed request limits stay ambiguous.
  const other = ledger.parseRateLimitHeaders('custom-x', { 'x-ratelimit-remaining-tokens': '100', 'x-ratelimit-remaining-requests': '5' }, now);
  assert.equal(other.tokens.minute.remaining, 100); assert.equal(other.requests.window.remaining, 5);
});

test('summary sums keys per provider, prefers reported limits, uses budgets as estimates, and totals tiers', () => {
  ledger._resetUsageForTests();
  const now = Date.now();
  ledger.recordUsage({ providerId: 'gemini', keyId: 'g1', modelId: 'flash', group: 'OPUS', prompt: 1000, completion: 200, now });
  ledger.recordUsage({ providerId: 'gemini', keyId: 'g2', group: 'OPUS', prompt: 500, completion: 100, estimated: true, now });
  ledger.recordUsage({ providerId: 'groq', keyId: 'q1', group: 'HAIKU', prompt: 300, completion: 50, now });
  ledger.recordRateLimits('groq', 'q1', new Headers({ 'x-ratelimit-remaining-tokens': '5000', 'x-ratelimit-limit-tokens': '6000', 'x-ratelimit-reset-tokens': '30s' }), now);
  ledger.setBudget('gemini', 100000);
  const s = ledger.usageSummary({ keys, providers, groups, now });

  const gemini = s.providers.find(p => p.id === 'gemini');
  assert.equal(gemini.totals.usedToday, 1800);
  assert.equal(gemini.totals.remainingToday, (100000 - 1200) + (100000 - 600), 'sum of both keys');
  assert.equal(gemini.totals.source, 'budget');
  assert.equal(gemini.keys.find(k => k.keyId === 'g2').usedToday.estimatedTokens, 600);

  const groq = s.providers.find(p => p.id === 'groq');
  assert.equal(groq.totals.remainingToday, null, 'no daily figure for Groq without a budget');
  assert.equal(groq.totals.perMinute.remaining, 5000);

  const cerebras = s.providers.find(p => p.id === 'cerebras');
  assert.equal(cerebras.totals.remainingToday, 1_000_000, 'default budget');

  const opus = s.tiers.find(t => t.group === 'OPUS');
  assert.equal(opus.usedToday, 1800);
  assert.equal(opus.remainingToday, gemini.totals.remainingToday + 1_000_000);
  const haiku = s.tiers.find(t => t.group === 'HAIKU');
  assert.deepEqual(haiku.providers, ['groq'], 'disabled models are not counted');
  ledger.setBudget('gemini', null);
});

test('a reported daily token window wins over the budget', () => {
  ledger._resetUsageForTests();
  const now = Date.now();
  ledger.recordUsage({ providerId: 'cerebras', keyId: 'c1', prompt: 10, completion: 10, now });
  ledger.recordRateLimits('cerebras', 'c1', { 'x-ratelimit-remaining-tokens-day': '420000', 'x-ratelimit-limit-tokens-day': '1000000', 'x-ratelimit-reset-tokens-day': '3600' }, now);
  const cb = ledger.usageSummary({ keys, providers, groups, now }).providers.find(p => p.id === 'cerebras');
  assert.equal(cb.keys[0].remainingToday, 420000);
  assert.equal(cb.keys[0].source, 'reported');
});

test('budgets validate input and persist', () => {
  assert.throws(() => ledger.setBudget('groq', -5));
  ledger.setBudget('groq', 500000);
  assert.equal(JSON.parse(fs.readFileSync(path.join(process.env.GATEWAY_DATA_DIR, 'usage-budgets.json'), 'utf8')).groq.tokensPerDay, 500000);
  ledger.flushUsage();
  assert.ok(fs.existsSync(path.join(process.env.GATEWAY_DATA_DIR, 'usage.json')));
});

test('dashboard totals: whole-day usage, top models and every key used (even removed keys)', () => {
  ledger._resetUsageForTests();
  const now = Date.now();
  ledger.recordUsage({ providerId: 'gemini', keyId: 'g1', modelId: 'flash', prompt: 1000, completion: 200, now });
  ledger.recordUsage({ providerId: 'groq', keyId: 'q1', modelId: 'qwen', prompt: 3000, completion: 100, now });
  ledger.recordUsage({ providerId: 'groq', keyId: 'gone', modelId: 'qwen', prompt: 100, completion: 10, estimated: true, now });
  const s = ledger.usageSummary({ keys, providers, groups, now });
  assert.deepEqual(s.totals, { prompt: 4100, completion: 310, total: 4410, requests: 3, estimated: 110 });
  assert.deepEqual(s.models.map(m => [m.provider, m.modelId, m.tokens]), [['Groq', 'qwen', 3210], ['Google Gemini', 'flash', 1200]]);
  const groq = s.usedBy.find(p => p.id === 'groq');
  assert.equal(groq.total, 3210); assert.equal(groq.requests, 2);
  assert.deepEqual(groq.keys.map(k => [k.keyId, k.label, k.removed]).sort(), [['gone', '', true], ['q1', 'groq', false]]);
  assert.equal(s.usedBy[0].id, 'groq', 'busiest provider first');
});
