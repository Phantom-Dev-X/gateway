import express from 'express';
import crypto from 'node:crypto';
import { executeGroupChat, markStreamFailure } from '../router/failover.js';
import { formatModelTag } from '../router/tagger.js';
import { writeDebugLog } from '../utils/debugLog.js';
import { applySmartTokenSaver } from '../utils/tokenSaver.js';
import { sideCallKind, sideCallGroup, sideCallPreview, SIDE_CALL_MIN_TOKENS } from '../utils/sideCalls.js';
import { describeImageParts, hasImageParts } from '../utils/imageParts.js';
import { recordUsage, estimateTokensFromText } from '../utils/usageLedger.js';

const router = express.Router();

function convertAnthropicSystem(system) {
  if (!system) return null;
  if (typeof system === 'string') return system.trim() || null;
  if (Array.isArray(system)) {
    const joined = system
      .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
      .map((b) => b.text)
      .join('\n')
      .trim();
    return joined || null;
  }
  return null;
}

export function convertAnthropicMessages(messages = [], system = null) {
  const out = [];
  const systemText = convertAnthropicSystem(system);
  if (systemText) {
    out.push({ role: 'system', content: systemText });
  }

  for (const msg of messages) {
    if (!msg) continue;
    if (typeof msg.content === 'string') {
      out.push({ role: msg.role, content: msg.content });
      continue;
    }

    if (!Array.isArray(msg.content)) {
      out.push({ role: msg.role, content: '' });
      continue;
    }

    if (msg.role === 'assistant') {
      const textParts = [];
      const toolCalls = [];

      for (const block of msg.content) {
        if (!block || block.type === 'thinking' || block.type === 'redacted_thinking') {
          continue;
        }
        if (block.type === 'text' && typeof block.text === 'string') {
          textParts.push(block.text);
        } else if (block.type === 'tool_use') {
          toolCalls.push({
            id: block.id || `call_${crypto.randomBytes(4).toString('hex')}`,
            type: 'function',
            function: {
              name: block.name,
              arguments: JSON.stringify(block.input ?? {})
            }
          });
        }
      }

      if (textParts.length === 0 && toolCalls.length === 0) {
        continue;
      }

      const assistantMsg = {
        role: 'assistant',
        content: textParts.length > 0 ? textParts.join('\n') : null
      };
      if (toolCalls.length > 0) {
        assistantMsg.tool_calls = toolCalls;
      }
      out.push(assistantMsg);
    } else if (msg.role === 'user') {
      let parts = [];
      const flushParts = () => {
        if (parts.length) out.push({ role: 'user', content: parts.length === 1 && parts[0].type === 'text' ? parts[0].text : parts });
        parts = [];
      };
      for (const block of msg.content) {
        if (!block || block.type === 'thinking' || block.type === 'redacted_thinking') continue;
        if (block.type === 'text' && typeof block.text === 'string') {
          parts.push({ type: 'text', text: block.text });
        } else if (block.type === 'image' && block.source?.type === 'base64' && /^image\/(png|jpeg|gif|webp)$/.test(block.source.media_type || '')) {
          parts.push({ type: 'image_url', image_url: { url: `data:${block.source.media_type};base64,${block.source.data}` } });
        } else if (block.type === 'image' && block.source?.type === 'url' && typeof block.source.url === 'string') {
          parts.push({ type: 'image_url', image_url: { url: block.source.url } });
        } else if (block.type === 'document' && block.source?.type === 'text' && typeof block.source.data === 'string') {
          parts.push({ type: 'file', file: { filename: block.title || 'document', text: block.source.data } });
        } else if (block.type === 'document' && block.source?.type === 'base64' && typeof block.source.data === 'string') {
          parts.push({ type: 'file', file: { filename: block.title || 'document', file_data: `data:${block.source.media_type || 'application/octet-stream'};base64,${block.source.data}` } });
        } else if (block.type === 'tool_result') {
          flushParts();
          // Images inside a tool result (e.g. a screenshot tool) stay image parts here; they are turned
          // into text descriptions before routing (describeImageParts), never sent as base64 text.
          const imageBlock = (c) => c?.type === 'image' && ((c.source?.type === 'base64' && /^image\/(png|jpeg|gif|webp)$/.test(c.source.media_type || '')) || (c.source?.type === 'url' && typeof c.source.url === 'string'));
          let toolContent;
          if (Array.isArray(block.content) && block.content.some(imageBlock)) {
            toolContent = block.content.map((c) => imageBlock(c)
              ? { type: 'image_url', image_url: { url: c.source.type === 'base64' ? `data:${c.source.media_type};base64,${c.source.data}` : c.source.url } }
              : { type: 'text', text: typeof c === 'string' ? c : c?.text || JSON.stringify(c) });
          } else {
            toolContent = typeof block.content === 'string' ? block.content : Array.isArray(block.content)
              ? block.content.map(c => typeof c === 'string' ? c : c?.text || JSON.stringify(c)).join('\n') : JSON.stringify(block.content ?? '');
          }
          out.push({ role: 'tool', tool_call_id: block.tool_use_id, content: toolContent });
        } else {
          throw new Error(`Unsupported Anthropic user content block: ${block.type || 'unknown'}. The attachment was not sent.`);
        }
      }
      flushParts();
    }
  }

  return out;
}

function convertAnthropicTools(tools) {
  if (!Array.isArray(tools) || tools.length === 0) return undefined;
  const valid = tools.filter(
    (t) => t && typeof t.name === 'string' && t.input_schema && typeof t.input_schema === 'object'
  );
  if (valid.length === 0) return undefined;

  return valid.map((t) => ({
    type: 'function',
    function: {
      name: t.name,
      description: t.description || '',
      parameters: t.input_schema
    }
  }));
}

function convertAnthropicToolChoice(toolChoice) {
  if (!toolChoice) return undefined;
  if (typeof toolChoice === 'string') return toolChoice;
  if (toolChoice.type === 'auto') return 'auto';
  if (toolChoice.type === 'any') return 'required';
  if (toolChoice.type === 'none') return 'none';
  if (toolChoice.type === 'tool' && toolChoice.name) {
    return { type: 'function', function: { name: toolChoice.name } };
  }
  return 'auto';
}

function mapFinishReason(reason) {
  if (reason === 'tool_calls') return 'tool_use';
  if (reason === 'length') return 'max_tokens';
  return 'end_turn';
}

function openAIToAnthropicResponse(openAIData, requestedModel) {
  const choice = openAIData?.choices?.[0];
  const message = choice?.message || {};
  const contentBlocks = [];

  if (typeof message.content === 'string' && message.content.length > 0) {
    contentBlocks.push({ type: 'text', text: message.content });
  }

  if (Array.isArray(message.tool_calls)) {
    for (const tc of message.tool_calls) {
      let parsedInput = {};
      try {
        parsedInput = tc.function?.arguments ? JSON.parse(tc.function.arguments) : {};
      } catch {
        parsedInput = { raw: tc.function?.arguments || '' };
      }
      contentBlocks.push({
        type: 'tool_use',
        id: tc.id || `toolu_${crypto.randomBytes(6).toString('hex')}`,
        name: tc.function?.name || 'unknown_tool',
        input: parsedInput
      });
    }
  }

  if (contentBlocks.length === 0) {
    contentBlocks.push({ type: 'text', text: '' });
  }

  return {
    id: openAIData?.id || `msg_${crypto.randomBytes(8).toString('hex')}`,
    type: 'message',
    role: 'assistant',
    model: requestedModel || 'SONNET',
    content: contentBlocks,
    stop_reason: mapFinishReason(choice?.finish_reason),
    stop_sequence: null,
    usage: {
      input_tokens: openAIData?.usage?.prompt_tokens ?? 0,
      output_tokens: openAIData?.usage?.completion_tokens ?? 0
    }
  };
}

function sendAnthropicEvent(res, event, data) {
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

router.post('/messages/count_tokens', (_req, res) => {
  res.json({ input_tokens: 100 });
});

router.post('/messages', async (req, res) => {
  const body = req.body || {};
  // Claude's background calls (Auto mode safety check, titles) pass through untouched and unlabelled;
  // the safety check also goes to a fast group, with room for models that think first.
  const sideCall = sideCallKind(body);
  const safetyCheck = sideCall === 'safety-check';
  const requestedModel = safetyCheck ? sideCallGroup() : (body.model || 'SONNET');
  const stream = Boolean(body.stream);
  const turnId = body.metadata?.gateway_turn_id || req.get('x-gateway-turn-id');
  const askedMaxTokens = typeof body.max_tokens === 'number' && body.max_tokens > 0
    ? body.max_tokens
    : 16000;
  const requestedMaxTokens = safetyCheck ? Math.max(askedMaxTokens, SIDE_CALL_MIN_TOKENS) : askedMaxTokens;
  if (sideCall) console.log('[ANTHROPIC side call]', { kind: sideCall, model: body.model, routedTo: requestedModel, maxTokens: body.max_tokens, tools: Array.isArray(body.tools) ? body.tools.length : 0, instructions: sideCallPreview(body) });

  let convertedMessages;
  try { convertedMessages = convertAnthropicMessages(body.messages, body.system); }
  catch (err) { return res.status(400).json({ type: 'error', error: { type: 'invalid_request_error', message: err.message } }); }
  // Images become accurate text descriptions first (the chat models read text only).
  if (hasImageParts(convertedMessages)) convertedMessages = (await describeImageParts(convertedMessages)).messages;
  const openAIPayload = {
    model: requestedModel,
    messages: convertedMessages,
    max_tokens: requestedMaxTokens,
    stream
  };

  if (typeof body.temperature === 'number') openAIPayload.temperature = body.temperature;
  if (typeof body.top_p === 'number') openAIPayload.top_p = body.top_p;
  if (Array.isArray(body.stop_sequences) && body.stop_sequences.length > 0) {
    openAIPayload.stop = body.stop_sequences;
  }

  const tools = convertAnthropicTools(body.tools);
  if (tools && tools.length > 0) {
    openAIPayload.tools = tools;
    const toolChoice = convertAnthropicToolChoice(body.tool_choice);
    if (toolChoice) openAIPayload.tool_choice = toolChoice;
  }

  let savedPayload;
  try { savedPayload = sideCall ? openAIPayload : applySmartTokenSaver(openAIPayload, { keepClientPrompt: true }); }
  catch (err) { return res.status(400).json({ type: 'error', error: { type: 'invalid_request_error', message: err.message } }); }
  const estimatedInputTokens = Math.ceil(JSON.stringify(savedPayload).length / 4);

  console.log('[ANTHROPIC /v1/messages]', {
    url: req.originalUrl,
    requestedModel,
    stream,
    maxTokens: requestedMaxTokens,
    estimatedInputTokens,
    messageCount: savedPayload.messages.length,
    rawToolCount: Array.isArray(body.tools) ? body.tools.length : 0,
    validToolCount: savedPayload.tools ? savedPayload.tools.length : 0,
    toolChoice: savedPayload.tool_choice
  });

  const result = await executeGroupChat({
    requestedModel,
    payload: savedPayload,
    stream,
    turnId
  });

  if (!result.ok) {
    writeDebugLog({
      source: 'POST /v1/messages',
      url: req.originalUrl,
      estimatedInputTokens,
      headers: {
        'anthropic-beta': req.headers['anthropic-beta'],
        'anthropic-version': req.headers['anthropic-version']
      },
      incomingSummary: {
        model: body.model,
        max_tokens: body.max_tokens,
        stream,
        systemType: Array.isArray(body.system) ? 'array' : typeof body.system,
        rawTools: Array.isArray(body.tools) ? body.tools.map((t) => ({ name: t?.name, type: t?.type, hasSchema: Boolean(t?.input_schema) })) : [],
        tool_choice: body.tool_choice,
        messageRoles: (body.messages || []).map((m) => m?.role)
      },
      translatedPayloadSummary: {
        messageCount: openAIPayload.messages.length,
        max_tokens: openAIPayload.max_tokens,
        estimatedInputTokens,
        toolCount: openAIPayload.tools?.length || 0,
        tool_choice: openAIPayload.tool_choice
      },
      group: result.group,
      summaryMessage: result.summaryMessage,
      attempts: result.attempts
    });

    return res.status(result.requestInvalid || result.contextTooLarge ? 400 : 503).json({
      type: 'error',
      error: {
        type: result.requestInvalid || result.contextTooLarge ? 'invalid_request_error' : 'overloaded_error',
        message: result.summaryMessage || `All models in group ${result.group} failed or have no active keys.`,
        attempts: result.attempts
      }
    });
  }

  const usageBase = { providerId: result.provider?.id, keyId: result.keyId, modelId: result.candidate?.modelId, group: result.group };
  if (result.limits?.contextWindow) res.setHeader('X-Gateway-Context-Window', String(result.limits.contextWindow));
  if (result.candidate?.modelId) res.setHeader('X-Gateway-Model', `${result.provider?.name || ''} / ${result.candidate.modelId}`);

  if (!result.isStream) {
    const u = result.data?.usage;
    if (u && (u.prompt_tokens || u.completion_tokens)) recordUsage({ ...usageBase, prompt: u.prompt_tokens, completion: u.completion_tokens });
    else recordUsage({ ...usageBase, prompt: estimateTokensFromText(JSON.stringify(savedPayload.messages || [])), completion: estimateTokensFromText(JSON.stringify(result.data?.choices || [])), estimated: true });
    return res.json(openAIToAnthropicResponse(result.data, safetyCheck ? (body.model || requestedModel) : requestedModel));
  }

  // Stream OpenAI SSE -> Anthropic SSE
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();

  const messageId = `msg_${crypto.randomBytes(8).toString('hex')}`;
  sendAnthropicEvent(res, 'message_start', {
    type: 'message_start',
    message: {
      id: messageId,
      type: 'message',
      role: 'assistant',
      content: [],
      model: safetyCheck ? (body.model || requestedModel) : requestedModel,
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 0, output_tokens: 0 }
    }
  });

  const tag = formatModelTag(result.group, result.candidate.displayName);
  let tagSent = false;
  let textBlockIndex = null;
  let nextBlockIndex = 0;
  const openToolBlocks = new Map();
  let finishReason = 'end_turn';
  let reportedUsage = null;
  let streamedChars = 0;

  const reader = result.response.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';

  const processDataLine = (payloadStr) => {
    if (!payloadStr || payloadStr === '[DONE]') return;
    let parsed;
    try {
      parsed = JSON.parse(payloadStr);
    } catch {
      return;
    }

    if (parsed?.error) {
      markStreamFailure(turnId, result.candidate?.providerId, result.candidate?.modelId, parsed.error.message || parsed.error);
      return;
    }
    if (parsed?.usage && (parsed.usage.prompt_tokens || parsed.usage.completion_tokens)) reportedUsage = parsed.usage;
    const choice = parsed?.choices?.[0];
    if (!choice) return;
    if (choice.finish_reason) {
      finishReason = mapFinishReason(choice.finish_reason);
    }

    const delta = choice.delta || {};

    if (typeof delta.content === 'string') streamedChars += delta.content.length;
    for (const tc of Array.isArray(delta.tool_calls) ? delta.tool_calls : []) streamedChars += String(tc?.function?.arguments || '').length;
    if (typeof delta.content === 'string' && delta.content.length > 0) {
      if (textBlockIndex === null) {
        textBlockIndex = nextBlockIndex++;
        sendAnthropicEvent(res, 'content_block_start', {
          type: 'content_block_start',
          index: textBlockIndex,
          content_block: { type: 'text', text: '' }
        });
      }
      const textChunk = !tagSent && !sideCall ? `${tag}${delta.content}` : delta.content;
      tagSent = true;
      sendAnthropicEvent(res, 'content_block_delta', {
        type: 'content_block_delta',
        index: textBlockIndex,
        delta: { type: 'text_delta', text: textChunk }
      });
    }

    if (Array.isArray(delta.tool_calls)) {
      if (textBlockIndex !== null) {
        sendAnthropicEvent(res, 'content_block_stop', {
          type: 'content_block_stop',
          index: textBlockIndex
        });
        textBlockIndex = null;
      }

      for (const tc of delta.tool_calls) {
        const tcIdx = tc.index ?? 0;
        if (!openToolBlocks.has(tcIdx)) {
          const blockIdx = nextBlockIndex++;
          openToolBlocks.set(tcIdx, blockIdx);
          sendAnthropicEvent(res, 'content_block_start', {
            type: 'content_block_start',
            index: blockIdx,
            content_block: {
              type: 'tool_use',
              id: tc.id || `toolu_${crypto.randomBytes(6).toString('hex')}`,
              name: tc.function?.name || 'tool',
              input: {}
            }
          });
        }
        const blockIdx = openToolBlocks.get(tcIdx);
        if (tc.function?.arguments) {
          sendAnthropicEvent(res, 'content_block_delta', {
            type: 'content_block_delta',
            index: blockIdx,
            delta: { type: 'input_json_delta', partial_json: tc.function.arguments }
          });
        }
      }
    }
  };

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        if (line.startsWith('data:')) {
          processDataLine(line.slice(5).trim());
        }
      }
    }
    if (buffer.startsWith('data:')) {
      processDataLine(buffer.slice(5).trim());
    }

    if (textBlockIndex !== null) {
      sendAnthropicEvent(res, 'content_block_stop', {
        type: 'content_block_stop',
        index: textBlockIndex
      });
    }
    for (const blockIdx of openToolBlocks.values()) {
      sendAnthropicEvent(res, 'content_block_stop', {
        type: 'content_block_stop',
        index: blockIdx
      });
    }

    sendAnthropicEvent(res, 'message_delta', {
      type: 'message_delta',
      delta: { stop_reason: finishReason, stop_sequence: null },
      usage: { output_tokens: reportedUsage?.completion_tokens ?? Math.ceil(streamedChars / 4) }
    });
    sendAnthropicEvent(res, 'message_stop', { type: 'message_stop' });
  } catch (err) {
    sendAnthropicEvent(res, 'error', {
      type: 'error',
      error: { type: 'api_error', message: err?.message || 'Stream error' }
    });
  } finally {
    res.end();
    if (reportedUsage) recordUsage({ ...usageBase, prompt: reportedUsage.prompt_tokens, completion: reportedUsage.completion_tokens });
    else recordUsage({ ...usageBase, prompt: estimateTokensFromText(JSON.stringify(savedPayload.messages || [])), completion: Math.ceil(streamedChars / 4), estimated: true });
  }
});

export default router;
