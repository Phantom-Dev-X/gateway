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
      schemaVersion: 5,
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
      // Schema 7: the free Kilo models are no longer in OPUS ("Optus").
      assert.equal(groups[group].filter((model) => model.providerId === 'kilo').length, group === 'OPUS' ? 0 : 2);
      assert.equal(groups[group].filter((model) => model.providerId === 'cohere').length, 2);
    }
    assert.equal(groups.OPUS.some((model) => model.modelId === 'kilo-code'), false);
    const saved = JSON.parse(fs.readFileSync(path.join(temp, 'data', 'config.json'), 'utf8'));
    assert.equal(saved.schemaVersion, 7);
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
      schemaVersion: 5,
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
    assert.deepEqual(groups.OPUS.slice(1, 3).map((m) => m.modelId), ['nvidia/nemotron-3-ultra-550b-a55b', 'moonshotai/kimi-k3.1-pro']);
    assert.ok(groups.OPUS.every((m) => m.providerId !== 'kilo' && m.providerId !== 'cohere'), 'v2 configs are not re-backfilled with kilo/cohere');
    assert.equal(groups.SONNET.filter((m) => m.providerId === 'nvidia').length, 2);
    assert.deepEqual(groups.HAIKU.filter((m) => m.providerId === 'nvidia').map((m) => m.id), ['own-nv', 'haiku-nvidia-backup'], 'an existing model is not duplicated');
    const saved = JSON.parse(fs.readFileSync(path.join(temp, 'data', 'config.json'), 'utf8'));
    assert.equal(saved.schemaVersion, 7);
    assert.equal(saved.keys[0].apiKey, 'nvapi-mock');
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('schema v3 configs gain the Gonka pairs (Router: main+backup per group; Broker: MiniMax+GLM in OPUS, DeepSeek in SONNET)', async () => {
  const temp = fs.mkdtempSync(path.resolve('.test-config-gonka-'));
  try {
    fs.cpSync(path.resolve('src'), path.join(temp, 'src'), { recursive: true });
    fs.writeFileSync(path.join(temp, 'package.json'), '{"type":"module"}');
    fs.mkdirSync(path.join(temp, 'data'));
    const mine = { id: 'mine', providerId: 'gemini', modelId: 'my-model', displayName: 'Mine', enabled: true };
    fs.writeFileSync(path.join(temp, 'data', 'config.json'), JSON.stringify({
      schemaVersion: 3, keys: [], customProviders: [],
      groups: { OPUS: [mine], SONNET: [], HAIKU: [] }
    }));
    const { getGroups } = await import(pathToFileURL(path.join(temp, 'src/config/store.js')).href);
    const { detectProviderByPrefix } = await import(pathToFileURL(path.join(temp, 'src/config/providers.js')).href);
    const groups = getGroups();
    const ids = (g, p) => groups[g].filter((m) => m.providerId === p).map((m) => m.modelId);
    assert.deepEqual(groups.OPUS[0], mine);
    assert.ok(groups.OPUS.every((m) => m.providerId !== 'nvidia'), 'v3 configs are not re-backfilled with nvidia');
    assert.deepEqual(ids('OPUS', 'gonkarouter'), ['MiniMaxAI/MiniMax-M2.7', 'deepseek-ai/DeepSeek-V4-Flash-0731']);
    assert.deepEqual(ids('SONNET', 'gonkarouter'), ['deepseek-ai/DeepSeek-V4-Flash-0731', 'MiniMaxAI/MiniMax-M2.7']);
    assert.deepEqual(ids('HAIKU', 'gonkarouter'), ['zai-org/GLM-5.3-Flash', 'deepseek-ai/DeepSeek-V4-Flash-0731']);
    assert.deepEqual(ids('OPUS', 'gonkabroker'), ['MiniMaxAI/MiniMax-M2.7', 'zai-org/GLM-5.3-Flash']);
    assert.deepEqual(ids('SONNET', 'gonkabroker'), ['deepseek-ai/DeepSeek-V4-Flash-0731']);
    assert.deepEqual(ids('HAIKU', 'gonkabroker'), []);
    assert.ok(groups.OPUS.filter((m) => m.providerId === 'gonkarouter').every((m) => m.maxOutputTokens === 4096));
    assert.equal(detectProviderByPrefix('gnk-prx-abc123'), 'gonkabroker');
    assert.equal(detectProviderByPrefix('gnk-prx_abc123'), 'gonkabroker');
    assert.equal(detectProviderByPrefix('sk-abc123'), null, 'plain sk- keys are not guessed');
    assert.equal(JSON.parse(fs.readFileSync(path.join(temp, 'data', 'config.json'), 'utf8')).schemaVersion, 7);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('GonkaRouter requests are capped at 4096 output tokens and ask for stream usage; Broker limits are read from its catalog', async () => {
  const { parseModelCatalog } = await import('../src/router/modelLimits.js');
  const catalog = parseModelCatalog({ data: [
    { id: 'zai-org/GLM-5.3-Flash', context_length: 400000, max_output_length: 16384, output_modalities: ['text'] },
    { id: 'BAAI/bge-m3', context_length: 8192, max_output_length: 0, output_modalities: ['embeddings'] }
  ] });
  const glm = catalog.get ? catalog.get('zai-org/glm-5.3-flash') || catalog.get('zai-org/GLM-5.3-Flash') : null;
  assert.ok(glm, 'catalog entry found');
  assert.equal(glm.contextWindow, 400000);
  assert.equal(glm.maxOutputTokens, 16384);

  const originalFetch = globalThis.fetch;
  let sent;
  globalThis.fetch = async (url, options) => {
    sent = { url: String(url), body: JSON.parse(options.body) };
    return new Response('data: {"choices":[{"delta":{"content":"OK"}}]}\n\ndata: [DONE]\n\n', { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
  };
  try {
    const provider = { id: 'gonkarouter', baseUrl: 'https://api.gonkarouter.io/v1/chat/completions', adapter: 'openai' };
    const result = await callOpenAICompat({ provider, apiKey: 'mock', modelId: 'MiniMaxAI/MiniMax-M2.7', payload: { max_tokens: 32000, messages: [{ role: 'user', content: 'hi' }] }, stream: true });
    if (result?.response?.body?.cancel) await result.response.body.cancel().catch(() => {});
    assert.equal(sent.url, 'https://api.gonkarouter.io/v1/chat/completions');
    assert.equal(sent.body.max_tokens, 4096);
    assert.deepEqual(sent.body.stream_options, { include_usage: true });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('schema v4 configs gain Ollama Cloud, Alibaba Model Studio and Vercel AI Gateway pairs in every group', async () => {
  const temp = fs.mkdtempSync(path.resolve('.test-config-v5-'));
  try {
    fs.cpSync(path.resolve('src'), path.join(temp, 'src'), { recursive: true });
    fs.writeFileSync(path.join(temp, 'package.json'), '{"type":"module"}');
    fs.mkdirSync(path.join(temp, 'data'));
    fs.writeFileSync(path.join(temp, 'data', 'config.json'), JSON.stringify({ schemaVersion: 4, keys: [], customProviders: [], groups: { OPUS: [], SONNET: [], HAIKU: [] } }));
    const { getGroups } = await import(pathToFileURL(path.join(temp, 'src/config/store.js')).href);
    const groups = getGroups();
    const ids = (g, p) => groups[g].filter((m) => m.providerId === p).map((m) => m.modelId);
    assert.deepEqual(ids('OPUS', 'alibaba'), ['qwen4-max', 'qwen3.8-max']);
    assert.deepEqual(ids('SONNET', 'alibaba'), ['qwen3.7-plus', 'qwen3-coder-plus']);
    assert.deepEqual(ids('HAIKU', 'alibaba'), ['qwen3.8-flash', 'qwen3-coder-flash']);
    for (const g of ['OPUS', 'SONNET', 'HAIKU']) {
      assert.equal(ids(g, 'ollama').length, 2);
      assert.equal(ids(g, 'vercel').length, 2);
      assert.equal(ids(g, 'gonkarouter').length, 0, 'older backfills are not repeated');
    }
    assert.ok(groups.OPUS.filter((m) => m.providerId !== 'groq').every((m) => /-(main|backup)$/.test(m.id)));
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('schema v5 configs gain the Groq plan stage workers in every group, keeping an existing Groq entry first', async () => {
  const temp = fs.mkdtempSync(path.resolve('.test-config-v6-'));
  try {
    fs.cpSync(path.resolve('src'), path.join(temp, 'src'), { recursive: true });
    fs.writeFileSync(path.join(temp, 'package.json'), '{"type":"module"}');
    fs.mkdirSync(path.join(temp, 'data'));
    const mine = { id: 'mine', providerId: 'gemini', modelId: 'my-model', displayName: 'Mine', enabled: true };
    const oldGroq = { id: 'sonnet-2', providerId: 'groq', modelId: 'qwen/qwen3.8-27b', displayName: 'Groq Qwen 3.8 27B', enabled: true };
    fs.writeFileSync(path.join(temp, 'data', 'config.json'), JSON.stringify({ schemaVersion: 5, keys: [], customProviders: [], groups: { OPUS: [mine], SONNET: [oldGroq, mine], HAIKU: [] } }));
    const { getGroups } = await import(pathToFileURL(path.join(temp, 'src/config/store.js')).href);
    const groups = getGroups();
    const groq = (g) => groups[g].filter((m) => m.providerId === 'groq').map((m) => m.modelId);
    assert.deepEqual(groq('OPUS'), ['openai/gpt-oss-120b', 'qwen/qwen3.8-27b', 'openai/gpt-oss-20b']);
    assert.deepEqual(groq('SONNET'), ['qwen/qwen3.8-27b', 'openai/gpt-oss-120b', 'openai/gpt-oss-20b']);
    assert.deepEqual(groq('HAIKU'), ['openai/gpt-oss-20b', 'qwen/qwen3.8-27b', 'openai/gpt-oss-120b']);
    assert.deepEqual(groups.OPUS[0], mine);
    assert.equal(groups.OPUS.filter((m) => m.providerId === 'ollama').length, 0, 'older backfills are not repeated');
    assert.equal(JSON.parse(fs.readFileSync(path.join(temp, 'data', 'config.json'), 'utf8')).schemaVersion, 7);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('provider URLs: Alibaba uses the workspace host only with a valid Workspace ID; Vercel keys are detected; Vercel catalog limits parse', async () => {
  const { BUILTIN_PROVIDERS: P, resolveProviderUrl, detectProviderByPrefix } = await import('../src/config/providers.js');
  assert.equal(resolveProviderUrl(P.alibaba, ''), 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1/chat/completions');
  assert.equal(resolveProviderUrl(P.alibaba, 'llm-abc123'), 'https://llm-abc123.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1/chat/completions');
  assert.equal(resolveProviderUrl(P.alibaba, 'evil.com/x?'), P.alibaba.baseUrl, 'an invalid ID cannot change the host');
  assert.equal(resolveProviderUrl(P.cloudflare, 'acc1'), 'https://api.cloudflare.com/client/v4/accounts/acc1/ai/v1/chat/completions');
  assert.equal(resolveProviderUrl(P.vercel), 'https://ai-gateway.vercel.sh/v1/chat/completions');
  assert.equal(detectProviderByPrefix('vck_abc'), 'vercel');
  assert.equal(detectProviderByPrefix('sk-abc'), null);

  const { parseProviderModelList } = await import('../src/router/modelLimits.js');
  const [chat, image] = parseProviderModelList({ data: [
    { id: 'minimax/minimax-m3.1-flash', type: 'language', context_window: 1000000, max_tokens: 524288, modalities: { input: ['text'], output: ['text'] } },
    { id: 'some/image-model', type: 'image', modalities: { input: ['text'], output: ['image'] } }
  ] });
  assert.equal(chat.contextWindow, 1000000);
  assert.equal(chat.maxOutputTokens, 524288);
  assert.deepEqual(chat.outputModalities, ['text']);
  assert.deepEqual(image.outputModalities, ['image']);

  const originalFetch = globalThis.fetch;
  let url;
  globalThis.fetch = async (u) => { url = String(u); return new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }] }), { status: 200 }); };
  try {
    await callOpenAICompat({ provider: P.alibaba, apiKey: 'mock', accountId: 'llm-ws1', modelId: 'qwen3.8-flash', payload: { messages: [{ role: 'user', content: 'hi' }] } });
    assert.equal(url, 'https://llm-ws1.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1/chat/completions');
  } finally {
    globalThis.fetch = originalFetch;
  }
});
