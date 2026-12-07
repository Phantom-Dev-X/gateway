import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { peekStreamStart, isToolCallRejection, withToolCallCorrection, classifyProviderFailure } from '../src/router/failover.js';

const enc = new TextEncoder();
const sse = (events) => new Response(new ReadableStream({
  start(controller) {
    for (const e of events) controller.enqueue(enc.encode(typeof e === 'string' ? e : `data: ${JSON.stringify(e)}\n\n`));
    controller.close();
  }
}), { status: 200, headers: { 'content-type': 'text/event-stream' } });
const chunk = (content, finish = null) => ({ choices: [{ index: 0, delta: content ? { content } : {}, finish_reason: finish }] });
const HALLUCINATED = { error: { message: 'all generated tool calls were hallucinated. Try updating tool definitions or use `strict_tools` if it is compatible with this model' } };

test('peekStreamStart finds an error-only stream and replays a healthy one byte-for-byte', async () => {
  const bad = await peekStreamStart(sse([': keep-alive\n\n', HALLUCINATED]));
  assert.match(bad.error, /hallucinated/);

  const good = await peekStreamStart(sse([': PROCESSING\n\n', chunk('Hel'), chunk('lo'), chunk('', 'stop'), 'data: [DONE]\n\n']));
  assert.equal(good.error, null);
  const text = await new Response(good.response.body).text();
  assert.equal(text, `: PROCESSING\n\ndata: ${JSON.stringify(chunk('Hel'))}\n\ndata: ${JSON.stringify(chunk('lo'))}\n\ndata: ${JSON.stringify(chunk('', 'stop'))}\n\ndata: [DONE]\n\n`);
  assert.equal(good.response.status, 200);
  assert.equal(good.response.headers.get('content-type'), 'text/event-stream');
});

async function withGateway(fn) {
  const temp = fs.mkdtempSync(path.resolve('.test-stream-failover-'));
  const originalFetch = globalThis.fetch;
  try {
    fs.cpSync(path.resolve('src'), path.join(temp, 'src'), { recursive: true });
    fs.writeFileSync(path.join(temp, 'package.json'), '{"type":"module"}');
    fs.mkdirSync(path.join(temp, 'data'));
    fs.writeFileSync(path.join(temp, 'data', 'config.json'), JSON.stringify({
      keys: [
        { id: 'kilo-test', providerId: 'kilo', apiKey: 'mock-kilo', enabled: true, status: 'Active' },
        { id: 'or-test', providerId: 'openrouter', apiKey: 'mock-or', enabled: true, status: 'Active' }
      ],
      groups: {
        OPUS: [
          { id: 'main', providerId: 'kilo', modelId: 'particle-1:free', displayName: 'Particle', enabled: true },
          { id: 'backup', providerId: 'openrouter', modelId: 'backup-model', displayName: 'Backup', enabled: true }
        ],
        SONNET: [], HAIKU: []
      },
      customProviders: []
    }));
    const calls = [];
    const behaviour = { particle: 'hallucinate' };
    globalThis.fetch = async (url, options = {}) => {
      const address = String(url);
      if (!/chat\/completions/.test(address)) return new Response(JSON.stringify({ data: [] }), { status: 200 });
      const body = JSON.parse(options.body);
      calls.push(body.model);
      if (body.model === 'particle-1:free') {
        const corrected = (body.messages || []).some((m) => /Gateway note/.test(String(m.content)));
        if (behaviour.particle === 'learns' && corrected) return sse([chunk('particle fixed itself'), chunk('', 'stop')]);
        return behaviour.particle === 'ok' ? sse([chunk('from particle'), chunk('', 'stop')]) : sse([HALLUCINATED]);
      }
      return sse([chunk('from backup'), chunk('', 'stop'), 'data: [DONE]\n\n']);
    };
    const mod = await import(pathToFileURL(path.join(temp, 'src/router/failover.js')).href);
    await fn({ ...mod, calls, behaviour });
  } finally {
    globalThis.fetch = originalFetch;
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

const TOOLS = [{ type: 'function', function: { name: 'read_file', parameters: { type: 'object', properties: {} } } }, { type: 'function', function: { name: 'search_files', parameters: { type: 'object', properties: {} } } }];

test('rejected tool calls: the same model is told what was wrong and gets one more try', async () => {
  await withGateway(async ({ executeGroupChat, calls, behaviour }) => {
    behaviour.particle = 'learns';
    const result = await executeGroupChat({
      requestedModel: 'OPUS', stream: true, turnId: '55555555-5555-4555-8555-555555555555',
      payload: { messages: [{ role: 'user', content: 'Plan the fix.' }], tools: TOOLS, tool_choice: 'auto', stream: true }
    });
    assert.equal(result.ok, true);
    assert.equal(result.provider.id, 'kilo');
    assert.deepEqual(calls, ['particle-1:free', 'particle-1:free']);
    assert.equal(result.attempts[0].failureKind, 'tool_call_rejected');
    assert.match(await new Response(result.response.body).text(), /particle fixed itself/);
  });
});

test('a model that keeps inventing tools fails over to the backup model', async () => {
  await withGateway(async ({ executeGroupChat, calls }) => {
    const result = await executeGroupChat({
      requestedModel: 'OPUS', stream: true, turnId: '22222222-2222-4222-8222-222222222222',
      payload: { messages: [{ role: 'user', content: 'Plan the fix.' }], tools: TOOLS, tool_choice: 'auto', stream: true }
    });
    assert.equal(result.ok, true);
    assert.equal(result.provider.id, 'openrouter');
    assert.deepEqual(calls, ['particle-1:free', 'particle-1:free', 'backup-model']);
    assert.match(result.attempts[1].reason, /Stream error: all generated tool calls were hallucinated/);
    assert.equal(result.attempts[1].failureKind, 'stream_error');
    const text = await new Response(result.response.body).text();
    assert.match(text, /from backup/);
  });
});

test('a stream that failed mid-way sends the retry of the same turn to the next model', async () => {
  await withGateway(async ({ executeGroupChat, markStreamFailure, calls, behaviour }) => {
    behaviour.particle = 'ok';
    const turnId = '33333333-3333-4333-8333-333333333333';
    const payload = { messages: [{ role: 'user', content: 'Plan the fix.' }], stream: true };
    const first = await executeGroupChat({ requestedModel: 'OPUS', stream: true, turnId, payload });
    assert.equal(first.provider.id, 'kilo');
    await new Response(first.response.body).text();
    // The route saw an error event after the stream had started.
    markStreamFailure(turnId, 'kilo', 'particle-1:free', 'all generated tool calls were hallucinated');
    const retry = await executeGroupChat({ requestedModel: 'OPUS', stream: true, turnId, payload });
    assert.equal(retry.provider.id, 'openrouter');
    assert.deepEqual(calls, ['particle-1:free', 'backup-model']);
    // Another turn is unaffected by this turn's failure list (only the short circuit-breaker count).
    const other = await executeGroupChat({ requestedModel: 'OPUS', stream: true, turnId: '44444444-4444-4444-8444-444444444444', payload });
    assert.equal(other.provider.id, 'kilo');
  });
});

test('tool-call rejections are recognised and corrected without touching other errors', () => {
  assert.equal(isToolCallRejection(HALLUCINATED.error.message), true);
  assert.equal(isToolCallRejection('Tool "grep_search" not found in tools'), true);
  assert.equal(isToolCallRejection('invalid function schema'), false);
  assert.equal(isToolCallRejection('rate limit exceeded'), false);
  assert.deepEqual(classifyProviderFailure(400, HALLUCINATED.error.message), { scope: 'model', kind: 'tool_call_rejected' });
  assert.deepEqual(classifyProviderFailure(400, 'invalid function schema'), { scope: 'request', kind: 'invalid_request' });
  const fixed = withToolCallCorrection({ messages: [{ role: 'user', content: 'hi' }], tools: TOOLS }, 'Stream error: all generated tool calls were hallucinated');
  assert.equal(fixed.messages.length, 2);
  assert.match(fixed.messages[1].content, /ONLY call these tools.*read_file, search_files/);
  assert.match(fixed.messages[1].content, /rejected by the provider: all generated tool calls were hallucinated/);
});

test('a stream that ends without a finish reason is treated as cut off: logged, and the retry goes to the next model', async () => {
  const temp = fs.mkdtempSync(path.resolve('.test-stream-cutoff-'));
  const originalFetch = globalThis.fetch;
  const http = await import('node:http');
  let server;
  try {
    fs.cpSync(path.resolve('src'), path.join(temp, 'src'), { recursive: true });
    fs.writeFileSync(path.join(temp, 'package.json'), '{"type":"module"}');
    fs.mkdirSync(path.join(temp, 'data'));
    fs.writeFileSync(path.join(temp, 'data', 'config.json'), JSON.stringify({
      keys: [
        { id: 'kilo-test', providerId: 'kilo', apiKey: 'mock-kilo', enabled: true, status: 'Active' },
        { id: 'or-test', providerId: 'openrouter', apiKey: 'mock-or', enabled: true, status: 'Active' }
      ],
      groups: {
        OPUS: [
          { id: 'main', providerId: 'kilo', modelId: 'particle-1:free', displayName: 'Particle', enabled: true },
          { id: 'backup', providerId: 'openrouter', modelId: 'backup-model', displayName: 'Backup', enabled: true }
        ],
        SONNET: [], HAIKU: []
      },
      customProviders: []
    }));
    const calls = [];
    globalThis.fetch = async (url, options = {}) => {
      if (!/chat\/completions/.test(String(url))) return new Response(JSON.stringify({ data: [] }), { status: 200 });
      const body = JSON.parse(options.body);
      calls.push(body.model);
      // The main model's stream stops half-way: no finish_reason, no [DONE].
      if (body.model === 'particle-1:free') return body.messages.some((m) => m.content === 'Done only.') ? sse([chunk('All of it.'), 'data: [DONE]\n\n']) : sse([chunk('I will run the li')]);
      return sse([chunk('nt with npm.'), chunk('', 'stop'), 'data: [DONE]\n\n']);
    };
    const express = (await import('express')).default;
    const route = (await import(pathToFileURL(path.join(temp, 'src/routes/openai.js')).href)).default;
    const app = express(); app.use(express.json({ limit: '5mb' })); app.use('/v1', route);
    server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    const port = server.address().port;
    const post = (payload) => new Promise((resolve, reject) => {
      const data = JSON.stringify(payload);
      const req = http.request({ host: '127.0.0.1', port, path: '/v1/chat/completions', method: 'POST', headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } }, (res) => {
        let text = ''; res.setEncoding('utf8'); res.on('data', (c) => { text += c; }); res.on('end', () => resolve(text));
      });
      req.on('error', reject); req.end(data);
    });
    const turn = '66666666-6666-4666-8666-666666666666';
    const first = await post({ model: 'OPUS', stream: true, gateway_turn_id: turn, messages: [{ role: 'user', content: 'Lint it.' }] });
    assert.match(first, /I will run the li/);
    assert.doesNotMatch(first, /"finish_reason":"(stop|length|tool_calls)"/);
    // Kairo carries on in the same turn: the broken model is skipped.
    const second = await post({ model: 'OPUS', stream: true, gateway_turn_id: turn, messages: [{ role: 'user', content: 'Lint it.' }, { role: 'assistant', content: 'I will run the li' }, { role: 'user', content: 'Continue.' }] });
    assert.match(second, /nt with npm\./);
    assert.deepEqual(calls, ['particle-1:free', 'backup-model']);
    // A provider that ends with [DONE] but never sends a finish_reason finished properly: not a failure.
    const done = await post({ model: 'OPUS', stream: true, gateway_turn_id: '77777777-7777-4777-8777-777777777777', messages: [{ role: 'user', content: 'Done only.' }] });
    assert.match(done, /All of it\./);
    assert.deepEqual(calls, ['particle-1:free', 'backup-model', 'particle-1:free']);
    const log = JSON.parse(fs.readFileSync(path.join(temp, 'data', 'error-log.json'), 'utf8'));
    assert.equal(log.filter((e) => e.kind === 'stream_error').length, 1, 'only the real cut-off is logged');
    const entries = Array.isArray(log) ? log : (log.entries || log.errors || []);
    const hit = entries.find((e) => e.kind === 'stream_error');
    assert.ok(hit, 'the cut-off stream is in the error log');
    assert.equal(hit.model, 'particle-1:free');
    assert.match(hit.error, /without a finish reason/);
  } finally {
    if (server) await new Promise((r) => server.close(r));
    globalThis.fetch = originalFetch;
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('the per-turn call limit is 250 by default, counted per stage for staged plans, and reset when the turn completes', async () => {
  await withGateway(async ({ executeGroupChat, completeTurnState, MAX_TURN_MODEL_REQUESTS, behaviour }) => {
    behaviour.particle = 'ok';
    assert.equal(MAX_TURN_MODEL_REQUESTS, 250);
    const turnId = '88888888-8888-4888-8888-888888888888';
    const payload = { messages: [{ role: 'user', content: 'x' }], stream: false };
    for (let i = 0; i < 250; i++) {
      const r = await executeGroupChat({ requestedModel: 'OPUS', stream: false, turnId, payload });
      assert.notEqual(r.turnLimitExceeded, true, `call ${i + 1} allowed`);
    }
    const over = await executeGroupChat({ requestedModel: 'OPUS', stream: false, turnId, payload });
    assert.equal(over.turnLimitExceeded, true);
    assert.match(over.summaryMessage, /250-request safety limit/);
    // A stage of a staged plan has its own count within the same turn.
    const stage = await executeGroupChat({ requestedModel: 'OPUS', stream: false, turnId, payload, stagePlan: true, options: { stageNumber: 2 } });
    assert.notEqual(stage.turnLimitExceeded, true);
    // Kairo completes the turn (end of request, or after hitting the limit): Continue starts fresh.
    completeTurnState(turnId);
    const fresh = await executeGroupChat({ requestedModel: 'OPUS', stream: false, turnId, payload });
    assert.notEqual(fresh.turnLimitExceeded, true);
  });
});
