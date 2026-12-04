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
      keys: [
        { id: 'groq-test', providerId: 'groq', apiKey: 'mock-groq-key', enabled: true, status: 'Active' },
        { id: 'gemini-test', providerId: 'gemini', apiKey: 'mock-gemini-key', enabled: true, status: 'Active' }
      ],
      groups: {
        OPUS: [],
        SONNET: [{ id: 'gemini-large', providerId: 'gemini', modelId: 'large-model', displayName: 'Gemini Large', enabled: true }],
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
      schemaVersion: 5,
      keys: [
        { id: 'groq-1', providerId: 'groq', apiKey: 'mock-groq-1', enabled: true, status: 'Active' },
        { id: 'groq-2', providerId: 'groq', apiKey: 'mock-groq-2', enabled: true, status: 'Active' },
        { id: 'gemini-1', providerId: 'gemini', apiKey: 'mock-gemini', enabled: true, status: 'Active' }
      ],
      customProviders: [],
      groups: {
        OPUS: [],
        SONNET: [{ id: 'gemini-large', providerId: 'gemini', modelId: 'large-model', displayName: 'Gemini Large', enabled: true }],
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

test('malformed requests stop without retrying every key and model', async () => {
  const temp = fs.mkdtempSync(path.resolve('.test-invalid-request-'));
  const originalFetch = globalThis.fetch;
  let groqCalls = 0;
  let geminiCalls = 0;
  try {
    fs.cpSync(path.resolve('src'), path.join(temp, 'src'), { recursive: true });
    fs.writeFileSync(path.join(temp, 'package.json'), '{"type":"module"}');
    fs.mkdirSync(path.join(temp, 'data'));
    fs.writeFileSync(path.join(temp, 'data', 'config.json'), JSON.stringify({
      schemaVersion: 5,
      keys: [
        { id: 'groq-invalid-1', providerId: 'groq', apiKey: 'mock-groq-1', enabled: true, status: 'Active' },
        { id: 'groq-invalid-2', providerId: 'groq', apiKey: 'mock-groq-2', enabled: true, status: 'Active' },
        { id: 'gemini-valid', providerId: 'gemini', apiKey: 'mock-gemini', enabled: true, status: 'Active' }
      ],
      customProviders: [],
      groups: { OPUS: [], SONNET: [{ id: 'gemini', providerId: 'gemini', modelId: 'large-model', displayName: 'Gemini', enabled: true }], HAIKU: [] }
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
    assert.equal(result.ok, false);
    assert.equal(result.requestInvalid, true);
    assert.equal(groqCalls, 1);
    assert.equal(geminiCalls, 0);
  } finally {
    globalThis.fetch = originalFetch;
    fs.rmSync(temp, { recursive: true, force: true });
  }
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
      schemaVersion: 5,
      keys: [
        { id: 'groq-key-1', providerId: 'groq', apiKey: 'mock-groq-key-1', enabled: true, status: 'Active' },
        { id: 'groq-key-2', providerId: 'groq', apiKey: 'mock-groq-key-2', enabled: true, status: 'Active' },
        { id: 'gemini-key', providerId: 'gemini', apiKey: 'mock-gemini-key', enabled: true, status: 'Active' }
      ],
      groups: {
        OPUS: [],
        SONNET: [{ id: 'gemini-fallback', providerId: 'gemini', modelId: 'large-model', displayName: 'Gemini Large', enabled: true }],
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
      schemaVersion: 5,
      keys: [
        { id: 'groq-circuit', providerId: 'groq', apiKey: 'mock-groq', enabled: true, status: 'Active' },
        { id: 'gemini-circuit', providerId: 'gemini', apiKey: 'mock-gemini', enabled: true, status: 'Active' }
      ],
      customProviders: [],
      groups: { OPUS: [], SONNET: [{ id: 'gemini-backup', providerId: 'gemini', modelId: 'large-model', displayName: 'Gemini', enabled: true }], HAIKU: [] }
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
