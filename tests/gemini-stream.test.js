import test from 'node:test';
import assert from 'node:assert/strict';
import { callGemini } from '../src/router/adapters/gemini.js';

const enc = new TextEncoder();
const raw = (text) => new Response(new ReadableStream({ start(c) { c.enqueue(enc.encode(text)); c.close(); } }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
const ev = (obj, end = '\r\n\r\n') => `data: ${JSON.stringify(obj)}${end}`;
const part = (text, finishReason) => ({ candidates: [{ content: { role: 'model', parts: [{ text }] }, ...(finishReason ? { finishReason } : {}) }], usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 2, totalTokenCount: 12 } });

async function streamOf(body) {
  const original = globalThis.fetch;
  globalThis.fetch = async () => raw(body);
  try {
    const r = await callGemini({ provider: { id: 'gemini' }, apiKey: 'AQ.test', modelId: 'gemini-3-flash-preview', payload: { messages: [{ role: 'user', content: 'hi' }] }, stream: true });
    assert.equal(r.ok, true);
    return await new Response(r.response.body).text();
  } finally { globalThis.fetch = original; }
}

test('Gemini: the last event without a trailing newline still delivers finishReason and [DONE]', async () => {
  const out = await streamOf(ev(part('Hel')) + ev(part('lo', 'STOP'), ''));
  assert.match(out, /"content":"lo"/);
  assert.match(out, /"finish_reason":"stop"/);
  assert.match(out, /data: \[DONE\]/);
});

test('Gemini: a stream that stops without finishReason ends without [DONE] (so it reads as cut off)', async () => {
  const out = await streamOf(ev(part('Half a rep')));
  assert.match(out, /Half a rep/);
  assert.doesNotMatch(out, /"finish_reason":"/);
  assert.doesNotMatch(out, /\[DONE\]/);
});

test('Gemini: a blocked prompt becomes an error event', async () => {
  const out = await streamOf(ev({ promptFeedback: { blockReason: 'SAFETY' } }));
  assert.match(out, /"error":\{"message":"Gemini blocked the prompt \(SAFETY\)"/);
});
