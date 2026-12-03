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
 * Calls any OpenAI-compatible chat/completions endpoint while preserving
 * tools, tool_choice, tool_calls, and tool role messages.
 */
export async function callOpenAICompat({
  provider,
  apiKey,
  accountId,
  modelId,
  payload,
  stream = false,
  timeoutMs = DEFAULT_TIMEOUT_MS
}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

function getModelMaxOutputTokens(providerId, modelId = '') {
  if (providerId === 'gemini') return 65536;
  if (providerId === 'groq') return 8192;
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

  if (provider.id === 'cohere' && upstreamBody.tool_choice === 'auto') {
    delete upstreamBody.tool_choice;
  }

  if (provider.id === 'groq') {
    upstreamBody = compactForGroq(upstreamBody);
  }

  const headers = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${apiKey}`,
    ...(provider.extraHeaders || {})
  };

  const resolvedBaseUrl = provider.baseUrl.includes('{accountId}')
    ? provider.baseUrl.replace('{accountId}', encodeURIComponent(String(accountId || '').trim()))
    : provider.baseUrl;

  try {
    const res = await fetch(resolvedBaseUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify(upstreamBody),
      signal: controller.signal
    });

    if (!res.ok) {
      const errorText = await res.text().catch(() => res.statusText);
      return {
        ok: false,
        status: res.status,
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
