import crypto from 'node:crypto';
import { callOpenAICompat } from './openaiCompat.js';
import { sanitizeSchemaStrict } from '../../utils/schemaSanitizer.js';

const DEFAULT_TIMEOUT_MS = 45000;

/**
 * Converts OpenAI chat/completions payload into Google Gemini REST generateContent payload.
 * Preserves system instructions, multi-turn messages, tools, tool_choice, and tool responses.
 */
function openAIToGeminiRest(payload, options = {}) {
  const systemParts = [];
  const contents = [];
  const toolCallIdToName = new Map();

  for (const msg of payload.messages || []) {
    if (!msg) continue;

    if (msg.role === 'system') {
      if (typeof msg.content === 'string' && msg.content.trim()) {
        systemParts.push({ text: msg.content });
      }
      continue;
    }

    if (msg.role === 'user') {
      if (Array.isArray(msg.content) && msg.content.some(c => typeof c !== 'string' && c?.type !== 'text')) {
        throw new Error('Gemini REST adapter does not support this attachment; no content was silently dropped.');
      }
      const text = typeof msg.content === 'string'
        ? msg.content
        : Array.isArray(msg.content)
          ? msg.content.map((c) => (typeof c === 'string' ? c : c?.text || '')).join('\n')
          : '';
      contents.push({ role: 'user', parts: [{ text }] });
      continue;
    }

    if (msg.role === 'assistant') {
      const parts = [];
      if (typeof msg.content === 'string' && msg.content.length > 0) {
        parts.push({ text: msg.content });
      }
      if (Array.isArray(msg.tool_calls)) {
        for (const tc of msg.tool_calls) {
          const fnName = tc.function?.name || 'unknown_tool';
          if (tc.id) toolCallIdToName.set(tc.id, fnName);
          let parsedArgs = {};
          try {
            parsedArgs = tc.function?.arguments ? JSON.parse(tc.function.arguments) : {};
          } catch {
            parsedArgs = {};
          }
          parts.push({
            functionCall: {
              name: fnName,
              args: parsedArgs
            },
            thoughtSignature: tc.extra_content?.google?.thought_signature || tc.thoughtSignature || 'skip_thought_signature_validator'
          });
        }
      }
      if (parts.length > 0) {
        contents.push({ role: 'model', parts });
      }
      continue;
    }

    if (msg.role === 'tool') {
      const fnName = msg.name || toolCallIdToName.get(msg.tool_call_id) || 'tool';
      let responseObj;
      try {
        responseObj = typeof msg.content === 'string' ? JSON.parse(msg.content) : msg.content;
        if (typeof responseObj !== 'object' || responseObj === null || Array.isArray(responseObj)) {
          responseObj = { result: responseObj };
        }
      } catch {
        responseObj = { result: String(msg.content ?? '') };
      }
      contents.push({
        role: 'user',
        parts: [{
          functionResponse: {
            name: fnName,
            response: responseObj
          }
        }]
      });
    }
  }

  const body = { contents };

  if (systemParts.length > 0) {
    body.systemInstruction = { parts: systemParts };
  }

  const generationConfig = {};
  if (typeof payload.temperature === 'number') generationConfig.temperature = payload.temperature;
  if (typeof payload.top_p === 'number') generationConfig.topP = payload.top_p;
  if (typeof payload.max_tokens === 'number') {
    generationConfig.maxOutputTokens = Math.min(Math.max(1, payload.max_tokens), 65536);
  }
  if (Array.isArray(payload.stop) && payload.stop.length > 0) generationConfig.stopSequences = payload.stop;
  else if (typeof payload.stop === 'string') generationConfig.stopSequences = [payload.stop];
  // Ask for thought summaries so clients can stream the model's reasoning.
  if (options.reasoning) generationConfig.thinkingConfig = { includeThoughts: true };

  if (Object.keys(generationConfig).length > 0) {
    body.generationConfig = generationConfig;
  }

  if (Array.isArray(payload.tools) && payload.tools.length > 0) {
    body.tools = [{
      functionDeclarations: payload.tools
        .filter((t) => t?.type === 'function' && t.function)
        .map((t) => ({
          name: t.function.name,
          description: t.function.description || '',
          parameters: sanitizeSchemaStrict(t.function.parameters || { type: 'object', properties: {} })
        }))
    }];
  }

  if (payload.tool_choice) {
    if (payload.tool_choice === 'none') {
      body.toolConfig = { functionCallingConfig: { mode: 'NONE' } };
    } else if (payload.tool_choice === 'required') {
      body.toolConfig = { functionCallingConfig: { mode: 'ANY' } };
    } else if (typeof payload.tool_choice === 'object' && payload.tool_choice.function?.name) {
      body.toolConfig = {
        functionCallingConfig: {
          mode: 'ANY',
          allowedFunctionNames: [payload.tool_choice.function.name]
        }
      };
    } else {
      body.toolConfig = { functionCallingConfig: { mode: 'AUTO' } };
    }
  }

  return body;
}

function mapGeminiFinishReason(reason) {
  if (reason === 'MAX_TOKENS') return 'length';
  if (reason === 'SAFETY' || reason === 'RECITATION') return 'content_filter';
  return 'stop';
}

function extractGeminiParts(candidate) {
  const parts = candidate?.content?.parts || [];
  let text = '';
  let reasoning = '';
  const toolCalls = [];

  for (const part of parts) {
    if (part.functionCall) {
      const call = {
        id: `call_${crypto.randomBytes(4).toString('hex')}`,
        type: 'function',
        function: {
          name: part.functionCall.name,
          arguments: JSON.stringify(part.functionCall.args || {})
        }
      };
      // Keep the signature in the OpenAI-compatible location so it round-trips.
      if (part.thoughtSignature) call.extra_content = { google: { thought_signature: part.thoughtSignature } };
      toolCalls.push(call);
    } else if (typeof part.text === 'string') {
      // Thought summaries are reasoning, never part of the visible answer.
      if (part.thought === true) reasoning += part.text;
      else text += part.text;
    }
  }

  return { text, reasoning, toolCalls };
}

function geminiRestToOpenAI(geminiJson, modelId) {
  const candidate = geminiJson?.candidates?.[0] || {};
  const { text, reasoning, toolCalls } = extractGeminiParts(candidate);

  const message = {
    role: 'assistant',
    content: text || (toolCalls.length > 0 ? null : '')
  };
  if (reasoning) message.reasoning_content = reasoning;
  if (toolCalls.length > 0) {
    message.tool_calls = toolCalls;
  }

  return {
    id: `chatcmpl_${crypto.randomBytes(8).toString('hex')}`,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model: modelId,
    choices: [{
      index: 0,
      message,
      finish_reason: toolCalls.length > 0 ? 'tool_calls' : mapGeminiFinishReason(candidate.finishReason)
    }],
    usage: {
      prompt_tokens: geminiJson?.usageMetadata?.promptTokenCount ?? 0,
      completion_tokens: geminiJson?.usageMetadata?.candidatesTokenCount ?? 0,
      total_tokens: geminiJson?.usageMetadata?.totalTokenCount ?? 0
    }
  };
}

function createGeminiToOpenAISSEStream(upstreamBody, modelId) {
  const completionId = `chatcmpl_${crypto.randomBytes(8).toString('hex')}`;
  const created = Math.floor(Date.now() / 1000);
  const reader = upstreamBody.getReader();
  const decoder = new TextDecoder('utf-8');
  const encoder = new TextEncoder();
  let buffer = '';
  let toolIndex = 0;
  let lastUsage = null;
  // Gemini puts finishReason on its last candidate. Only then is the reply complete: a stream that
  // stops without it ends here without [DONE] too, so the gateway sees it was cut off.
  let finished = false;

  const send = (controller, obj) => controller.enqueue(encoder.encode(`data: ${JSON.stringify(obj)}\n\n`));
  const handleLine = (controller, line) => {
    if (!line.startsWith('data:')) return;
    const raw = line.slice(5).trim();
    if (!raw || raw === '[DONE]') return;

    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return;
    }

    if (parsed?.usageMetadata) lastUsage = parsed.usageMetadata;
    const candidate = parsed?.candidates?.[0];
    if (!candidate) {
      // A blocked prompt comes back with no candidates at all, only promptFeedback.
      const blocked = parsed?.promptFeedback?.blockReason;
      if (blocked && !finished) {
        finished = true;
        send(controller, { error: { message: `Gemini blocked the prompt (${blocked})`, code: 'prompt_blocked' } });
      }
      return;
    }

    const { text, reasoning, toolCalls } = extractGeminiParts(candidate);
    const delta = {};
    if (reasoning) delta.reasoning_content = reasoning;
    if (text) delta.content = text;
    if (toolCalls.length > 0) {
      delta.tool_calls = toolCalls.map((tc) => ({
        index: toolIndex++,
        id: tc.id,
        type: 'function',
        function: tc.function,
        ...(tc.extra_content ? { extra_content: tc.extra_content } : {})
      }));
    }

    const finishReason = candidate.finishReason
      ? (toolIndex > 0 ? 'tool_calls' : mapGeminiFinishReason(candidate.finishReason))
      : null;
    if (finishReason) finished = true;

    if (Object.keys(delta).length > 0 || finishReason) {
      send(controller, {
        id: completionId,
        object: 'chat.completion.chunk',
        created,
        model: modelId,
        choices: [{
          index: 0,
          delta,
          finish_reason: finishReason
        }]
      });
    }
  };

  return new ReadableStream({
    async pull(controller) {
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) {
            // The last event may arrive without a trailing newline: it often carries finishReason.
            buffer += decoder.decode();
            for (const line of buffer.split(/\r?\n/)) handleLine(controller, line);
            buffer = '';
            if (lastUsage) {
              send(controller, { id: completionId, object: 'chat.completion.chunk', created, model: modelId, choices: [], usage: {
                prompt_tokens: lastUsage.promptTokenCount ?? 0,
                completion_tokens: (lastUsage.candidatesTokenCount ?? 0) + (lastUsage.thoughtsTokenCount ?? 0),
                total_tokens: lastUsage.totalTokenCount ?? 0
              } });
            }
            if (finished) controller.enqueue(encoder.encode('data: [DONE]\n\n'));
            controller.close();
            return;
          }

          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split(/\r?\n/);
          buffer = lines.pop() ?? '';
          for (const line of lines) handleLine(controller, line);
        }
      } catch (err) {
        controller.error(err);
      }
    },
    cancel() {
      reader.cancel().catch(() => {});
    }
  });
}

async function callGeminiRestEndpoint(url, body, stream, modelId, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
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
      const transformedStream = createGeminiToOpenAISSEStream(res.body, modelId);
      return {
        ok: true,
        status: res.status,
        isStream: true,
        response: new Response(transformedStream, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream; charset=utf-8' }
        })
      };
    }

    const json = await res.json();
    return {
      ok: true,
      status: res.status,
      isStream: false,
      data: geminiRestToOpenAI(json, modelId)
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

/**
 * Supports both Google Gemini key formats:
 * - AIzaSy... -> Standard Google AI Studio OpenAI-compatible endpoint
 * - AQ....    -> Google Vertex AI Express Publisher REST endpoint (with generativelanguage REST fallback)
 */
export async function callGemini({ provider, apiKey, modelId, payload, stream = false, timeoutMs = DEFAULT_TIMEOUT_MS, options = {} }) {
  if (String(apiKey).trim().startsWith('AQ.')) {
    let restBody;
    try { restBody = openAIToGeminiRest(payload, options); }
    catch (err) { return { ok: false, status: 400, error: err.message }; }
    const encodedKey = encodeURIComponent(String(apiKey).trim());
    const action = stream ? 'streamGenerateContent?alt=sse&' : 'generateContent?';

    const vertexUrl = `https://aiplatform.googleapis.com/v1beta1/publishers/google/models/${encodeURIComponent(modelId)}:${action}key=${encodedKey}`;
    const primaryRes = await callGeminiRestEndpoint(vertexUrl, restBody, stream, modelId, timeoutMs);
    if (primaryRes.ok) {
      return primaryRes;
    }

    // Fallback to generativelanguage.googleapis.com REST endpoint if Vertex Publisher endpoint fails
    if (primaryRes.status === 400 || primaryRes.status === 403 || primaryRes.status === 404) {
      const fallbackUrl = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(modelId)}:${action}key=${encodedKey}`;
      const fallbackRes = await callGeminiRestEndpoint(fallbackUrl, restBody, stream, modelId, timeoutMs);
      if (fallbackRes.ok) {
        return fallbackRes;
      }
      return fallbackRes;
    }

    return primaryRes;
  }

  const sanitizedPayload = { ...payload };
  delete sanitizedPayload.logit_bias;
  delete sanitizedPayload.user;

  return callOpenAICompat({
    provider,
    apiKey,
    modelId,
    payload: sanitizedPayload,
    stream,
    timeoutMs,
    options
  });
}
