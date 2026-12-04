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
  cohere: {
    id: 'cohere',
    name: 'Cohere',
    baseUrl: 'https://api.cohere.ai/compatibility/v1/chat/completions',
    defaultModelId: 'command-a-plus-05-2026',
    prefixes: ['cohere_'],
    autoDetected: true,
    adapter: 'openai',
    docsUrl: 'https://dashboard.cohere.com/api-keys'
  },
  nvidia: {
    id: 'nvidia',
    name: 'NVIDIA Build',
    baseUrl: 'https://integrate.api.nvidia.com/v1/chat/completions',
    defaultModelId: 'nvidia/nemotron-3.5-lightning-30b-a3b',
    prefixes: ['nvapi-'],
    autoDetected: true,
    adapter: 'openai',
    docsUrl: 'https://build.nvidia.com/'
  },
  hetzner: {
    id: 'hetzner',
    name: 'Hetzner Inference (experimental)',
    baseUrl: 'https://inference.hetzner.com/v1/chat/completions',
    defaultModelId: 'zai-org/GLM-5.3-Flash',
    prefixes: [],
    autoDetected: false,
    adapter: 'openai',
    docsUrl: 'https://docs.hetzner.com/ai/inference-api/api-usage/text-generation/',
    temporary: true
  },
  ovhcloud: {
    id: 'ovhcloud',
    name: 'OVHcloud AI Endpoints',
    baseUrl: 'https://oai.endpoints.kepler.ai.cloud.ovh.net/v1/chat/completions',
    defaultModelId: 'qwen-3-5-397b',
    prefixes: [],
    autoDetected: false,
    adapter: 'openai',
    docsUrl: 'https://docs.ovhcloud.com/en/guides/public-cloud/ai-machine-learning/ai-endpoints-getting-started/'
  },
  gonkarouter: {
    id: 'gonkarouter',
    name: 'GonkaRouter',
    baseUrl: 'https://api.gonkarouter.io/v1/chat/completions',
    defaultModelId: 'zai-org/GLM-5.3-Flash',
    // Keys are plain "sk-…", which would clash with other OpenAI-style keys: choose it manually.
    prefixes: [],
    autoDetected: false,
    adapter: 'openai',
    docsUrl: 'https://gonkarouter.io/docs'
  },
  gonkabroker: {
    id: 'gonkabroker',
    name: 'Gonka Broker',
    baseUrl: 'https://proxy.gonkabroker.com/v1/chat/completions',
    defaultModelId: 'zai-org/GLM-5.3-Flash',
    prefixes: ['gnk-prx-', 'gnk-prx_'],
    autoDetected: true,
    adapter: 'openai',
    docsUrl: 'https://docs.gonkabroker.com/'
  },
  kilo: {
    id: 'kilo',
    name: 'Kilo Code',
    baseUrl: 'https://ai-gateway.kilo.ai/api/v1/chat/completions',
    defaultModelId: 'kilo-auto/free',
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
    { id: 'opus-kilo-main', providerId: 'kilo', modelId: 'particle-ai/particle-1:free', displayName: 'Kilo main: Particle-1 (free)', enabled: true },
    { id: 'opus-kilo-backup', providerId: 'kilo', modelId: 'nvidia/nemotron-3-ultra-550b-a55b:free', displayName: 'Kilo backup: Nemotron 3 Ultra (free)', enabled: true },
    { id: 'opus-cohere-main', providerId: 'cohere', modelId: 'command-a-plus-05-2026', displayName: 'Cohere main: Command A+', enabled: true },
    { id: 'opus-cohere-backup', providerId: 'cohere', modelId: 'command-a-reasoning-08-2025', displayName: 'Cohere backup: Command A Reasoning', enabled: true },
    { id: 'opus-nvidia-main', providerId: 'nvidia', modelId: 'nvidia/nemotron-3-ultra-550b-a55b', displayName: 'NVIDIA main: Nemotron 3 Ultra 550B', enabled: true },
    { id: 'opus-nvidia-backup', providerId: 'nvidia', modelId: 'moonshotai/kimi-k3.1-pro', displayName: 'NVIDIA backup: Kimi K3.1 Pro', enabled: true },
    { id: 'opus-gonkarouter-main', providerId: 'gonkarouter', modelId: 'MiniMaxAI/MiniMax-M2.7', displayName: 'GonkaRouter main: MiniMax M2.7', enabled: true, contextWindow: 200000, maxOutputTokens: 4096 },
    { id: 'opus-gonkarouter-backup', providerId: 'gonkarouter', modelId: 'deepseek-ai/DeepSeek-V4-Flash-0731', displayName: 'GonkaRouter backup: DeepSeek V4 Flash', enabled: true, contextWindow: 200000, maxOutputTokens: 4096 },
    { id: 'opus-gonkabroker-main', providerId: 'gonkabroker', modelId: 'MiniMaxAI/MiniMax-M2.7', displayName: 'Gonka Broker main: MiniMax M2.7', enabled: true, contextWindow: 204800, maxOutputTokens: 16384 },
    { id: 'opus-gonkabroker-backup', providerId: 'gonkabroker', modelId: 'zai-org/GLM-5.3-Flash', displayName: 'Gonka Broker backup: GLM-5.3 Flash', enabled: true, contextWindow: 400000, maxOutputTokens: 16384 }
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
    { id: 'sonnet-kilo-main', providerId: 'kilo', modelId: 'baidu/ernie-5.5-flash-preview:free', displayName: 'Kilo main: ERNIE 5.5 Flash (free)', enabled: true },
    { id: 'sonnet-kilo-backup', providerId: 'kilo', modelId: 'nvidia/nemotron-3.5-super-vl:free', displayName: 'Kilo backup: Nemotron Super VL (free)', enabled: true },
    { id: 'sonnet-cohere-main', providerId: 'cohere', modelId: 'command-a-03-2025', displayName: 'Cohere main: Command A', enabled: true },
    { id: 'sonnet-cohere-backup', providerId: 'cohere', modelId: 'command-r-plus-08-2024', displayName: 'Cohere backup: Command R+', enabled: true },
    { id: 'sonnet-nvidia-main', providerId: 'nvidia', modelId: 'nvidia/nemotron-3.5-super-vl-120b-a12b', displayName: 'NVIDIA main: Nemotron 3.5 Super VL 120B', enabled: true },
    { id: 'sonnet-nvidia-backup', providerId: 'nvidia', modelId: 'z-ai/glm-5.3-flash', displayName: 'NVIDIA backup: GLM-5.3 Flash', enabled: true },
    { id: 'sonnet-gonkarouter-main', providerId: 'gonkarouter', modelId: 'deepseek-ai/DeepSeek-V4-Flash-0731', displayName: 'GonkaRouter main: DeepSeek V4 Flash', enabled: true, contextWindow: 200000, maxOutputTokens: 4096 },
    { id: 'sonnet-gonkarouter-backup', providerId: 'gonkarouter', modelId: 'MiniMaxAI/MiniMax-M2.7', displayName: 'GonkaRouter backup: MiniMax M2.7', enabled: true, contextWindow: 200000, maxOutputTokens: 4096 },
    { id: 'sonnet-gonkabroker-main', providerId: 'gonkabroker', modelId: 'deepseek-ai/DeepSeek-V4-Flash-0731', displayName: 'Gonka Broker main: DeepSeek V4 Flash', enabled: true, contextWindow: 400000, maxOutputTokens: 16384 }
  ],
  HAIKU: [
    { id: 'haiku-1', providerId: 'gemini', modelId: 'gemini-3.5-flash-lite', displayName: 'Gemini 3.5 Flash-Lite', enabled: true },
    { id: 'haiku-3', providerId: 'openrouter', modelId: 'google/gemma-4-31b-it:free', displayName: 'OpenRouter Gemma 4 31B (:free)', enabled: true },
    { id: 'haiku-4', providerId: 'github', modelId: 'gpt-4o-mini', displayName: 'GitHub GPT-4o-mini', enabled: true },
    { id: 'haiku-5', providerId: 'cerebras', modelId: 'llama3.1-8b', displayName: 'Cerebras Llama 3.1 8B', enabled: true },
    { id: 'haiku-cf-1', providerId: 'cloudflare', modelId: '@cf/openai/gpt-oss-20b', displayName: 'Cloudflare GPT-OSS 20B', enabled: true },
    { id: 'haiku-cf-2', providerId: 'cloudflare', modelId: '@cf/zai-org/glm-4.7-flash', displayName: 'Cloudflare GLM-4.7 Flash', enabled: true },
    { id: 'haiku-cf-3', providerId: 'cloudflare', modelId: '@cf/meta/llama-4-scout-17b-16e-instruct', displayName: 'Cloudflare Llama 4 Scout 17B', enabled: true },
    { id: 'haiku-kilo-main', providerId: 'kilo', modelId: 'nvidia/nemotron-3.5-lightning:free', displayName: 'Kilo main: Nemotron Lightning (free)', enabled: true },
    { id: 'haiku-kilo-backup', providerId: 'kilo', modelId: 'liquid/lfm-3-1.7b:free', displayName: 'Kilo backup: LFM3 1.7B (free)', enabled: true },
    { id: 'haiku-cohere-main', providerId: 'cohere', modelId: 'north-mini-code-1.0', displayName: 'Cohere main: North Mini Code', enabled: true },
    { id: 'haiku-cohere-backup', providerId: 'cohere', modelId: 'command-r7b-12-2024', displayName: 'Cohere backup: Command R7B', enabled: true },
    { id: 'haiku-nvidia-main', providerId: 'nvidia', modelId: 'nvidia/nemotron-3.5-lightning-30b-a3b', displayName: 'NVIDIA main: Nemotron 3.5 Lightning 30B', enabled: true },
    { id: 'haiku-nvidia-backup', providerId: 'nvidia', modelId: 'nvidia/nemotron-3.5-bolt-e4b', displayName: 'NVIDIA backup: Nemotron 3.5 Bolt E4B', enabled: true },
    { id: 'haiku-gonkarouter-main', providerId: 'gonkarouter', modelId: 'zai-org/GLM-5.3-Flash', displayName: 'GonkaRouter main: GLM-5.3 Flash', enabled: true, contextWindow: 200000, maxOutputTokens: 4096 },
    { id: 'haiku-gonkarouter-backup', providerId: 'gonkarouter', modelId: 'deepseek-ai/DeepSeek-V4-Flash-0731', displayName: 'GonkaRouter backup: DeepSeek V4 Flash', enabled: true, contextWindow: 200000, maxOutputTokens: 4096 }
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
