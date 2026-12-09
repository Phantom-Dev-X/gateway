import express from 'express';
import { executeGroupChat, markStreamFailure } from '../router/failover.js';
import { createOpenAIStreamTagger } from '../router/tagger.js';
import { MODES } from '../utils/modeState.js';
import { GROUP_DESCRIPTIONS } from '../config/providers.js';
import { applySmartTokenSaver } from '../utils/tokenSaver.js';
import { describeImageParts, hasImageParts } from '../utils/imageParts.js';
import { appendGatewayLog } from '../utils/debugLog.js';
import { newCaptureId, saveCapture, settleCapture } from '../utils/requestCapture.js';
import { createStreamExtrasRecorder, rememberCompletionExtras, restoreToolCallExtras } from '../utils/toolCallExtras.js';
import { recordUsage, estimateTokensFromText } from '../utils/usageLedger.js';
import { recordProviderError } from '../utils/errorLog.js';

const router = express.Router();

router.get('/models', (_req, res) => {
  const now = Math.floor(Date.now() / 1000);
  const models = ['OPUS', 'SONNET', 'HAIKU'].map((id) => ({
    id,
    object: 'model',
    created: now,
    owned_by: 'studio-index-gateway',
    description: GROUP_DESCRIPTIONS[id]
  }));

  res.json({
    object: 'list',
    data: models
  });
});

router.post('/chat/completions', async (req, res) => {
  const start = Date.now();
  const body = req.body || {};
  const requestedModel = body.model || 'SONNET';
  const stream = Boolean(body.stream);

  const stagePlan = body.gateway_plan_stage === true;
  const turnId = body.gateway_turn_id || req.get('x-gateway-turn-id');
  // Client hints (never forwarded upstream):
  //  gateway_preserve_prompt: the client manages its own prompt/tools; do not truncate
  //    tool descriptions, compact the system prompt, defer tools, or inject mode notes.
  //  gateway_reasoning: ask providers to return reasoning/thinking so the client can stream it.
  const preservePrompt = body.gateway_preserve_prompt === true;
  const wantReasoning = body.gateway_reasoning === true;
  // gateway_stage_number: which plan stage this is, so each stage starts from its own worker order.
  const stageNumber = Number.isSafeInteger(body.gateway_stage_number) ? body.gateway_stage_number : undefined;
  // gateway_output_tokens: room the client would like for long replies (raised per model as far as it allows).
  const outputTokens = Number.isSafeInteger(body.gateway_output_tokens) && body.gateway_output_tokens > 0 ? Math.min(body.gateway_output_tokens, 65536) : undefined;
  // gateway_mode: the mode of the client chat that sent this request. Kairo runs several chats at
  //   once (a Teach chat next to a Build chat), so one shared gateway mode cannot describe them all.
  const clientMode = MODES.includes(body.gateway_mode) ? body.gateway_mode : undefined;
  const modeOverride = stagePlan ? 'build' : clientMode;
  // gateway_min_output_tokens: the least room the reply needs (Kairo: 8192). A model whose context
  //   window is so full that less would be left is skipped instead of answering with a cut-off reply.
  const minOutputTokens = Number.isSafeInteger(body.gateway_min_output_tokens) && body.gateway_min_output_tokens > 0 ? Math.min(body.gateway_min_output_tokens, 65536) : undefined;
  // gateway_retry_cut_off: the last reply in this turn ran out of room before it said anything, so
  //   the model that wrote it is skipped for the rest of the turn.
  const avoidLastModel = body.gateway_retry_cut_off === true;
  const { gateway_plan_stage, gateway_turn_id, gateway_preserve_prompt, gateway_reasoning, gateway_stage_number, gateway_output_tokens, gateway_mode, gateway_min_output_tokens, gateway_retry_cut_off, ...providerBody } = body;
  if (Array.isArray(providerBody.messages)) providerBody.messages = restoreToolCallExtras(providerBody.messages);
  // Images become accurate text descriptions first (the chat models read text only).
  if (hasImageParts(providerBody.messages)) providerBody.messages = (await describeImageParts(providerBody.messages)).messages;
  const captureId = newCaptureId();
  let savedPayload;
  try { savedPayload = applySmartTokenSaver(providerBody, { ...(modeOverride ? { modeOverride } : {}), ...(stagePlan ? { stagePlan: true } : {}), preservePrompt }); }
  catch (err) {
    saveCapture(captureId, { endpoint: '/v1/chat/completions', requestedModel, status: 400, summary: err.message, incoming: body });
    return res.status(400).json({ error: { message: err.message, type: 'invalid_request_error' } });
  }

  const result = await executeGroupChat({
    requestedModel,
    payload: savedPayload,
    stream,
    stagePlan,
    turnId,
    options: { reasoning: wantReasoning, preservePrompt, captureId, stageNumber, outputTokens, modeOverride, minOutputTokens, avoidLastModel }
  });

  if (!result.ok) {
    const captureFile = saveCapture(captureId, { endpoint: '/v1/chat/completions', requestedModel, status: result.requestInvalid ? 400 : result.contextTooLarge ? 413 : 503, summary: result.summaryMessage, incoming: body });
    appendGatewayLog({
      capture: captureFile || undefined,
      endpoint: '/v1/chat/completions',
      ok: false,
      requestedModel,
      group: result.group,
      durationMs: Date.now() - start,
      summaryMessage: result.summaryMessage,
      attempts: result.attempts
    });
    return res.status(result.requestInvalid ? 400 : result.contextTooLarge ? 413 : 503).json({
      error: {
        message: result.summaryMessage || `All models in group ${result.group} failed or have no active keys.`,
        type: result.requestInvalid ? 'invalid_request_error' : result.contextTooLarge ? 'context_length_exceeded' : 'gateway_failover_exhausted',
        group: result.group,
        attempts: result.attempts
      }
    });
  }
  // Kept only when an unusual provider error happened before a later model answered (see data/error-log.json).
  const keptCapture = settleCapture(captureId, { endpoint: '/v1/chat/completions', requestedModel, status: 200, summary: `Answered by ${result.provider?.name} / ${result.candidate?.modelId} after earlier models failed.`, incoming: body });

  appendGatewayLog({
    capture: keptCapture || undefined,
    endpoint: '/v1/chat/completions',
    ok: true,
    requestedModel,
    group: result.group,
    provider: result.provider?.name,
    model: result.candidate?.displayName,
    stream: result.isStream,
    messageCountIn: Array.isArray(body.messages) ? body.messages.length : 0,
    messageCountOut: Array.isArray(savedPayload.messages) ? savedPayload.messages.length : 0,
    durationMs: Date.now() - start
  });

  // Which model answered and how big its context is, for clients that show context usage.
  const usageBase = { providerId: result.provider?.id, keyId: result.keyId, modelId: result.candidate?.modelId, group: result.group };
  if (result.limits?.contextWindow) res.setHeader('X-Gateway-Context-Window', String(result.limits.contextWindow));
  if (result.candidate?.modelId) res.setHeader('X-Gateway-Model', `${result.provider?.name || ''} / ${result.candidate.modelId}`);

  if (!result.isStream) {
    rememberCompletionExtras(result.data);
    const u = result.data?.usage;
    if (u && (u.prompt_tokens || u.completion_tokens)) recordUsage({ ...usageBase, prompt: u.prompt_tokens, completion: u.completion_tokens });
    else recordUsage({ ...usageBase, prompt: estimateTokensFromText(JSON.stringify(savedPayload.messages || [])), completion: estimateTokensFromText(JSON.stringify(result.data?.choices || [])), estimated: true });
    return res.json(result.data);
  }

  // Stream SSE response with first-chunk model tag injection
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();

  const tagPayload = createOpenAIStreamTagger(result.group, `${result.provider.name} / ${result.candidate.modelId}`, modeOverride);
  const recordExtras = createStreamExtrasRecorder();
  // Usage: the provider's usage chunk when it sends one, otherwise an estimate from the streamed text.
  let reportedUsage = null;
  let streamedChars = 0;
  let streamFailed = false;
  /**
   * The provider said the reply is complete: a finish_reason, or [DONE] (some providers send only
   * that). A stream that ends with neither was cut off.
   */
  let sawFinish = false;
  /** A stream that broke off: the model is skipped for the rest of this turn (Kairo's retry goes to the next one) and it is logged. */
  const streamBroke = (message) => {
    if (streamFailed) return;
    streamFailed = true;
    markStreamFailure(turnId, result.candidate?.providerId, result.candidate?.modelId, message);
    recordProviderError({ group: result.group, provider: result.provider?.name, providerId: result.provider?.id, modelId: result.candidate?.modelId, status: 200, kind: 'stream_error', error: message, capture: keptCapture || undefined, stagePlan });
  };
  const transformPayload = (payloadStr) => {
    if (payloadStr === '[DONE]') sawFinish = true;
    else {
      try {
        const chunk = JSON.parse(payloadStr);
        if (chunk?.error && !streamFailed) {
          streamFailed = true;
          markStreamFailure(turnId, result.candidate?.providerId, result.candidate?.modelId, chunk.error.message || chunk.error);
        }
        recordExtras(chunk);
        if (Array.isArray(chunk?.choices) && chunk.choices.some((c) => c?.finish_reason)) sawFinish = true;
        if (chunk?.usage && (chunk.usage.prompt_tokens || chunk.usage.completion_tokens)) reportedUsage = chunk.usage;
        const d = chunk?.choices?.[0]?.delta;
        if (d) {
          streamedChars += (d.content?.length || 0) + (d.reasoning_content?.length || 0) + (d.reasoning?.length || 0);
          for (const tc of d.tool_calls || []) streamedChars += (tc.function?.arguments?.length || 0) + (tc.function?.name?.length || 0);
        }
      } catch { /* non-JSON keep-alive */ }
    }
    return tagPayload(payloadStr);
  };
  const reader = result.response.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? '';

      for (const line of lines) {
        if (!line.trim()) {
          res.write('\n');
          continue;
        }
        if (line.startsWith('data:')) {
          const payloadStr = line.slice(5).trim();
          const transformed = transformPayload(payloadStr);
          res.write(`data: ${transformed}\n\n`);
        } else {
          res.write(`${line}\n`);
        }
      }
    }

    if (buffer.trim()) {
      if (buffer.startsWith('data:')) {
        const payloadStr = buffer.slice(5).trim();
        res.write(`data: ${transformPayload(payloadStr)}\n\n`);
      } else {
        res.write(`${buffer}\n`);
      }
    }
    if (!sawFinish && !streamFailed) streamBroke(`The stream ended without a finish reason after ${streamedChars} characters: the provider dropped the connection or cut the reply short.`);
  } catch (err) {
    streamBroke(`Stream interrupted: ${err?.message || 'connection lost'}`);
    res.write(`data: ${JSON.stringify({ error: { message: err?.message || 'Stream interrupted' } })}\n\n`);
  } finally {
    res.end();
    if (reportedUsage) recordUsage({ ...usageBase, prompt: reportedUsage.prompt_tokens, completion: reportedUsage.completion_tokens });
    else recordUsage({ ...usageBase, prompt: estimateTokensFromText(JSON.stringify(savedPayload.messages || [])), completion: Math.ceil(streamedChars / 4), estimated: true });
  }
});

export default router;
