import express from 'express';
import { executeGroupChat } from '../router/failover.js';
import { createOpenAIStreamTagger } from '../router/tagger.js';
import { GROUP_DESCRIPTIONS } from '../config/providers.js';
import { applySmartTokenSaver } from '../utils/tokenSaver.js';
import { appendGatewayLog } from '../utils/debugLog.js';
import { createStreamExtrasRecorder, rememberCompletionExtras, restoreToolCallExtras } from '../utils/toolCallExtras.js';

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
  const { gateway_plan_stage, gateway_turn_id, gateway_preserve_prompt, gateway_reasoning, ...providerBody } = body;
  if (Array.isArray(providerBody.messages)) providerBody.messages = restoreToolCallExtras(providerBody.messages);
  let savedPayload;
  try { savedPayload = applySmartTokenSaver(providerBody, { ...(stagePlan ? { modeOverride: 'build' } : {}), preservePrompt }); }
  catch (err) { return res.status(400).json({ error: { message: err.message, type: 'invalid_request_error' } }); }

  const result = await executeGroupChat({
    requestedModel,
    payload: savedPayload,
    stream,
    stagePlan,
    turnId,
    options: { reasoning: wantReasoning, preservePrompt }
  });

  if (!result.ok) {
    appendGatewayLog({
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

  appendGatewayLog({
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

  if (!result.isStream) {
    rememberCompletionExtras(result.data);
    return res.json(result.data);
  }

  // Stream SSE response with first-chunk model tag injection
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();

  const tagPayload = createOpenAIStreamTagger(result.group, `${result.provider.name} / ${result.candidate.modelId}`, stagePlan ? 'build' : undefined);
  const recordExtras = createStreamExtrasRecorder();
  const transformPayload = (payloadStr) => {
    if (payloadStr !== '[DONE]') {
      try { recordExtras(JSON.parse(payloadStr)); } catch { /* non-JSON keep-alive */ }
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
  } catch (err) {
    res.write(`data: ${JSON.stringify({ error: { message: err?.message || 'Stream interrupted' } })}\n\n`);
  } finally {
    res.end();
  }
});

export default router;
