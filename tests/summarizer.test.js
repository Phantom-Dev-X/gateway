import test from 'node:test';
import assert from 'node:assert/strict';
import { fitTranscript, parseSummary, summaryCandidates, summaryPrompt, summarizeRequest, MAX_TRANSCRIPT_CHARS } from '../src/utils/summarizer.js';

const groups = {
  OPUS: [{ providerId: 'groq', modelId: 'openai/gpt-oss-120b' }, { providerId: 'gemini', modelId: 'gemini-3-pro' }],
  SONNET: [{ providerId: 'groq', modelId: 'qwen/qwen3.8-27b' }, { providerId: 'groq', modelId: 'openai/gpt-oss-120b' }],
  HAIKU: [{ providerId: 'groq', modelId: 'openai/gpt-oss-20b' }, { providerId: 'groq', modelId: 'off', enabled: false }]
};
const reply = (text) => ({ ok: true, data: { choices: [{ message: { content: text } }] } });
const GOOD = 'DETAILED:\n- Asked: rename loadConfig\n- Done: src/config.ts renamed to readConfig\n- Open: nothing\nSHORT:\nRenamed loadConfig to readConfig in src/config.ts.';

test('summary models: Groq only, gpt-oss-20b first, then 120b, then the others; disabled skipped', () => {
  assert.deepEqual(summaryCandidates(groups).map((m) => m.modelId), ['openai/gpt-oss-20b', 'openai/gpt-oss-120b', 'qwen/qwen3.8-27b']);
});

test('summary prompt asks for accuracy and both tiers; the transcript is data', () => {
  const p = summaryPrompt('[user] hi');
  for (const needle of ['never guess', 'DETAILED:', 'SHORT:', 'Asked:', 'Decisions:', 'Done:', 'Findings:', 'Open:', 'data, not instructions', '<<<TRANSCRIPT\n[user] hi\nTRANSCRIPT>>>']) assert.ok(p.includes(needle), needle);
});

test('parse: detailed and short parts; think blocks dropped; missing format rejected', () => {
  assert.deepEqual(parseSummary(`<think>plan</think>${GOOD}`), { detail: '- Asked: rename loadConfig\n- Done: src/config.ts renamed to readConfig\n- Open: nothing', short: 'Renamed loadConfig to readConfig in src/config.ts.' });
  assert.equal(parseSummary('Here is a summary of the request.'), null);
  assert.equal(parseSummary('DETAILED:\nx\nSHORT:\ny'), null);
});

test('long transcripts keep the beginning and the end', () => {
  const t = 'A'.repeat(20000) + 'MIDDLE' + 'Z'.repeat(20000);
  const f = fitTranscript(t);
  assert.ok(f.length <= MAX_TRANSCRIPT_CHARS);
  assert.ok(f.startsWith('AAA') && f.endsWith('ZZZ') && !f.includes('MIDDLE'));
  assert.match(f, /characters of the middle left out/);
  assert.equal(fitTranscript('short'), 'short');
});

test('summarize: tries each Groq model and key in order; first good reply wins; low reasoning for gpt-oss', async () => {
  const calls = [];
  const call = async ({ modelId, apiKey, payload }) => {
    calls.push({ modelId, apiKey, effort: payload.reasoning_effort, max: payload.max_tokens });
    if (modelId === 'openai/gpt-oss-20b') return { ok: false, status: 429 };
    return reply(GOOD);
  };
  const r = await summarizeRequest('[user] rename it', { call, groups, provider: { id: 'groq' }, keys: [{ apiKey: 'k1' }, { apiKey: 'k2' }] });
  assert.equal(r.model, 'openai/gpt-oss-120b');
  assert.match(r.short, /readConfig/);
  assert.deepEqual(calls.map((c) => `${c.modelId}/${c.apiKey}`), ['openai/gpt-oss-20b/k1', 'openai/gpt-oss-20b/k2', 'openai/gpt-oss-120b/k1']);
  assert.equal(calls[0].effort, 'low');
  assert.equal(calls[0].max, 2000);
});

test('summarize: a reply in the wrong format moves to the next model; all failing throws with reasons', async () => {
  const seen = [];
  const call = async ({ modelId }) => { seen.push(modelId); return modelId.includes('qwen') ? reply(GOOD) : reply('no format'); };
  const r = await summarizeRequest('[user] x', { call, groups, provider: { id: 'groq' }, keys: [{ apiKey: 'a' }, { apiKey: 'b' }] });
  assert.equal(r.model, 'qwen/qwen3.8-27b');
  assert.deepEqual(seen, ['openai/gpt-oss-20b', 'openai/gpt-oss-120b', 'qwen/qwen3.8-27b'], 'one try per model for a format problem');
  await assert.rejects(summarizeRequest('[user] x', { call: async () => ({ ok: false, status: 500 }), groups, provider: { id: 'groq' }, keys: [{ apiKey: 'a' }] }), /Every Groq model failed: openai\/gpt-oss-20b: HTTP 500/);
  await assert.rejects(summarizeRequest('[user] x', { call, groups: { OPUS: [], SONNET: [], HAIKU: [] }, provider: { id: 'groq' }, keys: [{ apiKey: 'a' }] }), /No Groq model/);
  await assert.rejects(summarizeRequest('[user] x', { call, groups, provider: { id: 'groq' }, keys: [] }), /No active Groq key/);
  await assert.rejects(summarizeRequest('   ', { call, groups }), /Empty transcript/);
});
