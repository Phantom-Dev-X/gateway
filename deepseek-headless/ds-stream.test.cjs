// Decoder tests against the REAL captured DeepSeek stream (tests/fixtures/completion-sse.txt).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const code = fs.readFileSync(path.join(__dirname, 'ds-stream.js'), 'utf8');
const ctx = { globalThis: {} };
vm.runInNewContext(code, { globalThis: ctx.globalThis });
const { createDecoder } = ctx.globalThis.__kairoDSStream;

const SSE = fs.readFileSync(path.join(__dirname, 'tests/fixtures/completion-sse.txt'), 'utf8');

function runStream(chunks) {
  const dec = createDecoder();
  const events = [];
  for (const c of chunks) events.push(...dec.feed(c));
  events.push(...dec.flush());
  return events;
}

test('ready carries the message-id chain', () => {
  const ev = runStream([SSE]);
  const ready = ev.find(e => e.type === 'ready');
  assert.deepEqual({ requestMessageId: ready.requestMessageId, responseMessageId: ready.responseMessageId }, { requestMessageId: 1, responseMessageId: 2 });
});

test('thinking and answer stream as separate fragments and reassemble exactly', () => {
  const ev = runStream([SSE]);
  const think = ev.filter(e => e.type === 'fragment' && e.kind === 'THINK');
  const resp = ev.filter(e => e.type === 'fragment' && e.kind === 'RESPONSE');
  assert.ok(think.length > 10, 'thinking arrives incrementally');
  assert.ok(resp.length > 10, 'answer arrives incrementally');
  assert.equal(think.at(-1).content, 'We need answer. Need interpret. User says "hey i sent the msg from input bar" likely in context? No prior. Need respond appropriately. Maybe they are testing? We need acknowledge. Since no context, say got it—your message came through. Ask what they need. Keep concise.');
  assert.equal(resp.at(-1).content, 'Got it — your message came through. What would you like help with?');
});

test('usage, context percentage and status are decoded from the stream', () => {
  const ev = runStream([SSE]);
  assert.equal(ev.filter(e => e.type === 'usage').at(-1).accumulated, 83);
  const ub = ev.find(e => e.type === 'usageBreakdown');
  assert.equal(ub.contextPercent, 0);
  assert.match(ub.text, /Context usage as of this turn/);
  assert.equal(ev.filter(e => e.type === 'status').at(-1).value, 'FINISHED');
});

test('title and close events are seen', () => {
  const ev = runStream([SSE]);
  assert.equal(ev.find(e => e.type === 'title').content, 'Input bar message received');
  assert.ok(ev.some(e => e.type === 'close'));
});

test('works byte-by-byte too (true streaming)', () => {
  const dec = createDecoder();
  const events = [];
  for (const ch of SSE) events.push(...dec.feed(ch));
  events.push(...dec.flush());
  const resp = events.filter(e => e.type === 'fragment' && e.kind === 'RESPONSE');
  assert.equal(resp.at(-1).content, 'Got it — your message came through. What would you like help with?');
});
