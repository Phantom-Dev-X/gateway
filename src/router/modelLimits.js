import crypto from 'node:crypto';
import { resolveProviderUrl } from '../config/providers.js';

const catalogCache = new Map();
const CATALOG_TTL_MS = 15 * 60 * 1000;
const FAILED_CATALOG_TTL_MS = 30 * 1000;
const CATALOG_TIMEOUT_MS = 3000;
const DEFAULT_OUTPUT_RESERVE = 4096;
const INPUT_SAFETY_RATIO = 0.03;

function positiveInt(...values) {
  for (const value of values) {
    const number = Number(value);
    if (Number.isSafeInteger(number) && number > 0) return number;
  }
  return null;
}

function contextSize(...values) {
  const direct = positiveInt(...values);
  if (direct) return direct;
  for (const value of values) {
    const match = /^(\d+(?:\.\d+)?)\s*k$/i.exec(String(value || '').trim());
    if (match) return Math.round(Number(match[1]) * 1000);
  }
  return null;
}

function modelIdentifier(value) {
  return String(value || '').trim().replace(/^models\//i, '');
}

function normalizeModelId(value) {
  return String(value || '').trim().toLowerCase().replace(/^models\//, '');
}

function modelRecords(body) {
  if (Array.isArray(body)) return body;
  if (Array.isArray(body?.data)) return body.data;
  if (Array.isArray(body?.models)) return body.models;
  if (Array.isArray(body?.result)) return body.result;
  return [];
}

export function parseProviderModelList(body) {
  const models = [];
  for (const record of modelRecords(body)) {
    if (!record || typeof record !== 'object') continue;
    const id = modelIdentifier(record.id || record.name || record.modelId || record.model);
    if (!id) continue;
    const capabilities = record.metadata?.model_specs?.capabilities || {};
    const params = record.metadata?.model_specs?.model_parameters?.params || {};
    const category = String(record.category || record.category_v2 || '');
    const contextWindow = contextSize(
      record.context_length,
      record.context_window,
      record.max_model_len,
      record.max_context_length,
      record.maxContextLength,
      record.contextWindow,
      record.context_size,
      record.limits?.context,
      params.context_size_k ? Number(params.context_size_k) * 1000 : null,
      record.metadata?.context
    );
    const maxInputTokens = positiveInt(
      record.max_prompt_tokens,
      record.inputTokenLimit,
      record.max_input_tokens,
      record.maxInputTokens,
      record.limits?.input
    );
    const maxOutputTokens = positiveInt(
      record.max_completion_tokens,
      record.outputTokenLimit,
      record.max_output_tokens,
      record.max_output_length,
      record.maxOutputTokens,
      record.top_provider?.max_completion_tokens,
      record.limits?.output,
      record.max_tokens,
      params.max_output_token_k ? Number(params.max_output_token_k) * 1000 : null
    );
    const rawEndpoints = record.endpoints || record.supportedGenerationMethods;
    const endpoints = Array.isArray(rawEndpoints)
      ? rawEndpoints.map(String)
      : /llm|text generation/i.test(category) || capabilities.function_calling
        ? ['chat']
        : [];
    const outputModalities = record.architecture?.output_modalities || record.output_modalities || record.modalities?.output || capabilities.output_modality || [];
    const features = Array.isArray(record.features) ? record.features.map(String) : [];
    for (const [name, value] of Object.entries(capabilities)) if (value === true && !features.includes(name)) features.push(name);
    models.push({
      id,
      name: String(record.display_name || record.displayName || record.name || record.id || id),
      contextWindow,
      maxInputTokens,
      maxOutputTokens,
      endpoints,
      outputModalities: Array.isArray(outputModalities) ? outputModalities.map(String) : [],
      features,
      category,
      available: record.available !== false
    });
  }
  return models;
}

export function parseModelCatalog(body) {
  return new Map(parseProviderModelList(body)
    .filter((model) => model.contextWindow || model.maxInputTokens || model.maxOutputTokens)
    .map(({ id, contextWindow, maxInputTokens, maxOutputTokens }) => [normalizeModelId(id), { contextWindow, maxInputTokens, maxOutputTokens }]));
}

function catalogUrl(provider, accountId) {
  if (provider.id === 'gemini') return 'https://generativelanguage.googleapis.com/v1beta/models';
  if (provider.id === 'kilo') return 'https://ai-gateway.kilo.ai/api/v1/models';
  if (provider.id === 'cohere') return 'https://api.cohere.com/v1/models?endpoint=chat&page_size=1000';
  if (provider.id === 'ovhcloud') return 'https://catalog.endpoints.ai.ovh.net/rest/v1/models_v2';
  const baseUrl = resolveProviderUrl(provider, accountId)
    .replace(/\/chat\/completions\/?$/, '/models');
  return baseUrl.endsWith('/models') ? baseUrl : null;
}

function modelMatches(catalogId, modelId) {
  const left = normalizeModelId(catalogId);
  const right = normalizeModelId(modelId);
  return left === right || left.endsWith(`/${right}`) || right.endsWith(`/${left}`);
}

async function getCatalog({ provider, apiKey, accountId }, strict = false) {
  const url = catalogUrl(provider, accountId);
  if (!url) {
    if (strict) throw new Error('This provider does not expose a model catalog endpoint.');
    return [];
  }
  const keyHash = crypto.createHash('sha256').update(String(apiKey || '')).digest('hex').slice(0, 16);
  const cacheKey = `${provider.id}:${url}:${keyHash}`;
  const cached = catalogCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    if (strict && cached.error) throw new Error(cached.error);
    return cached.models;
  }

  const headers = { Accept: 'application/json' };
  if (apiKey && provider.id === 'gemini') headers['x-goog-api-key'] = apiKey;
  else if (apiKey && provider.id !== 'kilo' && provider.id !== 'ovhcloud') headers.Authorization = `Bearer ${apiKey}`;

  try {
    const response = await fetch(url, { headers, signal: AbortSignal.timeout(CATALOG_TIMEOUT_MS) });
    if (!response.ok) throw new Error(`Model catalog request failed (HTTP ${response.status}).`);
    const models = parseProviderModelList(await response.json());
    catalogCache.set(cacheKey, { models, expiresAt: Date.now() + CATALOG_TTL_MS });
    return models;
  } catch (error) {
    const message = String(error?.message || 'Model catalog request failed.');
    catalogCache.set(cacheKey, { models: [], error: message, expiresAt: Date.now() + FAILED_CATALOG_TTL_MS });
    if (strict) throw new Error(message);
    return [];
  }
}

export async function getProviderModels(options) {
  return getCatalog(options, true);
}

export async function getModelLimits({ provider, candidate, apiKey, accountId }) {
  const catalog = await getCatalog({ provider, apiKey, accountId });
  let discovered = catalog.find((model) => modelMatches(model.id, candidate.modelId));
  discovered ||= {};
  return {
    contextWindow: positiveInt(candidate.contextWindow, discovered.contextWindow),
    maxInputTokens: positiveInt(candidate.maxInputTokens, discovered.maxInputTokens),
    maxOutputTokens: positiveInt(candidate.maxOutputTokens, discovered.maxOutputTokens)
  };
}

export function getInputBudget(limits, payload) {
  const contextWindow = positiveInt(limits.contextWindow);
  const maxInputTokens = positiveInt(limits.maxInputTokens);
  const maxOutputTokens = positiveInt(limits.maxOutputTokens);
  const requestedOutput = positiveInt(payload.max_tokens, payload.max_completion_tokens) || DEFAULT_OUTPUT_RESERVE;
  const outputCap = maxOutputTokens || contextWindow;
  const outputTokens = outputCap ? Math.min(requestedOutput, outputCap) : null;
  const possibleInputBudgets = [
    maxInputTokens,
    contextWindow ? contextWindow - (outputTokens || DEFAULT_OUTPUT_RESERVE) : null
  ].filter((value) => value !== null);
  if (possibleInputBudgets.length === 0) return { inputBudget: null, outputTokens };
  const rawInputBudget = Math.min(...possibleInputBudgets);
  if (rawInputBudget <= 0) return { inputBudget: 0, outputTokens };
  const margin = Math.max(256, Math.ceil(rawInputBudget * INPUT_SAFETY_RATIO));
  return { inputBudget: Math.max(1, rawInputBudget - margin), outputTokens };
}

export function isContextOverflowError(status, error) {
  if (status !== 400 && status !== 413 && status !== 422) return false;
  return /context(?: window| length| limit)|prompt.{0,40}(?:too long|too large|exceed)|(?:too many|exceed(?:s|ed|ing)?).{0,40}tokens|token.{0,40}(?:limit|maximum|exceed)|maximum.{0,40}context/i.test(String(error || ''));
}

/**
 * A client that wants room for long replies (Kairo: whole plans, file contents) sends
 * gateway_output_tokens. The input budget is still computed with the normal reserve, so no model
 * is skipped for it; the reply limit is then raised as far as this model allows: its output cap,
 * and what is left of its context window after the estimated input (with a safety margin).
 * Returns the new max_tokens, or null to keep the current one. Groq (TPM limits) and GonkaRouter
 * (fixed 4096 cap) keep theirs; models with unknown limits are left alone.
 */
export function preferredOutputTokens({ preferred, providerId, limits = {}, estimatedInput, current }) {
  const want = positiveInt(preferred);
  if (!want || providerId === 'groq' || providerId === 'gonkarouter') return null;
  const cap = positiveInt(limits.maxOutputTokens);
  const contextWindow = positiveInt(limits.contextWindow);
  if (!cap && !contextWindow) return null;
  let value = Math.min(want, 65536);
  if (cap) value = Math.min(value, cap);
  if (contextWindow) value = Math.min(value, contextWindow - (positiveInt(estimatedInput) || 0) - Math.max(1024, Math.ceil(contextWindow * 0.05)));
  const floor = positiveInt(current) || 0;
  return value > floor ? value : null;
}
