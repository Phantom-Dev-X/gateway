// Offline only: no live DeepSeek — the network layer is mocked with local fixtures.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const Module = require('node:module');
const esbuild = require('esbuild');

function load(entry, name) {
  const code = esbuild.buildSync({ entryPoints: [path.resolve(entry)], bundle: true, write: false, platform: 'node', format: 'cjs', external: ['vscode'] }).outputFiles[0].text;
  const m = new Module(path.resolve(`tests/${name}.cjs`), module); m.filename = path.resolve(`tests/${name}.cjs`); m.paths = module.paths; m._compile(code, m.filename); return m.exports;
}

const ds = load('src/gateway/deepseek.ts', 'deepseek-bundle');
const { DeepSeekConnection, DeepSeekError, dsHash, solvePow, createDecoder, normalizeDeepSeekToken } = ds;
const fixture = fs.readFileSync(path.resolve('tests/fixtures/deepseek-completion-sse.txt'), 'utf8');

/* ---------------- POW (DeepSeekHashV1) ---------------- */

test('POW hash matches both published golden vectors (rounds 1..23, not plain SHA3)', () => {
  assert.equal(dsHash('a40318e6b7af56bf27cf_1790959021012_58595').toString('hex'), '168efa309e5a73033fc82dde4333bbc6515da440ef961574f73f99cbe7b397ad');
  assert.equal(dsHash('0b846826f9b7ab6000f6_1790959592240_44460').toString('hex'), 'ab9178c48249ac301272e3e24b9a5aef207e593add3003bfd7a8fb8abb572079');
  const crypto = require('node:crypto');
  const msg = 'a40318e6b7af56bf27cf_1790959021012_58595';
  assert.notEqual(dsHash(msg).toString('hex'), crypto.createHash('sha3-256').update(msg).digest('hex'));
  assert.notEqual(dsHash(msg).toString('hex'), crypto.createHash('sha256').update(msg).digest('hex'));
});

test('POW solve finds the minted nonce and the pow header is the base64 envelope', () => {
  const salt = 'round3salt', expireAt = 1999999999, answer = 7, difficulty = 20;
  const challenge = dsHash(`${salt}_${expireAt}_${answer}`).toString('hex');
  const nonce = solvePow({ salt, expireAt, challenge, difficulty });
  assert.equal(nonce, answer);
  assert.throws(() => solvePow({ salt, expireAt, challenge: 'ff'.repeat(32), difficulty: 64 }), /no solution/);
});

test('POW solve is fast enough for interactive use (full 144K difficulty)', () => {
  const salt = 'speedsalt', expireAt = 2222222222, answer = 143999, difficulty = 144000;
  const challenge = dsHash(`${salt}_${expireAt}_${answer}`).toString('hex');
  const t = Date.now();
  assert.equal(solvePow({ salt, expireAt, challenge, difficulty }), answer);
  assert.ok(Date.now() - t < 8000, 'solve took too long');
});

/* ---------------- SSE decoder ---------------- */

test('decoder: fragments stream by id, bare {"v"} inherits the last path, THINK→RESPONSE array replace', () => {
  const d = createDecoder();
  const out = [
    ...d.feed('event: ready\ndata: {"request_message_id":1,"response_message_id":2,"model_type":"default"}\n\n'),
    ...d.feed('data: {"p": "response/fragments/-1", "v": {"id": 1, "type": "THINK"}}\ndata: {"p": "response/fragments/-1/content", "o": "APPEND", "v": " need"}\n\n'),
    ...d.feed('data: {"v": " to"}\ndata: {"v": " more"}\n\n'),
    ...d.feed('data: {"p": "response/fragments", "v": [{"id": 1, "type": "THINK", "content": " need to more"}, {"id": 2, "type": "RESPONSE", "content": "The"}]}\ndata: {"p": "response/fragments/1/content", "o": "APPEND", "v": " answer"}\n\n'),
    ...d.flush(),
  ];
  assert.deepEqual(out[0], { type: 'ready', requestMessageId: 1, responseMessageId: 2 });
  const frags = out.filter((e) => e.type === 'fragment');
  assert.equal(frags[frags.length - 1].kind, 'RESPONSE');
  assert.equal(frags[frags.length - 1].content, 'The answer');
  assert.ok(frags.some((f) => f.kind === 'THINK' && f.content === ' need to more'));
});

test('decoder: usage snapshot, context-percent footer and FINISHED status, named raw events', () => {
  const d = createDecoder();
  const out = d.feed([
    'data: {"p": "response/accumulated_token_usage", "o": "SET", "v": 1185}',
    'data: {"p": "response/usage_breakdown", "o": "SET", "v": {"footer": {"text": "Context usage as of this turn: 23%", "progress": 0.23, "enable_limit": false}}}',
    'data: {"p": "response/status", "o": "SET", "v": "FINISHED"}',
    'event: title\ndata: {"content": "Greeting Planning"}',
    'event: update_files_used\ndata: {"files": []}',
    '',
  ].join('\n'));
  assert.equal(out.filter((e) => e.type === 'usage').at(-1).accumulated, 1185);
  const b = out.find((e) => e.type === 'usageBreakdown');
  assert.equal(b.contextPercent, 23);
  assert.equal(b.progress, 0.23);
  assert.equal(out.find((e) => e.type === 'status').value, 'FINISHED');
  assert.equal(out.find((e) => e.type === 'title').content, 'Greeting Planning');
  assert.equal(out.find((e) => e.type === 'event').name, 'update_files_used');
});

test('decoder: the real captured SSE decodes to THINK then RESPONSE and a 0% footer', () => {
  const d = createDecoder();
  const out = [...d.feed(fixture), ...d.flush()];
  const think = out.filter((e) => e.type === 'fragment' && e.kind === 'THINK');
  const resp = out.filter((e) => e.type === 'fragment' && e.kind === 'RESPONSE');
  assert.ok(think.length > 10, 'thinking arrives incrementally');
  assert.ok(resp.length > 10, 'answer arrives incrementally');
  assert.equal(resp.at(-1).content, 'Got it — your message came through. What would you like help with?');
  assert.equal(out.filter((e) => e.type === 'usage').at(-1).accumulated, 83);
  assert.equal(out.find((e) => e.type === 'usageBreakdown').contextPercent, 0);
});

/* ---------------- mock network helpers ---------------- */

const MINT = { salt: 'kairotest', expireAt: 1999999999, answer: 7, difficulty: 20 };
MINT.challenge = dsHash(`${MINT.salt}_${MINT.expireAt}_${MINT.answer}`).toString('hex');

function sseFor(answerText, { requestId = 1, responseId = 2, thinking = 'Thinking it through. Done.', contextPercent = null, usage = 1234 } = {}) {
  const lines = [
    `event: ready\ndata: {"request_message_id":${requestId},"response_message_id":${responseId},"model_type":"default"}`,
    ``,
    `data: {"p": "response/fragments", "v": [{"id": 1, "type": "THINK", "content": ""}, {"id": 2, "type": "RESPONSE", "content": ""}]}`,
    ``,
    `data: {"p": "response/fragments/0/content", "o": "APPEND", "v": ${JSON.stringify(thinking)}}`,
    ``,
    `data: {"p": "response/fragments/1/content", "o": "APPEND", "v": ${JSON.stringify(answerText)}}`,
    ``,
    `data: {"p": "response/accumulated_token_usage", "o": "SET", "v": ${usage}}`,
    ``,
  ];
  if (contextPercent != null) lines.push(`data: {"p": "response/usage_breakdown", "o": "SET", "v": {"footer": {"text": "Context usage as of this turn: ${contextPercent}%", "progress": ${contextPercent / 100}}}}`, ``);
  lines.push('data: {"p": "response/status", "o": "SET", "v": "FINISHED"}', '', 'event: close\ndata: {}', '');
  return lines.join('\n');
}

function sseStream(text) {
  const parts = [];
  const third = Math.ceil(text.length / 3);
  for (let i = 0; i < text.length; i += third) parts.push(text.slice(i, i + third));
  return new Response(new ReadableStream({
    start(c) {
      let i = 0;
      const push = () => { if (i < parts.length) { c.enqueue(Buffer.from(parts[i++])); setTimeout(push, 1); } else c.close(); };
      setTimeout(push, 1);
    },
  }), { status: 200 });
}

function makeFetch(handler) {
  const calls = { create: 0, pow: 0, completion: 0, bodies: [], pows: [] };
  const fn = async (url, opts = {}) => {
    const u = String(url);
    const body = opts.body ? JSON.parse(opts.body) : {};
    if (u.includes('chat_session/create')) {
      calls.create++;
      return new Response(JSON.stringify({ code: 0, data: { biz_data: { chat_session: { id: `sess-${calls.create}` } } } }), { status: 200 });
    }
    if (u.includes('create_pow_challenge')) {
      calls.pow++;
      return new Response(JSON.stringify({ code: 0, data: { biz_data: { challenge: { algorithm: 'DeepSeekHashV1', challenge: MINT.challenge, salt: MINT.salt, expire_at: MINT.expireAt, difficulty: MINT.difficulty, signature: 'sig', target_path: '/api/v0/chat/completion' } } } }), { status: 200 });
    }
    if (u.includes('chat/completion')) {
      calls.completion++;
      calls.bodies.push(body);
      calls.pows.push(opts.headers['x-ds-pow-response']);
      return handler(calls, body, opts);
    }
    return new Response('not found', { status: 404 });
  };
  fn.calls = calls;
  return fn;
}

function verifyPowHeader(b64) {
  const o = JSON.parse(Buffer.from(String(b64), 'base64').toString());
  return o.algorithm === 'DeepSeekHashV1' && o.challenge === MINT.challenge && o.salt === MINT.salt && o.target_path === '/api/v0/chat/completion'
    && dsHash(`${o.salt}_${MINT.expireAt}_${o.answer}`).toString('hex') === o.challenge;
}

function freshConn(login = { token: 'tok-123', deviceId: 'dev-1', hifLeim: 'leim', shumeiDeviceId: 'shumei' }) {
  const conn = new DeepSeekConnection();
  if (login) conn.setLogin(login);
  return conn;
}

/* ---------------- connection: session chain + delta prompts ---------------- */

test('turn sends the full contract first, then only the delta; the server chain is kept', async () => {
  const answers = [
    sseFor('{"status":"complete","answer":"First reply."}', { requestId: 1, responseId: 2 }),
    sseFor('{"status":"complete","answer":"Second reply."}', { requestId: 3, responseId: 4 }),
  ];
  const fetchFn = makeFetch((calls) => sseStream(answers[calls.completion - 1]));
  const conn = freshConn();
  conn.setFetch(fetchFn);
  const tools = [{ type: 'function', function: { name: 'read_file', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } } }];
  const msgs1 = [{ role: 'system', content: 'KAIRO: SYSTEM. 1. FINAL ANSWER RULES.' }, { role: 'user', content: 'hello there' }];
  const r1 = await conn.turn({ chatId: 'c1', messages: msgs1, tools });
  assert.equal(r1.answer, '{"status":"complete","answer":"First reply."}');
  assert.equal(r1.thinking, 'Thinking it through. Done.');
  assert.equal(r1.sessionId, 'sess-1');
  assert.equal(r1.responseMessageId, 2);
  const p1 = fetchFn.calls.bodies[0].prompt;
  assert.match(p1, /Answer the user normally|fenced machine block/);
  assert.match(p1, /KAIRO CONVERSATION \(JSON\)/);
  assert.match(p1, /hello there/);
  assert.equal(fetchFn.calls.bodies[0].parent_message_id, null);
  assert.equal(fetchFn.calls.bodies[0].thinking_enabled, true);

  // turn 2: one new user message after an assistant reply — delta only, no contract repeat
  const msgs2 = [...msgs1, { role: 'assistant', content: '{"status":"complete","answer":"First reply."}' }, { role: 'user', content: 'follow-up question' }];
  const r2 = await conn.turn({ chatId: 'c1', messages: msgs2, tools });
  assert.equal(r2.sessionId, 'sess-1', 'same session');
  assert.equal(fetchFn.calls.create, 1, 'no new session');
  assert.equal(fetchFn.calls.bodies[1].parent_message_id, 2, 'chained to the last response id');
  const p2 = fetchFn.calls.bodies[1].prompt;
  assert.match(p2, /## User/);
  assert.match(p2, /follow-up question/);
  assert.ok(!p2.includes('KAIRO CONVERSATION (JSON)'), 'delta must not repeat the system contract');
  assert.ok(!p2.includes('hello there'), 'delta must not resend history');
  assert.match(p2, /Actions you can call now/);
});

test('DeepThink toggle is per chat and travels as thinking_enabled', async () => {
  const fetchFn = makeFetch(() => sseStream(sseFor('{"status":"complete","answer":"ok"}')));
  const conn = freshConn();
  conn.setFetch(fetchFn);
  conn.setThinking('ct', false);
  assert.equal(conn.thinkingFor('ct'), false);
  await conn.turn({ chatId: 'ct', messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(fetchFn.calls.bodies[0].thinking_enabled, false);
  conn.setThinking('ct', true);
  assert.equal(conn.thinkingFor('ct'), true);
});

test('at 60%+ context the chat wraps into a fresh session with a recall recap', async () => {
  const answers = [
    sseFor('{"status":"complete","answer":"turn1"}', { contextPercent: 65 }),
    sseFor('{"status":"complete","answer":"turn2"}', { requestId: 3, responseId: 4 }),
  ];
  const fetchFn = makeFetch((calls) => sseStream(answers[calls.completion - 1]));
  const conn = freshConn();
  conn.setFetch(fetchFn);
  const msgs = [{ role: 'system', content: 'KAIRO: SYSTEM.' }, { role: 'user', content: 'first task' }];
  await conn.turn({ chatId: 'w', messages: msgs, tools: [] });
  const msgs2 = [...msgs, { role: 'assistant', content: 'turn1' }, { role: 'user', content: 'second task' }];
  const r2 = await conn.turn({ chatId: 'w', messages: msgs2, tools: [] });
  assert.equal(r2.sessionId, 'sess-2', 'wrapped into a new session');
  assert.equal(fetchFn.calls.create, 2);
  assert.equal(fetchFn.calls.bodies[1].parent_message_id, null, 'chain resets');
  const p2 = fetchFn.calls.bodies[1].prompt;
  assert.match(p2, /moved to a fresh DeepSeek chat/);
  assert.match(p2, /Recent context \(for recall\)/);
  assert.match(p2, /first task/, 'recap carries the old context');
  assert.match(p2, /second task/, 'the new request is present');
});

/* ---------------- "Connect DeepSeek" localhost handoff ---------------- */

test('connect listener takes the login JSON from the bridge and stops; web origins are refused', async () => {
  const conn = new DeepSeekConnection();
  const port = 18000 + Math.floor(Math.random() * 1800);
  conn.connectPorts = [port];
  const base = `http://127.0.0.1:${port}/kairo-deepseek-login`;
  const statuses = [];
  const done = new Promise((resolve) => conn.startConnect((s) => { statuses.push(s); if (s.type !== 'listening') resolve(s); }));
  try {
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(conn.isConnecting(), true);

    // a web page origin must never be able to push a login
    const evil = await fetch(base, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'https://evil.example' },
      body: JSON.stringify({ token: 'evil-token' }),
    });
    assert.equal(evil.status, 403);
    assert.equal(conn.hasLogin(), false);

    // non-JSON bodies are refused too (blocks form posts from pages)
    const form = await fetch(base, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'token=evil',
    });
    assert.equal(form.status, 415);

    // the bridge's handoff (extension origin, JSON) lands and saves
    const ok = await fetch(base, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'chrome-extension://abcdefg' },
      body: JSON.stringify({ token: 'tok-abc', deviceId: 'dev-9', hifLeim: 'leim-9', shumeiDeviceId: 'shumei-9', timezoneOffset: 60 }),
    });
    assert.equal(ok.status, 200);
    const okBody = await ok.json();
    assert.equal(okBody.ok, true);
    assert.match(okBody.accountId, /^ds-/, 'the bridge learns its account id from the login response');
    const result = await done;
    assert.equal(result.type, 'connected');
    assert.equal(conn.hasLogin(), true);
    assert.equal(conn.isConnecting(), false, 'listener stops after success');
    assert.equal(statuses[0].type, 'listening');
  } finally {
    conn.stopConnect();
  }
});

test('token normalization: Bearer prefix and JSON quotes are stripped; setLogin stores the clean form', () => {
  const raw = 'abc123+/xyz';
  assert.equal(normalizeDeepSeekToken(raw), raw);
  assert.equal(normalizeDeepSeekToken('Bearer ' + raw), raw);
  assert.equal(normalizeDeepSeekToken('"' + raw + '"'), raw);
  assert.equal(normalizeDeepSeekToken('  Bearer "' + raw + '"  '), raw);
  assert.equal(normalizeDeepSeekToken(undefined), '');
  const conn = new DeepSeekConnection();
  conn.setLogin({ token: 'Bearer "tok-1"', deviceId: '', hifLeim: '', shumeiDeviceId: '' });
  assert.equal(conn.hasLogin(), true);
});

/* ---------------- logging + empty-reply diagnosis ---------------- */

test('the diagnostics log records full prompts and replies and never the token', async () => {
  const entries = [];
  const fetchFn = makeFetch(() => sseStream(sseFor('{"status":"complete","answer":"logged"}')));
  const conn = freshConn({ token: 'secret-token-value', deviceId: 'dev-1', hifLeim: 'leim', shumeiDeviceId: 'shumei' });
  conn.setFetch(fetchFn);
  conn.logger = { write: (e) => entries.push(e) };
  await conn.turn({ chatId: 'lg', messages: [{ role: 'user', content: 'hi there' }] });
  const kinds = entries.map((e) => e.ev);
  assert.ok(kinds.includes('turn.start'));
  assert.ok(kinds.includes('turn.stream'));
  assert.ok(kinds.includes('turn.end'));
  const start = entries.find((e) => e.ev === 'turn.start');
  assert.match(String(start.prompt), /hi there/);
  const end = entries.find((e) => e.ev === 'turn.end');
  assert.equal(end.answer, '{"status":"complete","answer":"logged"}');
  const all = JSON.stringify(entries);
  assert.ok(!all.includes('secret-token-value'), 'the token must never appear in the log');
});

test('an empty reply stream raises a clear error instead of a mystery', async () => {
  const fetchFn = makeFetch(() => sseStream('event: close\ndata: {}\n'));
  const conn = freshConn();
  conn.setFetch(fetchFn);
  await assert.rejects(
    conn.turn({ chatId: 'x', messages: [{ role: 'user', content: 'hi' }] }),
    /captcha.*kept the conversation|dropped this send.*DeepSeek log/s,
  );
});

test('a reasoning-only reply is recovered once by asking for the final JSON', async () => {
  const good = JSON.stringify({ status: 'complete', answer: 'Recovered answer.' });
  const fetchFn = makeFetch((calls) => {
    if (calls.completion === 1) return sseStream(sseFor('', { thinking: 'Thinking hard… but no answer yet.' }));
    return sseStream(sseFor(good, { requestId: 3, responseId: 4 }));
  });
  deepseekConnection.setLogin({ token: 'tok', deviceId: 'd', hifLeim: 'h', shumeiDeviceId: 's' });
  deepseekConnection.setFetch(fetchFn);
  const corrections = [];
  const client = new GatewayClient('http://127.0.0.1:1', { getToken: async () => 'x', getPort: () => 0 });
  const r = await client.chatStream({ model: 'DEEPSEEK', gateway_meta_chat_id: 'e2e-3', messages: [{ role: 'user', content: 'do it' }], tools: TOOL_DEFS, stream: true }, () => { }, undefined, undefined, undefined, (reason) => corrections.push(reason));
  assert.equal(r.content, 'Recovered answer.');
  assert.equal(corrections.length, 1);
  assert.match(corrections[0], /only reasoning/i);
  assert.match(fetchFn.calls.bodies[1].prompt, /only reasoning and no answer/);
});

test('big fresh tool results are trimmed with a marker in delta prompts', async () => {
  const fetchFn = makeFetch(() => sseStream(sseFor('{"status":"complete","answer":"ok"}')));
  const conn = freshConn();
  conn.setFetch(fetchFn);
  const msgs1 = [{ role: 'user', content: 'go' }];
  await conn.turn({ chatId: 'tr', messages: msgs1, tools: [] });
  const big = 'x'.repeat(12000);
  const msgs2 = [...msgs1,
    { role: 'assistant', content: '', tool_calls: [{ id: 'c1', function: { name: 'read_file', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'c1', content: big }];
  await conn.turn({ chatId: 'tr', messages: msgs2, tools: [] });
  const p2 = fetchFn.calls.bodies[1].prompt;
  assert.match(p2, /Result of read_file/);
  assert.match(p2, /trimmed 4000 characters/);
  assert.ok(p2.length < 12000, 'the full blob is not resent');
});

test('a dropped send is never lost: the chain holds and the retry carries the full contract again', async () => {
  const fetchFn = makeFetch((calls) => calls.completion === 1
    ? sseStream('event: close\ndata: {}\n')
    : sseStream(sseFor('{"status":"complete","answer":"back"}', { requestId: 3, responseId: 4 })));
  const conn = freshConn();
  conn.setFetch(fetchFn);
  const msgs = [{ role: 'system', content: 'KAIRO: SYSTEM.' }, { role: 'user', content: 'please build it' }];
  // An empty stream says "no reply", not "captcha": a healthy profile must never be parked on it.
  await assert.rejects(conn.turn({ chatId: 'dp', messages: msgs }), /dropped this send with no reply/i);
  const st = conn.stateFor('dp');
  assert.equal(st.parentMessageId, null, 'a dropped send must not wipe the chain');
  assert.equal(st.sentUpTo, 0, 'a dropped send must not mark messages as delivered');
  const msgs2 = [...msgs, { role: 'user', content: 'any luck?' }];
  await conn.turn({ chatId: 'dp', messages: msgs2 });
  const p2 = fetchFn.calls.bodies[1].prompt;
  assert.match(p2, /KAIRO CONVERSATION \(JSON\)/, 'nothing landed yet — the full contract is resent');
  assert.match(p2, /please build it/);
  assert.match(p2, /any luck/);
});

test('captcha rescue: the message goes out through Chrome and the reply comes back through the bridge', async () => {
  const good = JSON.stringify({ status: 'complete', answer: 'Saved by Chrome.' });
  const fetchFn = makeFetch((calls) => sseStream('event: close\ndata: {}\n'));
  const conn = freshConn();
  conn.setFetch(fetchFn);
  const port = 19000 + Math.floor(Math.random() * 1500);
  conn.connectPorts = [port];
  let openedFor = null;
  conn.onFallbackNeeded = (sid) => { openedFor = sid; };
  const turnPromise = conn.turn({ chatId: 'rs', messages: [{ role: 'user', content: 'hello rescue' }] });
  // act as the bridge: poll the queue, then post the reply captured from the real page
  let pending = null;
  for (let i = 0; i < 50 && !pending; i++) {
    await new Promise((r) => setTimeout(r, 100));
    try {
      const j = await (await fetch(`http://127.0.0.1:${port}/kairo-deepseek-queue`)).json();
      if (j && j.pending) pending = j.pending;
    } catch { /* server not up yet */ }
  }
  assert.ok(pending, 'the message was queued for Chrome');
  assert.match(pending.text, /hello rescue/);
  assert.equal(openedFor, 'sess-1', 'Chrome opens at the right chat');
  const r = await fetch(`http://127.0.0.1:${port}/kairo-deepseek-reply`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: pending.id, text: good, status: 'ok', responseMessageId: 7 }),
  });
  assert.deepEqual(await r.json(), { ok: true });
  const result = await turnPromise;
  assert.equal(result.answer, good);
  assert.equal(result.responseMessageId, 7);
  const st = conn.stateFor('rs');
  assert.equal(st.parentMessageId, 7, 'the chain continues from the page reply');
  assert.equal(st.sentUpTo, 1, 'the message now counts as delivered');
  conn.stopConnect();
});

test('login gate and auth failures explain what to do in plain words', async () => {
  const bare = new DeepSeekConnection();
  await assert.rejects(bare.turn({ chatId: 'x', messages: [{ role: 'user', content: 'hi' }] }), /Kairo: Set DeepSeek login/);

  const fetch401 = makeFetch(() => new Response(JSON.stringify({ code: 40003, msg: 'INVALID_TOKEN' }), { status: 401 }));
  const conn = freshConn();
  conn.setFetch(fetch401);
  await assert.rejects(conn.turn({ chatId: 'x', messages: [{ role: 'user', content: 'hi' }] }), /Copy token|Set DeepSeek login/);

  const fetchPow = makeFetch((calls) => {
    if (calls.completion === 1) return new Response(JSON.stringify({ code: 40301, msg: 'INVALID_POW_RESPONSE' }), { status: 403 });
    return sseStream(sseFor('{"status":"complete","answer":"ok"}'));
  });
  const conn2 = freshConn();
  conn2.setFetch(fetchPow);
  const r = await conn2.turn({ chatId: 'x', messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(r.answer, '{"status":"complete","answer":"ok"}');
  assert.equal(fetchPow.calls.completion, 2, 'one fresh-POW retry');
  assert.equal(fetchPow.calls.pow, 2);
  assert.ok(verifyPowHeader(fetchPow.calls.pows[0]), 'pow header shape matches the real scheme');
});

/* ---------------- client.ts DEEPSEEK branch end-to-end ---------------- */

// ONE bundle so the GatewayClient branch and the test share the same deepseekConnection singleton.
const combo = (() => {
  const code = esbuild.buildSync({
    stdin: { contents: 'export { GatewayClient } from "./src/gateway/client"; export { DeepSeekConnection, deepseekConnection, dsHash, solvePow, createDecoder, DeepSeekError } from "./src/gateway/deepseek";', resolveDir: process.cwd(), loader: 'ts' },
    bundle: true, write: false, platform: 'node', format: 'cjs', external: ['vscode'],
  }).outputFiles[0].text;
  const m = new Module(path.resolve('tests/deepseek-combo.cjs'), module); m.filename = path.resolve('tests/deepseek-combo.cjs'); m.paths = module.paths; m._compile(code, m.filename); return m.exports;
})();
const { GatewayClient, deepseekConnection } = combo;
const { TOOL_DEFS } = load('src/tools/definitions.ts', 'deepseek-tool-defs');

test('chatStream DEEPSEEK: valid Kairo JSON becomes tool calls; THINK arrives as reasoning', async () => {
  const good = JSON.stringify({ status: 'needs_results', message: 'Reading it now.', actions: [{ action: 'read_file', arguments: { path: 'a.ts' } }] });
  const fetchFn = makeFetch(() => sseStream(sseFor(good, { thinking: 'Plan: read a.ts first.' })));
  deepseekConnection.setLogin({ token: 'tok', deviceId: 'd', hifLeim: 'h', shumeiDeviceId: 's' });
  deepseekConnection.setFetch(fetchFn);
  const reasoning = [], deltas = [];
  const client = new GatewayClient('http://127.0.0.1:1', { getToken: async () => 'x', getPort: () => 0 });
  const r = await client.chatStream({ model: 'DEEPSEEK', gateway_meta_chat_id: 'e2e-1', messages: [{ role: 'user', content: 'read a.ts' }], tools: TOOL_DEFS, stream: true }, (d) => deltas.push(d), undefined, (t) => reasoning.push(t));
  assert.equal(r.route.group, 'DEEPSEEK');
  assert.equal(r.tool_calls[0].name, 'read_file');
  assert.deepEqual(JSON.parse(r.tool_calls[0].arguments), { path: 'a.ts' });
  assert.equal(r.reasoning, 'Plan: read a.ts first.');
  assert.ok(reasoning.join('').includes('Plan: read a.ts first.'));
  assert.ok(deltas.join('').includes('Reading it now.'));
});

test('chatStream DEEPSEEK: a rejected reply is corrected once in the same session, never auto-retried', async () => {
  const good = JSON.stringify({ status: 'complete', answer: 'All done.' });
  const fetchFn = makeFetch((calls) => sseStream(sseFor(calls.completion === 1 ? 'Sure thing! {broken' : good)));
  deepseekConnection.setFetch(fetchFn);
  const corrections = [];
  const client = new GatewayClient('http://127.0.0.1:1', { getToken: async () => 'x', getPort: () => 0 });
  const r = await client.chatStream({ model: 'DEEPSEEK', gateway_meta_chat_id: 'e2e-2', messages: [{ role: 'user', content: 'do it' }], tools: TOOL_DEFS, stream: true }, () => { }, undefined, undefined, undefined, (reason) => corrections.push(reason));
  assert.equal(corrections.length, 1);
  assert.match(corrections[0], /not valid JSON|invalid JSON/i);
  assert.equal(r.content, 'All done.');
  assert.equal(fetchFn.calls.completion, 2);
  assert.match(fetchFn.calls.bodies[1].prompt, /rejected your previous response/);
});

test('chatStream DEEPSEEK: DSML tool-call markup is translated into actions (no correction needed)', async () => {
  const dsml = [
    '<｜｜DSML｜｜ calls>',
    '<｜｜DSML｜｜ invoke name="read_file">',
    '<｜｜DSML｜｜ parameter name="arguments" string="false">{"files": [{"path": "src/App.tsx"}, {"path": "index.html"}]}</｜｜DSML｜｜ parameter>',
    '</｜｜DSML｜｜ invoke>',
    '</｜｜DSML｜｜ calls>',
  ].join('\n');
  const fetchFn = makeFetch(() => sseStream(sseFor(dsml)));
  deepseekConnection.setFetch(fetchFn);
  const corrections = [];
  const client = new GatewayClient('http://127.0.0.1:1', { getToken: async () => 'x', getPort: () => 0 });
  const r = await client.chatStream({ model: 'DEEPSEEK', gateway_meta_chat_id: 'e2e-dsml', messages: [{ role: 'user', content: 'describe the site' }], tools: TOOL_DEFS, stream: true }, () => { }, undefined, undefined, undefined, (reason) => corrections.push(reason));
  assert.equal(corrections.length, 0, 'DSML parses cleanly — no correction round');
  assert.equal(r.tool_calls[0].name, 'read_file');
  assert.deepEqual(JSON.parse(r.tool_calls[0].arguments), { files: [{ path: 'src/App.tsx' }, { path: 'index.html' }] });
  assert.equal(fetchFn.calls.completion, 1);
});

test('chatStream DEEPSEEK: DSML with per-parameter args keeps the visible message', async () => {
  const dsml = 'Let me read that file first.\n<｜｜DSML｜｜ calls><｜｜DSML｜｜ invoke name="read_file"><｜｜DSML｜｜ parameter name="path">src/App.tsx</｜｜DSML｜｜ parameter></｜｜DSML｜｜ invoke></｜｜DSML｜｜ calls>';
  const fetchFn = makeFetch(() => sseStream(sseFor(dsml)));
  deepseekConnection.setFetch(fetchFn);
  const client = new GatewayClient('http://127.0.0.1:1', { getToken: async () => 'x', getPort: () => 0 });
  const r = await client.chatStream({ model: 'DEEPSEEK', gateway_meta_chat_id: 'e2e-dsml2', messages: [{ role: 'user', content: 'read app' }], tools: TOOL_DEFS, stream: true }, () => { });
  assert.equal(r.content, 'Let me read that file first.');
  assert.equal(r.tool_calls[0].name, 'read_file');
  assert.deepEqual(JSON.parse(r.tool_calls[0].arguments), { path: 'src/App.tsx' });
});

/* ---------------- Batch 1: multi-account registry ---------------- */

const { DeepSeekAccountPool, deepSeekAccountId } = load('src/gateway/deepseek-accounts.ts', 'deepseek-accounts-bundle');

function fakeStore() {
  const data = {};
  return { get: (k, d) => (k in data ? data[k] : d), update: (k, v) => { data[k] = v; return Promise.resolve(); } };
}

test('account identity is stable per login and separates accounts', () => {
  const a = { token: 'AAAA-token-one-xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx', deviceId: 'devA-123456' };
  const same = { token: 'AAAA-token-one-xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx', deviceId: 'devA-123456' };
  const b = { token: 'BBBB-token-two-yyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyy', deviceId: 'devB-654321' };
  assert.equal(deepSeekAccountId(a), deepSeekAccountId(same), 'same account, same id');
  assert.notEqual(deepSeekAccountId(a), deepSeekAccountId(b), 'different accounts, different ids');
  assert.match(deepSeekAccountId(a), /^ds-/);
});

test('account pool: accounts are peers; paused accounts are skipped for work', () => {
  const pool = new DeepSeekAccountPool();
  pool.initialize(fakeStore());
  const a = pool.upsert({ token: 'token-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', deviceId: 'devAAAA01' });
  const b = pool.upsert({ token: 'token-BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB', deviceId: 'devBBBB01' });
  assert.notEqual(a, b);
  assert.equal(pool.list().length, 2);
  assert.equal(pool.primaryId(), a, 'the first registered account is the fallback identity');
  // re-pairing the same account (heartbeat) never duplicates and clears pauses
  pool.pause(a, 'captcha');
  assert.equal(pool.upsert({ token: 'token-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', deviceId: 'devAAAA01' }), a);
  assert.equal(pool.list().length, 2);
  assert.equal(pool.get(a).paused, false, 'a live heartbeat proves the account is healthy again');
  // paused accounts are skipped when distributing work
  pool.pause(b, 'captcha');
  assert.equal(pool.pick(), a, 'the paused account is skipped');
  pool.resume(b);
  pool.touch(a);
  assert.equal(pool.pick(), b, 'least-recently-used healthy account picks up the next job');
  pool.touch(b);
  assert.equal(pool.pick(), a);
});

test('the rescue queue only serves items to their own account', async () => {
  const conn = freshConn();
  conn.setFetch(makeFetch(() => sseStream('event: close\ndata: {}\n')));
  conn.accountId = 'acc-A';
  conn.onFallbackNeeded = () => { };
  const port = 19000 + Math.floor(Math.random() * 1500);
  conn.connectPorts = [port];
  const turnPromise = conn.turn({ chatId: 'qr', messages: [{ role: 'user', content: 'queued hello' }] });
  let mine = null;
  for (let i = 0; i < 50 && !mine; i++) {
    await new Promise((r) => setTimeout(r, 100));
    try {
      mine = (await (await fetch(`http://127.0.0.1:${port}/kairo-deepseek-queue?account=acc-A`)).json()).pending;
    } catch { /* server not up yet */ }
  }
  assert.ok(mine, 'the owning account sees the item');
  assert.equal((await (await fetch(`http://127.0.0.1:${port}/kairo-deepseek-queue?account=acc-B`)).json()).pending, null, 'other accounts do not');
  assert.ok((await (await fetch(`http://127.0.0.1:${port}/kairo-deepseek-queue`)).json()).pending, 'a bridge without an id still sees it (single-profile setups)');
  await fetch(`http://127.0.0.1:${port}/kairo-deepseek-reply`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: mine.id, text: 'ok', status: 'ok', responseMessageId: 3 }),
  });
  await turnPromise;
  conn.stopConnect();
  conn.dispose();
});

test('multi-profile logins register separate accounts and never flip the active login', async () => {
  const conn = freshConn();
  const originalLogin = normalizeDeepSeekToken('login-token-CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC');
  conn.setLogin({ token: 'login-token-CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC', deviceId: 'devMain01' });
  conn.setFetch(makeFetch(() => sseStream('event: close\ndata: {}\n')));
  const port = 19000 + Math.floor(Math.random() * 1500);
  conn.connectPorts = [port];
  const seen = [];
  conn.onLogin = (login, id) => seen.push(id);
  conn.startConnect(() => { });
  await new Promise((r) => setTimeout(r, 300));
  const post = (body) => fetch(`http://127.0.0.1:${port}/kairo-deepseek-login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const r1 = await (await post({ token: 'boss-token-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', deviceId: 'devBoss01' })).json();
  assert.equal(r1.ok, true);
  assert.match(r1.accountId, /^ds-/);
  const r2 = await (await post({ token: 'worker-token-BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB', deviceId: 'devWork01' })).json();
  assert.match(r2.accountId, /^ds-/);
  assert.notEqual(r1.accountId, r2.accountId);
  assert.equal(seen.length, 2, 'both profiles registered through the hook');
  assert.deepEqual(seen, [r1.accountId, r2.accountId]);
  assert.equal(normalizeDeepSeekToken(conn.currentLogin()?.token), originalLogin, 'the active login did not flip to the other profile');
  conn.stopConnect();
  conn.dispose();
});

/* ---------------- Batch 2: boss/worker tasking ---------------- */

// tools/index.ts pulls in the vscode module — stub it before bundling anything that touches it.
const vscodeMock = {
  Uri: { file: (p) => ({ fsPath: p }) },
  workspace: { isTrusted: true, get workspaceFolders() { return [{ uri: { fsPath: path.resolve('.') } }]; }, textDocuments: [] },
};
const oldModuleLoad = Module._load;
Module._load = function (r, p, i) { return r === 'vscode' ? vscodeMock : oldModuleLoad.call(this, r, p, i); };
const workerCombo = (() => {
  const code = esbuild.buildSync({
    stdin: {
      contents: 'export { executeTool, TOOLS } from "./src/tools/index"; export { deepseekAccounts } from "./src/gateway/deepseek-accounts"; export { parseDeepSeekActionReply } from "./src/gateway/deepseek-reply"; export { runWithContext } from "./src/tools/runContext"; export { DeepSeekConnection } from "./src/gateway/deepseek";',
      resolveDir: process.cwd(), loader: 'ts',
    },
    bundle: true, write: false, platform: 'node', format: 'cjs', external: ['vscode'],
  }).outputFiles[0].text;
  const m = new Module(path.resolve('tests/worker-combo.cjs'), module); m.filename = path.resolve('tests/worker-combo.cjs'); m.paths = module.paths; m._compile(code, m.filename);
  return m.exports;
})();
const { executeTool, deepseekAccounts } = workerCombo;


/* ---------------- Batch 5: captcha rotation + worker sandboxes + review ---------------- */

test("profile binding round-trips and re-linking replaces the old account", () => {
  const pool = new DeepSeekAccountPool();
  const a = pool.upsert({ token: "tkn-aaaa-1111", deviceId: "dev-aaaa-1111", hifLeim: "h1", shumeiDeviceId: "s1" });
  pool.relabel(a, "Profile 2");
  pool.setProfile(a, "Profile 2");
  assert.equal(pool.get(a).profilePath, "Profile 2");
  const b = pool.upsert({ token: "tkn-bbbb-2222", deviceId: "dev-bbbb-2222", hifLeim: "h2", shumeiDeviceId: "s2" });
  pool.relabel(b, "Profile 2");
  pool.replaceByLabel("Profile 2", b);
  pool.setProfile(b, "Profile 2");
  assert.ok(!pool.get(a), "old account replaced");
  assert.equal(pool.get(b).profilePath, "Profile 2");
});

test("token rotation from the same profile refreshes the account in place", () => {
  const pool = new DeepSeekAccountPool();
  const first = pool.upsert({ token: "tkn-rotate-1-aaaa", deviceId: "dev-rotate-aaaa", hifLeim: "h", shumeiDeviceId: "s" });
  pool.relabel(first, "Profile 4");
  pool.setProfile(first, "Profile 4");
  // DeepSeek rotates the token; the bridge heartbeat sends the new login from the SAME device
  const same = pool.upsert({ token: "tkn-rotate-2-bbbb-cccc", deviceId: "dev-rotate-aaaa", hifLeim: "h2", shumeiDeviceId: "s" });
  assert.equal(same, first, "same account id survives rotation");
  assert.equal(pool.get(first).label, "Profile 4", "label kept");
  assert.equal(pool.get(first).profilePath, "Profile 4", "profile kept");
  assert.ok(pool.get(first).deviceId === "dev-rotate-aaaa");
  assert.equal(pool.list().length, 1, "no duplicate account minted");
  // a different device is a different account
  const other = pool.upsert({ token: "tkn-other-9", deviceId: "dev-other-9999", hifLeim: "h", shumeiDeviceId: "s" });
  assert.notEqual(other, first);
  assert.equal(pool.list().length, 2);
});

test("legacy accounts (no deviceId) are repaired by id fingerprint; ghosts removed", () => {
  const pool = new DeepSeekAccountPool();
  const id1 = pool.upsert({ token: "tkn-legacy-1-aaaa", deviceId: "device-legacy-aaaa", hifLeim: "h", shumeiDeviceId: "s" });
  pool.relabel(id1, "Profile 5");
  delete pool.get(id1).deviceId; // simulate a store written by an older version
  // ghost minted by an old version before the fix (rotated token seen as a new account)
  pool.meta.set("ds-oldghost999-device", { id: "ds-oldghost999-device", site: "deepseek", label: "Account 9", paused: false, pausedReason: null, lastUsedAt: 0 });
  assert.equal(pool.list().length, 2);
  // the bridge sends the current token again — this must repair id1 and drop the ghost
  const same = pool.upsert({ token: "tkn-legacy-3-dddd-eeee-ffff", deviceId: "device-legacy-aaaa", hifLeim: "h", shumeiDeviceId: "s" });
  assert.equal(same, id1, "original account repaired via id fingerprint");
  assert.equal(pool.list().length, 1, "ghost duplicate removed");
  assert.equal(pool.get(id1).label, "Profile 5", "label survives the repair");
  assert.equal(pool.get(id1).deviceId, "device-legacy-aaaa", "fingerprint backfilled");
});

test("Stop cancels the captcha rescue wait immediately (AbortError)", async () => {
  const conn = new ds.DeepSeekConnection();
  conn.onFallbackNeeded = () => {};
  const ac = new AbortController();
  const p = conn.sendViaBrowser("rescue me", false, null, 240000, ac.signal);
  setTimeout(() => ac.abort(), 30);
  await assert.rejects(p, (e) => e && e.name === "AbortError");
  assert.equal(conn.fallbackQueue, null, "queue cleared on stop");
  conn.dispose();
});


/* ---------------- first contact on a long task: digest, not a replay ---------------- */

function longHistory() {
  const big = 'const x = 1;\n'.repeat(3000); // ~39 KB of file body
  const msgs = [
    { role: 'system', content: 'SYSTEM CONTRACT' },
    { role: 'user', content: 'Build me a timer web app with stats and a dark theme.' },
  ];
  for (let i = 0; i < 20; i++) {
    msgs.push({ role: 'assistant', content: `Step ${i}: writing the page.`, tool_calls: [{ id: `c${i}`, type: 'function', function: { name: 'write_file', arguments: JSON.stringify({ path: `app${i}.html`, content: big }) } }] });
    msgs.push({ role: 'tool', tool_call_id: `c${i}`, content: big });
  }
  msgs.push({ role: 'assistant', content: 'Finished the markup; tests still failing on the timer reset.', tool_calls: [{ id: 'c9', type: 'function', function: { name: 'run_command', arguments: JSON.stringify({ command: 'npm test' }) } }] });
  msgs.push({ role: 'tool', tool_call_id: 'c9', content: 'FAIL: reset leaves the display at 00:01' });
  msgs.push({ role: 'user', content: 'Fix the reset bug.' });
  return msgs;
}

test('handover digest names the files and requests but carries no file bodies', () => {
  const msgs = longHistory();
  const digest = ds.handoverDigest(msgs, ds.toolNameMap(msgs));
  assert.match(digest, /WORK SO FAR/);
  assert.match(digest, /app0\.html — written 1x/);
  assert.match(digest, /npm test/);
  assert.match(digest, /Fix the reset bug\./);
  assert.ok(digest.length <= 6000);
  assert.ok(!digest.includes('const x = 1;'));
});

test('a transcript too large for the transport falls back to the digest instead of failing', () => {
  const msgs = longHistory();
  // This history blows the 60 KB browser-transport limit if it is replayed in full; before the
  // fallback the whole turn failed with "This request is too large…".
  const prompt = ds.firstContactPrompt(msgs, []);
  assert.ok(Buffer.byteLength(prompt, 'utf8') < 60000, `prompt ${Buffer.byteLength(prompt, 'utf8')} bytes`);
  assert.equal(ds.isHandoverPrompt(prompt), true);
  assert.match(prompt, /SYSTEM CONTRACT/);
  assert.match(prompt, /WORK SO FAR/);
  assert.match(prompt, /Fix the reset bug\./);
  assert.match(prompt, /app19\.html/);
  assert.match(prompt, /TEAM CONTEXT/);
  // Only the newest turns survive, trimmed: no long replayed bodies anywhere.
  assert.ok(Buffer.byteLength(prompt, 'utf8') < 20000, `${Buffer.byteLength(prompt, 'utf8')} bytes`);
});

test('a short task still gets the ordinary full first-contact prompt', () => {
  const msgs = [
    { role: 'system', content: 'SYSTEM CONTRACT' },
    { role: 'user', content: 'hello there' },
    { role: 'assistant', content: 'Hi. What are we building?' },
  ];
  const prompt = ds.firstContactPrompt(msgs, []);
  assert.match(prompt, /hello there/);
  assert.ok(!prompt.includes('WORK SO FAR'));
});

test('handover keeps the system message and the newest turns verbatim-ish', () => {
  const msgs = longHistory();
  const conv = ds.handoverConversation(msgs);
  assert.equal(conv[0].content, 'SYSTEM CONTRACT');
  assert.equal(conv.at(-1).role, 'user');
  assert.match(conv.at(-1).content, /Fix the reset bug/);
  const bytes = Buffer.byteLength(JSON.stringify(conv), 'utf8');
  assert.ok(bytes < Buffer.byteLength(JSON.stringify(msgs), 'utf8') / 20, `digest ${bytes} vs full`);
});

/* ---------------- a write is its own proof; an older copy is marked stale ---------------- */

test('fileStamp reads the path and fingerprint from a read, a write and an edit', () => {
  const sha = 'a'.repeat(64);
  assert.deepEqual(ds.fileStamp(`File: src/app.ts (lines 1-40 of 90)\nSHA-256: ${sha}\n1\tcode`), { path: 'src/app.ts', sha });
  assert.deepEqual(ds.fileStamp(`Wrote index.html (120 chars, 5 lines)\nSHA-256: ${sha}\nthe whole file is new`), { path: 'index.html', sha });
  assert.deepEqual(ds.fileStamp(`Edited src/app.ts (10 → 12 chars)\nSHA-256: ${sha}\nchanged lines 4-6`), { path: 'src/app.ts', sha });
  assert.equal(ds.fileStamp('Ran npm test — 12 passing'), null);
});

test('a delta marks an older copy of a re-written file superseded instead of sending it', () => {
  const oldSha = 'b'.repeat(64), newSha = 'c'.repeat(64);
  const delta = [
    { role: 'user', content: 'add stats' },
    { role: 'assistant', content: 'reading it', tool_calls: [{ id: 'r1', type: 'function', function: { name: 'read_file', arguments: '{"path":"app.ts"}' } }] },
    { role: 'tool', tool_call_id: 'r1', content: `File: app.ts (lines 1-2 of 2)\nSHA-256: ${oldSha}\n1\told line one\n2\told line two` },
    { role: 'assistant', content: 'writing it', tool_calls: [{ id: 'w1', type: 'function', function: { name: 'write_file', arguments: '{"path":"app.ts"}' } }] },
    { role: 'tool', tool_call_id: 'w1', content: `Wrote app.ts (30 chars, 2 lines)\nSHA-256: ${newSha}\nthe whole file is new:\n1\tnew line one\n2\tnew line two` },
  ];
  const prompt = ds.buildDeltaPrompt(delta, [], ds.toolNameMap(delta));
  assert.match(prompt, new RegExp(`SHA-256: ${newSha}`));
  assert.match(prompt, /\[superseded: app\.ts was written again later/);
  assert.ok(!prompt.includes('old line one'), 'the stale copy is not sent');
});

/* ---------------- a file this chat already has is not sent again ---------------- */

test('a delta sends one line for a file this chat was already shown, unchanged', () => {
  const sha = 'd'.repeat(64);
  const earlier = [
    { role: 'user', content: 'show me app.ts' },
    { role: 'tool', tool_call_id: 'r0', content: `File: app.ts (lines 1-2 of 2)\nSHA-256: ${sha}\n1\tconst a = 1\n2\tconst b = 2` },
  ];
  const delta = [
    { role: 'user', content: 'now add stats' },
    { role: 'assistant', content: 'checking the file again', tool_calls: [{ id: 'r1', type: 'function', function: { name: 'read_file', arguments: '{"path":"app.ts"}' } }] },
    { role: 'tool', tool_call_id: 'r1', content: `File: app.ts (lines 1-2 of 2)\nSHA-256: ${sha}\n1\tconst a = 1\n2\tconst b = 2` },
  ];
  const prompt = ds.buildDeltaPrompt(delta, [], ds.toolNameMap(delta), earlier);
  assert.match(prompt, /\[unchanged since you were shown it/);
  assert.ok(!prompt.includes('const b = 2'), 'the body is not sent twice');
});

test('a profile that never saw the file still gets its content', () => {
  const sha = 'e'.repeat(64);
  const delta = [
    { role: 'assistant', content: 'reading', tool_calls: [{ id: 'r1', type: 'function', function: { name: 'read_file', arguments: '{"path":"app.ts"}' } }] },
    { role: 'tool', tool_call_id: 'r1', content: `File: app.ts (lines 1-2 of 2)\nSHA-256: ${sha}\n1\tconst a = 1\n2\tconst b = 2` },
  ];
  const prompt = ds.buildDeltaPrompt(delta, [], ds.toolNameMap(delta), []);
  assert.match(prompt, /const b = 2/);
  assert.ok(!prompt.includes('[unchanged since you were shown it'));
});

test('the transport ceiling is 60 KB by default, and callers may pass their own', () => {
  const { MAX_PROMPT_BYTES, DS_WEB_MAX_PROMPT_BYTES, buildChatGPTPrompt } = require('../src/gateway/chatgpt-prompt.cjs');
  assert.equal(MAX_PROMPT_BYTES, 60000);
  // The reported 40k chat-box ceiling is treated as a warning line, not a hard limit: Kairo's tool
  // schemas are 37 KB on their own, so a 35k hard cap would refuse every first turn.
  assert.equal(DS_WEB_MAX_PROMPT_BYTES, 35000);
  const big = [{ role: 'system', content: 'S' }, { role: 'user', content: 'x'.repeat(62000) }];
  assert.throws(() => buildChatGPTPrompt(big, []), /too large/);
  assert.ok(buildChatGPTPrompt(big, [], { maxBytes: 90000 }).length > 0, 'a caller can raise it');
});
