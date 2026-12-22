// Offline: 5 Chrome profiles, one Kairo chat, a long agent loop. Drives the REAL pool +
// rotator + provider with only the network mocked. This is the only test that exercises the
// pieces together — every other rotation test uses a standalone connection.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const Module = require('node:module');
const esbuild = require('esbuild');

const code = esbuild.buildSync({
  stdin: { contents: `
    export { deepseekRotator } from "./src/gateway/deepseek-rotation";
    export { deepseekAccounts } from "./src/gateway/deepseek-accounts";
    export { dsHash } from "./src/gateway/deepseek";
    export { DeepSeekProvider } from "./src/gateway/providers/deepseek-provider";
  `, resolveDir: process.cwd(), loader: 'ts' },
  bundle: true, write: false, platform: 'node', format: 'cjs', external: ['vscode'],
}).outputFiles[0].text;
const m = new Module(path.resolve('tests/pool-bundle.cjs'), module);
m.filename = path.resolve('tests/pool-bundle.cjs');
m.paths = module.paths;
m._compile(code, m.filename);
const { deepseekRotator, deepseekAccounts, dsHash, DeepSeekProvider } = m.exports;

/* ---------------- POW fixture ---------------- */
const MINT = { salt: 'pooltest', expireAt: 1999999999, difficulty: 8 };
for (let n = 0; n < 100000; n++) {
  if (n === 7) { MINT.challenge = dsHash(`${MINT.salt}_${MINT.expireAt}_${n}`).toString('hex'); break; }
}

let contextPercent = 3;
function sse(answerText) {
  return [
    'event: ready\ndata: {"request_message_id":1,"response_message_id":2,"model_type":"default"}', '',
    'data: {"p": "response/fragments", "v": [{"id": 2, "type": "RESPONSE", "content": ""}]}', '',
    `data: {"p": "response/fragments/0/content", "o": "APPEND", "v": ${JSON.stringify(answerText)}}`, '',
    `data: {"p": "response/usage_breakdown", "o": "SET", "v": {"footer": {"text": "Context usage: ${contextPercent}%"}}}`, '',
    'data: {"p": "response/status", "v": "FINISHED"}', '',
    'data: [DONE]', '',
  ].join('\n');
}

function stats() { return { create: 0, completion: 0, prompts: [], parents: [] }; }

function makeFetch(st, label) {
  const fn = async (url, init) => {
    const u = String(url);
    const body = init && init.body ? JSON.parse(init.body) : {};
    if (u.includes('create_pow_challenge')) {
      return new Response(JSON.stringify({ code: 0, data: { biz_data: { challenge: {
        algorithm: 'DeepSeekHashV1', challenge: MINT.challenge, salt: MINT.salt,
        expire_at: MINT.expireAt, difficulty: MINT.difficulty, signature: 'sig',
      } } } }), { status: 200 });
    }
    if (u.includes('chat_session/create')) {
      st.create++;
      return new Response(JSON.stringify({ code: 0, data: { biz_data: { chat_session: { id: `sess-${label}-${st.create}` } } } }), { status: 200 });
    }
    if (u.includes('chat/completion')) {
      st.completion++;
      st.prompts.push(String(body.prompt || ''));
      st.parents.push(body.parent_message_id ?? null);
      contextPercent = Math.min(95, contextPercent + 2);
      return new Response(sse('{"status":"complete","answer":"done"}'), { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }
    return new Response('{}', { status: 200 });
  };
  return fn;
}

/* ---------------- 5 profiles, 14 turns, one Kairo chat ---------------- */

test('five profiles: round-robin, one chat each, deltas bounded, chain resumed', async () => {
  const store = {
    data: new Map(),
    get(k, d) { return this.data.has(k) ? this.data.get(k) : d; },
    update(k, v) { this.data.set(k, v); return Promise.resolve(); },
  };
  deepseekAccounts.initialize(store);
  deepseekRotator.reset();
  deepseekRotator.restMs = 0;        // simulate cool-downs having elapsed
  deepseekRotator.minIntervalMs = 0;

  const NAMES = ['A', 'B', 'C', 'D', 'E'];
  const st = {};
  for (const n of NAMES) {
    // Distinct 6-char deviceId prefixes: the pool fingerprints the first 6 chars, so
    // identical prefixes collapse five profiles into one.
    const id = deepseekAccounts.upsert({ token: `tok-${n}`, deviceId: `prof-${n}-0000`, hifLeim: 'h', shumeiDeviceId: `s-${n}` }, { label: `Profile ${n}` });
    st[n] = stats();
    deepseekAccounts.conn(id).setFetch(makeFetch(st[n], n));
  }
  assert.equal(deepseekAccounts.list().length, 5, 'five distinct profiles in the pool');
  assert.equal(deepseekRotator.snapshot().length, 5, 'all five are in the ring');

  const provider = new DeepSeekProvider();
  const tools = [
    { type: 'function', function: { name: 'read_file', description: 'x'.repeat(28000), parameters: { type: 'object' } } },
    { type: 'function', function: { name: 'write_file', description: 'y'.repeat(5000), parameters: { type: 'object' } } },
  ];
  let messages = [{ role: 'system', content: 'KAIRO RULES ' + 'z'.repeat(3000) }, { role: 'user', content: 'build me a website' }];
  const order = [];

  for (let t = 1; t <= 20; t++) {
    const before = new Map(NAMES.map((n) => [n, st[n].completion]));
    const r = await provider.chat(
      { model: 'DEEPSEEK', messages, tools, stream: true, gateway_meta_chat_id: 'kairo-chat-1' },
      { onDelta: () => {} },
    );
    order.push(NAMES.find((n) => st[n].completion > before.get(n)));
    messages = [...messages,
      { role: 'assistant', content: `step ${t}: ${r.content}`, tool_calls: [{ id: `c${t}`, type: 'function', function: { name: 'write_file', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: `c${t}`, content: `wrote file ${t} ` + 'q'.repeat(2000) }];
  }

  // Strict rotation, no profile starved or hammered.
  assert.equal(order.join(','), 'A,B,C,D,E,A,B,C,D,E,A,B,C,D,E,A,B,C,D,E');

  // Exactly one DeepSeek chat per profile, and never a second.
  for (const n of NAMES) {
    assert.equal(st[n].create, 1, `profile ${n} opened exactly one chat`);
    assert.ok(st[n].completion > 0, `profile ${n} served work`);
  }

  // First contact is the full contract; every catch-up is a delta that stays far below it.
  for (const n of NAMES) {
    const [firstPrompt, ...deltas] = st[n].prompts;
    assert.match(firstPrompt, /KAIRO RULES/, `profile ${n} got the system prompt on first contact`);
    for (const d of deltas) {
      assert.ok(!d.includes('KAIRO RULES'), `profile ${n} is not re-sent the system prompt`);
      assert.ok(d.length < 24000, `profile ${n} delta within budget (${d.length})`);
    }
  }

  // The server-side chain is resumed, not restarted, on every returning turn.
  for (const n of NAMES) {
    assert.equal(st[n].parents[0], null, `profile ${n} opened its chat with no parent`);
    for (const p of st[n].parents.slice(1)) assert.ok(p != null, `profile ${n} resumed the chain`);
  }

  // Economics. The fixture mirrors production: ~35 KB of tool schemas, so a full contract is
  // ~40 KB and a 5-profile catch-up delta is ~11 KB. Deltas only pay off BECAUSE the contract
  // is big — with a small schema, replaying everything is genuinely cheaper.
  const sent = NAMES.reduce((a, n) => a + st[n].prompts.reduce((b, p) => b + p.length, 0), 0);
  const fullSize = st.A.prompts[0].length;
  const naive = 20 * fullSize;
  assert.ok(fullSize > 35000, `the fixture contract is realistic (${fullSize})`);

  // Steady state is what matters: a returning turn is a fraction of a cold start.
  for (const n of NAMES) {
    const last = st[n].prompts[st[n].prompts.length - 1];
    assert.ok(last.length < fullSize * 0.35, `profile ${n} steady-state delta is ${(last.length / fullSize * 100).toFixed(0)}% of a cold start`);
  }
  assert.ok(sent < naive * 0.55, `overall traffic beats full replay (${sent} vs ${naive}, ${(sent / naive * 100).toFixed(0)}%)`);
  console.log(`#    cold start ${fullSize} chars · total sent ${(sent / 1024).toFixed(0)} KB vs ${(naive / 1024).toFixed(0)} KB replaying everything`);
});

/* ---------------- parked profiles do not end the turn ---------------- */

test('three invalid logins park themselves; the turn is served by the next healthy profile', async () => {
  const store = {
    data: new Map(),
    get(k, d) { return this.data.has(k) ? this.data.get(k) : d; },
    update(k, v) { this.data.set(k, v); return Promise.resolve(); },
  };
  deepseekAccounts.reset(); // a fresh pool: the profiles from the test above are not part of this one
  deepseekAccounts.initialize(store);
  deepseekRotator.reset();
  deepseekRotator.restMs = 0;
  deepseekRotator.minIntervalMs = 0;

  const NAMES = ['W', 'X', 'Y', 'Z', 'V'];
  const dead = new Set(['W', 'X', 'Y']); // three profiles whose login is invalid
  const ids = {};
  for (const n of NAMES) {
    ids[n] = deepseekAccounts.upsert({ token: `park-${n}`, deviceId: `park-${n}-0000`, hifLeim: 'h', shumeiDeviceId: `sp-${n}` }, { label: `Parked ${n}` });
    const st = stats();
    const base = makeFetch(st, n);
    deepseekAccounts.conn(ids[n]).setFetch(async (url, init) => {
      // A dead login fails on the send itself, the way DeepSeek answers an invalidated token.
      if (dead.has(n) && String(url).includes('chat/completion')) {
        return new Response(JSON.stringify({ code: 40003, msg: 'Authorization Failed' }), { status: 401, headers: { 'content-type': 'application/json' } });
      }
      return base(url, init);
    });
  }

  const provider = new DeepSeekProvider();
  const r = await provider.chat(
    { model: 'DEEPSEEK', gateway_meta_chat_id: 'parked-turn', messages: [{ role: 'user', content: 'build it' }], tools: [], stream: true },
    { onDelta: () => {}, onReasoning: () => {}, onRoute: () => {} }, undefined,
  );
  assert.ok(r.content.length > 0, 'the healthy profile answered');
  const snap = deepseekRotator.snapshot();
  assert.equal(snap.filter((a) => a.blocked === 'token').length, 3, 'the three bad logins are parked, not the turn');
  assert.equal(snap.filter((a) => !a.blocked).length, 2, 'the healthy ones are still counted');
  for (const n of ['W', 'X', 'Y']) assert.equal(deepseekAccounts.get(ids[n]).blocked, 'token', 'parked state is written to the pool');
});
