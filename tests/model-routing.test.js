import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { classifyProviderFailure } from '../src/router/failover.js';

test('context preflight skips an undersized model and routes to the next fitting model', async () => {
  const temp = fs.mkdtempSync(path.resolve('.test-model-routing-'));
  const originalFetch = globalThis.fetch;
  const completions = [];
  try {
    fs.cpSync(path.resolve('src'), path.join(temp, 'src'), { recursive: true });
    fs.writeFileSync(path.join(temp, 'package.json'), '{"type":"module"}');
    fs.mkdirSync(path.join(temp, 'data'));
    fs.writeFileSync(path.join(temp, 'data', 'config.json'), JSON.stringify({
      schemaVersion: 6,
      keys: [
        { id: 'groq-test', providerId: 'groq', apiKey: 'mock-groq-key', enabled: true, status: 'Active' },
        { id: 'gemini-test', providerId: 'gemini', apiKey: 'mock-gemini-key', enabled: true, status: 'Active' }
      ],
      groups: {
        OPUS: [],
        SONNET: [{ id: 'w', providerId: 'groq', modelId: 'qwen/qwen3.8-27b', displayName: 'Groq worker', enabled: true }, { id: 'gemini-large', providerId: 'gemini', modelId: 'large-model', displayName: 'Gemini Large', enabled: true }],
        HAIKU: []
      },
      customProviders: []
    }));
    globalThis.fetch = async (url, options) => {
      const address = String(url);
      if (address === 'https://api.groq.com/openai/v1/models') {
        return new Response(JSON.stringify({ data: [{ id: 'qwen/qwen3.8-27b', context_window: 1000, max_completion_tokens: 512 }] }), { status: 200 });
      }
      if (address === 'https://generativelanguage.googleapis.com/v1beta/models') {
        return new Response(JSON.stringify({ models: [{ name: 'models/large-model', inputTokenLimit: 50000, outputTokenLimit: 8192 }] }), { status: 200 });
      }
      if (address.endsWith('/chat/completions')) {
        completions.push({ url: address, body: JSON.parse(options.body) });
        return new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }] }), { status: 200 });
      }
      throw new Error(`Unexpected mock URL: ${address}`);
    };

    const { executeGroupChat } = await import(pathToFileURL(path.join(temp, 'src/router/failover.js')).href);
    const result = await executeGroupChat({
      requestedModel: 'SONNET',
      stagePlan: true,
      payload: { messages: [{ role: 'user', content: `Review this file.\n${'const value = 1;\n'.repeat(600)}` }] }
    });

    assert.equal(result.ok, true);
    assert.equal(result.provider.id, 'gemini');
    assert.equal(completions.length, 1);
    assert.match(completions[0].url, /generativelanguage\.googleapis\.com/);
    assert.equal(completions[0].body.model, 'large-model');
    assert.equal(completions[0].body.max_tokens, 4096);
  } finally {
    globalThis.fetch = originalFetch;
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('failure classification separates endpoint, model, and malformed-request failures', () => {
  assert.deepEqual(classifyProviderFailure(401, 'invalid API key'), { scope: 'endpoint', endpointScope: 'key', kind: 'auth' });
  assert.deepEqual(classifyProviderFailure(429, 'rate limit exceeded'), { scope: 'endpoint', endpointScope: 'key', kind: 'rate_limit' });
  assert.deepEqual(classifyProviderFailure(503, 'Model is unavailable due to overload'), { scope: 'model', kind: 'unavailable' });
  assert.deepEqual(classifyProviderFailure(503, 'upstream connection unavailable'), { scope: 'endpoint', endpointScope: 'provider', kind: 'transient' });
  assert.deepEqual(classifyProviderFailure(400, 'tool_choice is not supported for this model'), { scope: 'model', kind: 'unavailable' });
  assert.deepEqual(classifyProviderFailure(404, 'model gemini-flash not found at endpoint /v1/chat/completions'), { scope: 'model', kind: 'unavailable' });
  assert.deepEqual(classifyProviderFailure(404, 'route /v1/chat/completions not found'), { scope: 'endpoint', endpointScope: 'provider', kind: 'not_found' });
  assert.deepEqual(classifyProviderFailure(400, 'invalid function schema'), { scope: 'request', kind: 'invalid_request' });
  assert.deepEqual(classifyProviderFailure(400, 'Prompt exceeds the model context window'), { scope: 'model', kind: 'context' });
});

test('endpoint auth failure skips one key while the same model continues on a backup key', async () => {
  const temp = fs.mkdtempSync(path.resolve('.test-turn-failover-'));
  const originalFetch = globalThis.fetch;
  const groqCalls = [];
  const geminiCalls = [];
  try {
    fs.cpSync(path.resolve('src'), path.join(temp, 'src'), { recursive: true });
    fs.writeFileSync(path.join(temp, 'package.json'), '{"type":"module"}');
    fs.mkdirSync(path.join(temp, 'data'));
    fs.writeFileSync(path.join(temp, 'data', 'config.json'), JSON.stringify({
      schemaVersion: 6,
      keys: [
        { id: 'groq-1', providerId: 'groq', apiKey: 'mock-groq-1', enabled: true, status: 'Active' },
        { id: 'groq-2', providerId: 'groq', apiKey: 'mock-groq-2', enabled: true, status: 'Active' },
        { id: 'gemini-1', providerId: 'gemini', apiKey: 'mock-gemini', enabled: true, status: 'Active' }
      ],
      customProviders: [],
      groups: {
        OPUS: [],
        SONNET: [{ id: 'groq-worker', providerId: 'groq', modelId: 'qwen/qwen3.8-27b', displayName: 'Groq worker: Qwen', enabled: true }, { id: 'gemini-large', providerId: 'gemini', modelId: 'large-model', displayName: 'Gemini Large', enabled: true }],
        HAIKU: []
      }
    }));

    globalThis.fetch = async (url, options) => {
      const address = String(url);
      if (address === 'https://api.groq.com/openai/v1/models') {
        return new Response(JSON.stringify({ data: [{ id: 'qwen/qwen3.8-27b', context_window: 131072 }] }), { status: 200 });
      }
      if (address === 'https://generativelanguage.googleapis.com/v1beta/models') {
        return new Response(JSON.stringify({ models: [{ name: 'models/large-model', inputTokenLimit: 50000 }] }), { status: 200 });
      }
      if (address.endsWith('/chat/completions') && address.includes('api.groq.com')) {
        const call = { authorization: options.headers.Authorization, body: JSON.parse(options.body) };
        groqCalls.push(call);
        if (call.authorization === 'Bearer mock-groq-1') {
          return new Response(JSON.stringify({ error: { message: 'Invalid API key' } }), { status: 401 });
        }
        const hasToolResult = call.body.messages.some((message) => message.role === 'tool');
        const message = hasToolResult
          ? { role: 'assistant', content: 'Finished with the Groq backup key.' }
          : { role: 'assistant', content: null, tool_calls: [{ id: 'groq-read-1', type: 'function', function: { name: 'read_file', arguments: '{"path":"README.md"}' } }] };
        return new Response(JSON.stringify({ choices: [{ message, finish_reason: hasToolResult ? 'stop' : 'tool_calls' }] }), { status: 200 });
      }
      if (address.endsWith('/chat/completions') && address.includes('generativelanguage.googleapis.com')) {
        const body = JSON.parse(options.body);
        geminiCalls.push(body);
        const hasToolResult = body.messages.some((message) => message.role === 'tool');
        const message = hasToolResult
          ? { role: 'assistant', content: 'Finished after reading.' }
          : { role: 'assistant', content: null, tool_calls: [{ id: 'read-1', type: 'function', function: { name: 'read_file', arguments: '{"path":"README.md"}' } }] };
        return new Response(JSON.stringify({ choices: [{ message, finish_reason: hasToolResult ? 'stop' : 'tool_calls' }] }), { status: 200 });
      }
      throw new Error(`Unexpected mock URL: ${address}`);
    };

    const { executeGroupChat, completeTurnState } = await import(pathToFileURL(path.join(temp, 'src/router/failover.js')).href);
    const turnId = '11111111-1111-4111-8111-111111111111';
    const tool = { type: 'function', function: { name: 'read_file', description: 'Read a file', parameters: { type: 'object', properties: { path: { type: 'string' } } } } };
    const first = await executeGroupChat({
      requestedModel: 'SONNET', stagePlan: true, turnId,
      payload: { messages: [{ role: 'user', content: 'Read README.' }], tools: [tool], tool_choice: 'auto' }
    });
    assert.equal(first.ok, true);
    assert.equal(first.provider.id, 'groq');
    assert.equal(first.data.choices[0].message.tool_calls[0].id, 'groq-read-1');
    assert.deepEqual(groqCalls.map((call) => call.authorization), ['Bearer mock-groq-1', 'Bearer mock-groq-2']);

    const second = await executeGroupChat({
      requestedModel: 'SONNET', stagePlan: true, turnId,
      payload: { messages: [
        { role: 'user', content: 'Read README.' },
        first.data.choices[0].message,
        { role: 'tool', tool_call_id: 'groq-read-1', content: 'README contents' }
      ], tools: [tool], tool_choice: 'auto' }
    });
    assert.equal(second.ok, true);
    assert.equal(second.provider.id, 'groq');
    assert.deepEqual(groqCalls.map((call) => call.authorization), ['Bearer mock-groq-1', 'Bearer mock-groq-2', 'Bearer mock-groq-2']);
    assert.equal(geminiCalls.length, 0);

    assert.equal(completeTurnState(turnId), true);
    assert.equal(completeTurnState(turnId), false);
  } finally {
    globalThis.fetch = originalFetch;
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('a rejected request (400) moves on to the next model without retrying other keys, and is logged', async () => {
  const temp = fs.mkdtempSync(path.resolve('.test-invalid-request-'));
  const originalFetch = globalThis.fetch;
  let groqCalls = 0;
  let geminiCalls = 0;
  try {
    fs.cpSync(path.resolve('src'), path.join(temp, 'src'), { recursive: true });
    fs.writeFileSync(path.join(temp, 'package.json'), '{"type":"module"}');
    fs.mkdirSync(path.join(temp, 'data'));
    fs.writeFileSync(path.join(temp, 'data', 'config.json'), JSON.stringify({
      schemaVersion: 6,
      keys: [
        { id: 'groq-invalid-1', providerId: 'groq', apiKey: 'mock-groq-1', enabled: true, status: 'Active' },
        { id: 'groq-invalid-2', providerId: 'groq', apiKey: 'mock-groq-2', enabled: true, status: 'Active' },
        { id: 'gemini-valid', providerId: 'gemini', apiKey: 'mock-gemini', enabled: true, status: 'Active' }
      ],
      customProviders: [],
      groups: { OPUS: [], SONNET: [{ id: 'groq-worker', providerId: 'groq', modelId: 'qwen/qwen3.8-27b', displayName: 'Groq worker: Qwen', enabled: true }, { id: 'gemini', providerId: 'gemini', modelId: 'large-model', displayName: 'Gemini', enabled: true }], HAIKU: [] }
    }));
    globalThis.fetch = async (url) => {
      const address = String(url);
      if (address === 'https://api.groq.com/openai/v1/models') return new Response(JSON.stringify({ data: [{ id: 'qwen/qwen3.8-27b', context_window: 131072 }] }), { status: 200 });
      if (address === 'https://generativelanguage.googleapis.com/v1beta/models') return new Response(JSON.stringify({ models: [{ name: 'models/large-model', inputTokenLimit: 50000 }] }), { status: 200 });
      if (address.endsWith('/chat/completions') && address.includes('api.groq.com')) {
        groqCalls++;
        return new Response(JSON.stringify({ error: { message: 'invalid function schema' } }), { status: 400 });
      }
      if (address.endsWith('/chat/completions') && address.includes('generativelanguage.googleapis.com')) {
        geminiCalls++;
        return new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }] }), { status: 200 });
      }
      throw new Error(`Unexpected mocked URL: ${address}`);
    };

    const { executeGroupChat } = await import(pathToFileURL(path.join(temp, 'src/router/failover.js')).href);
    const result = await executeGroupChat({
      requestedModel: 'SONNET',
      stagePlan: true,
      turnId: '44444444-4444-4444-8444-444444444444',
      payload: { messages: [{ role: 'user', content: 'Test invalid tool schema.' }] }
    });
    assert.equal(result.ok, true);
    assert.equal(groqCalls, 1);
    assert.equal(geminiCalls, 1);
    const logged = JSON.parse(fs.readFileSync(path.join(temp, 'data', 'error-log.json'), 'utf8'));
    assert.equal(logged.length, 1);
    assert.equal(logged[0].status, 400);
    assert.equal(logged[0].kind, 'invalid_request');
    assert.match(logged[0].error, /invalid function schema/);
    assert.ok(!JSON.stringify(logged).includes('mock-groq'), 'API keys are never logged');
  } finally {
    globalThis.fetch = originalFetch;
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('when every model rejects the request it is reported as 400; common errors (503) are not logged', async () => {
  const temp = fs.mkdtempSync(path.resolve('.test-all-invalid-'));
  const originalFetch = globalThis.fetch;
  let calls = 0;
  let allReject = false;
  try {
    fs.cpSync(path.resolve('src'), path.join(temp, 'src'), { recursive: true });
    fs.writeFileSync(path.join(temp, 'package.json'), '{"type":"module"}');
    fs.mkdirSync(path.join(temp, 'data'));
    fs.writeFileSync(path.join(temp, 'data', 'config.json'), JSON.stringify({
      schemaVersion: 6,
      keys: [{ id: 'or-1', providerId: 'openrouter', apiKey: 'mock-or', enabled: true, status: 'Active' }],
      customProviders: [],
      groups: {
        OPUS: [
          { id: 'a', providerId: 'openrouter', modelId: 'model-a', displayName: 'A', enabled: true },
          { id: 'b', providerId: 'openrouter', modelId: 'model-b', displayName: 'B', enabled: true },
          { id: 'c', providerId: 'openrouter', modelId: 'model-c', displayName: 'C', enabled: true }
        ],
        SONNET: [], HAIKU: []
      }
    }));
    globalThis.fetch = async (url, init) => {
      const address = String(url);
      if (address.endsWith('/models')) return new Response(JSON.stringify({ data: [] }), { status: 200 });
      if (address.endsWith('/chat/completions')) {
        calls++;
        const model = JSON.parse(init.body).model;
        if (model === 'model-a' && !allReject) return new Response('Service Unavailable', { status: 503 });
        return new Response(JSON.stringify({ error: { message: `bad messages for ${model}` } }), { status: 400 });
      }
      throw new Error(`Unexpected mocked URL: ${address}`);
    };
    const { executeGroupChat } = await import(pathToFileURL(path.join(temp, 'src/router/failover.js')).href);
    const result = await executeGroupChat({ requestedModel: 'OPUS', payload: { messages: [{ role: 'user', content: 'hi' }] } });
    assert.equal(result.ok, false);
    assert.equal(calls, 3);
    // model-a's 503 is not a request rejection, so this is not reported as a bad request
    assert.notEqual(result.requestInvalid, true);
    const logged = JSON.parse(fs.readFileSync(path.join(temp, 'data', 'error-log.json'), 'utf8'));
    assert.deepEqual(logged.map((e) => [e.model, e.status]), [['model-b', 400], ['model-c', 400]]);

    allReject = true;
    const again = await executeGroupChat({ requestedModel: 'OPUS', payload: { messages: [{ role: 'user', content: 'hi' }] } });
    assert.equal(again.ok, false);
    assert.equal(again.requestInvalid, true);
    assert.match(again.summaryMessage, /Every model in OPUS rejected the request/);
  } finally {
    globalThis.fetch = originalFetch;
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('error log skips common failures', async () => {
  const { isCommonFailure } = await import('../src/utils/errorLog.js');
  for (const s of [429, 502, 503, 504, 529, 408, 0, undefined]) assert.equal(isCommonFailure(s, 'transient'), true, String(s));
  assert.equal(isCommonFailure(400, 'context'), true);
  for (const s of [400, 401, 404, 422, 500]) assert.equal(isCommonFailure(s, 'invalid_request'), false, String(s));
  assert.equal(isCommonFailure(200, 'stream_error'), false);
});

test('model-wide failure is skipped for the rest of a turn and last successful model resumes after tools', async () => {
  const temp = fs.mkdtempSync(path.resolve('.test-turn-routing-'));
  const originalFetch = globalThis.fetch;
  const groqCalls = [];
  const geminiCalls = [];
  try {
    fs.cpSync(path.resolve('src'), path.join(temp, 'src'), { recursive: true });
    fs.writeFileSync(path.join(temp, 'package.json'), '{"type":"module"}');
    fs.mkdirSync(path.join(temp, 'data'));
    fs.writeFileSync(path.join(temp, 'data', 'config.json'), JSON.stringify({
      schemaVersion: 6,
      keys: [
        { id: 'groq-key-1', providerId: 'groq', apiKey: 'mock-groq-key-1', enabled: true, status: 'Active' },
        { id: 'groq-key-2', providerId: 'groq', apiKey: 'mock-groq-key-2', enabled: true, status: 'Active' },
        { id: 'gemini-key', providerId: 'gemini', apiKey: 'mock-gemini-key', enabled: true, status: 'Active' }
      ],
      groups: {
        OPUS: [],
        SONNET: [{ id: 'groq-worker', providerId: 'groq', modelId: 'qwen/qwen3.8-27b', displayName: 'Groq worker: Qwen', enabled: true }, { id: 'gemini-fallback', providerId: 'gemini', modelId: 'large-model', displayName: 'Gemini Large', enabled: true }],
        HAIKU: []
      },
      customProviders: []
    }));

    globalThis.fetch = async (url, options) => {
      const address = String(url);
      if (address === 'https://api.groq.com/openai/v1/models') {
        return new Response(JSON.stringify({ data: [{ id: 'qwen/qwen3.8-27b', context_window: 131072 }] }), { status: 200 });
      }
      if (address === 'https://generativelanguage.googleapis.com/v1beta/models') {
        return new Response(JSON.stringify({ models: [{ name: 'models/large-model', inputTokenLimit: 50000 }] }), { status: 200 });
      }
      if (address.endsWith('/chat/completions') && address.includes('api.groq.com')) {
        groqCalls.push({ body: JSON.parse(options.body), authorization: options.headers.Authorization });
        return new Response(JSON.stringify({ error: { message: 'model is currently unavailable because capacity is exhausted' } }), { status: 503 });
      }
      if (address.endsWith('/chat/completions') && address.includes('generativelanguage.googleapis.com')) {
        const body = JSON.parse(options.body);
        geminiCalls.push(body);
        const hasToolResult = body.messages.some((message) => message.role === 'tool');
        const message = hasToolResult
          ? { role: 'assistant', content: 'Finished after reading the file.' }
          : { role: 'assistant', content: null, tool_calls: [{ id: 'read-once', type: 'function', function: { name: 'read_file', arguments: '{"path":"README.md"}' } }] };
        return new Response(JSON.stringify({ choices: [{ message, finish_reason: hasToolResult ? 'stop' : 'tool_calls' }] }), { status: 200 });
      }
      throw new Error(`Unexpected mocked URL: ${address}`);
    };

    const { executeGroupChat, completeTurnState } = await import(pathToFileURL(path.join(temp, 'src/router/failover.js')).href);
    const turnId = '11111111-1111-4111-8111-111111111111';
    const tool = { type: 'function', function: { name: 'read_file', description: 'Read a file', parameters: { type: 'object', properties: { path: { type: 'string' } } } } };
    const first = await executeGroupChat({
      requestedModel: 'SONNET',
      stagePlan: true,
      turnId,
      payload: { messages: [{ role: 'user', content: 'Read README and explain it.' }], tools: [tool], tool_choice: 'auto' }
    });
    assert.equal(first.ok, true);
    assert.equal(first.provider.id, 'gemini');
    assert.equal(first.data.choices[0].message.tool_calls[0].id, 'read-once');
    assert.equal(groqCalls.length, 1, 'model-wide failure stops trying the other Groq key');

    const second = await executeGroupChat({
      requestedModel: 'SONNET',
      stagePlan: true,
      turnId,
      payload: { messages: [
        { role: 'user', content: 'Read README and explain it.' },
        first.data.choices[0].message,
        { role: 'tool', tool_call_id: 'read-once', content: 'Project README contents' }
      ], tools: [tool], tool_choice: 'auto' }
    });
    assert.equal(second.ok, true);
    assert.equal(second.provider.id, 'gemini');
    assert.equal(groqCalls.length, 1, 'failed model is not retried on the next tool round');
    assert.equal(geminiCalls.length, 2);
    assert.ok(geminiCalls[1].messages.some((message) => message.role === 'tool'));

    assert.equal(completeTurnState(turnId), true);
    assert.equal(completeTurnState(turnId), false);
    const nextTurn = await executeGroupChat({
      requestedModel: 'SONNET',
      stagePlan: true,
      turnId: '22222222-2222-4222-8222-222222222222',
      payload: { messages: [{ role: 'user', content: 'New user turn.' }], tools: [tool], tool_choice: 'auto' }
    });
    assert.equal(nextTurn.ok, true);
    assert.equal(groqCalls.length, 2, 'a fresh turn starts with a fresh turn-level failure registry');
  } finally {
    globalThis.fetch = originalFetch;
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('provider circuit breaker opens only after repeated transient failures across turns', async () => {
  const temp = fs.mkdtempSync(path.resolve('.test-circuit-breaker-'));
  const originalFetch = globalThis.fetch;
  let groqCalls = 0;
  let geminiCalls = 0;
  try {
    fs.cpSync(path.resolve('src'), path.join(temp, 'src'), { recursive: true });
    fs.writeFileSync(path.join(temp, 'package.json'), '{"type":"module"}');
    fs.mkdirSync(path.join(temp, 'data'));
    fs.writeFileSync(path.join(temp, 'data', 'config.json'), JSON.stringify({
      schemaVersion: 6,
      keys: [
        { id: 'groq-circuit', providerId: 'groq', apiKey: 'mock-groq', enabled: true, status: 'Active' },
        { id: 'gemini-circuit', providerId: 'gemini', apiKey: 'mock-gemini', enabled: true, status: 'Active' }
      ],
      customProviders: [],
      groups: { OPUS: [], SONNET: [{ id: 'groq-worker', providerId: 'groq', modelId: 'qwen/qwen3.8-27b', displayName: 'Groq worker: Qwen', enabled: true }, { id: 'gemini-backup', providerId: 'gemini', modelId: 'large-model', displayName: 'Gemini', enabled: true }], HAIKU: [] }
    }));
    globalThis.fetch = async (url) => {
      const address = String(url);
      if (address === 'https://api.groq.com/openai/v1/models') return new Response(JSON.stringify({ data: [{ id: 'qwen/qwen3.8-27b', context_window: 131072 }] }), { status: 200 });
      if (address === 'https://generativelanguage.googleapis.com/v1beta/models') return new Response(JSON.stringify({ models: [{ name: 'models/large-model', inputTokenLimit: 50000 }] }), { status: 200 });
      if (address.endsWith('/chat/completions') && address.includes('api.groq.com')) {
        groqCalls++;
        return new Response(JSON.stringify({ error: { message: 'upstream connection reset' } }), { status: 503 });
      }
      if (address.endsWith('/chat/completions') && address.includes('generativelanguage.googleapis.com')) {
        geminiCalls++;
        return new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }] }), { status: 200 });
      }
      throw new Error(`Unexpected mocked URL: ${address}`);
    };

    const { executeGroupChat, completeTurnState } = await import(pathToFileURL(path.join(temp, 'src/router/failover.js')).href);
    for (let i = 1; i <= 4; i++) {
      const turnId = `33333333-3333-4333-8333-${String(i).padStart(12, '0')}`;
      const result = await executeGroupChat({
        requestedModel: 'SONNET',
        stagePlan: true,
        turnId,
        payload: { messages: [{ role: 'user', content: `Task ${i}` }] }
      });
      assert.equal(result.ok, true);
      completeTurnState(turnId);
    }
    assert.equal(groqCalls, 3, 'the fourth turn is blocked by the opened provider circuit');
    assert.equal(geminiCalls, 4, 'each turn falls through to the next eligible model');
  } finally {
    globalThis.fetch = originalFetch;
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('stage candidates: all Groq workers (stage group first, each once), then only the stage group\'s main models', async () => {
  const { buildStagePlanCandidates } = await import('../src/router/failover.js');
  const g = (id, providerId, modelId, enabled = true) => ({ id, providerId, modelId, displayName: id, enabled });
  const groups = {
    OPUS: [g('o-main', 'gemini', 'pro'), g('o-w1', 'groq', 'openai/gpt-oss-120b'), g('o-w2', 'groq', 'qwen/qwen3.8-27b')],
    SONNET: [g('s-main', 'cohere', 'command'), g('s-w1', 'groq', 'qwen/qwen3.8-27b'), g('s-w2', 'groq', 'custom-groq-model')],
    HAIKU: [g('h-main', 'gemini', 'lite'), g('h-off', 'gemini', 'off', false), g('h-w1', 'groq', 'openai/gpt-oss-20b'), g('h-w2', 'groq', 'disabled-worker', false)]
  };
  const order = (group) => buildStagePlanCandidates(group, groups).map((m) => m.id);
  assert.deepEqual(order('HAIKU'), ['h-w1', 's-w1', 's-w2', 'o-w1', 'h-main']);
  assert.deepEqual(order('SONNET'), ['s-w1', 's-w2', 'o-w1', 'h-w1', 's-main']);
  assert.deepEqual(order('OPUS'), ['o-w1', 'o-w2', 's-w2', 'h-w1', 'o-main']);
  assert.ok(buildStagePlanCandidates('OPUS', groups).filter((m) => m.providerId === 'groq').every((m) => m._worker));
});

test('each plan stage starts from its own group\'s first worker, not the worker that answered the previous stage', async () => {
  const temp = fs.mkdtempSync(path.resolve('.test-stage-sticky-'));
  const originalFetch = globalThis.fetch;
  const models = [];
  try {
    fs.cpSync(path.resolve('src'), path.join(temp, 'src'), { recursive: true });
    fs.writeFileSync(path.join(temp, 'package.json'), '{"type":"module"}');
    fs.mkdirSync(path.join(temp, 'data'));
    const w = (id, modelId) => ({ id, providerId: 'groq', modelId, displayName: modelId, enabled: true });
    fs.writeFileSync(path.join(temp, 'data', 'config.json'), JSON.stringify({
      schemaVersion: 6,
      keys: [{ id: 'groq-1', providerId: 'groq', apiKey: 'mock-groq', enabled: true, status: 'Active' }],
      customProviders: [],
      groups: {
        OPUS: [w('o1', 'openai/gpt-oss-120b'), w('o2', 'openai/gpt-oss-20b')],
        SONNET: [],
        HAIKU: [w('h1', 'openai/gpt-oss-20b'), w('h2', 'openai/gpt-oss-120b')]
      }
    }));
    globalThis.fetch = async (url, options) => {
      const address = String(url);
      if (address.endsWith('/models')) return new Response(JSON.stringify({ data: [] }), { status: 200 });
      const model = JSON.parse(options.body).model;
      models.push(model);
      return new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }] }), { status: 200 });
    };
    const { executeGroupChat } = await import(pathToFileURL(path.join(temp, 'src/router/failover.js')).href);
    const turnId = '55555555-5555-4555-8555-555555555555';
    const run = (group, stageNumber) => executeGroupChat({ requestedModel: group, stagePlan: true, turnId, options: { stageNumber }, payload: { messages: [{ role: 'user', content: 'stage' }] } });

    // Stage 1 (HAIKU): its first worker answers.
    assert.equal((await run('HAIKU', 1)).candidate.modelId, 'openai/gpt-oss-20b');
    // Stage 2 (OPUS) starts on OPUS's first worker, not the 20B that answered stage 1.
    assert.equal((await run('OPUS', 2)).candidate.modelId, 'openai/gpt-oss-120b');
    // Stage 3 (HAIKU) starts on 20B again.
    assert.equal((await run('HAIKU', 3)).candidate.modelId, 'openai/gpt-oss-20b');
    assert.deepEqual(models, ['openai/gpt-oss-20b', 'openai/gpt-oss-120b', 'openai/gpt-oss-20b']);
  } finally {
    globalThis.fetch = originalFetch;
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('0.16.30: a model that would leave less than the asked reply room is skipped; a cut-off model is avoided on retry', async () => {
  const temp = fs.mkdtempSync(path.resolve('.test-min-room-'));
  const originalFetch = globalThis.fetch;
  const completions = [];
  try {
    fs.cpSync(path.resolve('src'), path.join(temp, 'src'), { recursive: true });
    fs.writeFileSync(path.join(temp, 'package.json'), '{"type":"module"}');
    fs.mkdirSync(path.join(temp, 'data'));
    fs.writeFileSync(path.join(temp, 'data', 'config.json'), JSON.stringify({
      schemaVersion: 7,
      keys: [{ id: 'or-test', providerId: 'openrouter', apiKey: 'mock-or-key', enabled: true, status: 'Active' }],
      groups: {
        OPUS: [],
        SONNET: [
          { id: 'small', providerId: 'openrouter', modelId: 'small-model', displayName: 'Small', enabled: true },
          { id: 'large', providerId: 'openrouter', modelId: 'large-model', displayName: 'Large', enabled: true }
        ],
        HAIKU: []
      },
      customProviders: []
    }));
    globalThis.fetch = async (url, options) => {
      const address = String(url);
      if (address === 'https://openrouter.ai/api/v1/models') {
        return new Response(JSON.stringify({ data: [
          { id: 'small-model', context_length: 14000, top_provider: { max_completion_tokens: 8192 } },
          { id: 'large-model', context_length: 100000, top_provider: { max_completion_tokens: 8192 } }
        ] }), { status: 200 });
      }
      if (address.endsWith('/chat/completions')) {
        const body = JSON.parse(options.body);
        completions.push(body.model);
        return new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }] }), { status: 200 });
      }
      throw new Error(`Unexpected mock URL: ${address}`);
    };
    const { executeGroupChat } = await import(pathToFileURL(path.join(temp, 'src/router/failover.js')).href);
    const payload = { messages: [{ role: 'user', content: `Explain.\n${'const value = 1;\n'.repeat(1900)}` }] };

    // About 8k tokens of input: fits the small model with the normal 4k reserve…
    let result = await executeGroupChat({ requestedModel: 'SONNET', payload, turnId: '00000000-0000-4000-8000-000000000001' });
    assert.equal(result.ok, true);
    assert.equal(completions.at(-1), 'small-model');
    // …but it would leave less than 8192 tokens for the reply, so with the minimum it is skipped.
    result = await executeGroupChat({ requestedModel: 'SONNET', payload, turnId: '00000000-0000-4000-8000-000000000002', options: { minOutputTokens: 8192 } });
    assert.equal(result.ok, true);
    assert.equal(completions.at(-1), 'large-model');
    assert.ok(result.attempts.some((a) => a.contextOverflow && /keeping 8192 tokens free for the reply/.test(a.reason)));

    // Same turn: refused while the request was too big, used again once it is small (Kairo moved older steps out).
    const tiny = { messages: [{ role: 'user', content: 'short now' }] };
    await executeGroupChat({ requestedModel: 'SONNET', payload, turnId: '00000000-0000-4000-8000-000000000004', options: { minOutputTokens: 8192 } });
    assert.equal(completions.at(-1), 'large-model');
    // (the large model is avoided here, so only the small one, refused a moment ago, can answer)
    const again = await executeGroupChat({ requestedModel: 'SONNET', payload: tiny, turnId: '00000000-0000-4000-8000-000000000004', options: { minOutputTokens: 8192, avoidLastModel: true } });
    assert.equal(again.ok, true);
    assert.equal(completions.at(-1), 'small-model');

    // The small model answered, but its reply was cut off: the retry of this turn avoids it.
    const short = { messages: [{ role: 'user', content: 'hi' }] };
    await executeGroupChat({ requestedModel: 'SONNET', payload: short, turnId: '00000000-0000-4000-8000-000000000003' });
    assert.equal(completions.at(-1), 'small-model');
    await executeGroupChat({ requestedModel: 'SONNET', payload: short, turnId: '00000000-0000-4000-8000-000000000003', options: { avoidLastModel: true } });
    assert.equal(completions.at(-1), 'large-model');
  } finally {
    globalThis.fetch = originalFetch;
    fs.rmSync(temp, { recursive: true, force: true });
  }
});
