/**
 * Remembers provider-specific metadata attached to tool calls (for example
 * Gemini 3's `extra_content.google.thought_signature`) and re-attaches it when
 * a client replays the conversation without it.
 *
 * Gemini 3 rejects a follow-up request with HTTP 400 ("Function call is missing
 * a thought_signature") when the signature of a tool call from the current turn
 * is dropped, and quality degrades even where it is not enforced. Many clients
 * (including older versions of the Studio Index Coder extension) only keep
 * id/name/arguments, so the gateway keeps a bounded in-memory copy as a safety net.
 */

const MAX_ENTRIES = 5000;
const extrasById = new Map();

export function rememberToolCallExtra(id, extra) {
  if (!id || !extra || typeof extra !== 'object') return;
  extrasById.delete(id);
  extrasById.set(id, extra);
  while (extrasById.size > MAX_ENTRIES) extrasById.delete(extrasById.keys().next().value);
}

export function getToolCallExtra(id) {
  return id ? extrasById.get(id) : undefined;
}

/** Re-attach remembered `extra_content` to assistant tool calls that lost it. */
export function restoreToolCallExtras(messages) {
  if (!Array.isArray(messages)) return messages;
  let changed = false;
  const out = messages.map((m) => {
    if (m?.role !== 'assistant' || !Array.isArray(m.tool_calls)) return m;
    let local = false;
    const toolCalls = m.tool_calls.map((tc) => {
      if (!tc || tc.extra_content) return tc;
      const extra = getToolCallExtra(tc.id);
      if (!extra) return tc;
      local = true;
      return { ...tc, extra_content: extra };
    });
    if (!local) return m;
    changed = true;
    return { ...m, tool_calls: toolCalls };
  });
  return changed ? out : messages;
}

/** Record extras from a non-streaming OpenAI-style completion. */
export function rememberCompletionExtras(data) {
  const calls = data?.choices?.[0]?.message?.tool_calls;
  if (!Array.isArray(calls)) return;
  for (const tc of calls) if (tc?.extra_content) rememberToolCallExtra(tc.id, tc.extra_content);
}

/** Stateful recorder for streamed chunks (ids and extras can arrive in separate chunks). */
export function createStreamExtrasRecorder() {
  const idByIndex = new Map();
  const pendingByIndex = new Map();
  return function record(chunk) {
    const deltaCalls = chunk?.choices?.[0]?.delta?.tool_calls;
    if (!Array.isArray(deltaCalls)) return;
    for (const tc of deltaCalls) {
      const index = typeof tc?.index === 'number' ? tc.index : 0;
      if (tc?.id) idByIndex.set(index, tc.id);
      if (tc?.extra_content) pendingByIndex.set(index, tc.extra_content);
      const id = idByIndex.get(index);
      const extra = pendingByIndex.get(index);
      if (id && extra) rememberToolCallExtra(id, extra);
    }
  };
}
