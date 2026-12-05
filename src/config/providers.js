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
    accountIdLabel: 'Cloudflare Account ID',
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
  ollama: {
    id: 'ollama',
    name: 'Ollama Cloud',
    baseUrl: 'https://ollama.com/v1/chat/completions',
    defaultModelId: 'deepseek-v4.1-flash',
    prefixes: [],
    autoDetected: false,
    adapter: 'openai',
    docsUrl: 'https://ollama.com/settings/keys'
  },
  alibaba: {
    id: 'alibaba',
    name: 'Alibaba Cloud Model Studio (Singapore)',
    // Legacy international host: works with any Singapore key. With a Workspace ID the
    // recommended workspace host is used instead (keys are bound to their region).
    baseUrl: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1/chat/completions',
    accountBaseUrl: 'https://{accountId}.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1/chat/completions',
    accountIdLabel: 'Workspace ID (optional)',
    accountIdPattern: '^[A-Za-z0-9-]{1,63}$',
    defaultModelId: 'qwen3.8-flash',
    // Keys are plain "sk-…": choose the provider manually.
    prefixes: [],
    autoDetected: false,
    adapter: 'openai',
    docsUrl: 'https://modelstudio.console.alibabacloud.com/'
  },
  vercel: {
    id: 'vercel',
    name: 'Vercel AI Gateway',
    baseUrl: 'https://ai-gateway.vercel.sh/v1/chat/completions',
    defaultModelId: 'nvidia/nemotron-3.5-lightning-free',
    prefixes: ['vck_'],
    autoDetected: true,
    adapter: 'openai',
    docsUrl: 'https://vercel.com/docs/ai-gateway'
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

/**
 * Each group: chat models (main models, failover in order) plus Groq "stage workers". Groq entries
 * never answer normal chat; they carry out approved plan stages first (see buildStagePlanCandidates).
 */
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
    { id: 'opus-gonkabroker-backup', providerId: 'gonkabroker', modelId: 'zai-org/GLM-5.3-Flash', displayName: 'Gonka Broker backup: GLM-5.3 Flash', enabled: true, contextWindow: 400000, maxOutputTokens: 16384 },
    { id: 'opus-ollama-main', providerId: 'ollama', modelId: 'glm-5.4', displayName: 'Ollama main: GLM-5.4', enabled: true },
    { id: 'opus-ollama-backup', providerId: 'ollama', modelId: 'deepseek-v4-pro:0813', displayName: 'Ollama backup: DeepSeek V4 Pro', enabled: true },
    { id: 'opus-alibaba-main', providerId: 'alibaba', modelId: 'qwen4-max', displayName: 'Alibaba main: Qwen4-Max', enabled: true },
    { id: 'opus-alibaba-backup', providerId: 'alibaba', modelId: 'qwen3.8-max', displayName: 'Alibaba backup: Qwen3.8-Max', enabled: true },
    { id: 'opus-vercel-main', providerId: 'vercel', modelId: 'reflection/beam-contributor', displayName: 'Vercel main: Beam Contributor (free)', enabled: true },
    { id: 'opus-vercel-backup', providerId: 'vercel', modelId: 'moonshotai/kimi-k2.7-code', displayName: 'Vercel backup: Kimi K2.7 Code', enabled: true },
    { id: 'opus-groq-worker-1', providerId: 'groq', modelId: 'openai/gpt-oss-120b', displayName: 'Groq worker: GPT-OSS 120B', enabled: true },
    { id: 'opus-groq-worker-2', providerId: 'groq', modelId: 'qwen/qwen3.8-27b', displayName: 'Groq worker: Qwen 3.8 27B', enabled: true },
    { id: 'opus-groq-worker-3', providerId: 'groq', modelId: 'openai/gpt-oss-20b', displayName: 'Groq worker: GPT-OSS 20B', enabled: true }
  ],
  SONNET: [
    { id: 'sonnet-1', providerId: 'gemini', modelId: 'gemini-3-flash-preview', displayName: 'Gemini 3 Flash Preview', enabled: true },
    { id: 'sonnet-3', providerId: 'codestral', modelId: 'codestral-latest', displayName: 'Mistral Codestral', enabled: true },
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
    { id: 'sonnet-gonkabroker-main', providerId: 'gonkabroker', modelId: 'deepseek-ai/DeepSeek-V4-Flash-0731', displayName: 'Gonka Broker main: DeepSeek V4 Flash', enabled: true, contextWindow: 400000, maxOutputTokens: 16384 },
    { id: 'sonnet-ollama-main', providerId: 'ollama', modelId: 'kimi-k2.7-code', displayName: 'Ollama main: Kimi K2.7 Code', enabled: true },
    { id: 'sonnet-ollama-backup', providerId: 'ollama', modelId: 'minimax-m3', displayName: 'Ollama backup: MiniMax M3', enabled: true },
    { id: 'sonnet-alibaba-main', providerId: 'alibaba', modelId: 'qwen3.7-plus', displayName: 'Alibaba main: Qwen3.7-Plus', enabled: true },
    { id: 'sonnet-alibaba-backup', providerId: 'alibaba', modelId: 'qwen3-coder-plus', displayName: 'Alibaba backup: Qwen3-Coder-Plus', enabled: true },
    { id: 'sonnet-vercel-main', providerId: 'vercel', modelId: 'minimax/minimax-m3.1-flash', displayName: 'Vercel main: MiniMax M3.1 Flash', enabled: true },
    { id: 'sonnet-vercel-backup', providerId: 'vercel', modelId: 'xiaomi/mimo-v2.6-flash', displayName: 'Vercel backup: MiMo V2.6 Flash', enabled: true },
    { id: 'sonnet-2', providerId: 'groq', modelId: 'qwen/qwen3.8-27b', displayName: 'Groq worker: Qwen 3.8 27B', enabled: true },
    { id: 'sonnet-groq-worker-2', providerId: 'groq', modelId: 'openai/gpt-oss-120b', displayName: 'Groq worker: GPT-OSS 120B', enabled: true },
    { id: 'sonnet-groq-worker-3', providerId: 'groq', modelId: 'openai/gpt-oss-20b', displayName: 'Groq worker: GPT-OSS 20B', enabled: true }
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
    { id: 'haiku-gonkarouter-backup', providerId: 'gonkarouter', modelId: 'deepseek-ai/DeepSeek-V4-Flash-0731', displayName: 'GonkaRouter backup: DeepSeek V4 Flash', enabled: true, contextWindow: 200000, maxOutputTokens: 4096 },
    { id: 'haiku-ollama-main', providerId: 'ollama', modelId: 'deepseek-v4.1-flash', displayName: 'Ollama main: DeepSeek V4.1 Flash', enabled: true },
    { id: 'haiku-ollama-backup', providerId: 'ollama', modelId: 'glm-5.3-flash', displayName: 'Ollama backup: GLM-5.3 Flash', enabled: true },
    { id: 'haiku-alibaba-main', providerId: 'alibaba', modelId: 'qwen3.8-flash', displayName: 'Alibaba main: Qwen3.8-Flash', enabled: true },
    { id: 'haiku-alibaba-backup', providerId: 'alibaba', modelId: 'qwen3-coder-flash', displayName: 'Alibaba backup: Qwen3-Coder-Flash', enabled: true },
    { id: 'haiku-vercel-main', providerId: 'vercel', modelId: 'nvidia/nemotron-3.5-lightning-free', displayName: 'Vercel main: Nemotron 3.5 Lightning (free)', enabled: true },
    { id: 'haiku-vercel-backup', providerId: 'vercel', modelId: 'alibaba/qwen3.7-flash', displayName: 'Vercel backup: Qwen3.7 Flash', enabled: true },
    { id: 'haiku-groq-worker-1', providerId: 'groq', modelId: 'openai/gpt-oss-20b', displayName: 'Groq worker: GPT-OSS 20B', enabled: true },
    { id: 'haiku-groq-worker-2', providerId: 'groq', modelId: 'qwen/qwen3.8-27b', displayName: 'Groq worker: Qwen 3.8 27B', enabled: true },
    { id: 'haiku-groq-worker-3', providerId: 'groq', modelId: 'openai/gpt-oss-120b', displayName: 'Groq worker: GPT-OSS 120B', enabled: true }
  ]
};

/**
 * Image reading (vision): every image is turned into a text description first, and the chat models
 * get that description. Tried top to bottom (each model on every key of its provider) until one
 * answers; edited on the dashboard. Strongest image readers first, so the description is accurate.
 */
export const DEFAULT_VISION = [
  { id: 'vision-gemini-3-flash', providerId: 'gemini', modelId: 'gemini-3-flash-preview', displayName: 'Gemini 3 Flash', enabled: true },
  { id: 'vision-groq-qwen', providerId: 'groq', modelId: 'qwen/qwen3.8-27b', displayName: 'Groq Qwen 3.8 27B', enabled: true },
  { id: 'vision-nvidia-super-vl', providerId: 'nvidia', modelId: 'nvidia/nemotron-3.5-super-vl-120b-a12b', displayName: 'NVIDIA Nemotron 3.5 Super VL', enabled: true },
  { id: 'vision-openrouter-super-vl', providerId: 'openrouter', modelId: 'nvidia/nemotron-3.5-super-vl:free', displayName: 'OpenRouter Nemotron 3.5 Super VL (free)', enabled: true },
  { id: 'vision-kilo-super-vl', providerId: 'kilo', modelId: 'nvidia/nemotron-3.5-super-vl:free', displayName: 'Kilo Nemotron 3.5 Super VL (free)', enabled: true },
  { id: 'vision-openrouter-gemma', providerId: 'openrouter', modelId: 'google/gemma-4-31b-it:free', displayName: 'OpenRouter Gemma 4 31B (free)', enabled: true },
  { id: 'vision-mistral-small', providerId: 'mistral', modelId: 'mistral-small-latest', displayName: 'Mistral Small', enabled: true },
  { id: 'vision-cohere', providerId: 'cohere', modelId: 'command-a-vision-07-2025', displayName: 'Cohere Command A Vision', enabled: true },
  { id: 'vision-cloudflare-llama', providerId: 'cloudflare', modelId: '@cf/meta/llama-3.2-11b-vision-instruct', displayName: 'Cloudflare Llama 3.2 11B Vision', enabled: true },
  { id: 'vision-gemini-lite', providerId: 'gemini', modelId: 'gemini-3.5-flash-lite', displayName: 'Gemini 3.5 Flash-Lite', enabled: true }
];

export const GROUP_DESCRIPTIONS = {
  OPUS: 'Architecture & Hard Debugging',
  SONNET: 'Everyday React / Tailwind / Supabase',
  HAIKU: 'Fast Simple Tasks'
};

/**
 * The chat/completions URL for a key. Providers with {accountId} in the URL need the key's
 * account ID (Cloudflare); providers with accountBaseUrl use it only when one is given
 * (Alibaba's workspace host). IDs that don't match accountIdPattern are ignored.
 */
export function resolveProviderUrl(provider, accountId = '') {
  let id = String(accountId || '').trim();
  if (id && provider.accountIdPattern && !new RegExp(provider.accountIdPattern).test(id)) id = '';
  const template = id && provider.accountBaseUrl ? provider.accountBaseUrl : provider.baseUrl;
  return template.includes('{accountId}') ? template.replace('{accountId}', encodeURIComponent(id)) : template;
}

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
