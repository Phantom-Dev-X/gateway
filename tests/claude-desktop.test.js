// Claude Desktop / Claude Code through the gateway: its own instructions stay whole, the Build note
// asks / searches smart / checks the work, and background calls (the Auto mode safety check) pass
// through untouched to a fast group, without the model label in front of the answer.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { applySmartTokenSaver, ASK_RULE, SEARCH_RULE, CHECK_RULE } from '../src/utils/tokenSaver.js';
import { sideCallKind, sideCallGroup } from '../src/utils/sideCalls.js';

const bigSystem = 'Claude instructions. '.repeat(600);
const longDescription = 'Fast file pattern matching. ' + 'Guidance on when to use it. '.repeat(20);
const tool = { type: 'function', function: { name: 'Glob', description: longDescription, parameters: { type: 'object', properties: { pattern: { type: 'string', description: 'p'.repeat(300) } } } } };
const history = [
  { role: 'system', content: bigSystem },
  { role: 'user', content: 'start my gateway' }, { role: 'assistant', content: 'b' },
  { role: 'user', content: 'c' }, { role: 'assistant', content: 'd' }, { role: 'user', content: 'e' },
];

test('side calls: the safety check and titles are recognised; agent requests and normal chats are not', () => {
  const check = { system: [{ type: 'text', text: 'You are the auto mode classifier. Decide whether the action should be blocked.' }], messages: [{ role: 'user', content: 'transcript…' }], max_tokens: 1 };
  assert.equal(sideCallKind(check), 'safety-check');
  assert.equal(sideCallKind({ ...check, max_tokens: 4000 }), 'safety-check', 'the reasoning stage has a bigger budget');
  assert.equal(sideCallKind({ system: 'Write a 3-6 word title for this chat.', messages: [{ role: 'user', content: 'hi' }], max_tokens: 50 }), 'background');
  const agent = { system: 'You are Claude Code. Permission modes: auto mode, plan…', tools: [{ name: 'Bash' }], messages: [{ role: 'user', content: 'go' }], max_tokens: 32000 };
  assert.equal(sideCallKind(agent), null);
  assert.equal(sideCallKind({ system: 'You are Claude.', messages: [{ role: 'user', content: 'explain auto mode' }], max_tokens: 32000 }), null);
  assert.equal(sideCallGroup(), 'HAIKU');
  process.env.GATEWAY_SIDE_CALL_GROUP = 'sonnet'; assert.equal(sideCallGroup(), 'SONNET');
  process.env.GATEWAY_SIDE_CALL_GROUP = 'nonsense'; assert.equal(sideCallGroup(), 'HAIKU');
  delete process.env.GATEWAY_SIDE_CALL_GROUP;
});

test('Claude Desktop keeps its full instructions and tool descriptions; the Build note asks, skips node_modules and checks the work', () => {
  const out = applySmartTokenSaver({ messages: structuredClone(history), tools: [tool] }, { modeOverride: 'build', keepClientPrompt: true });
  assert.equal(out.tools[0].function.description, longDescription);
  assert.equal(out.tools[0].function.parameters.properties.pattern.description.length, 300);
  const sys = out.messages[0].content;
  assert.ok(sys.endsWith(bigSystem), 'nothing cut on later turns');
  assert.ok(!/compacted on follow-up/.test(sys));
  for (const rule of [ASK_RULE, SEARCH_RULE, CHECK_RULE]) assert.ok(sys.includes(rule));
  assert.match(sys, /node_modules/);
  assert.match(sys, /Ask the user before writing NEW tests/);
  assert.ok(!/Execute the approved plan/.test(sys), 'no made-up "approved plan" in normal Build');
  const plan = applySmartTokenSaver({ messages: structuredClone(history), tools: [tool] }, { modeOverride: 'plan', keepClientPrompt: true });
  assert.ok(plan.messages[0].content.includes(ASK_RULE) && plan.messages[0].content.includes(SEARCH_RULE));
});

test('plan stages keep "execute the approved plan" (no questions) and get the final check', () => {
  const out = applySmartTokenSaver({ messages: [{ role: 'user', content: 'stage work' }] }, { modeOverride: 'build', stagePlan: true });
  assert.match(out.messages[0].content, /Execute the approved plan step-by-step/);
  assert.ok(out.messages[0].content.includes(CHECK_RULE));
  assert.ok(!out.messages[0].content.includes(ASK_RULE));
});

test('/v1/messages: the safety check reaches a fast model untouched and its answer has no label; agent replies keep the label', async () => {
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
      schemaVersion: 6,
      keys: [{ id: 'k1', providerId: 'mistral', apiKey: 'fake-test-key', enabled: true, status: 'Active', label: 'test' }],
      groups: {
        OPUS: [{ providerId: 'mistral', modelId: 'slow-opus-model', displayName: 'Slow Opus', enabled: true }],
        SONNET: [],
        HAIKU: [{ providerId: 'mistral', modelId: 'fast-haiku-model', displayName: 'Fast Haiku', enabled: true }],
      },
      customProviders: [],
    }));
    const seen = [];
    globalThis.fetch = async (url, options) => {
      const body = JSON.parse(options.body);
      seen.push({ url: String(url), body });
      const answer = body.model === 'fast-haiku-model' ? 'no' : 'Starting the gateway.';
      const sse = `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: answer } }] })}\n\ndata: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`;
      return new Response(sse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    };
    const { default: route } = await import(pathToFileURL(path.join(temp, 'src/routes/anthropic.js')).href);
    const app = express(); app.use(express.json({ limit: '5mb' })); app.use('/v1', route);
    server = app.listen(0, '127.0.0.1'); await new Promise((r) => server.once('listening', r));
    const post = async (body) => {
      const r = await realFetch(`http://127.0.0.1:${server.address().port}/v1/messages`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      const text = await r.text();
      return { status: r.status, text: text.split('\n').filter((l) => l.startsWith('data: ')).map((l) => { try { return JSON.parse(l.slice(6)); } catch { return {}; } }).filter((e) => e.delta?.type === 'text_delta').map((e) => e.delta.text).join(''), model: (text.match(/"model":"([^"]+)"/) || [])[1] };
    };
    const checkSystem = 'You are the auto mode classifier for Claude Code. Answer yes to block the action or no to allow it.';
    const check = await post({ model: 'claude-opus-4-7', stream: true, max_tokens: 1, system: [{ type: 'text', text: checkSystem }], messages: [{ role: 'user', content: 'User: start my server\nAction: open terminal tab' }] });
    assert.equal(check.status, 200);
    assert.equal(check.text, 'no', 'exactly the model answer: no label in front');
    assert.equal(check.model, 'claude-opus-4-7', 'the client sees the model it asked for');
    assert.equal(seen[0].body.model, 'fast-haiku-model', 'sent to the fast group, not the slow OPUS chain');
    assert.equal(seen[0].body.messages[0].content, checkSystem, 'instructions untouched: no mode note');
    assert.ok(seen[0].body.max_tokens >= 1024, 'room for models that think first');

    const title = await post({ model: 'claude-opus-4-7', stream: true, max_tokens: 50, system: 'Write a 3-6 word title for this conversation.', messages: [{ role: 'user', content: 'start my gateway' }] });
    assert.equal(title.text, 'Starting the gateway.', 'a title has no label in front');
    assert.equal(seen.at(-1).body.model, 'slow-opus-model', 'other background calls keep the group they asked for');
    assert.equal(seen.at(-1).body.max_tokens, 50);
    seen.length = 1;

    const agentSystem = 'You are Claude Code. '.repeat(300);
    const agent = await post({ model: 'claude-opus-4-7', stream: true, max_tokens: 32000, system: agentSystem,
      tools: [{ name: 'Glob', description: longDescription, input_schema: { type: 'object', properties: { pattern: { type: 'string' } } } }],
      messages: [{ role: 'user', content: 'start my gateway' }, { role: 'assistant', content: 'ok' }, { role: 'user', content: 'go on' }, { role: 'assistant', content: 'ok' }, { role: 'user', content: 'and?' }] });
    assert.equal(agent.status, 200);
    assert.match(agent.text, /^\*\[BUILD \| OPUS -> Slow Opus\]\*/);
    const sent = seen[1].body;
    assert.equal(sent.model, 'slow-opus-model');
    assert.ok(sent.messages[0].content.endsWith(agentSystem.trim()) || sent.messages[0].content.includes(agentSystem.trim()), 'Claude\'s instructions kept whole on later turns');
    assert.ok(sent.messages[0].content.includes(CHECK_RULE));
    assert.equal(sent.tools[0].function.description, longDescription);
  } finally {
    globalThis.fetch = realFetch;
    if (server) await new Promise((r) => server.close(r));
    fs.rmSync(temp, { recursive: true, force: true });
  }
});
