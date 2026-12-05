import test from 'node:test';
import assert from 'node:assert/strict';
import { applySmartTokenSaver } from '../src/utils/tokenSaver.js';
import { applyReasoningParams, callOpenAICompat } from '../src/router/adapters/openaiCompat.js';
import { callGemini } from '../src/router/adapters/gemini.js';
import { createStreamExtrasRecorder, restoreToolCallExtras, rememberToolCallExtra } from '../src/utils/toolCallExtras.js';

const longDescription = 'Read ONE FILE. ' + 'Detailed guidance about when to use it and when not to. '.repeat(10);
const tool = { type: 'function', function: { name: 'read_file', description: longDescription, parameters: { type: 'object', properties: { path: { type: 'string', description: 'x'.repeat(300) } } } } };
const bigSystem = 'S'.repeat(5000);
const messages = [
  { role: 'system', content: bigSystem },
  { role: 'user', content: 'a' }, { role: 'assistant', content: 'b' },
  { role: 'user', content: 'c' }, { role: 'assistant', content: 'd' },
  { role: 'user', content: 'e' }
];

test('preservePrompt keeps full tool descriptions and system prompt, with no injected mode note', () => {
  const out = applySmartTokenSaver({ messages: structuredClone(messages), tools: [tool] }, { modeOverride: 'build', preservePrompt: true });
  assert.equal(out.tools[0].function.description, longDescription);
  assert.equal(out.tools[0].function.parameters.properties.path.description.length, 300);
  assert.equal(out.messages[0].content, bigSystem);
  assert.ok(!out.messages.some(m => /MODE ACTIVE/.test(m.content || '')));
});

test('default clients still get compaction, but no reference to a set_mode tool they do not have', () => {
  const out = applySmartTokenSaver({ messages: structuredClone(messages), tools: [tool] }, { modeOverride: 'build' });
  assert.ok(out.tools[0].function.description.length < longDescription.length);
  assert.match(out.messages[0].content, /BUILD MODE ACTIVE/);
  assert.ok(!out.messages[0].content.includes('set_mode'));
  const withSetMode = applySmartTokenSaver({ messages: structuredClone(messages), tools: [tool, { type: 'function', function: { name: 'set_mode', parameters: { type: 'object', properties: {} } } }] }, { modeOverride: 'build' });
  assert.match(withSetMode.messages[0].content, /set_mode/);
});

test('archived write_file calls keep their original, schema-valid argument names', () => {
  const content = 'x'.repeat(800);
  const msgs = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'write it' },
    { role: 'assistant', content: null, tool_calls: [{ id: 'w1', type: 'function', function: { name: 'write_file', arguments: JSON.stringify({ path: 'a.js', content }) } }] },
    { role: 'tool', tool_call_id: 'w1', content: 'Wrote a.js' },
    { role: 'user', content: 'next' }, { role: 'assistant', content: 'ok' }, { role: 'user', content: 'more' }, { role: 'assistant', content: 'ok' }, { role: 'user', content: 'again' }
  ];
  const out = applySmartTokenSaver({ messages: msgs }, { modeOverride: 'build', preservePrompt: true });
  const args = JSON.parse(out.messages.find(m => m.tool_calls)?.tool_calls[0].function.arguments);
  assert.deepEqual(Object.keys(args).sort(), ['content', 'path']);
  assert.match(args.content, /archived as snap_/);
});

test('an "[Unchanged" re-read notice does not archive the earlier full read', () => {
  const full = 'line\n'.repeat(200);
  const msgs = [
    { role: 'system', content: 'sys' }, { role: 'user', content: 'go' },
    { role: 'assistant', content: null, tool_calls: [{ id: 'r1', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.js"}' } }] },
    { role: 'tool', tool_call_id: 'r1', content: full },
    { role: 'assistant', content: null, tool_calls: [{ id: 'r2', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.js"}' } }] },
    { role: 'tool', tool_call_id: 'r2', content: '[Unchanged: identical read_file result to your earlier call]' }
  ];
  const out = applySmartTokenSaver({ messages: msgs }, { modeOverride: 'build', preservePrompt: true });
  assert.equal(out.messages.find(m => m.tool_call_id === 'r1').content, full);
});

test('reasoning params are only added where each provider documents them', () => {
  const groqQwen = {}; assert.deepEqual(applyReasoningParams(groqQwen, 'groq', 'qwen/qwen3.8-27b'), ['reasoning_format', 'reasoning_effort']);
  assert.equal(groqQwen.reasoning_format, 'parsed');
  const groqOss = {}; assert.deepEqual(applyReasoningParams(groqOss, 'groq', 'openai/gpt-oss-120b'), []);
  const or = {}; applyReasoningParams(or, 'openrouter', 'x'); assert.deepEqual(or.reasoning, { exclude: false });
  const gem = {}; applyReasoningParams(gem, 'gemini', 'gemini-3-flash-preview'); assert.equal(gem.extra_body.google.thinking_config.include_thoughts, true);
  const other = {}; assert.deepEqual(applyReasoningParams(other, 'cerebras', 'llama'), []);
  const explicit = { reasoning: { effort: 'high' } }; applyReasoningParams(explicit, 'openrouter', 'x'); assert.deepEqual(explicit.reasoning, { effort: 'high' });
});

test('a provider rejecting reasoning params is retried once without them', async () => {
  const bodies = [];
  const real = global.fetch;
  global.fetch = async (_url, init) => {
    bodies.push(JSON.parse(init.body));
    if (bodies.length === 1) return new Response('{"error":"unknown field reasoning"}', { status: 400 });
    return new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }] }), { status: 200 });
  };
  try {
    const r = await callOpenAICompat({ provider: { id: 'openrouter', baseUrl: 'https://example.test/v1/chat/completions' }, apiKey: 'k', modelId: 'm', payload: { messages: [] }, options: { reasoning: true } });
    assert.equal(r.ok, true);
    assert.equal(bodies.length, 2);
    assert.ok(bodies[0].reasoning);
    assert.equal(bodies[1].reasoning, undefined);
  } finally { global.fetch = real; }
});

test('Groq keeps full tool descriptions for prompt-preserving clients', async () => {
  let sent;
  const real = global.fetch;
  global.fetch = async (_url, init) => { sent = JSON.parse(init.body); return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), { status: 200 }); };
  try {
    await callOpenAICompat({ provider: { id: 'groq', baseUrl: 'https://example.test' }, apiKey: 'k', modelId: 'openai/gpt-oss-20b', payload: { messages: [{ role: 'system', content: bigSystem }], tools: [tool] }, options: { preservePrompt: true } });
    assert.equal(sent.tools[0].function.description, longDescription);
    assert.equal(sent.messages[0].content, bigSystem);
    await callOpenAICompat({ provider: { id: 'groq', baseUrl: 'https://example.test' }, apiKey: 'k', modelId: 'openai/gpt-oss-20b', payload: { messages: [{ role: 'system', content: bigSystem }], tools: [tool] } });
    assert.ok(sent.tools[0].function.description.length < longDescription.length, 'generic clients still compacted');
  } finally { global.fetch = real; }
});

test('Gemini REST: thoughts become reasoning_content and thought signatures round-trip', async () => {
  const requests = [];
  const real = global.fetch;
  global.fetch = async (_url, init) => {
    requests.push(JSON.parse(init.body));
    return new Response(JSON.stringify({ candidates: [{ content: { parts: [
      { text: 'Plan: read the file.', thought: true },
      { functionCall: { name: 'read_file', args: { path: 'a.js' } }, thoughtSignature: 'SIG123' }
    ] }, finishReason: 'STOP' }] }), { status: 200 });
  };
  try {
    const r = await callGemini({ provider: { id: 'gemini' }, apiKey: 'AQ.test', modelId: 'gemini-3-flash-preview', payload: { messages: [{ role: 'user', content: 'hi' }] }, options: { reasoning: true } });
    assert.equal(requests[0].generationConfig.thinkingConfig.includeThoughts, true);
    const msg = r.data.choices[0].message;
    assert.equal(msg.reasoning_content, 'Plan: read the file.');
    assert.equal(msg.content, null, 'thoughts are not leaked into the answer');
    assert.equal(msg.tool_calls[0].extra_content.google.thought_signature, 'SIG123');
    // Replay: the signature is sent back instead of the skip-validator placeholder.
    await callGemini({ provider: { id: 'gemini' }, apiKey: 'AQ.test', modelId: 'gemini-3-flash-preview', payload: { messages: [{ role: 'user', content: 'hi' }, msg, { role: 'tool', tool_call_id: msg.tool_calls[0].id, content: 'file text' }] } });
    const replayed = requests[1].contents.find(c => c.role === 'model').parts.find(p => p.functionCall);
    assert.equal(replayed.thoughtSignature, 'SIG123');
  } finally { global.fetch = real; }
});

test('tool-call extra_content is remembered from streams and restored when a client drops it', () => {
  const record = createStreamExtrasRecorder();
  record({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_abc', function: { name: 'read_file', arguments: '' } }] } }] });
  record({ choices: [{ delta: { tool_calls: [{ index: 0, extra_content: { google: { thought_signature: 'S1' } } }] } }] });
  rememberToolCallExtra('call_other', { google: { thought_signature: 'S2' } });
  const restored = restoreToolCallExtras([
    { role: 'user', content: 'x' },
    { role: 'assistant', content: null, tool_calls: [{ id: 'call_abc', type: 'function', function: { name: 'read_file', arguments: '{}' } }, { id: 'call_none', type: 'function', function: { name: 'x', arguments: '{}' } }] }
  ]);
  assert.deepEqual(restored[1].tool_calls[0].extra_content, { google: { thought_signature: 'S1' } });
  assert.equal(restored[1].tool_calls[1].extra_content, undefined);
});

test('end-to-end route: client flags are stripped, prompt preserved, reasoning streamed, signatures restored', async () => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const { pathToFileURL } = await import('node:url');
  const { default: express } = await import('express');
  const temp = fs.mkdtempSync(path.resolve('.test-gateway-'));
  const realFetch = globalThis.fetch;
  let server;
  try {
    fs.cpSync(path.resolve('src'), path.join(temp, 'src'), { recursive: true });
    fs.writeFileSync(path.join(temp, 'package.json'), '{"type":"module"}');
    fs.mkdirSync(path.join(temp, 'data'));
    fs.writeFileSync(path.join(temp, 'data', 'mode.json'), JSON.stringify({ mode: 'build' }));
    fs.writeFileSync(path.join(temp, 'data', 'config.json'), JSON.stringify({
      keys: [{ id: 'k1', providerId: 'openrouter', apiKey: 'sk-or-fake', enabled: true, status: 'Active', label: 't' }],
      groups: { OPUS: [], HAIKU: [], SONNET: [{ providerId: 'openrouter', modelId: 'some/model:free', displayName: 'OR', enabled: true }] }, customProviders: []
    }));
    const seen = [];
    globalThis.fetch = async (url, options) => {
      if (!String(url).includes('openrouter.ai/api/v1/chat/completions')) return new Response('{}', { status: 404 });
      const body = JSON.parse(options.body);
      seen.push(body);
      const chunks = [
        { choices: [{ delta: { role: 'assistant', reasoning: 'I should read src/app.js first.' } }] },
        { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_sig', type: 'function', function: { name: 'read_file', arguments: '{"path":"src/app.js"}' }, extra_content: { google: { thought_signature: 'SIGX' } } }] } }] },
        { choices: [{ delta: {}, finish_reason: 'tool_calls' }] }
      ];
      return new Response(chunks.map(c => `data: ${JSON.stringify(c)}\n\n`).join('') + 'data: [DONE]\n\n', { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    };
    const { default: route } = await import(pathToFileURL(path.join(temp, 'src/routes/openai.js')).href);
    const app = express(); app.use(express.json({ limit: '5mb' })); app.use('/v1', route);
    server = app.listen(0, '127.0.0.1'); await new Promise(resolve => server.once('listening', resolve));
    const url = `http://127.0.0.1:${server.address().port}/v1/chat/completions`;
    const post = body => realFetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const base = { model: 'SONNET', stream: true, gateway_preserve_prompt: true, gateway_reasoning: true, tools: [tool] };
    const res = await post({ ...base, messages: [{ role: 'system', content: bigSystem }, { role: 'user', content: 'fix it' }] });
    const text = await res.text();
    assert.equal(res.status, 200);
    assert.match(text, /"reasoning":"I should read src\/app\.js first\."/);
    assert.equal(seen[0].gateway_preserve_prompt, undefined);
    assert.equal(seen[0].gateway_reasoning, undefined);
    assert.deepEqual(seen[0].reasoning, { exclude: false });
    assert.equal(seen[0].tools[0].function.description, longDescription);
    assert.equal(seen[0].messages[0].content, bigSystem);
    // Next round: the client replays the tool call WITHOUT extra_content; the gateway restores it.
    await (await post({ ...base, messages: [
      { role: 'system', content: bigSystem }, { role: 'user', content: 'fix it' },
      { role: 'assistant', content: null, tool_calls: [{ id: 'call_sig', type: 'function', function: { name: 'read_file', arguments: '{"path":"src/app.js"}' } }] },
      { role: 'tool', tool_call_id: 'call_sig', content: 'const x = 1;' }
    ] })).text();
    const replayed = seen[1].messages.find(m => m.tool_calls);
    assert.deepEqual(replayed.tool_calls[0].extra_content, { google: { thought_signature: 'SIGX' } });
  } finally {
    globalThis.fetch = realFetch;
    server?.close();
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('teach mode: read-only for other clients, with a teaching note; tag says TEACH', async () => {
  const write = { type: 'function', function: { name: 'write_file', parameters: { type: 'object', properties: {} } } };
  const out = applySmartTokenSaver({ messages: [{ role: 'user', content: 'explain this' }], tools: [tool, write] }, { modeOverride: 'teach' });
  assert.ok(!(out.tools || []).some((t) => t.function.name === 'write_file'), 'writes blocked in teach mode');
  assert.match(out.messages[0].content, /TEACH MODE ACTIVE/);
  assert.match(out.messages[0].content, /define each new term/);
  const { formatModelTag } = await import('../src/router/tagger.js');
  assert.match(formatModelTag('OPUS', 'X', 'teach'), /^\*\[TEACH \| OPUS -> X\]\*/);
  const { MODES } = await import('../src/utils/modeState.js');
  assert.deepEqual(MODES, ['plan', 'build', 'teach']);
});

test('/teach in a message switches the saved mode to teach; MCP set_mode accepts teach', async () => {
  const fs = await import('node:fs');
  const { getMode, setMode } = await import('../src/utils/modeState.js');
  const before = getMode();
  try {
    applySmartTokenSaver({ messages: [{ role: 'user', content: '/teach what does useEffect do?' }], tools: [tool] }, {});
    assert.equal(getMode(), 'teach');
  } finally { setMode(before); }
  const src = fs.readFileSync(new URL('../mcp/server.js', import.meta.url), 'utf8');
  assert.match(src, /enum: \['plan', 'build', 'teach'\]/);
});

test('long replies: gateway_output_tokens raises max_tokens as far as the model allows (not Groq/Gonka, not unknown limits)', async () => {
  const { preferredOutputTokens } = await import('../src/router/modelLimits.js');
  const big = { contextWindow: 128000, maxOutputTokens: 32768 };
  assert.equal(preferredOutputTokens({ preferred: 16000, providerId: 'openrouter', limits: big, estimatedInput: 30000, current: 4096 }), 16000);
  // Little room left in the context window: as much as fits, but never below the normal reserve.
  assert.equal(preferredOutputTokens({ preferred: 16000, providerId: 'openrouter', limits: { contextWindow: 32000 }, estimatedInput: 20000, current: 4096 }), 32000 - 20000 - 1600);
  assert.equal(preferredOutputTokens({ preferred: 16000, providerId: 'openrouter', limits: { contextWindow: 32000 }, estimatedInput: 29000, current: 4096 }), null);
  assert.equal(preferredOutputTokens({ preferred: 16000, providerId: 'openrouter', limits: { maxOutputTokens: 8192 }, estimatedInput: 1000, current: 4096 }), 8192);
  assert.equal(preferredOutputTokens({ preferred: 16000, providerId: 'groq', limits: big, estimatedInput: 1000, current: 4096 }), null);
  assert.equal(preferredOutputTokens({ preferred: 16000, providerId: 'gonkarouter', limits: big, estimatedInput: 1000, current: 4096 }), null);
  assert.equal(preferredOutputTokens({ preferred: 16000, providerId: 'openrouter', limits: {}, estimatedInput: 1000, current: undefined }), null);
  assert.equal(preferredOutputTokens({ preferred: undefined, providerId: 'openrouter', limits: big, estimatedInput: 1000, current: 4096 }), null);
});

test('Kairo (preservePrompt) keeps its own mode and history: no /plan switch, no "continue" archiving', async () => {
  const { getMode, setMode } = await import('../src/utils/modeState.js');
  const before = getMode();
  try {
    setMode('build');
    const long = 'Here is the plan. '.repeat(20);
    const msgs = [{ role: 'system', content: 'S' }, { role: 'user', content: 'fix the /plan route' }, { role: 'assistant', content: 'a' }, { role: 'user', content: 'q2' }, { role: 'assistant', content: long }, { role: 'user', content: 'continue' }];
    const out = applySmartTokenSaver({ messages: structuredClone(msgs), tools: [tool] }, { preservePrompt: true });
    assert.equal(getMode(), 'build', 'a /plan in Kairo text does not switch the shared mode');
    assert.equal(out.messages.length, msgs.length, 'history kept whole');
    assert.ok(!out.messages.some((m) => /APPROVED PLAN HANDOFF/.test(m.content)));
    // Other clients keep the old behaviour.
    const other = applySmartTokenSaver({ messages: structuredClone(msgs), tools: [tool] }, {});
    assert.ok(other.messages.some((m) => /APPROVED PLAN HANDOFF/.test(m.content)));
  } finally { setMode(before); }
});
