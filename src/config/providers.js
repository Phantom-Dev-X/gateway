export const BUILTIN_PROVIDERS = {
  gemini: {
    id: 'gemini',
    name: 'Google Gemini',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions',
    prefixes: ['AIzaSy', 'AQ.'],
    autoDetected: true,
    adapter: 'gemini',
    docsUrl: 'https://aistudio.google.com/apikey'
  },
  groq: {
    id: 'groq',
    name: 'Groq',
    baseUrl: 'https://api.groq.com/openai/v1/chat/completions',
    prefixes: ['gsk_'],
    autoDetected: true,
    adapter: 'openai',
    docsUrl: 'https://console.groq.com/keys'
  },
  openrouter: {
    id: 'openrouter',
    name: 'OpenRouter',
    baseUrl: 'https://openrouter.ai/api/v1/chat/completions',
    prefixes: ['sk-or-'],
    autoDetected: true,
    adapter: 'openai',
    extraHeaders: {
      'HTTP-Referer': 'http://localhost:4000',
      'X-Title': 'Studio Index AI Gateway'
    },
    docsUrl: 'https://openrouter.ai/keys'
  },
  cerebras: {
    id: 'cerebras',
    name: 'Cerebras',
    baseUrl: 'https://api.cerebras.ai/v1/chat/completions',
    prefixes: ['csk-'],
    autoDetected: true,
    adapter: 'openai',
    docsUrl: 'https://cloud.cerebras.ai/'
  },
  github: {
    id: 'github',
    name: 'GitHub Models (RETIRED Jul 2026)',
    baseUrl: 'https://models.inference.ai.azure.com/chat/completions',
    prefixes: ['ghp_', 'github_pat_'],
    autoDetected: false,
    adapter: 'openai',
    docsUrl: 'https://github.com/marketplace/models',
    retired: true
  },
  mistral: {
    id: 'mistral',
    name: 'Mistral',
    baseUrl: 'https://api.mistral.ai/v1/chat/completions',
    prefixes: [],
    autoDetected: false,
    adapter: 'openai',
    docsUrl: 'https://console.mistral.ai/api-keys'
  },
  codestral: {
    id: 'codestral',
    name: 'Codestral',
    baseUrl: 'https://codestral.mistral.ai/v1/chat/completions',
    prefixes: [],
    autoDetected: false,
    adapter: 'openai',
    docsUrl: 'https://console.mistral.ai/codestral'
  },
  sambanova: {
    id: 'sambanova',
    name: 'SambaNova',
    baseUrl: 'https://api.sambanova.ai/v1/chat/completions',
    prefixes: [],
    autoDetected: false,
    adapter: 'openai',
    docsUrl: 'https://cloud.sambanova.ai/apis'
  },
  cloudflare: {
    id: 'cloudflare',
    name: 'Cloudflare Workers AI',
    baseUrl: 'https://api.cloudflare.com/client/v4/accounts/{accountId}/ai/v1/chat/completions',
    prefixes: ['cfut_'],
    autoDetected: true,
    requiresAccountId: true,
    adapter: 'openai',
    docsUrl: 'https://dash.cloudflare.com/?to=/:account/ai/workers-ai'
  },
  kilo: {
    id: 'kilo',
    name: 'Kilo Code',
    baseUrl: 'https://ai-gateway.kilo.ai/api/v1/chat/completions',
    prefixes: [],
    autoDetected: false,
    adapter: 'openai',
    docsUrl: 'https://kilo.ai'
  }
};

export const GROQ_PLAN_MODELS = {
  OPUS: { providerId: 'groq', modelId: 'openai/gpt-oss-120b', displayName: 'Groq GPT-OSS 120B (Plan)' },
  SONNET: { providerId: 'groq', modelId: 'qwen/qwen3.8-27b', displayName: 'Groq Qwen 3.8 27B (Plan)' },
  HAIKU: { providerId: 'groq', modelId: 'openai/gpt-oss-20b', displayName: 'Groq GPT-OSS 20B (Plan)' }
};

export const DEFAULT_GROUPS = {
  OPUS: [
    { id: 'opus-1', providerId: 'gemini', modelId: 'gemini-3-flash-preview', displayName: 'Gemini 3 Flash Preview', enabled: true },
    { id: 'opus-3', providerId: 'openrouter', modelId: 'nvidia/nemotron-3-ultra-550b-a55b:free', displayName: 'OpenRouter Nemotron 3 Ultra 550B (:free)', enabled: true },
    { id: 'opus-4', providerId: 'sambanova', modelId: 'DeepSeek-R1', displayName: 'SambaNova DeepSeek R1', enabled: true },
    { id: 'opus-4b', providerId: 'sambanova', modelId: 'GLM-5.3', displayName: 'SambaNova GLM-5.3', enabled: true },
    { id: 'opus-5', providerId: 'mistral', modelId: 'mistral-large-latest', displayName: 'Mistral Large', enabled: true },
    { id: 'opus-cf-1', providerId: 'cloudflare', modelId: '@cf/openai/gpt-oss-120b', displayName: 'Cloudflare GPT-OSS 120B', enabled: true },
    { id: 'opus-cf-2', providerId: 'cloudflare', modelId: '@cf/meta/llama-3.3-70b-instruct-fp8-fast', displayName: 'Cloudflare Llama 3.3 70B', enabled: true },
    { id: 'opus-kilo-1', providerId: 'kilo', modelId: 'kilo-code', displayName: 'Kilo Code', enabled: true }
  ],
  SONNET: [
    { id: 'sonnet-1', providerId: 'gemini', modelId: 'gemini-3-flash-preview', displayName: 'Gemini 3 Flash Preview', enabled: true },
    { id: 'sonnet-3', providerId: 'codestral', modelId: 'codestral-latest', displayName: 'Mistral Codestral', enabled: true },
    { id: 'sonnet-2', providerId: 'groq', modelId: 'qwen/qwen3.8-27b', displayName: 'Groq Qwen 3.8 27B', enabled: true },
    { id: 'sonnet-4', providerId: 'openrouter', modelId: 'google/gemma-4-31b-it:free', displayName: 'OpenRouter Gemma 4 31B (:free)', enabled: true },
    { id: 'sonnet-5', providerId: 'github', modelId: 'gpt-4o', displayName: 'GitHub GPT-4o', enabled: true },
    { id: 'sonnet-6', providerId: 'cerebras', modelId: 'llama-3.3-70b', displayName: 'Cerebras Llama 3.3 70B', enabled: true },
    { id: 'sonnet-cf-1', providerId: 'cloudflare', modelId: '@cf/qwen/qwen3.8-27b', displayName: 'Cloudflare Qwen 3.8 27B', enabled: true },
    { id: 'sonnet-cf-2', providerId: 'cloudflare', modelId: '@cf/qwen/qwen2.5-coder-32b-instruct', displayName: 'Cloudflare Qwen 2.5 Coder 32B', enabled: true },
    { id: 'sonnet-cf-3', providerId: 'cloudflare', modelId: '@cf/google/gemma-4-26b-a4b-it', displayName: 'Cloudflare Gemma 4 26B', enabled: true },
    { id: 'sonnet-kilo-1', providerId: 'kilo', modelId: 'kilo-code', displayName: 'Kilo Code', enabled: true }
  ],
  HAIKU: [
    { id: 'haiku-1', providerId: 'gemini', modelId: 'gemini-3.5-flash-lite', displayName: 'Gemini 3.5 Flash-Lite', enabled: true },
    { id: 'haiku-3', providerId: 'openrouter', modelId: 'google/gemma-4-31b-it:free', displayName: 'OpenRouter Gemma 4 31B (:free)', enabled: true },
    { id: 'haiku-4', providerId: 'github', modelId: 'gpt-4o-mini', displayName: 'GitHub GPT-4o-mini', enabled: true },
    { id: 'haiku-5', providerId: 'cerebras', modelId: 'llama3.1-8b', displayName: 'Cerebras Llama 3.1 8B', enabled: true },
    { id: 'haiku-cf-1', providerId: 'cloudflare', modelId: '@cf/openai/gpt-oss-20b', displayName: 'Cloudflare GPT-OSS 20B', enabled: true },
    { id: 'haiku-cf-2', providerId: 'cloudflare', modelId: '@cf/zai-org/glm-4.7-flash', displayName: 'Cloudflare GLM-4.7 Flash', enabled: true },
    { id: 'haiku-cf-3', providerId: 'cloudflare', modelId: '@cf/meta/llama-4-scout-17b-16e-instruct', displayName: 'Cloudflare Llama 4 Scout 17B', enabled: true }
  ]
};

export const GROUP_DESCRIPTIONS = {
  OPUS: 'Architecture & Hard Debugging',
  SONNET: 'Everyday React / Tailwind / Supabase',
  HAIKU: 'Fast Simple Tasks'
};

/**
 * Smart prefix auto-detection for API keys.
 */
export function detectProviderByPrefix(apiKey = '') {
  const trimmed = String(apiKey).trim();
  if (!trimmed) return null;

  for (const provider of Object.values(BUILTIN_PROVIDERS)) {
    for (const prefix of provider.prefixes) {
      if (trimmed.startsWith(prefix)) {
        return provider.id;
      }
    }
  }
  return null;
}

/**
 * Smart model name mapping:
 * Any model string containing opus -> OPUS, sonnet -> SONNET, haiku -> HAIKU.
 * Unrecognized model strings default to SONNET so clients never fail on model names.
 */
export function resolveModelGroup(requestedModel = '') {
  const normalized = String(requestedModel).trim().toLowerCase();
  if (normalized.includes('opus')) return 'OPUS';
  if (normalized.includes('haiku')) return 'HAIKU';
  if (normalized.includes('sonnet')) return 'SONNET';
  return 'SONNET';
}