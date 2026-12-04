const DEFAULT_TIMEOUT_MS = 45000;

function truncateDescriptions(node, maxLen = 120) {
  if (Array.isArray(node)) return node.map((n) => truncateDescriptions(n, maxLen));
  if (!node || typeof node !== 'object') return node;
  const out = {};
  for (const [k, v] of Object.entries(node)) {
    if (k === 'description' && typeof v === 'string' && v.length > maxLen) {
      out[k] = `${v.slice(0, maxLen)}...`;
    } else {
      out[k] = truncateDescriptions(v, maxLen);
    }
  }
  return out;
}

function compactForGroq(body) {
  const out = { ...body };

  if (Array.isArray(out.messages)) {
    out.messages = out.messages.map((m) => {
      if (m?.role === 'system' && typeof m.content === 'string' && m.content.length > 3000) {
        return { ...m, content: `${m.content.slice(0, 3000)}\n...[truncated]` };
      }
      return m;
    });
  }

  if (Array.isArray(out.tools)) {
    const filtered = out.tools
      .filter((t) => {
        const name = t?.function?.name || '';
        return !name.startsWith('mcp__plugins__') && !name.startsWith('mcp__skills__');
      })
      .map((t) => ({
        ...t,
        function: {
          ...t.function,
          description: typeof t.function?.description === 'string' && t.function.description.length > 120
            ? `${t.function.description.slice(0, 120)}...`
            : t.function?.description,
          parameters: t.function?.parameters ? truncateDescriptions(t.function.parameters, 120) : undefined
        }
      }));

    if (filtered.length > 0) {
      out.tools = filtered;
    } else {
      delete out.tools;
      delete out.tool_choice;
    }
  }

  return out;
}

/**
 * Provider-specific request fields that make reasoning ("thinking") come back in
 * the response so clients can stream it. Only fields documented by each provider
 * are added; anything unknown is left alone. Returns the list of added keys so a
 * 400 caused by them can be retried without them.
 */
export function applyReasoningParams(body, providerId, modelId = '') {
  const added = [];
  const id = String(modelId).toLowerCase();
  if (providerId === 'groq') {
    // gpt-oss returns `reasoning` by default. Qwen 3.x defaults to raw <think> text
    // (not allowed with tools) or no reasoning at all; ask for the parsed field.
    if (id.includes('qwen') && body.reasoning_format === undefined && body.include_reasoning === undefined) {
      body.reasoning_format = 'parsed'; added.push('reasoning_format');
      if (body.reasoning_effort === undefined && /qwen3\.[6-9]/.test(id)) { body.reasoning_effort = 'low'; added.push('reasoning_effort'); }
    }
  } else if (providerId === 'openrouter') {
    if (body.reasoning === undefined && body.include_reasoning === undefined) {
      body.reasoning = { exclude: false }; added.push('reasoning');
    }
  } else if (providerId === 'gemini') {
    // Gemini OpenAI-compat: thought summaries are opt-in.
    if (body.extra_body === undefined) {
      body.extra_body = { google: { thinking_config: { include_thoughts: true } } }; added.push('extra_body');
    }
  }
  return added;
}

/**
 * Calls any OpenAI-compatible chat/completions endpoint while preserving
 * tools, tool_choice, tool_calls, and tool role messages.
 */
/** OpenAI-compatible providers known to accept stream_options.include_usage. */
const STREAM_USAGE_PROVIDERS = new Set(['groq', 'openrouter', 'cerebras', 'kilo', 'gonkarouter', 'gonkabroker']);

export async function callOpenAICompat({
  provider,
  apiKey,
  accountId,
  modelId,
  payload,
  stream = false,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  options = {}
}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

function getModelMaxOutputTokens(providerId, modelId = '') {
  if (providerId === 'gemini') return 65536;
  if (providerId === 'groq') return 8192;
  // GonkaRouter silently clamps output to 4096 tokens; asking for less keeps the context math honest.
  if (providerId === 'gonkarouter') return 4096;
  if (modelId.includes('gpt-4o')) return 16384;
  return 16000;
}

  let upstreamBody = {
    ...payload,
    model: modelId,
    stream: Boolean(stream)
  };

  if (typeof upstreamBody.max_tokens === 'number') {
    const cap = getModelMaxOutputTokens(provider.id, modelId);
    upstreamBody.max_tokens = Math.min(Math.max(1, upstreamBody.max_tokens), cap);
  }

  // Avoid passing unsupported client-only fields
  delete upstreamBody.stream_options;
  // Ask for a final usage chunk where the provider supports it (feeds the usage ledger).
  if (stream && STREAM_USAGE_PROVIDERS.has(provider.id)) upstreamBody.stream_options = { include_usage: true };

  if (provider.id === 'cohere' && upstreamBody.tool_choice === 'auto') {
    delete upstreamBody.tool_choice;
  }

  // Groq free tiers have small TPM limits, so generic clients get compacted
  // prompts. Clients that manage their own prompt (gateway_preserve_prompt)
  // keep full tool descriptions: truncated descriptions are a major cause of
  // wrong tool choices and malformed arguments.
  if (provider.id === 'groq' && !options.preservePrompt) {
    upstreamBody = compactForGroq(upstreamBody);
  }

  const reasoningKeys = options.reasoning ? applyReasoningParams(upstreamBody, provider.id, modelId) : [];

  const headers = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${apiKey}`,
    ...(provider.extraHeaders || {})
  };

  const resolvedBaseUrl = provider.baseUrl.includes('{accountId}')
    ? provider.baseUrl.replace('{accountId}', encodeURIComponent(String(accountId || '').trim()))
    : provider.baseUrl;

  try {
    let res = await fetch(resolvedBaseUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify(upstreamBody),
      signal: controller.signal
    });

    // If the provider rejects the optional reasoning fields, retry once without them
    // rather than failing the whole request.
    if (!res.ok && (res.status === 400 || res.status === 422) && reasoningKeys.length) {
      await res.text().catch(() => '');
      for (const key of reasoningKeys) delete upstreamBody[key];
      res = await fetch(resolvedBaseUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify(upstreamBody),
        signal: controller.signal
      });
    }

    if (!res.ok) {
      const errorText = await res.text().catch(() => res.statusText);
      return {
        ok: false,
        status: res.status,
        headers: res.headers,
        error: errorText || `HTTP ${res.status}`
      };
    }

    if (stream) {
      return {
        ok: true,
        status: res.status,
        isStream: true,
        response: res
      };
    }

    const data = await res.json();
    return {
      ok: true,
      status: res.status,
      isStream: false,
      headers: res.headers,
      data
    };
  } catch (err) {
    const isTimeout = err?.name === 'AbortError';
    return {
      ok: false,
      status: isTimeout ? 504 : 503,
      error: isTimeout ? `Upstream timeout after ${timeoutMs}ms` : (err?.message || 'Network error')
    };
  } finally {
    clearTimeout(timer);
  }
}
