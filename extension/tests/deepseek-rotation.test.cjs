// Offline only: the DeepSeek network layer is mocked. Covers the stateless
// account-rotation transport: ring order, cooldowns, POW caching and full replay.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const Module = require('node:module');
const esbuild = require('esbuild');

/** One bundle so the singletons (pool, rotator, primary connection) are shared. */
function bundle() {
  const code = esbuild.buildSync({
    stdin: {
      contents: `
        export { deepseekRotator, DeepSeekRotator } from "./src/gateway/deepseek-rotation";
        export { deepseekAccounts, DeepSeekAccountPool } from "./src/gateway/deepseek-accounts";
        export { DeepSeekConnection, deepseekConnection, setDeepSeekThinking, deepSeekThinking, dsHash, solvePow, solvePowAsync, needsFullPrompt, DeepSeekError } from "./src/gateway/deepseek";
      `,
      resolveDir: process.cwd(),
      loader: 'ts',
    },
    bundle: true, write: false, platform: 'node', format: 'cjs', external: ['vscode'],
  }).outputFiles[0].text;
  const m = new Module(path.resolve('tests/rotation-bundle.cjs'), module);
  m.filename = path.resolve('tests/rotation-bundle.cjs');
  m.paths = module.paths;
  m._compile(code, m.filename);
  return m.exports;
}

const mod = bundle();
const { deepseekRotator, deepseekAccounts, DeepSeekConnection, setDeepSeekThinking, deepSeekThinking } = mod;
const DeepSeekRotator = mod.DeepSeekRotator;

/* ---------------- POW fixture (same shape DeepSeek sends) ---------------- */

const MINT = { salt: 'rotatetest', expireAt: 1999999999, difficulty: 20 };
MINT.answer = (() => {
  for (let n = 0; n < MINT.difficulty; n++) {
    if (mod.dsHash(`${MINT.salt}_${MINT.expireAt}_${n}`).toString('hex') === MINT.challenge) return n;
  }
  return 0;
})();
// Derive the challenge from a known answer so the solver has a target to hit.
{
  const { dsHash } = mod;
  for (let n = 0; n < 100000; n++) {
    const h = dsHash(`${MINT.salt}_${MINT.expireAt}_${n}`).toString('hex');
    if (n === 7) { MINT.challenge = h; MINT.answer = n; break; }
  }
}
MINT.difficulty = 8;

function sseFor(answerText, { contextPercent = null } = {}) {
  const lines = [
    'event: ready\ndata: {"request_message_id":1,"response_message_id":2,"model_type":"default"}',
    '',
    'data: {"p": "response/fragments", "v": [{"id": 1, "type": "THINK", "content": ""}, {"id": 2, "type": "RESPONSE", "content": ""}]}',
    '',
    `data: {"p": "response/fragments/0/content", "o": "APPEND", "v": ${JSON.stringify('thinking...')}}`,
    '',
    `data: {"p": "response/fragments/1/content", "o": "APPEND", "v": ${JSON.stringify(answerText)}}`,
    '',
    'data: {"p": "response/status", "o": "SET", "v": "FINISHED"}',
    '',
    'event: close\ndata: {}',
    '',
  ];
  if (contextPercent != null) {
    lines.splice(10, 0, `data: {"p": "response/usage_breakdown", "o": "SET", "v": {"footer": {"text": "Context usage as of this turn: ${contextPercent}%"}}}`, '');
  }
  return lines.join('\n');
}

function sseStream(text) {
  return new Response(new ReadableStream({
    start(c) { c.enqueue(Buffer.from(text)); c.close(); },
  }), { status: 200 });
}

/** Mock DeepSeek. `onCompletion` may return a Response to override (e.g. a 403). */
function makeFetch(onCompletion) {
  const calls = { pow: 0, create: 0, completion: 0, bodies: [] };
  const fn = async (url, opts = {}) => {
    const u = String(url);
    if (u.includes('chat_session/create')) {
      calls.create++;
      return new Response(JSON.stringify({ code: 0, data: { biz_data: { chat_session: { id: `sess-${calls.create}` } } } }), { status: 200 });
    }
    if (u.includes('create_pow_challenge')) {
      calls.pow++;
      return new Response(JSON.stringify({ code: 0, data: { biz_data: { challenge: {
        algorithm: 'DeepSeekHashV1', challenge: MINT.challenge, salt: MINT.salt,
        expire_at: MINT.expireAt, difficulty: MINT.difficulty, signature: 'sig',
      } } } }), { status: 200 });
    }
    if (u.includes('chat/completion')) {
      calls.completion++;
      calls.bodies.push(opts.body ? JSON.parse(opts.body) : {});
      const override = onCompletion ? onCompletion(calls) : null;
      if (override) return override;
      return sseStream(sseFor(JSON.stringify({ status: 'complete', answer: `reply ${calls.completion}` })));
    }
    return new Response('not found', { status: 404 });
  };
  fn.calls = calls;
  return fn;
}

function seedAccounts(n) {
  // Isolate every test: the pool, ring cursor and cooldowns are singletons.
  deepseekRotator.reset();
  deepseekAccounts.reset();
  deepseekAccounts.initialize({ get: (k, d) => d, update: () => Promise.resolve() });
  const ids = [];
  for (let i = 0; i < n; i++) {
    // Distinct first-6 device chars: the pool matches accounts on that fingerprint.
    const id = deepseekAccounts.upsert({ token: `tok${i}${'x'.repeat(40)}${i}`, deviceId: `dev${i}fp${i}${'z'.repeat(6)}` });
    deepseekAccounts.relabel(id, `Profile ${i + 1}`);
    ids.push(id);
  }
  deepseekRotator.minIntervalMs = 0;
  deepseekRotator.restMs = 60_000; // default rest; individual tests shorten it
  return ids;
}

/* ---------------- ring order ---------------- */

test('rotation walks every profile in order, then loops back to the first', () => {
  seedAccounts(5);
  const seen = [];
  for (let i = 0; i < 11; i++) seen.push(deepseekRotator.pick().label);
  assert.deepEqual(seen, [
    'Profile 1', 'Profile 2', 'Profile 3', 'Profile 4', 'Profile 5',
    'Profile 1', 'Profile 2', 'Profile 3', 'Profile 4', 'Profile 5',
    'Profile 1',
  ]);
});

test('the ring cursor survives a restore, so a reload does not restart at profile 1', () => {
  seedAccounts(3);
  deepseekRotator.pick(); // -> Profile 1, cursor moves to 2
  const saved = deepseekRotator.export();
  assert.equal(saved.cursor, 1);
  deepseekRotator.restore(saved);
  assert.equal(deepseekRotator.pick().label, 'Profile 2', 'resumes where it left off');
});

/* ---------------- eligibility / cooldown ---------------- */

test('a cooling account is skipped, never handed work', () => {
  const ids = seedAccounts(3);
  deepseekRotator.report(ids[1], 'rate'); // Profile 2 rests
  const seen = [];
  for (let i = 0; i < 4; i++) seen.push(deepseekRotator.pick().label);
  assert.ok(!seen.includes('Profile 2'), `cooling account must be skipped, saw ${seen}`);
});

test('a captcha rests the account without relying on the pool pause flag', () => {
  const ids = seedAccounts(2);
  deepseekRotator.report(ids[0], 'captcha');
  // The bridge heartbeat clears the pool's paused flag; cooldown must survive it.
  deepseekAccounts.upsert({ token: `tok-0-${'x'.repeat(40)}0`, deviceId: 'device-000' });
  assert.equal(deepseekAccounts.get(ids[0]).paused, false, 'heartbeat says healthy');
  assert.equal(deepseekRotator.pick().label, 'Profile 2', 'but rotation still rests it');
});

test('when every account is resting, pick returns null instead of hammering one', () => {
  const ids = seedAccounts(2);
  deepseekRotator.report(ids[0], 'rate');
  deepseekRotator.report(ids[1], 'rate');
  assert.equal(deepseekRotator.pick(), null, 'no hot account is ever used');
  assert.ok(deepseekRotator.earliestReadyAt() > Date.now(), 'the caller is told when to retry');
});

test('a leased account is not handed to a concurrent turn', () => {
  const ids = seedAccounts(2);
  deepseekRotator.lease(ids[0]);
  assert.equal(deepseekRotator.pick().label, 'Profile 2');
  deepseekRotator.release(ids[0]);
  assert.equal(deepseekRotator.pick().label, 'Profile 1', 'released accounts rejoin the ring');
});

test('a profile rests ONE MINUTE after serving a turn', () => {
  const ids = seedAccounts(2);
  deepseekRotator.report(ids[0], 'ok');
  const entry = deepseekRotator.snapshot().find((s) => s.accountId === ids[0]);
  assert.ok(entry.coolingUntil > Date.now(), 'it is resting');
  const restLeft = entry.coolingUntil - Date.now();
  assert.ok(restLeft > 55_000 && restLeft <= 60_000, `rest should be ~1 minute, got ${restLeft}ms`);
  assert.equal(entry.reason, 'resting');
  // and the next turn goes to the other profile
  assert.equal(deepseekRotator.pick().label, 'Profile 2');
});

test('failures are classified into the right cooldown bucket', () => {
  assert.equal(mod.DeepSeekRotator.classify({ code: 401 }), 'auth');
  assert.equal(mod.DeepSeekRotator.classify({ code: 40303 }), 'captcha');
  assert.equal(mod.DeepSeekRotator.classify({ code: 429 }), 'rate');
  assert.equal(mod.DeepSeekRotator.classify(new Error('DeepSeek asked for a captcha')), 'captcha');
  assert.equal(mod.DeepSeekRotator.classify(new Error('messages too frequent')), 'rate');
  assert.equal(mod.DeepSeekRotator.classify(new Error('socket hang up')), 'error');
});

/* ---------------- POW caching ---------------- */

function freshConn(fetchFn) {
  const c = new DeepSeekConnection();
  c.setLogin({ token: 'tok-conn', deviceId: 'dev-conn', hifLeim: 'h', shumeiDeviceId: 's' });
  c.setFetch(fetchFn);
  c.minIntervalMs = 0;
  return c;
}

test('POW is solved once per account and reused across turns', async () => {
  const fetchFn = makeFetch();
  const conn = freshConn(fetchFn);
  await conn.turn({ chatId: 'p1', messages: [{ role: 'user', content: 'one' }] });
  await conn.turn({ chatId: 'p1', messages: [{ role: 'user', content: 'two' }] });
  await conn.turn({ chatId: 'p1', messages: [{ role: 'user', content: 'three' }] });
  assert.equal(fetchFn.calls.completion, 3, 'three turns sent');
  assert.equal(fetchFn.calls.pow, 1, 'only ONE proof-of-work solve for all three turns');
});

test('each account solves its own POW (it is per-account, not global)', async () => {
  const f1 = makeFetch();
  const f2 = makeFetch();
  const a = freshConn(f1);
  const b = freshConn(f2);
  await a.turn({ chatId: 'x', messages: [{ role: 'user', content: 'hi' }] });
  await b.turn({ chatId: 'x', messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(f1.calls.pow, 1);
  assert.equal(f2.calls.pow, 1, 'the second account mints its own header');
});

test('a rejected POW forces a fresh solve and the turn still succeeds', async () => {
  const fetchFn = makeFetch((calls) => {
    if (calls.completion === 1) return new Response('40301 INVALID_POW', { status: 403 });
    return null;
  });
  const conn = freshConn(fetchFn);
  const r = await conn.turn({ chatId: 'rp', messages: [{ role: 'user', content: 'go' }] });
  assert.match(r.answer, /reply 2/);
  assert.equal(fetchFn.calls.completion, 2, 'retried once');
  assert.equal(fetchFn.calls.pow, 2, 'the cached header was not reused after rejection');
});

/* ---------------- per-profile chat reuse ---------------- */

test('the first turn on a profile opens a chat and sends the FULL contract with the team note', async () => {
  const fetchFn = makeFetch();
  const conn = freshConn(fetchFn);
  const msgs = [
    { role: 'system', content: 'SYSTEM RULES' },
    { role: 'user', content: 'first request' },
    { role: 'assistant', content: 'reply 1' },
    { role: 'system', content: 'TOOL SCHEMAS' },
  ];
  const r1 = await conn.turn({ chatId: 'st', messages: msgs, tools: [] });

  assert.ok(r1.sessionId, 'a chat was created');
  assert.equal(fetchFn.calls.create, 1);
  const p1 = fetchFn.calls.bodies[0].prompt;
  assert.match(p1, /SYSTEM RULES/, 'the system prompt comes along');
  assert.match(p1, /first request/, 'the whole conversation so far');
  assert.match(p1, /TOOL SCHEMAS/, 'tools are declared once, up front');
  assert.match(p1, /one of several assistants working this project in rotation/, 'standing team briefing');
});

test('a returning profile gets ONLY what is new — same chat, no replayed history', async () => {
  const fetchFn = makeFetch();
  const conn = freshConn(fetchFn);
  const base = [{ role: 'system', content: 'SYSTEM RULES' }, { role: 'user', content: 'first request' }];
  const r1 = await conn.turn({ chatId: 'db', messages: base, tools: [] });

  const later = [
    ...base,
    { role: 'assistant', content: 'reply 1' },
    { role: 'tool', tool_call_id: 't-9', content: 'FILE BODY' },
    { role: 'user', content: 'second request' },
  ];
  const r2 = await conn.turn({ chatId: 'db', messages: later, tools: [] });

  assert.equal(r2.sessionId, r1.sessionId, 'the SAME chat is reused');
  assert.equal(fetchFn.calls.create, 1, 'no second chat');
  const p2 = fetchFn.calls.bodies[1].prompt;
  assert.ok(!p2.includes('SYSTEM RULES'), 'no system prompt on a delta');
  assert.ok(!p2.includes('first request'), 'no replayed old user turn');
  assert.match(p2, /second request/, 'only the new user turn');
  assert.match(p2, /FILE BODY/, 'and the tool result it needs');
  assert.ok(!p2.includes('one of several assistants'), 'the briefing is said once, not every turn');
});

test('assistant turns in the delta window are carried (another profile wrote them)', async () => {
  const fetchFn = makeFetch();
  const conn = freshConn(fetchFn);
  const base = [{ role: 'system', content: 'S' }, { role: 'user', content: 'go' }];
  await conn.turn({ chatId: 'as', messages: base, tools: [] });

  await conn.turn({ chatId: 'as', tools: [], messages: [
    ...base,
    { role: 'assistant', content: 'I will edit the config first', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'edit_file', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'c1', content: 'ok' },
  ] });

  const p2 = fetchFn.calls.bodies[1].prompt;
  assert.match(p2, /I will edit the config first/, 'the earlier assistant reasoning survives');
  assert.match(p2, /edit_file/, 'and the action it took is named');
  assert.match(p2, /another assistant on this project/, 'attributed so it is not mistaken for its own work');
});

test('the 60% rule opens a fresh chat and the new session id replaces the old one', async () => {
  const fetchFn = makeFetch(() => sseStream(sseFor('{"status":"complete","answer":"ok"}', { contextPercent: 85 })));
  const conn = freshConn(fetchFn);
  const msgs = [{ role: 'user', content: 'a' }];
  const r1 = await conn.turn({ chatId: 'wr', messages: msgs });

  const r2 = await conn.turn({ chatId: 'wr', messages: [...msgs, { role: 'user', content: 'b' }] });

  assert.equal(fetchFn.calls.create, 2, 'a second chat was opened');
  assert.notEqual(r2.sessionId, r1.sessionId, 'and the stored session id was overwritten');
  const p2 = fetchFn.calls.bodies[1].prompt;
  assert.match(p2, /moved to a fresh DeepSeek chat/, 'the new chat is briefed on the wrap');
  assert.ok(p2.includes('a') && p2.includes('b'), 'and carries the conversation it missed');
});

test('a correction rides on the chat that just answered (no history resent)', async () => {
  const fetchFn = makeFetch();
  const conn = freshConn(fetchFn);
  const msgs = [{ role: 'user', content: 'the original task' }];
  await conn.turn({ chatId: 'cor', messages: msgs });
  await conn.turn({ chatId: 'cor', messages: msgs, prompt: 'your reply was rejected, fix it' });
  const prompt = fetchFn.calls.bodies[1].prompt;
  assert.equal(prompt.trim(), 'your reply was rejected, fix it', 'bare correction — the chat already has the task');
});

test('a huge catch-up delta collapses old results to read_output markers, keeping the newest', async () => {
  const fetchFn = makeFetch();
  const conn = freshConn(fetchFn);
  const base = [{ role: 'system', content: 'S' }, { role: 'user', content: 'go' }];
  await conn.turn({ chatId: 'bud', messages: base, tools: [] });

  const big = 'x'.repeat(4000);
  const grown = [...base];
  for (let i = 0; i < 12; i++) {
    grown.push({ role: 'assistant', content: `step ${i}`, tool_calls: [{ id: `c${i}`, type: 'function', function: { name: 'read_file', arguments: '{}' } }] });
    grown.push({ role: 'tool', tool_call_id: `c${i}`, content: `RESULT-${i} ${big}` });
  }
  await conn.turn({ chatId: 'bud', messages: grown, tools: [] });

  const p2 = fetchFn.calls.bodies[1].prompt;
  // ~48k of raw results; the 4 newest are deliberately kept whole (4 x 4k), so ~16k is the
  // floor. The budget is 24k — comfortably under a full 41k replay.
  assert.ok(p2.length < 24000, `delta stays inside its 24k budget (was ${p2.length} chars)`);
  assert.match(p2, /Hidden to save room/, 'older results collapsed');
  assert.ok(p2.includes('RESULT-11'), 'the newest result is intact');
  assert.ok(p2.includes('RESULT-9'), 'and the last few before it');
  assert.ok(!p2.includes('RESULT-0 '), 'the oldest body is gone');
  assert.match(p2, /read_output with id "c0"/, 'but recoverable word for word by id');
});

test('the 60% rule still fires when the footer text has no "%" (progress fraction carries it)', async () => {
  const fetchFn = makeFetch(() => sseStream([
    'data: {"p": "response/usage_breakdown", "o": "SET", "v": {"footer": {"text": "Context nearly full", "progress": 0.72}}}',
    '',
    'data: {"p": "response/status", "o": "SET", "v": "FINISHED"}',
    '',
    'data: {"p": "response/fragments", "o": "APPEND", "v": [{"id": 1, "type": "RESPONSE", "content": "{\\"status\\":\\"complete\\",\\"answer\\":\\"ok\\"}"}]}',
    '',
  ].join('\n')));
  const conn = freshConn(fetchFn);
  const msgs = [{ role: 'user', content: 'a' }];
  const r1 = await conn.turn({ chatId: 'pg', messages: msgs });
  assert.equal(r1.contextPercent, 72, 'percent recovered from footer.progress');

  await conn.turn({ chatId: 'pg', messages: [...msgs, { role: 'user', content: 'b' }] });
  assert.equal(fetchFn.calls.create, 2, 'and the wrap still fired');
});

test('a chat that no longer exists server-side is dropped, and the next turn opens a fresh one', async () => {
  let killNext = false;
  const fetchFn = makeFetch(() => (killNext
    ? new Response('{"code":40003,"msg":"SESSION_NOT_FOUND"}', { status: 404 })
    : null));
  const conn = freshConn(fetchFn);
  const msgs = [{ role: 'user', content: 'the task' }];
  await conn.turn({ chatId: 'dead', messages: msgs });
  assert.equal(fetchFn.calls.create, 1);

  killNext = true;
  await assert.rejects(
    () => conn.turn({ chatId: 'dead', messages: [...msgs, { role: 'user', content: 'more' }] }),
    /no longer exists on the server/,
  );

  killNext = false;
  await conn.turn({ chatId: 'dead', messages: [...msgs, { role: 'user', content: 'more' }] });
  assert.equal(fetchFn.calls.create, 2, 'a fresh chat was opened instead of retrying the dead id');
  const last = fetchFn.calls.bodies[fetchFn.calls.bodies.length - 1];
  assert.match(last.prompt, /the task/, 'the conversation is resent in full');
  assert.equal(last.parent_message_id, null, 'and the new chat starts with no parent');
});

test('an empty stream on a REUSED pow header retries with a fresh one before claiming captcha', async () => {
  // First send succeeds (caching a header), the second silently drops. Replaying a POW answer
  // is reported to yield exactly that, and it must not be reported to the user as a captcha.
  let n = 0;
  const fetchFn = makeFetch(() => {
    n++;
    if (n === 1) return null;                                    // normal reply, header cached
    if (n === 2) return sseStream(['data: {"p": "response/status", "v": "FINISHED"}', '', 'data: [DONE]', ''].join('\n')); // empty
    return null;                                                 // fresh header works
  });
  const conn = freshConn(fetchFn);
  const msgs = [{ role: 'user', content: 'go' }];
  await conn.turn({ chatId: 'rp2', messages: msgs });
  const r = await conn.turn({ chatId: 'rp2', messages: [...msgs, { role: 'user', content: 'again' }] });

  assert.match(r.answer, /reply/, 'the retry got a real reply');
  assert.equal(fetchFn.calls.pow, 2, 'a second challenge was fetched instead of reusing the dead one');
  assert.equal(fetchFn.calls.completion, 3, 'one empty send, then the retry');
});

test('the POW search yields to the event loop instead of freezing the host', async () => {
  // Real difficulty (144000), answer pushed to ~90% so the search actually runs ~130k hashes.
  const salt = 'yieldtest', expireAt = 1790959021012, difficulty = 144000;
  const answer = Math.floor(difficulty * 0.9);
  const challenge = mod.dsHash(`${salt}_${expireAt}_${answer}`).toString('hex');

  let ticks = 0;
  const iv = setInterval(() => { ticks++; }, 1);
  const started = Date.now();
  const found = await mod.solvePowAsync({ salt, expireAt, challenge, difficulty });
  const elapsed = Date.now() - started;
  clearInterval(iv);

  assert.equal(found, answer, 'the right nonce was found');
  assert.ok(elapsed > 200, `the search really did take work (${elapsed}ms)`);
  assert.ok(ticks >= 2, `timers kept firing throughout (${ticks} ticks in ${elapsed}ms) — a synchronous loop would starve them`);
});

test('a stopped request aborts a POW search instead of running to the end', async () => {
  const { solvePowAsync } = mod;
  const salt = 'abc', expireAt = 1, difficulty = 200000;
  const challenge = mod.dsHash(`${salt}_${expireAt}_999999`).toString('hex'); // unsolvable in range
  const ac = new AbortController();
  const p = solvePowAsync({ salt, expireAt, challenge, difficulty }, ac.signal);
  setTimeout(() => ac.abort(), 5);
  await assert.rejects(p, /stopped/);
});

/* ---------------- shared thinking state ---------------- */

test('DeepThink is shared across accounts, not stuck to one connection', () => {
  const a = new DeepSeekConnection();
  const b = new DeepSeekConnection();
  a.setThinking('chat-1', false);
  assert.equal(b.thinkingFor('chat-1'), false, 'the other account agrees');
  b.setThinking('chat-1', true);
  assert.equal(a.thinkingFor('chat-1'), true, 'and the change comes back');
  setDeepSeekThinking('chat-2', false);
  assert.equal(deepSeekThinking('chat-2'), false);
  assert.equal(deepSeekThinking('unset-chat'), true, 'defaults to on');
});

/* ---------------- cool-down queue ---------------- */

test('when every profile has been used, the turn WAITS instead of failing', async () => {
  const ids = seedAccounts(2);
  deepseekRotator.restMs = 120; // short rest so the test is quick
  deepseekRotator.report(ids[0], 'ok');
  deepseekRotator.report(ids[1], 'ok');
  assert.equal(deepseekRotator.pick(), null, 'every profile is resting right now');

  const started = Date.now();
  await deepseekRotator.waitForSlot();
  const waited = Date.now() - started;

  assert.ok(waited >= 90, `the turn queued for the cool-down (waited ${waited}ms)`);
  assert.ok(deepseekRotator.pick(), 'and a profile is handed over once it frees up');
});

test('the queue reports how long it must wait', () => {
  const ids = seedAccounts(1);
  deepseekRotator.report(ids[0], 'ok');
  const wait = deepseekRotator.nextReadyIn();
  assert.ok(wait > 50_000 && wait <= 60_000, `next profile frees up in ~1 min, got ${wait}ms`);
});

test('Stop cancels a queued turn immediately', async () => {
  const ids = seedAccounts(1);
  deepseekRotator.report(ids[0], 'ok'); // the only profile is resting for a minute
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 30);
  await assert.rejects(deepseekRotator.waitForSlot(ac.signal), (e) => e && e.name === 'AbortError');
});

test('with no profile linked, the queue says so plainly', async () => {
  seedAccounts(0);
  await assert.rejects(deepseekRotator.waitForSlot(), /No DeepSeek account is linked/);
});

test('the wait queue wakes up and serves the turn once a profile is free', async () => {
  const ids = seedAccounts(2);
  deepseekRotator.restMs = 80;
  deepseekRotator.report(ids[0], 'ok');
  deepseekRotator.report(ids[1], 'ok');
  const order = [];
  await Promise.all([
    deepseekRotator.waitForSlot().then(() => order.push('first')),
    deepseekRotator.waitForSlot().then(() => order.push('second')),
  ]);
  assert.deepEqual(order, ['first', 'second']);
});

/* ---------------- parked profiles: captcha + dead token ---------------- */

test('a captcha PARKS the profile: it leaves the ring until the user says Solved', () => {
  const ids = seedAccounts(3);
  deepseekRotator.report(ids[1], 'captcha');
  assert.equal(deepseekRotator.blockKind(ids[1]), 'captcha', 'parked as captcha');
  const seen = [];
  for (let i = 0; i < 5; i++) seen.push(deepseekRotator.pick().label);
  assert.ok(!seen.includes('Profile 2'), 'a parked profile is never handed work');
  assert.equal(deepseekRotator.snapshot().find((x) => x.accountId === ids[1]).blocked, 'captcha');
});

test('Solved returns the profile to the queue immediately (no leftover cool-down)', () => {
  const ids = seedAccounts(2);
  deepseekRotator.report(ids[0], 'captcha');
  deepseekRotator.report(ids[1], 'ok');           // Profile 2 is now resting
  assert.equal(deepseekRotator.pick(), null, 'nothing available');
  deepseekRotator.unblock(ids[0]);                 // user taps Solved
  assert.equal(deepseekRotator.blockKind(ids[0]), null);
  assert.equal(deepseekRotator.pick().label, 'Profile 1', 'back in the ring right away');
});

test('an invalidated token parks the profile as "token", not captcha', () => {
  const ids = seedAccounts(1);
  deepseekRotator.report(ids[0], 'auth');
  assert.equal(deepseekRotator.blockKind(ids[0]), 'token');
});

test('when EVERY profile is parked, the queue says what the user must do', async () => {
  const ids = seedAccounts(2);
  deepseekRotator.report(ids[0], 'captcha');
  deepseekRotator.report(ids[1], 'captcha');
  await assert.rejects(deepseekRotator.waitForSlot(), /solve the captcha|Solved/i);

  deepseekRotator.unblock(ids[0]);
  deepseekRotator.unblock(ids[1]);
  deepseekRotator.report(ids[0], 'auth');
  deepseekRotator.report(ids[1], 'auth');
  await assert.rejects(deepseekRotator.waitForSlot(), /token/i);
});

test('a queued turn is visible while it waits, and cleared when it starts', async () => {
  const ids = seedAccounts(1);
  deepseekRotator.restMs = 120;
  deepseekRotator.report(ids[0], 'ok');
  assert.equal(deepseekRotator.queue, null, 'nothing queued yet');
  const waiting = deepseekRotator.waitForSlot();
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(deepseekRotator.queue, 'the panel can show a queued turn');
  assert.ok(deepseekRotator.queue.until > Date.now(), 'with a countdown target');
  await waiting;
  assert.equal(deepseekRotator.queue, null, 'cleared once a profile freed up');
});

test('the panel is notified on every state change', () => {
  const ids = seedAccounts(2);
  let hits = 0;
  const off = deepseekRotator.subscribe(() => { hits++; });
  deepseekRotator.report(ids[0], 'ok');
  assert.ok(hits >= 1, 'resting repaints the panel');
  deepseekRotator.block(ids[1], 'captcha');
  assert.ok(hits >= 2, 'parking repaints it');
  deepseekRotator.unblock(ids[1]);
  assert.ok(hits >= 3, 'Solved repaints it');
  off();
  const before = hits;
  deepseekRotator.report(ids[0], 'ok');
  assert.equal(hits, before, 'unsubscribe stops the repaints');
});

/* ---------------- token check (used by the Add button) ---------------- */

test('checkLogin accepts a working token and rejects a dead one', async () => {
  const okConn = freshConn(async (url) => {
    if (String(url).includes('create_pow_challenge')) {
      return new Response(JSON.stringify({ code: 0, data: { biz_data: { challenge: {} } } }), { status: 200 });
    }
    return new Response('nope', { status: 404 });
  });
  assert.deepEqual(await okConn.checkLogin(), { ok: true });

  const deadConn = freshConn(async () => new Response('unauthorized', { status: 401 }));
  const verdict = await deadConn.checkLogin();
  assert.equal(verdict.ok, false);
  assert.match(verdict.error, /expired|invalid|Set DeepSeek login/i);
});

test('checkLogin with no token says so instead of pretending', async () => {
  const c = new mod.DeepSeekConnection();
  assert.deepEqual(await c.checkLogin(), { ok: false, error: 'No token to check.' });
});

test('checking a token touches NO chat: no session, no message, no quota', async () => {
  const calls = { pow: 0, create: 0, completion: 0 };
  const fetchFn = async (url) => {
    const u = String(url);
    if (u.includes('create_pow_challenge')) { calls.pow++; return new Response(JSON.stringify({ code: 0, data: { biz_data: { challenge: {} } } }), { status: 200 }); }
    if (u.includes('chat_session/create')) { calls.create++; return new Response('{}', { status: 200 }); }
    if (u.includes('chat/completion')) { calls.completion++; return new Response('{}', { status: 200 }); }
    return new Response('nope', { status: 404 });
  };
  const conn = new mod.DeepSeekConnection();
  conn.setLogin({ token: 'probe-token', deviceId: 'd', hifLeim: 'h', shumeiDeviceId: 's' });
  conn.setFetch(fetchFn);
  const verdict = await conn.checkLogin();
  assert.equal(verdict.ok, true);
  assert.equal(calls.pow, 1, 'one cheap challenge request');
  assert.equal(calls.create, 0, 'NO chat session is created');
  assert.equal(calls.completion, 0, 'NO message is ever sent');
});

test('a picture DeepSeek refuses is not treated as a dead login', () => {
  // These messages arrive from the upload path (retried once, then surfaced).
  assert.equal(mod.DeepSeekRotator.classify(new Error('DeepSeek would not take the image "x.png" ... HTTP 403: {"code":40301,"msg":"INVALID_POW"}')), 'error');
  assert.equal(mod.DeepSeekRotator.classify({ code: 'IMAGE_UPLOAD', message: 'invalid file type' }), 'error');
  // A real token problem still parks the profile.
  assert.equal(mod.DeepSeekRotator.classify(new Error('login expired, log in again')), 'auth');
  assert.equal(mod.DeepSeekRotator.classify(new Error('invalid token')), 'auth');
  assert.equal(mod.DeepSeekRotator.classify({ code: 401, message: 'x' }), 'auth');
});

test('a send with nothing new in the history is a full prompt, never an empty delta', () => {
  // DeepSeek appends only the turns after sentUpTo. When the history is the same length as the last
  // send (a request re-sent after a failure, or replaced in place), that slice is empty.
  assert.equal(mod.needsFullPrompt(5, 5), true, 'same length: send the request whole');
  assert.equal(mod.needsFullPrompt(6, 5), false, 'grew: a delta carries the new turn');
  assert.equal(mod.needsFullPrompt(4, 5), false, 'shrank: the wrap path handles a cut history');
  assert.equal(mod.needsFullPrompt(0, 0), false, 'first contact uses the full contract already');
});

/* ---------------- a parked profile stays parked across a reload ---------------- */

test('a parked profile survives a reload: the pool remembers why it is out of the ring', () => {
  const ids = seedAccounts(2);
  deepseekRotator.block(ids[0], 'token');
  // What the next activation reads back out of the pool.
  const saved = deepseekAccounts.list().filter((a) => a.blocked === 'captcha' || a.blocked === 'token').map((a) => [a.id, a.blocked]);
  assert.deepEqual(saved, [[ids[0], 'token']], 'the invalidated login is recorded, not forgotten');
  // A fresh rotator starts empty, then restores from that record instead of showing "ready".
  const fresh = new DeepSeekRotator();
  fresh.restoreBlocks(saved);
  assert.equal(fresh.blockKind(ids[0]), 'token');
  assert.equal(fresh.snapshot().find((a) => a.accountId === ids[0]).blocked, 'token');
  assert.equal(fresh.snapshot().find((a) => a.accountId === ids[1]).blocked, null, 'the healthy one is untouched');
  // Adding a working token clears it everywhere.
  deepseekRotator.unblock(ids[0]);
  assert.equal(deepseekAccounts.get(ids[0]).blocked, null);
  assert.equal(deepseekRotator.blockKind(ids[0]), null);
});

/* ---------------- only a real challenge parks a profile as a captcha ---------------- */

test('an empty stream is not a captcha: it rests the profile instead of parking it', () => {
  const { DeepSeekError } = mod;
  assert.equal(typeof DeepSeekError, 'function');
  // What DeepSeek actually announces.
  assert.equal(DeepSeekRotator.classify(new DeepSeekError('DeepSeek asked for a captcha. Open chat.deepseek.com in Chrome, solve it, then try again.', 40303)), 'captcha');
  assert.equal(DeepSeekRotator.classify(new Error('{"code":40303,"msg":"CHALLENGE_REQUIRED"}')), 'captcha');
  // What it does NOT announce — the send just came back empty.
  assert.equal(DeepSeekRotator.classify(new DeepSeekError('DeepSeek dropped this send with no reply. Nothing was lost — Kairo kept the conversation and will resend.', 'EMPTY_STREAM')), 'rate');
  // A message that merely MENTIONS a captcha no longer counts as one.
  assert.equal(DeepSeekRotator.classify(new Error('DeepSeek dropped this send (usually a captcha challenge) and the Chrome rescue got no reply (timeout)')), 'error');
});

test('only EMPTY_STREAM rests an account, and resting never parks it', () => {
  const ids = seedAccounts(1);
  deepseekRotator.report(ids[0], 'rate', 'empty stream');
  assert.equal(deepseekRotator.blockKind(ids[0]), null, 'not parked');
  assert.equal(deepseekAccounts.get(ids[0]).blocked ?? null, null, 'not written to the pool either');
  assert.equal(deepseekRotator.snapshot()[0].blocked, null, 'the panel does not say Captcha');
});
