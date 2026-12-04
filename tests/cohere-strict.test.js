import test from 'node:test';
import assert from 'node:assert/strict';
import { callOpenAICompat, applyCohereStrictTools } from '../src/router/adapters/openaiCompat.js';

const cohere = { id: 'cohere', name: 'Cohere', baseUrl: 'https://api.cohere.ai/compatibility/v1/chat/completions', adapter: 'openai' };
const tools = [
  { type: 'function', function: { name: 'search_files', parameters: { type: 'object', properties: { query: { type: 'string' }, dir: { type: 'string' } }, required: ['query'] } } },
  { type: 'function', function: { name: 'list_files', parameters: { type: 'object', properties: { dir: { type: 'string' } } } } }
];
const ok = () => new Response(JSON.stringify({ choices: [{ message: { content: 'hi' }, finish_reason: 'stop' }] }), { status: 200 });

test('Cohere gets strict tool calls on tools with a required parameter; others stay as they are', async () => {
  const real = globalThis.fetch; const sent = [];
  globalThis.fetch = async (_url, init) => { sent.push(JSON.parse(init.body)); return ok(); };
  try {
    const r = await callOpenAICompat({ provider: cohere, apiKey: 'k', modelId: 'command-a-plus-05-2026', payload: { messages: [{ role: 'user', content: 'x' }], tools, tool_choice: 'auto' } });
    assert.equal(r.ok, true);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].tools[0].function.strict, true);
    assert.equal('strict' in sent[0].tools[1].function, false);
    assert.equal(sent[0].tool_choice, undefined, 'Cohere still gets no tool_choice:auto');
    assert.equal('strict' in tools[0].function, false, 'the caller\'s tool list is not mutated');
  } finally { globalThis.fetch = real; }
});

test('if Cohere refuses strict tools, the request is resent without them and the model is remembered', async () => {
  const real = globalThis.fetch; const sent = [];
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(init.body); sent.push(body);
    return body.tools.some((t) => t.function.strict) ? new Response('{"message":"strict_tools is not supported for this model"}', { status: 400 }) : ok();
  };
  try {
    const payload = { messages: [{ role: 'user', content: 'x' }], tools };
    const r = await callOpenAICompat({ provider: cohere, apiKey: 'k', modelId: 'command-r-old', payload });
    assert.equal(r.ok, true);
    assert.equal(sent.length, 2);
    assert.equal(sent[1].tools.some((t) => 'strict' in t.function), false);
    await callOpenAICompat({ provider: cohere, apiKey: 'k', modelId: 'command-r-old', payload });
    assert.equal(sent.length, 3, 'remembered: no strict attempt the second time');
  } finally { globalThis.fetch = real; }
});

test('strict is only for Cohere, needs a required parameter, and respects the 200-field limit', () => {
  assert.equal(applyCohereStrictTools({ tools: structuredClone(tools) }, 'kilo', 'm'), false);
  assert.equal(applyCohereStrictTools({ tools: [tools[1]] }, 'cohere', 'm'), false);
  const big = { type: 'function', function: { name: 'big', parameters: { type: 'object', properties: Object.fromEntries(Array.from({ length: 201 }, (_, i) => [`f${i}`, { type: 'string' }])), required: ['f0'] } } };
  assert.equal(applyCohereStrictTools({ tools: [big] }, 'cohere', 'm'), false);
  assert.equal(applyCohereStrictTools({ messages: [] }, 'cohere', 'm'), false);
});

test('text-only content arrays are flattened to strings (Cloudflare rejects arrays); image arrays are kept', async () => {
  const { flattenTextContent } = await import('../src/router/adapters/openaiCompat.js');
  const img = [{ type: 'text', text: 'what is this?' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AA' } }];
  const original = [
    { role: 'system', content: [{ type: 'text', text: 'You are Roo.' }] },
    { role: 'user', content: [{ type: 'text', text: 'Fix the bug.' }, { type: 'text', text: '<environment_details>x</environment_details>' }] },
    { role: 'assistant', content: 'ok' },
    { role: 'tool', tool_call_id: 't1', content: [{ type: 'text', text: 'file contents' }] },
    { role: 'user', content: img },
    { role: 'assistant', content: [{ type: 'reasoning', reasoning: 'hmm' }, { type: 'text', text: 'done', cache_control: { type: 'ephemeral' } }] },
  ];
  const body = { messages: original };
  assert.equal(flattenTextContent(body), 4);
  assert.equal(body.messages[5].content, 'done', 'reasoning parts dropped, cache markers ignored');
  assert.equal(body.messages[0].content, 'You are Roo.');
  assert.equal(body.messages[1].content, 'Fix the bug.\n\n<environment_details>x</environment_details>');
  assert.equal(body.messages[2].content, 'ok');
  assert.equal(body.messages[3].content, 'file contents');
  assert.equal(body.messages[4].content, img, 'image content untouched');
  assert.ok(Array.isArray(original[0].content), 'the caller\'s payload is not mutated (failover retries reuse it)');
});

test('request capture: shape shows string vs array per message; long strings are shortened', async () => {
  const { shapeOf, shorten } = await import('../src/utils/requestCapture.js');
  const s = shapeOf({ model: 'OPUS', tools: [{}], messages: [{ role: 'system', content: [{ type: 'text', text: 'a' }] }, { role: 'user', content: 'hi' }, { role: 'assistant', content: null, tool_calls: [{}] }, { role: 'tool', tool_call_id: 'x', content: 'r' }] });
  assert.deepEqual(s.messages, ['0 system: ARRAY[text]', '1 user: string(2)', '2 assistant: null tool_calls:1', '3 tool: string(1) tool_call_id']);
  assert.equal(s.tools, 1);
  assert.match(shorten({ a: 'x'.repeat(5000) }).a, /…\[\+3500 chars\]$/);
});
