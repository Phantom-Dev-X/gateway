import { getMode } from '../utils/modeState.js';

export function formatModelTag(group, displayName, modeOverride) {
  const mode = (modeOverride || getMode()).toUpperCase();
  return `*[${mode} | ${group} -> ${displayName}]*\n\n`;
}

/**
 * Prepends *[GROUP -> Model Name]* to non-streaming OpenAI chat completion text content.
 * Never modifies tool_calls or their JSON arguments.
 */
export function tagOpenAICompletion(data, group, displayName, modeOverride) {
  if (!data || !Array.isArray(data.choices) || data.choices.length === 0) {
    return data;
  }

  const tag = formatModelTag(group, displayName, modeOverride);
  const cloned = structuredClone(data);
  const firstChoice = cloned.choices[0];

  if (firstChoice?.message && typeof firstChoice.message.content === 'string' && firstChoice.message.content.length > 0) {
    firstChoice.message.content = `${tag}${firstChoice.message.content}`;
  }

  return cloned;
}

/**
 * Creates a stateful SSE line processor that prepends the model tag
 * to the first non-empty delta.content chunk without touching tool_calls.
 */
export function createOpenAIStreamTagger(group, displayName, modeOverride) {
  const tag = formatModelTag(group, displayName, modeOverride);
  let tagInjected = false;

  return function transformDataPayload(jsonStr) {
    if (jsonStr === '[DONE]') return jsonStr;

    let parsed;
    try {
      parsed = JSON.parse(jsonStr);
    } catch {
      return jsonStr;
    }

    if (!tagInjected && Array.isArray(parsed.choices) && parsed.choices.length > 0) {
      const delta = parsed.choices[0]?.delta;
      if (delta && typeof delta.content === 'string' && delta.content.length > 0) {
        delta.content = `${tag}${delta.content}`;
        tagInjected = true;
      }
    }

    return JSON.stringify(parsed);
  };
}
