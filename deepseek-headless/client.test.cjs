// Headless client tests against a MOCK DeepSeek server (shape from the real captures).
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { dsHash } = require('./pow.js');
const { DeepSeekClient, DeepSeekError } = require('./deepseek-client.js');

const SSE_FIXTURE = fs.readFileSync(path.join(__dirname, 'tests/fixtures/completion-sse.txt'), 'utf8');

function mintChallenge(difficulty = 5000) {
  const salt = crypto.randomBytes(10).toString('hex');
  const expireAt = Date.now() + 60000;
  const answer = crypto.randomInt(0, difficulty);
  return {
    algorithm: 'DeepSeekHashV1',
    challenge: dsHash(`${salt}_${expireAt}_${answer}`).toString('hex'),
    salt, expire_at: expireAt, difficulty, signature: 'sig-' + answer, target_path: '/api/v0/chat/completion',
    answer,
  };
}

function makeServer(log) {
  const state = { challenge: null, calls: [] };
  return http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => body += c);
    req.on('end', () => {
      const json = body ? JSON.parse(body) : {};
      log.push({ path: req.url, headers: req.headers, body: json });
      if (req.url === '/api/v0/chat_session/create') {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ code: 0, data: { biz_data: { chat_session: { id: 'sess-test-1', seq_id: 1, ttl_seconds: 259200 } } } }));
        return;
      }
      if (req.url === '/api/v0/chat/create_pow_challenge') {
        state.challenge = mintChallenge();
        const { answer, ...ch } = state.challenge;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ code: 0, data: { biz_data: { challenge: ch } } }));
        return;
      }
      if (req.url === '/api/v0/chat/completion') {
        state.calls.push(json);
        // Verify the POW the way the real server would: hash(salt_expireAt_answer) must equal challenge.
        try {
          const pow = JSON.parse(Buffer.from(req.headers['x-ds-pow-response'] || '', 'base64').toString());
          const ok = dsHash(`${pow.salt}_${state.challenge.expire_at}_${pow.answer}`).toString('hex') === pow.challenge
            && pow.challenge === state.challenge.challenge && pow.signature === state.challenge.signature;
          if (!ok) { res.statusCode = 403; res.end(JSON.stringify({ code: 40301, msg: 'INVALID_POW_RESPONSE' })); return; }
        } catch {
          res.statusCode = 403; res.end(JSON.stringify({ code: 40300, msg: 'MISSING_HEADER' })); return;
        }
        // Fail the FIRST completion once with a bad-POW error to prove the retry path.
        if (state.calls.length === 1 && state.failFirstPow) {
          res.statusCode = 403;
          res.end(JSON.stringify({ code: 40301, msg: 'INVALID_POW_RESPONSE' }));
          return;
        }
        res.setHeader('content-type', 'text/event-stream');
        // Stream the fixture in chunks to exercise incremental decoding.
        const chunks = [SSE_FIXTURE.slice(0, 800), SSE_FIXTURE.slice(800, 2000), SSE_FIXTURE.slice(2000)];
        for (const c of chunks) res.write(c);
        res.end();
        return;
      }
      if (req.url === '/api/v0/users/unauthorized-test') {
        res.statusCode = 401;
        res.end(JSON.stringify({ code: 40003, msg: 'INVALID_TOKEN' }));
        return;
      }
      res.statusCode = 404;
      res.end('{}');
    });
  });
}

function clientFor(baseUrl, log, opts = {}) {
  return new DeepSeekClient(Object.assign({
    token: 'test-token', deviceId: 'dev-1', hifLeim: 'hif-1', shumeiDeviceId: 'shumei-1',
    baseUrl, minIntervalMs: 0, fetchImpl: fetch,
  }, opts));
}

async function withServer(fn) {
  const log = [];
  const srv = makeServer(log);
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${srv.address().port}`;
  try { await fn(baseUrl, log, srv); } finally { await new Promise(r => srv.close(r)); }
}

test('happy path: sends the exact request shape and decodes the streamed reply', async () => {
  await withServer(async (baseUrl, log) => {
    const events = [];
    const c = clientFor(baseUrl, log);
    const r = await c.complete({ prompt: 'hello there', thinkingEnabled: false, onEvent: (e) => events.push(...e) });
    // request shape
    const req = log.find(l => l.path === '/api/v0/chat/completion');
    assert.equal(req.headers.authorization, 'Bearer test-token');
    assert.equal(req.headers['x-device-id'], 'dev-1');
    assert.equal(req.headers['x-client-bundle-id'], 'com.deepseek.chat');
    const pow = JSON.parse(Buffer.from(req.headers['x-ds-pow-response'], 'base64').toString());
    assert.equal(pow.algorithm, 'DeepSeekHashV1');
    assert.equal(pow.target_path, '/api/v0/chat/completion');
    assert.equal(typeof pow.answer, 'number');
    assert.equal(req.body.chat_session_id, 'sess-test-1');
    assert.equal(req.body.parent_message_id, null);
    assert.equal(req.body.prompt, 'hello there');
    assert.equal(req.body.thinking_enabled, false);
    assert.equal(req.body.search_enabled, false);
    assert.equal(req.body.shumei_device_id, 'shumei-1');
    // decoded reply (from the REAL captured stream)
    assert.equal(r.requestMessageId, 1);
    assert.equal(r.responseMessageId, 2);
    assert.match(r.thinking, /Keep concise\.$/);
    assert.equal(r.answer, 'Got it — your message came through. What would you like help with?');
    assert.equal(r.usage, 83);
    assert.equal(r.contextPercent, 0);
    assert.equal(r.status, 'FINISHED');
    assert.ok(events.some(e => e.type === 'fragment'), 'stream events were forwarded live');
  });
});

test('follow-up turns chain parent_message_id from the last reply', async () => {
  await withServer(async (baseUrl, log) => {
    const c = clientFor(baseUrl, log);
    await c.complete({ prompt: 'first' });
    await c.complete({ prompt: 'second' });
    const calls = log.filter(l => l.path === '/api/v0/chat/completion');
    assert.equal(calls[0].body.parent_message_id, null);
    assert.equal(calls[1].body.parent_message_id, 2); // responseMessageId of turn 1
  });
});

test('expired token gives a clear "log in via Chrome" error', async () => {
  await withServer(async (baseUrl, log) => {
    const c = clientFor(baseUrl, log);
    await assert.rejects(
      () => c._post('/api/v0/users/unauthorized-test', {}),
      (e) => e instanceof DeepSeekError && /Chrome/.test(e.message) && e.code === 401
    );
  });
});

test('a bad POW answer is retried once with a fresh challenge, then succeeds', async () => {
  await withServer(async (baseUrl, log, srv) => {
    // patch state: make the first completion fail with 40301
    const c = clientFor(baseUrl, log);
    // monkey-patch: the mock decides via state on first call — set it through a second server hit
    // Simplest: wrap fetchImpl to fail the first completion call once.
    let failedOnce = false;
    const realFetch = fetch;
    c.fetchImpl = async (url, init) => {
      const res = await realFetch(url, init);
      if (String(url).endsWith('/chat/completion') && !failedOnce) {
        failedOnce = true;
        return new Response(JSON.stringify({ code: 40301, msg: 'INVALID_POW_RESPONSE' }), { status: 403 });
      }
      return res;
    };
    const r = await c.complete({ prompt: 'retry me' });
    assert.equal(r.answer, 'Got it — your message came through. What would you like help with?');
    assert.equal(log.filter(l => l.path === '/api/v0/chat/create_pow_challenge').length, 2, 'two challenges fetched');
    assert.equal(log.filter(l => l.path === '/api/v0/chat/completion').length, 2, 'first attempt (faked 40301) + the retry');
  });
});
