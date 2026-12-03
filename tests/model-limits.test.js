import test from 'node:test';
import assert from 'node:assert/strict';
import { fitPayloadToContext } from '../src/utils/tokenSaver.js';
import { getInputBudget, getModelLimits, isContextOverflowError, parseModelCatalog, parseProviderModelList } from '../src/router/modelLimits.js';

test('provider model catalogs normalize context, input, and output limits', () => {
  const catalog = parseModelCatalog({ data: [
    { name: 'models/gemini-3-flash-preview', inputTokenLimit: 1_000_000, outputTokenLimit: 8192 },
    { id: 'qwen/qwen3.8-27b', context_window: 131072, max_completion_tokens: 16384 },
    { id: 'mistral-large-latest', max_context_length: '256000' },
    { name: 'command-a-plus-05-2026', context_length: 436000, endpoints: ['chat'] },
    { id: 'zai-org/GLM-5.3-Flash', max_model_len: 1048576 }
  ] });

  assert.deepEqual(catalog.get('gemini-3-flash-preview'), { contextWindow: null, maxInputTokens: 1_000_000, maxOutputTokens: 8192 });
  assert.deepEqual(catalog.get('qwen/qwen3.8-27b'), { contextWindow: 131072, maxInputTokens: null, maxOutputTokens: 16384 });
  assert.equal(catalog.get('mistral-large-latest').contextWindow, 256000);
  assert.equal(catalog.get('command-a-plus-05-2026').contextWindow, 436000);
  assert.equal(catalog.get('zai-org/glm-5.3-flash').contextWindow, 1048576);
});

test('OVH catalog metadata preserves case-sensitive IDs and token capacities', () => {
  const models = parseProviderModelList([{
    id: 'Qwen3.5-397B-A17B',
    name: 'Qwen3.5 397B A17B',
    available: true,
    category: 'Visual LLM',
    metadata: {
      context: '262k',
      model_specs: {
        capabilities: { function_calling: true, output_modality: ['text'] },
        model_parameters: { params: { context_size_k: 262, max_output_token_k: 32 } }
      }
    }
  }]);
  assert.equal(models[0].id, 'Qwen3.5-397B-A17B');
  assert.equal(models[0].contextWindow, 262000);
  assert.equal(models[0].maxOutputTokens, 32000);
  assert.deepEqual(models[0].endpoints, ['chat']);
  assert.ok(models[0].features.includes('function_calling'));
});

test('input budgets reserve output and a safety margin', () => {
  const budget = getInputBudget({ contextWindow: 128000, maxOutputTokens: 16000 }, { max_tokens: 8000 });
  assert.equal(budget.outputTokens, 8000);
  assert.ok(budget.inputBudget < 120000);
  assert.ok(budget.inputBudget > 110000);
});

test('context overflow errors are distinguished from unrelated bad requests', () => {
  assert.equal(isContextOverflowError(413, 'request exceeds the context window'), true);
  assert.equal(isContextOverflowError(413, 'HTTP payload too large'), false);
  assert.equal(isContextOverflowError(400, 'Prompt exceeds the model context window'), true);
  assert.equal(isContextOverflowError(400, 'tool schema is invalid'), false);
  assert.equal(isContextOverflowError(429, 'quota exceeded'), false);
});

test('Kilo model limits are read from its public catalog and cached', async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async (url, options) => {
    calls++;
    assert.equal(String(url), 'https://ai-gateway.kilo.ai/api/v1/models');
    assert.equal(options.headers.Authorization, undefined);
    return new Response(JSON.stringify({ data: [{ id: 'org/model', context_length: 200000 }] }), { status: 200 });
  };
  try {
    const provider = { id: 'kilo', baseUrl: 'https://ai-gateway.kilo.ai/api/v1/chat/completions' };
    const candidate = { modelId: 'org/model' };
    const first = await getModelLimits({ provider, candidate, apiKey: 'mock-kilo-key-for-test' });
    const second = await getModelLimits({ provider, candidate, apiKey: 'mock-kilo-key-for-test' });
    assert.equal(first.contextWindow, 200000);
    assert.equal(second.contextWindow, 200000);
    assert.equal(calls, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('context compaction archives older turns but preserves the current user instruction', () => {
  const payload = {
    model: 'SONNET',
    messages: [
      { role: 'system', content: 'system prompt' },
      { role: 'user', content: 'old request '.repeat(200) },
      { role: 'assistant', content: 'old response '.repeat(200) },
      { role: 'user', content: 'KEEP THIS CURRENT INSTRUCTION' }
    ]
  };
  const archiveCalls = [];
  const archive = (messages, persist = true) => {
    archiveCalls.push({ messages, persist });
    return persist ? 'mem_saved_123456' : 'mem_preview_000000';
  };

  const result = fitPayloadToContext(payload, 200, archive);
  assert.equal(result.fits, true);
  assert.ok(result.payload.messages.some((message) => message.content === 'KEEP THIS CURRENT INSTRUCTION'));
  assert.ok(result.payload.messages.some((message) => String(message.content).includes('ARCHIVED MEMORY INDEX')));
  assert.equal(result.payload.messages.some((message) => String(message.content).includes('old response')), false);
  assert.equal(payload.messages.at(-1).content, 'KEEP THIS CURRENT INSTRUCTION');
  assert.deepEqual(archiveCalls.map((call) => call.persist), [false, true]);
});

test('context compaction refuses to truncate an oversized active user turn', () => {
  const payload = { messages: [{ role: 'system', content: 'system' }, { role: 'user', content: 'current '.repeat(500) }] };
  const result = fitPayloadToContext(payload, 20, () => 'unused');
  assert.equal(result.fits, false);
  assert.equal(result.payload.messages.at(-1).content, payload.messages.at(-1).content);
});
