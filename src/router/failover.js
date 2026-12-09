import { resolveModelGroup, resolveProviderUrl } from '../config/providers.js';
import { recordProviderError } from '../utils/errorLog.js';
import { keepCapture } from '../utils/requestCapture.js';
import {
  getActiveKeysForProvider,
  getGroups,
  getProvider,
  markKeyStatus
} from '../config/store.js';
import { callOpenAICompat } from './adapters/openaiCompat.js';
import { callGemini } from './adapters/gemini.js';
import { tagOpenAICompletion } from './tagger.js';
import { fitPayloadToContext } from '../utils/tokenSaver.js';
import { getInputBudget, getModelLimits, isContextOverflowError, preferredOutputTokens } from './modelLimits.js';
import { recordRateLimits } from '../utils/usageLedger.js';

const TRANSIENT_COOLDOWN_MS = 60 * 1000;
const CIRCUIT_WINDOW_MS = 60 * 1000;
const CIRCUIT_FAILURE_THRESHOLD = 3;
const CIRCUIT_MAX_ENTRIES = 1000;
const circuitBreakers = new Map();
const TURN_STATE_TTL_MS = 30 * 60 * 1000;
const MAX_TURN_STATES = 1000;
/**
 * Model calls allowed per turn (per stage for staged plans): a guard against a stuck agent loop
 * using up quotas. Big multi-file jobs need a few hundred tool rounds; Kairo's Continue starts a
 * new count. Override with GATEWAY_MAX_TURN_REQUESTS.
 */
export const MAX_TURN_MODEL_REQUESTS = (() => {
  const n = Number(process.env.GATEWAY_MAX_TURN_REQUESTS);
  return Number.isFinite(n) && n >= 10 ? Math.floor(n) : 250;
})();
const turnStates = new Map();

function circuitOpen(key, now = Date.now()) {
  const circuit = circuitBreakers.get(key);
  if (!circuit) return false;
  if (circuit.openUntil > now) return true;
  if (circuit.openUntil || now - circuit.windowStarted > CIRCUIT_WINDOW_MS) circuitBreakers.delete(key);
  return false;
}

function recordCircuitFailure(key, now = Date.now()) {
  const previous = circuitBreakers.get(key);
  const circuit = previous && now - previous.windowStarted <= CIRCUIT_WINDOW_MS
    ? previous
    : { failures: 0, windowStarted: now, openUntil: 0 };
  if (circuit.openUntil > now) return;
  circuit.failures++;
  if (circuit.failures >= CIRCUIT_FAILURE_THRESHOLD) {
    circuit.openUntil = now + TRANSIENT_COOLDOWN_MS;
    circuit.failures = 0;
    circuit.windowStarted = now;
  }
  circuitBreakers.set(key, circuit);
  while (circuitBreakers.size > CIRCUIT_MAX_ENTRIES) {
    circuitBreakers.delete(circuitBreakers.keys().next().value);
  }
}

function resetCircuit(key) {
  circuitBreakers.delete(key);
}

function normalizeTurnId(value) {
  const id = String(value || '').trim().toLowerCase();
  return /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(id) ? id : null;
}

function pruneTurnStates(now = Date.now()) {
  for (const [id, state] of turnStates) {
    if (now - state.lastTouched > TURN_STATE_TTL_MS) turnStates.delete(id);
  }
  if (turnStates.size >= MAX_TURN_STATES) {
    const oldest = [...turnStates.entries()].sort((a, b) => a[1].lastTouched - b[1].lastTouched);
    for (let i = 0; i <= oldest.length - MAX_TURN_STATES; i++) turnStates.delete(oldest[i][0]);
  }
}

function getTurnState(turnId) {
  const id = normalizeTurnId(turnId);
  if (!id) return null;
  const now = Date.now();
  pruneTurnStates(now);
  let state = turnStates.get(id);
  if (!state) {
    state = {
      failedEndpoints: new Set(),
      unavailableModels: new Set(),
      contextLimitedModels: new Set(),
      lastSuccessfulModel: null,
      /** Model calls so far, per scope: 'chat', or 'stage:<n>' for each stage of a staged plan. */
      requestCounts: new Map(),
      lastTouched: now
    };
    turnStates.set(id, state);
  }
  state.lastTouched = now;
  return state;
}

export function completeTurnState(turnId) {
  const id = normalizeTurnId(turnId);
  return id ? turnStates.delete(id) : false;
}

function modelIdentity(candidate) {
  return `${candidate.providerId}:${String(candidate.modelId || '').trim().toLowerCase()}`;
}

function endpointIdentity(providerId, keyId) {
  return `${providerId}:${keyId}`;
}

function endpointFailed(state, providerId, keyId) {
  return state?.failedEndpoints.has(`${providerId}:*`) || state?.failedEndpoints.has(endpointIdentity(providerId, keyId));
}

function preferLastSuccessful(candidates, state, scope) {
  const last = state?.lastSuccessfulModel;
  // Stick to the model that answered only within the same scope: one plan stage keeps its worker
  // across tool rounds, but the next stage starts again from its own group's priority order.
  if (!last || (last.scope || 'chat') !== scope) return candidates;
  const index = candidates.findIndex((candidate) => modelIdentity(candidate) === last.identity);
  if (index <= 0) return candidates;
  return [candidates[index], ...candidates.slice(0, index), ...candidates.slice(index + 1)];
}

function preferLastSuccessfulKey(keys, candidate, state) {
  const last = state?.lastSuccessfulModel;
  if (!last || last.identity !== modelIdentity(candidate)) return keys;
  const index = keys.findIndex((key) => key.id === last.keyId);
  if (index <= 0) return keys;
  return [keys[index], ...keys.slice(0, index), ...keys.slice(index + 1)];
}

export function classifyProviderFailure(status, error) {
  const text = String(error || '');
  if ([401, 403, 498].includes(status)) return { scope: 'endpoint', endpointScope: 'key', kind: 'auth' };
  if (isContextOverflowError(status, text)) return { scope: 'model', kind: 'context' };
  if (isToolCallRejection(text)) return { scope: 'model', kind: 'tool_call_rejected' };
  const modelWideError = /(?:model|deployment).{0,80}(?:not found|unavailable|not available|overload|overloaded|disabled|no healthy|capacity|not supported|unsupported)|(?:no healthy|overloaded|out of capacity|not supported|unsupported).{0,80}(?:model|deployment)/i.test(text);
  if (modelWideError) {
    return { scope: 'model', kind: 'unavailable' };
  }
  if (status === 429) return { scope: 'endpoint', endpointScope: 'key', kind: 'rate_limit' };
  if (status === 404) {
    return /(?:route|endpoint|path|uri).{0,60}(?:not found|does not exist|unknown|unavailable)|(?:not found|does not exist|unknown|unavailable).{0,60}(?:route|endpoint|path|uri)/i.test(text)
      ? { scope: 'endpoint', endpointScope: 'provider', kind: 'not_found' }
      : { scope: 'model', kind: 'unavailable' };
  }
  if (status === 413) return { scope: 'endpoint', endpointScope: 'provider', kind: 'payload_too_large' };
  if (status === 400 || status === 422) return { scope: 'request', kind: 'invalid_request' };
  if (!status || status === 408 || status === 425 || status >= 500) {
    return { scope: 'endpoint', endpointScope: 'provider', kind: 'transient' };
  }
  return { scope: 'request', kind: 'request' };
}

/** Bytes of an upstream stream read while looking for its first event, at most. */
const STREAM_PEEK_MAX_BYTES = 256 * 1024;

/**
 * Read the start of an upstream SSE stream until its first data event. Some providers answer
 * HTTP 200 and then send only an error event (e.g. Kilo's "all generated tool calls were
 * hallucinated"); seen here, that is a normal failure and the next model can be tried.
 * Returns the error text (or null) and a response whose body replays what was read.
 */
export async function peekStreamStart(response) {
  if (!response?.body?.getReader) return { error: null, response };
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8');
  const seen = [];
  let size = 0;
  let text = '';
  let error = null;
  let decided = false;
  while (!decided && size < STREAM_PEEK_MAX_BYTES) {
    const { done, value } = await reader.read();
    if (done) break;
    seen.push(value);
    size += value.byteLength;
    text += decoder.decode(value, { stream: true });
    const lines = text.split(/\r?\n/);
    text = lines.pop() ?? '';
    for (const line of lines) {
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (!data) continue;
      decided = true;
      if (data !== '[DONE]') {
        try {
          const json = JSON.parse(data);
          if (json?.error) error = String(json.error.message || json.error.code || JSON.stringify(json.error));
        } catch { /* not JSON: let the route pass it through */ }
      }
      break;
    }
  }
  if (error) {
    reader.cancel().catch(() => {});
    return { error, response };
  }
  let i = 0;
  const body = new ReadableStream({
    async pull(controller) {
      if (i < seen.length) { controller.enqueue(seen[i++]); return; }
      try {
        const { done, value } = await reader.read();
        if (done) controller.close();
        else controller.enqueue(value);
      } catch (err) { controller.error(err); }
    },
    cancel(reason) { return reader.cancel(reason); }
  });
  return { error: null, response: { ok: response.ok, status: response.status, headers: response.headers, body } };
}

/** Turn a stream that opens with an error event into a normal failure result. */
async function checkStreamStart(result) {
  if (!result.ok || !result.isStream) return result;
  // HTTP 200 can still carry nothing but an error event: check before committing to it.
  const peek = await peekStreamStart(result.response);
  if (!peek.error) return { ...result, response: peek.response };
  return { ...result, ok: false, status: 502, error: `Stream error: ${peek.error}`, streamError: true };
}

/** The provider rejected the reply because the model called tools that were not offered. */
export function isToolCallRejection(text) {
  return /hallucinat|strict_tools|unknown (?:tool|function)\b|(?:tool|function)\s+["'`]?[\w.-]*["'`]?\s*(?:is )?not (?:found|defined|provided|available) in (?:the )?(?:tools|request|tool list)/i.test(String(text || ''));
}

/** The same request plus a note telling the model its tool calls were invalid and which tools exist. */
export function withToolCallCorrection(payload, error) {
  const names = (payload.tools || []).map((t) => t?.function?.name || t?.name).filter(Boolean);
  const note = {
    role: 'user',
    content: `[Gateway note — not written by the user] Your previous reply was rejected by the provider: ${String(error || 'it called tools that do not exist').replace(/^Stream error:\s*/i, '').slice(0, 300)}. ` +
      `You may ONLY call these tools, with their exact names and JSON arguments: ${names.join(', ')}. ` +
      'Do not invent tool names. If none of them fits, answer in plain text instead.'
  };
  return { ...payload, messages: [...(payload.messages || []), note] };
}

/**
 * A stream that already reached the client failed mid-way (an upstream error event). Mark the
 * model as failed for this turn so the client's retry goes to the next model (the backup).
 */
export function markStreamFailure(turnId, providerId, modelId, message = '') {
  if (!providerId || !modelId) return;
  const identity = modelIdentity({ providerId, modelId });
  recordCircuitFailure(`${providerId}:${modelId}`);
  const state = getTurnState(turnId);
  if (!state) return;
  state.unavailableModels.add(identity);
  if (state.lastSuccessfulModel?.identity === identity) state.lastSuccessfulModel = null;
  state.lastTouched = Date.now();
  console.error(`[FAILOVER] stream error from ${providerId} / ${modelId}: ${String(message).slice(0, 300)}`);
}

function invokeAdapter({ provider, apiKey, accountId, modelId, payload, stream, options = {} }) {
  if (provider.adapter === 'gemini') {
    return callGemini({ provider, apiKey, modelId, payload, stream, options });
  }
  return callOpenAICompat({ provider, apiKey, accountId, modelId, payload, stream, options });
}

/** Groq stage workers are tried in the stage's own group first, then the other groups' workers. */
const STAGE_WORKER_ORDER = {
  HAIKU: ['HAIKU', 'SONNET', 'OPUS'],
  SONNET: ['SONNET', 'OPUS', 'HAIKU'],
  OPUS: ['OPUS', 'SONNET', 'HAIKU']
};

export const isStageWorker = (model) => model?.providerId === 'groq';

/**
 * Who carries out an approved plan stage, in order: every enabled Groq worker (the stage's group
 * first, then the other groups', each model once), then the stage group's own main models as the
 * last resort. Groq workers never answer normal chat.
 */
export function buildStagePlanCandidates(group, groups) {
  const seen = new Set();
  const workers = [];
  for (const tier of STAGE_WORKER_ORDER[group] || [group]) {
    for (const m of groups[tier] || []) {
      if (m.enabled === false || !isStageWorker(m) || seen.has(modelIdentity(m))) continue;
      seen.add(modelIdentity(m));
      workers.push({ ...m, _group: tier, _worker: true });
    }
  }
  const mains = (groups[group] || [])
    .filter((m) => m.enabled !== false && !isStageWorker(m))
    .map((m) => ({ ...m, _group: group }));
  return [...workers, ...mains];
}

/** Plan stages go to the Groq workers first (buildStagePlanCandidates). Ordinary requests stay
 * within their selected group and never use the Groq workers. */
export async function executeGroupChat({ requestedModel, payload, stream = false, stagePlan = false, turnId, options = {} }) {
  const group = resolveModelGroup(requestedModel);
  const turnState = getTurnState(turnId);
  const countScope = stagePlan ? `stage:${options.stageNumber ?? ''}` : 'chat';
  const used = turnState?.requestCounts.get(countScope) || 0;
  if (turnState && used >= MAX_TURN_MODEL_REQUESTS) {
    return {
      ok: false,
      group,
      summaryMessage: `This turn reached the ${MAX_TURN_MODEL_REQUESTS}-request safety limit. Start a new turn or reduce the number of tool rounds.`,
      attempts: [],
      turnLimitExceeded: true
    };
  }
  if (turnState) turnState.requestCounts.set(countScope, used + 1);

  const groups = getGroups();
  const configuredCandidates = stagePlan
    ? buildStagePlanCandidates(group, groups)
    : [...(groups[group] || []).filter((m) => m.enabled !== false && !isStageWorker(m))];
  const stickScope = stagePlan ? `stage:${group}:${options.stageNumber ?? ''}` : 'chat';
  // The previous reply of this turn ran out of room before it said anything: don't use that model again.
  if (options.avoidLastModel && turnState?.lastSuccessfulModel) {
    turnState.unavailableModels.add(turnState.lastSuccessfulModel.identity);
    turnState.lastSuccessfulModel = null;
  }
  const candidates = preferLastSuccessful(configuredCandidates, turnState, stickScope);

  const attempts = [];
  let contextFailures = 0;
  let otherFailures = 0;
  let requestFailures = 0;
  let lastRequestError = '';
  // Unusual provider errors go to data/error-log.json (with the request capture kept) for bug hunting.
  const logError = (candidate, provider, keyRecord, status, kind, error) => {
    const unusual = recordProviderError({
      group, provider: provider.name, modelId: candidate.modelId, keyLabel: keyRecord.label,
      status, kind, error, stagePlan, capture: options.captureId ? `${options.captureId}.json` : ''
    });
    if (unusual) keepCapture(options.captureId);
  };

  for (const candidate of candidates) {
    const identity = modelIdentity(candidate);
    if (turnState?.unavailableModels.has(identity)) {
      const contextOverflow = turnState.contextLimitedModels.has(identity);
      attempts.push({
        model: candidate.displayName,
        provider: candidate.providerId,
        contextOverflow,
        reason: contextOverflow ? 'Already exceeded its context budget earlier in this turn.' : 'Model was marked unavailable earlier in this turn.'
      });
      if (contextOverflow) contextFailures++;
      else otherFailures++;
      continue;
    }
    const provider = getProvider(candidate.providerId);
    if (!provider) {
      attempts.push({ model: candidate.displayName, reason: 'Provider not found' });
      continue;
    }
    if (provider.retired) {
      attempts.push({ model: candidate.displayName, provider: provider.name, reason: 'Provider retired' });
      continue;
    }

    const modelCooldownKey = `${candidate.providerId}:${candidate.modelId}`;
    if (circuitOpen(candidate.providerId) || circuitOpen(modelCooldownKey)) {
      attempts.push({
        model: candidate.displayName,
        provider: provider.name,
        status: 503,
        reason: 'Circuit breaker open after repeated upstream failures'
      });
      continue;
    }

    const activeKeys = getActiveKeysForProvider(candidate.providerId);
    if (activeKeys.length === 0) {
      attempts.push({ model: candidate.displayName, provider: provider.name, reason: 'No active API key configured' });
      continue;
    }

    const eligibleKeys = preferLastSuccessfulKey(activeKeys, candidate, turnState)
      .filter((key) => !endpointFailed(turnState, candidate.providerId, key.id));
    if (eligibleKeys.length === 0) {
      attempts.push({ model: candidate.displayName, provider: provider.name, reason: 'All endpoints for this model already failed during this turn.' });
      otherFailures++;
      continue;
    }

    const limits = await getModelLimits({
      provider,
      candidate,
      apiKey: eligibleKeys[0].apiKey,
      accountId: eligibleKeys[0].accountId
    });
    // Keep at least minOutputTokens free for the reply (when the client asked and set no max_tokens itself).
    const budgetPayload = options.minOutputTokens && payload.max_tokens === undefined && payload.max_completion_tokens === undefined
      ? { ...payload, max_tokens: options.minOutputTokens }
      : payload;
    const { inputBudget } = getInputBudget(limits, budgetPayload);
    const { outputTokens } = getInputBudget(limits, payload);
    const fitted = fitPayloadToContext(payload, inputBudget);
    if (!fitted.fits) {
      attempts.push({
        model: candidate.displayName,
        provider: provider.name,
        status: 413,
        contextOverflow: true,
        reason: `Estimated input ${fitted.estimatedTokens} tokens exceeds this model's safe input budget of ${fitted.inputBudget}${options.minOutputTokens ? ` (keeping ${options.minOutputTokens} tokens free for the reply)` : ''}.`
      });
      // Not remembered for the rest of the turn: this check is cheap and is made again on every
      // request, so once the client has moved older steps out (or the reply room fits) the model
      // can be used again.
      if (turnState) turnState.lastTouched = Date.now();
      contextFailures++;
      continue;
    }
    const modelPayload = fitted.payload;
    if (outputTokens && (limits.contextWindow || limits.maxOutputTokens)) {
      if (modelPayload.max_completion_tokens !== undefined && modelPayload.max_tokens === undefined) {
        modelPayload.max_completion_tokens = Math.min(Number(modelPayload.max_completion_tokens) || outputTokens, outputTokens);
      } else {
        modelPayload.max_tokens = Math.min(Number(modelPayload.max_tokens) || outputTokens, outputTokens);
      }
    }
    // Room for long replies when the client asked for it and this model has it (see preferredOutputTokens).
    if (options.outputTokens && payload.max_tokens === undefined && payload.max_completion_tokens === undefined) {
      const usesCompletion = modelPayload.max_completion_tokens !== undefined && modelPayload.max_tokens === undefined;
      const roomy = preferredOutputTokens({ preferred: options.outputTokens, providerId: provider.id, limits, estimatedInput: fitted.estimatedTokens, current: usesCompletion ? modelPayload.max_completion_tokens : modelPayload.max_tokens });
      if (roomy) { if (usesCompletion) modelPayload.max_completion_tokens = roomy; else modelPayload.max_tokens = roomy; }
    }

    for (const keyRecord of eligibleKeys) {
      const call = (body) => invokeAdapter({
        provider,
        apiKey: keyRecord.apiKey,
        accountId: keyRecord.accountId,
        modelId: candidate.modelId,
        payload: body,
        stream,
        options
      });
      let result = await checkStreamStart(await call(modelPayload));

      // The provider threw away the model's reply because it called tools that don't exist.
      // The model never learns that from a failover, so first give the same model one more try
      // with a note naming the mistake and the real tools; only then move on to the next model.
      if (!result.ok && isToolCallRejection(result.error) && Array.isArray(modelPayload.tools) && modelPayload.tools.length) {
        attempts.push({
          model: candidate.displayName,
          provider: provider.name,
          keyLabel: keyRecord.label,
          status: result.status,
          failureKind: 'tool_call_rejected',
          reason: `${String(result.error || '').slice(0, 240)} (retried once with a correction)`
        });
        logError(candidate, provider, keyRecord, result.status, 'tool_call_rejected', result.error);
        result = await checkStreamStart(await call(withToolCallCorrection(modelPayload, result.error)));
      }

      if (result.ok) {
        if (turnState) {
          turnState.lastSuccessfulModel = {
            scope: stickScope,
            identity,
            providerId: candidate.providerId,
            modelId: candidate.modelId,
            keyId: keyRecord.id
          };
          turnState.lastTouched = Date.now();
        }
        resetCircuit(candidate.providerId);
        resetCircuit(modelCooldownKey);
        const responseHeaders = result.isStream ? result.response?.headers : result.headers;
        if (responseHeaders) recordRateLimits(candidate.providerId, keyRecord.id, responseHeaders);
        return {
          ok: true,
          group,
          candidate,
          provider,
          keyId: keyRecord.id,
          limits,
          isStream: result.isStream,
          response: result.response,
          data: result.isStream ? null : tagOpenAICompletion(result.data, group, candidate.displayName, stagePlan ? 'build' : options.modeOverride),
          attempts
        };
      }

      // A stream that opened and then failed (bad tool calls, model fault): try the next model.
      const failure = result.streamError
        ? { scope: 'model', kind: 'stream_error' }
        : classifyProviderFailure(result.status, result.error);
      const attempt = {
        model: candidate.displayName,
        provider: provider.name,
        keyLabel: keyRecord.label,
        status: result.status,
        failureScope: failure.scope,
        failureKind: failure.kind,
        contextOverflow: failure.kind === 'context',
        reason: String(result.error || 'Upstream request failed').slice(0, 300)
      };
      attempts.push(attempt);
      logError(candidate, provider, keyRecord, result.status, failure.kind, result.error);
      otherFailures += failure.kind === 'context' ? 0 : 1;
      if (failure.kind === 'context') contextFailures++;

      if (turnState) {
        const failedEndpoint = failure.endpointScope === 'provider'
          ? `${candidate.providerId}:*`
          : endpointIdentity(candidate.providerId, keyRecord.id);
        if (failure.scope === 'endpoint') turnState.failedEndpoints.add(failedEndpoint);
        if (failure.scope === 'model') {
          turnState.unavailableModels.add(identity);
          if (failure.kind === 'context') turnState.contextLimitedModels.add(identity);
        }
        turnState.lastTouched = Date.now();
      }

      // The provider rejected this request (400/422 or another 4xx). Other keys of the same model
      // would reject it too, but another model may accept it, so move on to the next model.
      if (failure.scope === 'request') {
        requestFailures++;
        lastRequestError = String(result.error || 'invalid request');
        console.error(`[FAILOVER] ${group} | ${candidate.displayName} (${provider.name}) rejected the request (HTTP ${result.status}), trying the next model: ${lastRequestError.slice(0, 300)}`);
        break;
      }

      if (failure.kind === 'auth') {
        markKeyStatus(keyRecord.id, 'Invalid', result.error);
        continue;
      }
      if (failure.kind === 'rate_limit') {
        if (result.headers) recordRateLimits(candidate.providerId, keyRecord.id, result.headers);
        markKeyStatus(keyRecord.id, 'Rate-Limited', result.error, 60 * 1000);
        continue;
      }

      if (failure.scope === 'model') {
        if (failure.kind === 'unavailable') {
          recordCircuitFailure(modelCooldownKey);
        }
        break;
      }

      if (failure.endpointScope === 'provider') {
        recordCircuitFailure(modelCooldownKey);
        recordCircuitFailure(candidate.providerId);
        break;
      }

      console.error(`[FAILOVER] ${group} | ${candidate.displayName} (${provider.name}) -> HTTP ${result.status}: ${String(result.error).slice(0, 300)}`);
      continue;
    }
  }

  function summarizeAttemptReason(a) {
    const raw = String(a.reason || '');
    if (a.contextOverflow) return 'context window exceeded';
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

  // Every model that was reached rejected the request itself: report it as a bad request (400).
  if (requestFailures > 0 && requestFailures === otherFailures) {
    return {
      ok: false,
      group,
      requestInvalid: true,
      summaryMessage: `Every model in ${group} rejected the request. Last error: ${lastRequestError.slice(0, 300)}`,
      attempts
    };
  }

  return {
    ok: false,
    group,
    summaryMessage: contextFailures > 0 && otherFailures === 0
      ? `The request is too large for every available model in ${group}. Shorten it or use a larger-context model.`
      : buildFailureSummary(group, attempts),
    attempts,
    contextTooLarge: contextFailures > 0 && otherFailures === 0
  };
}

export async function testProviderModelRequest({ providerId, apiKey, accountId, modelId, message }) {
  const provider = getProvider(providerId);
  if (!provider) return { ok: false, status: 400, error: `Unknown provider: ${providerId}` };
  if (provider.retired) return { ok: false, status: 400, error: 'This provider is retired.' };
  if (provider.requiresAccountId && !String(accountId || '').trim()) {
    return { ok: false, status: 400, error: `${provider.name} requires an account ID.` };
  }

  const result = await invokeAdapter({
    provider,
    apiKey: String(apiKey || '').trim(),
    accountId,
    modelId: String(modelId || '').trim(),
    payload: { messages: [{ role: 'user', content: String(message || '') }], max_tokens: 512 },
    stream: false
  });
  if (!result.ok) return result;

  const content = result.data?.choices?.[0]?.message?.content;
  const output = typeof content === 'string'
    ? content
    : Array.isArray(content)
      ? content.filter((part) => typeof part?.text === 'string').map((part) => part.text).join('\n')
      : '';
  return { ok: true, output, usage: result.data?.usage || null };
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
  if (provider.retired) return { ok: false, status: 410, error: 'This provider is retired.' };

  const trimmedKey = String(apiKey || '').trim();
  const trimmedAccountId = String(accountId || '').trim();

  if (provider.requiresAccountId && !trimmedAccountId) {
    return { ok: false, status: 400, error: 'Cloudflare Account ID is required to test this key.' };
  }

  const resolvedBaseUrl = resolveProviderUrl(provider, trimmedAccountId);

  // 1. Try provider's /models endpoint first
  try {
    if (providerId === 'cohere') {
      const res = await fetch('https://api.cohere.com/v1/models?endpoint=chat&page_size=1', {
        headers: { Authorization: `Bearer ${trimmedKey}`, Accept: 'application/json' }
      });
      if (res.ok) return { ok: true, status: 200 };
      if ([401, 403, 429, 498].includes(res.status)) {
        const errTxt = await res.text().catch(() => res.statusText);
        return { ok: false, status: res.status, error: errTxt };
      }
    } else if (providerId === 'gemini') {
      const res = await fetch('https://generativelanguage.googleapis.com/v1beta/models', {
        headers: { 'x-goog-api-key': trimmedKey, Accept: 'application/json' }
      });
      if (res.ok) return { ok: true, status: 200 };
      if (res.status === 400 || res.status === 401 || res.status === 403 || res.status === 429) {
        const errTxt = await res.text().catch(() => res.statusText);
        return { ok: false, status: res.status === 400 ? 401 : res.status, error: errTxt };
      }
    } else if (!['openrouter', 'kilo', 'ovhcloud'].includes(providerId) && resolvedBaseUrl.includes('/chat/completions')) {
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
    kilo: 'kilo-auto/free',
    cohere: 'command-a-plus-05-2026',
    ovhcloud: 'qwen-3-5-397b',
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
