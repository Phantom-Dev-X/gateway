import { GROQ_PLAN_MODELS, resolveModelGroup } from '../config/providers.js';
import {
  getActiveKeysForProvider,
  getGroups,
  getProvider,
  markKeyStatus
} from '../config/store.js';
import { callOpenAICompat } from './adapters/openaiCompat.js';
import { callGemini } from './adapters/gemini.js';
import { tagOpenAICompletion } from './tagger.js';

function invokeAdapter({ provider, apiKey, accountId, modelId, payload, stream }) {
  if (provider.adapter === 'gemini') {
    return callGemini({ provider, apiKey, modelId, payload, stream });
  }
  return callOpenAICompat({ provider, apiKey, accountId, modelId, payload, stream });
}

function shouldAutoRouteToHaiku(group, payload) {
  if (group === 'HAIKU') return false;
  const msgs = payload?.messages || [];
  if (msgs.length <= 2) return false;
  const last = msgs[msgs.length - 1];
  if (last?.role !== 'user' || typeof last.content !== 'string') return false;
  const text = last.content.trim().toLowerCase();
  if (text.length === 0 || text.length > 45) return false;
  return /^(yes|ok|okay|yep|sure|go ahead|do it|proceed|continue|try again|run it|run npm (install|run dev|run build)|fix it|thanks|thank you)[.! ]*$/.test(text);
}

function extractPlanRoutingMeta(payload) {
  const msgs = payload?.messages || [];
  const joined = msgs
    .slice(-4)
    .map((m) => (typeof m?.content === 'string' ? m.content : ''))
    .join('\n');

  const isPlanHandoff = joined.includes('[APPROVED PLAN HANDOFF') || /\[DIFFICULTY:\s*(OPUS|SONNET|HAIKU)\]/i.test(joined);
  const diffMatch = joined.match(/\[DIFFICULTY:\s*(OPUS|SONNET|HAIKU)\]/i);
  const difficulty = diffMatch ? diffMatch[1].toUpperCase() : null;
  const estTokens = Math.ceil(JSON.stringify(payload || {}).length / 4);

  return { isPlanHandoff, difficulty, estTokens };
}

/**
 * Executes a chat completion within a single intelligence group (OPUS, SONNET, or HAIKU).
 * Rotates across all active keys for a provider before failing over to the next model in THAT SAME GROUP.
 * For finalized/difficulty-ranked plans, tries Groq's matching tier first (when under TPM budget),
 * and allows OPUS -> SONNET fallback (never down to HAIKU unless explicitly marked HAIKU).
 */
export async function executeGroupChat({ requestedModel, payload, stream = false, stagePlan = false }) {
  const planMeta = extractPlanRoutingMeta(payload);
  let group = stagePlan ? resolveModelGroup(requestedModel) : (planMeta.difficulty || resolveModelGroup(requestedModel));
  if (!stagePlan && !planMeta.isPlanHandoff && shouldAutoRouteToHaiku(group, payload)) {
    group = 'HAIKU';
  }
  const groups = getGroups();
  const candidates = stagePlan
    ? [{ ...GROQ_PLAN_MODELS[group], enabled: true }]
    : [...(groups[group] || []).filter((m) => m.enabled !== false)];

  if (!stagePlan && planMeta.isPlanHandoff && planMeta.estTokens < 4500 && GROQ_PLAN_MODELS[group]) {
    candidates.unshift({ ...GROQ_PLAN_MODELS[group], enabled: true });
  }

  // If a plan is OPUS-grade and all OPUS models fail, cascade to SONNET (never down to HAIKU)
  if (!stagePlan && planMeta.isPlanHandoff && group === 'OPUS') {
    for (const m of (groups.SONNET || []).filter((x) => x.enabled !== false)) {
      if (!candidates.some((c) => c.providerId === m.providerId && c.modelId === m.modelId)) {
        candidates.push(m);
      }
    }
  }

  const attempts = [];

  for (const candidate of candidates) {
    const provider = getProvider(candidate.providerId);
    if (!provider) {
      attempts.push({ model: candidate.displayName, reason: 'Provider not found' });
      continue;
    }

    const activeKeys = getActiveKeysForProvider(candidate.providerId);
    if (activeKeys.length === 0) {
      attempts.push({ model: candidate.displayName, provider: provider.name, reason: 'No active API key configured' });
      continue;
    }

    for (const keyRecord of activeKeys) {
      const result = await invokeAdapter({
        provider,
        apiKey: keyRecord.apiKey,
        accountId: keyRecord.accountId,
        modelId: candidate.modelId,
        payload,
        stream
      });

      if (result.ok) {
        return {
          ok: true,
          group,
          candidate,
          provider,
          isStream: result.isStream,
          response: result.response,
          data: result.isStream ? null : tagOpenAICompletion(result.data, group, candidate.displayName, stagePlan ? 'build' : undefined),
          attempts
        };
      }

      if (result.status === 429) {
        markKeyStatus(keyRecord.id, 'Rate-Limited', result.error, 60 * 1000);
        attempts.push({
          model: candidate.displayName,
          provider: provider.name,
          keyLabel: keyRecord.label,
          status: 429,
          reason: result.error
        });
        continue; // Try next key for this same provider
      }

      if (result.status === 401 || result.status === 403) {
        markKeyStatus(keyRecord.id, 'Invalid', result.error);
        attempts.push({
          model: candidate.displayName,
          provider: provider.name,
          keyLabel: keyRecord.label,
          status: result.status,
          reason: result.error
        });
        continue; // Try next key for this same provider
      }

      // 404 (model unavailable) or 5xx/timeout -> fail over immediately to next model in group
      console.error(`[FAILOVER] ${group} | ${candidate.displayName} (${provider.name}) -> HTTP ${result.status}: ${String(result.error).slice(0, 300)}`);
      attempts.push({
        model: candidate.displayName,
        provider: provider.name,
        status: result.status,
        reason: result.error
      });
      break;
    }
  }

function summarizeAttemptReason(a) {
  const raw = String(a.reason || '');
  if (a.status === 413 || raw.includes('TPM') || raw.includes('too large')) return 'TPM limit';
  if (a.status === 429) return '429 rate/quota limit';
  if (a.status === 404) return '404 model not found';
  if (a.status === 401 || a.status === 403) return `${a.status} auth error`;
  if (a.status === 400) return '400 bad request';
  if (a.status) return `HTTP ${a.status}`;
  return raw.slice(0, 40) || 'skipped';
}

function buildFailureSummary(group, attempts) {
  if (!attempts || attempts.length === 0) {
    return `All models in group ${group} failed or have no active keys.`;
  }
  const seenModels = new Set();
  const parts = [];
  for (const a of attempts) {
    if (seenModels.has(a.model)) continue;
    seenModels.add(a.model);
    parts.push(`${a.model}: ${summarizeAttemptReason(a)}`);
  }
  return `${group} failed (${parts.join(' · ')})`;
}

  return {
    ok: false,
    group,
    summaryMessage: buildFailureSummary(group, attempts),
    attempts
  };
}

/**
 * Verifies an API key against its provider using GET /models first (to avoid false
 * model_not_found errors when providers retire old model IDs), falling back to a
 * minimal chat completion if /models is not supported.
 */
export async function testProviderKey({ providerId, apiKey, modelId, accountId }) {
  const provider = getProvider(providerId);
  if (!provider) {
    return { ok: false, status: 400, error: `Unknown provider: ${providerId}` };
  }

  const trimmedKey = String(apiKey || '').trim();
  const trimmedAccountId = String(accountId || '').trim();

  if (provider.requiresAccountId && !trimmedAccountId) {
    return { ok: false, status: 400, error: 'Cloudflare Account ID is required to test this key.' };
  }

  const resolvedBaseUrl = provider.baseUrl.includes('{accountId}')
    ? provider.baseUrl.replace('{accountId}', encodeURIComponent(trimmedAccountId))
    : provider.baseUrl;

  // 1. Try provider's /models endpoint first
  try {
    if (providerId === 'gemini') {
      const modelsUrl = `https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(trimmedKey)}`;
      const res = await fetch(modelsUrl);
      if (res.ok) return { ok: true, status: 200 };
      if (res.status === 400 || res.status === 401 || res.status === 403 || res.status === 429) {
        const errTxt = await res.text().catch(() => res.statusText);
        return { ok: false, status: res.status === 400 ? 401 : res.status, error: errTxt };
      }
    } else if (resolvedBaseUrl.includes('/chat/completions')) {
      const modelsUrl = resolvedBaseUrl.replace(/\/chat\/completions$/, '/models');
      const res = await fetch(modelsUrl, {
        headers: {
          Authorization: `Bearer ${trimmedKey}`,
          ...(provider.extraHeaders || {})
        }
      });
      if (res.ok) {
        return { ok: true, status: 200 };
      }
      if (res.status === 401 || res.status === 403 || res.status === 429) {
        const errTxt = await res.text().catch(() => res.statusText);
        return { ok: false, status: res.status, error: errTxt };
      }
    }
  } catch {
    // Fall through to chat completion check
  }

  const fallbackModels = {
    gemini: 'gemini-3.5-flash-lite',
    groq: 'openai/gpt-oss-20b',
    openrouter: 'deepseek/deepseek-chat-v3-0324:free',
    cerebras: 'llama3.1-8b',
    github: 'gpt-4o-mini',
    mistral: 'mistral-large-latest',
    codestral: 'codestral-latest',
    sambanova: 'DeepSeek-R1',
    cloudflare: '@cf/meta/llama-3.3-70b-instruct-fp8-fast'
  };

  const targetModel = modelId || provider.defaultModelId || fallbackModels[providerId] || 'gpt-4o-mini';

  return invokeAdapter({
    provider,
    apiKey: trimmedKey,
    accountId: trimmedAccountId,
    modelId: targetModel,
    payload: {
      messages: [{ role: 'user', content: 'Reply with OK.' }],
      max_tokens: 10
    },
    stream: false
  });
}
