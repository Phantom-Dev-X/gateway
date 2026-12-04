import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { callOpenAICompat } from '../src/router/adapters/openaiCompat.js';

test('Cohere compatibility requests keep tools but omit unsupported automatic tool_choice', async () => {
  const originalFetch = globalThis.fetch;
  let body;
  globalThis.fetch = async (_url, options) => {
    body = JSON.parse(options.body);
    return new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }] }), { status: 200 });
  };
  try {
    const result = await callOpenAICompat({
      provider: { id: 'cohere', baseUrl: 'https://api.cohere.ai/compatibility/v1/chat/completions' },
      apiKey: 'mock-cohere-key',
      modelId: 'command-a-plus-05-2026',
      payload: {
        messages: [{ role: 'user', content: 'test' }],
        tools: [{ type: 'function', function: { name: 'noop', parameters: { type: 'object', properties: {} } } }],
        tool_choice: 'auto'
      }
    });
    assert.equal(result.ok, true);
    assert.equal(body.tool_choice, undefined);
    assert.equal(body.tools.length, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('dashboard lists Cohere chat models and sends a direct model test with the saved key', async () => {
  const temp = fs.mkdtempSync(path.resolve('.test-provider-models-'));
  const originalFetch = globalThis.fetch;
  const nativeFetch = globalThis.fetch;
  let completionRequest;
  let server;
  try {
    fs.cpSync(path.resolve('src'), path.join(temp, 'src'), { recursive: true });
    fs.writeFileSync(path.join(temp, 'package.json'), '{"type":"module"}');
    fs.mkdirSync(path.join(temp, 'data'));
    fs.writeFileSync(path.join(temp, 'data', 'config.json'), JSON.stringify({
      schemaVersion: 3,
      keys: [{ id: 'cohere-test', providerId: 'cohere', apiKey: 'mock-cohere-key', enabled: true, status: 'Active' }],
      customProviders: [],
      groups: { OPUS: [], SONNET: [], HAIKU: [] }
    }));
    globalThis.fetch = async (url, options) => {
      const address = String(url);
      if (address === 'https://api.cohere.com/v1/models?endpoint=chat&page_size=1000') {
        assert.equal(options.headers.Authorization, 'Bearer mock-cohere-key');
        return new Response(JSON.stringify({ models: [{ name: 'command-a-plus-05-2026', endpoints: ['chat'], context_length: 436000, features: ['tools'] }] }), { status: 200 });
      }
      if (address === 'https://api.cohere.ai/compatibility/v1/chat/completions') {
        completionRequest = { authorization: options.headers.Authorization, body: JSON.parse(options.body) };
        return new Response(JSON.stringify({
          choices: [{ message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 }
        }), { status: 200 });
      }
      throw new Error(`Unexpected mocked URL: ${address}`);
    };

    const { default: express } = await import('express');
    const { default: admin } = await import(pathToFileURL(path.join(temp, 'src/routes/admin.js')).href);
    const app = express();
    app.use(express.json());
    app.use('/api', admin);
    server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;

    const listed = await nativeFetch(`${base}/api/keys/cohere-test/models`);
    assert.equal(listed.status, 200);
    const catalog = await listed.json();
    assert.equal(catalog.models[0].id, 'command-a-plus-05-2026');
    assert.equal(catalog.models[0].contextWindow, 436000);

    const blocked = await nativeFetch(`${base}/api/keys/cohere-test/test-chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://attacker.example' },
      body: JSON.stringify({ modelId: 'command-a-plus-05-2026', message: 'Reply with OK.' })
    });
    assert.equal(blocked.status, 403);
    assert.equal(completionRequest, undefined);

    const response = await nativeFetch(`${base}/api/keys/cohere-test/test-chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ modelId: 'command-a-plus-05-2026', message: 'Reply with OK.' })
    });
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.equal(result.output, 'OK');
    assert.equal(result.modelId, 'command-a-plus-05-2026');
    assert.equal(completionRequest.authorization, 'Bearer mock-cohere-key');
    assert.equal(completionRequest.body.messages[0].content, 'Reply with OK.');
    assert.equal(JSON.stringify(result).includes('mock-cohere-key'), false);
  } finally {
    globalThis.fetch = originalFetch;
    if (server) await new Promise((resolve) => server.close(resolve));
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('existing groups replace the Kilo alias and add only the chosen main and backup pairs', async () => {
  const temp = fs.mkdtempSync(path.resolve('.test-config-migration-'));
  try {
    fs.cpSync(path.resolve('src'), path.join(temp, 'src'), { recursive: true });
    fs.writeFileSync(path.join(temp, 'package.json'), '{"type":"module"}');
    fs.mkdirSync(path.join(temp, 'data'));
    fs.writeFileSync(path.join(temp, 'data', 'config.json'), JSON.stringify({
      keys: [{ id: 'existing-key', providerId: 'groq', apiKey: 'mock-preserved-key', enabled: true, status: 'Active' }],
      customProviders: [],
      groups: {
        OPUS: [{ id: 'old-kilo', providerId: 'kilo', modelId: 'kilo-code', displayName: 'Old Kilo', enabled: true }],
        SONNET: [],
        HAIKU: []
      }
    }));

    const { getGroups } = await import(pathToFileURL(path.join(temp, 'src/config/store.js')).href);
    const groups = getGroups();
    for (const group of ['OPUS', 'SONNET', 'HAIKU']) {
      assert.equal(groups[group].filter((model) => model.providerId === 'kilo').length, 2);
      assert.equal(groups[group].filter((model) => model.providerId === 'cohere').length, 2);
    }
    assert.equal(groups.OPUS.some((model) => model.modelId === 'kilo-code'), false);
    const saved = JSON.parse(fs.readFileSync(path.join(temp, 'data', 'config.json'), 'utf8'));
    assert.equal(saved.schemaVersion, 3);
    for (const group of ['OPUS', 'SONNET', 'HAIKU']) {
      assert.equal(groups[group].filter((model) => model.providerId === 'nvidia').length, 2);
    }
    assert.equal(saved.keys[0].apiKey, 'mock-preserved-key');
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('dashboard sends a Kilo model test to the Kilo OpenAI-compatible endpoint', async () => {
  const temp = fs.mkdtempSync(path.resolve('.test-kilo-model-test-'));
  const originalFetch = globalThis.fetch;
  const nativeFetch = globalThis.fetch;
  let completionRequest;
  let server;
  try {
    fs.cpSync(path.resolve('src'), path.join(temp, 'src'), { recursive: true });
    fs.writeFileSync(path.join(temp, 'package.json'), '{"type":"module"}');
    fs.mkdirSync(path.join(temp, 'data'));
    fs.writeFileSync(path.join(temp, 'data', 'config.json'), JSON.stringify({
      schemaVersion: 3,
      keys: [{ id: 'kilo-test', providerId: 'kilo', apiKey: 'mock-kilo-key', enabled: true, status: 'Active' }],
      customProviders: [],
      groups: { OPUS: [], SONNET: [], HAIKU: [] }
    }));
    globalThis.fetch = async (url, options) => {
      const address = String(url);
      if (address === 'https://ai-gateway.kilo.ai/api/v1/models') {
        assert.equal(options.headers.Authorization, undefined);
        return new Response(JSON.stringify({ data: [{ id: 'particle-ai/particle-1:free', name: 'Particle 1', context_length: 1048576, architecture: { output_modalities: ['text'] } }] }), { status: 200 });
      }
      if (address === 'https://ai-gateway.kilo.ai/api/v1/chat/completions') {
        completionRequest = { authorization: options.headers.Authorization, body: JSON.parse(options.body) };
        return new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'Kilo OK' }, finish_reason: 'stop' }] }), { status: 200 });
      }
      throw new Error(`Unexpected mocked URL: ${address}`);
    };

    const { default: express } = await import('express');
    const { default: admin } = await import(pathToFileURL(path.join(temp, 'src/routes/admin.js')).href);
    const app = express();
    app.use(express.json());
    app.use('/api', admin);
    server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;

    const listed = await nativeFetch(`${base}/api/keys/kilo-test/models`);
    assert.equal(listed.status, 200);
    assert.equal((await listed.json()).models[0].id, 'particle-ai/particle-1:free');
    const response = await nativeFetch(`${base}/api/keys/kilo-test/test-chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ modelId: 'particle-ai/particle-1:free', message: 'Reply with OK.' })
    });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).output, 'Kilo OK');
    assert.equal(completionRequest.authorization, 'Bearer mock-kilo-key');
    assert.equal(completionRequest.body.model, 'particle-ai/particle-1:free');
  } finally {
    globalThis.fetch = originalFetch;
    if (server) await new Promise((resolve) => server.close(resolve));
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('schema v2 configs gain the direct NVIDIA Build pairs once, keeping the user\'s own entries', async () => {
  const temp = fs.mkdtempSync(path.resolve('.test-config-nvidia-'));
  try {
    fs.cpSync(path.resolve('src'), path.join(temp, 'src'), { recursive: true });
    fs.writeFileSync(path.join(temp, 'package.json'), '{"type":"module"}');
    fs.mkdirSync(path.join(temp, 'data'));
    const mine = { id: 'mine', providerId: 'gemini', modelId: 'my-model', displayName: 'Mine', enabled: false };
    const ownNvidia = { id: 'own-nv', providerId: 'nvidia', modelId: 'nvidia/nemotron-3.5-lightning-30b-a3b', displayName: 'My Lightning', enabled: true };
    fs.writeFileSync(path.join(temp, 'data', 'config.json'), JSON.stringify({
      schemaVersion: 2,
      keys: [{ id: 'nv', providerId: 'nvidia', apiKey: 'nvapi-mock', enabled: true, status: 'Active' }],
      customProviders: [],
      groups: { OPUS: [mine], SONNET: [], HAIKU: [ownNvidia] }
    }));
    const { getGroups } = await import(pathToFileURL(path.join(temp, 'src/config/store.js')).href);
    const groups = getGroups();
    assert.deepEqual(groups.OPUS[0], mine, 'user entries are kept first and untouched');
    assert.deepEqual(groups.OPUS.slice(1).map((m) => m.modelId), ['nvidia/nemotron-3-ultra-550b-a55b', 'moonshotai/kimi-k3.1-pro']);
    assert.ok(groups.OPUS.every((m) => m.providerId !== 'kilo' && m.providerId !== 'cohere'), 'v2 configs are not re-backfilled with kilo/cohere');
    assert.equal(groups.SONNET.filter((m) => m.providerId === 'nvidia').length, 2);
    assert.deepEqual(groups.HAIKU.map((m) => m.id), ['own-nv', 'haiku-nvidia-backup'], 'an existing model is not duplicated');
    const saved = JSON.parse(fs.readFileSync(path.join(temp, 'data', 'config.json'), 'utf8'));
    assert.equal(saved.schemaVersion, 3);
    assert.equal(saved.keys[0].apiKey, 'nvapi-mock');
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});
