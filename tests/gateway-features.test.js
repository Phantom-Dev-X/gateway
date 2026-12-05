import test from 'node:test';
import assert from 'node:assert/strict';
import { saveFileChunks, searchFileChunks, chunkUserFiles } from '../src/utils/fileChunker.js';
import { createPlan, nextStage, completeStage, finishPlan } from '../src/utils/stagePlans.js';
import { convertAnthropicMessages } from '../src/routes/anthropic.js';
import { applySmartTokenSaver } from '../src/utils/tokenSaver.js';

const tools = [{ type: 'function', function: { name: 'recall_memory', parameters: { type: 'object', properties: {} } } }];
test('chunk, index and reconstruct a text file including long lines and boundaries', () => {
  const text = Array.from({ length: 220 }, (_, i) => `line ${i + 1}: ${i === 99 ? 'uniqueTarget' : 'normal'}`).join('\n') + '\n' + 'A'.repeat(17000) + ' marker';
  const f = saveFileChunks(text, 'src/example.tsx');
  assert.ok(f.totalChunks >= 4);
  assert.equal(f.chunks.map(x => x.text).join(''), text);
  assert.equal(searchFileChunks({ fileId: f.fileId, query: 'uniquetarget' }).chunks[0].number, 1);
  assert.ok(searchFileChunks({ fileId: f.fileId, line: 101 }).chunks.some(c => c.startLine <= 101 && c.endLine >= 101));
  assert.equal(searchFileChunks({ fileId: f.fileId, chunk: 1 }).chunks.length, 1);
  assert.ok(searchFileChunks({ fileId: f.fileId, query: 'uniqueTarget\nline 101' }).chunks.length >= 2);
  assert.throws(() => searchFileChunks({ fileId: '../bad' }));
});
test('replaces only retrievable large content and preserves instructions', () => {
  const code = Array.from({ length: 180 }, (_, i) => `export const var${i} = ${i};`).join('\n');
  const text = `Please fix this file:\n\`\`\`tsx\n${code}\n\`\`\`\nDo not delete tests.`;
  const orig = { messages: [{ role: 'user', content: text }], tools };
  const out = chunkUserFiles(orig);
  assert.match(out.messages[0].content, /Indexed file/);
  assert.match(out.messages[0].content, /Do not delete tests/);
  assert.equal(orig.messages[0].content, text);
  assert.equal(chunkUserFiles({ messages: orig.messages }).messages[0].content, text);
  assert.match(applySmartTokenSaver(orig).messages.at(-1).content, /Indexed file/);

  const unfenced = `Please follow this instruction: find the bug.\n${Array.from({ length: 180 }, (_, i) => `line ${i + 1}: export const value${i} = ${i};`).join('\n')}`;
  assert.equal(chunkUserFiles({ messages: [{ role: 'user', content: unfenced }], tools }).messages[0].content, unfenced);
});
test('text attachments convert; binaries fail explicitly; images survive translation', () => {
  const content = 'x'.repeat(5000);
  const msgs = convertAnthropicMessages([{ role: 'user', content: [
    { type: 'text', text: 'read' }, { type: 'document', title: 'a.ts', source: { type: 'text', data: content } },
    { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'YWJj' } }
  ] }]);
  const parts = chunkUserFiles({ messages: msgs, tools }).messages[0].content;
  assert.match(parts[1].text, /Indexed file/);
  assert.equal(parts[2].type, 'image_url');
  assert.throws(() => chunkUserFiles({ messages: [{ role: 'user', content: [{ type: 'file', file: { file_data: 'data:application/pdf;base64,YWJj' } }] }] }), /Unsupported/);
  assert.throws(() => convertAnthropicMessages([{ role: 'user', content: [{ type: 'document', source: { type: 'url', url: 'https://example.com' } }] }]), /Unsupported/);
});
test('plan stages block failures, keep receipts bounded, and require final verification', () => {
  const plan = createPlan({ stages: [{ group: 'HAIKU', prompt: 'stage one' }, { group: 'SONNET', prompt: 'stage two' }] });
  assert.equal(nextStage(plan.id).stage.number, 1);
  assert.throws(() => completeStage(plan.id, 2, {}));
  assert.throws(() => completeStage(plan.id, 1, { receipt: 'x'.repeat(201), checks: [{ name: 'syntax', passed: true }] }));
  assert.equal(completeStage(plan.id, 1, { receipt: 'done', checks: [{ name: 'syntax', passed: false }] }).advanced, false);
  assert.equal(nextStage(plan.id).stage.number, 1);
  completeStage(plan.id, 1, { receipt: 'Changed a.js', checks: [{ name: 'syntax', passed: true }] });
  assert.equal(nextStage(plan.id).stage.previousReceipt, 'Changed a.js');
  assert.throws(() => finishPlan(plan.id, { passed: true, summary: 'done' }));
  completeStage(plan.id, 2, { receipt: 'Changed b.js', checks: [{ name: 'tests', passed: true }] });
  assert.equal(nextStage(plan.id).status, 'needs_final_verification');
  assert.equal(finishPlan(plan.id, { passed: false, summary: 'conflict' }).status, 'needs_final_verification');
  assert.equal(finishPlan(plan.id, { passed: true, summary: 'integration passed' }).status, 'completed');
});

test('HTTP chunk and stage APIs expose data and reject untrusted web origins', async () => {
  const { default: express } = await import('express');
  const { default: admin } = await import('../src/routes/admin.js');
  const app = express(); app.use(express.json()); app.use('/api', admin);
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const file = saveFileChunks('alpha\nbeta', 'tiny.ts');
    const result = await fetch(`${base}/api/chunks/search?fileId=${file.fileId}&query=beta`);
    assert.equal(result.status, 200);
    assert.equal((await result.json()).chunks[0].text, 'alpha\nbeta');
    const whole = await fetch(`${base}/api/memory?query=${encodeURIComponent(`file:${file.fileId} all`)}`);
    assert.equal(whole.status, 200);
    const fullEntry = (await whole.json()).entries[0];
    assert.equal(fullEntry.fullText, true);
    assert.equal(fullEntry.content, 'alpha\nbeta');
    const memory = await fetch(`${base}/api/memory?id=${encodeURIComponent(`chunk_${file.fileId}_1`)}`);
    assert.equal(memory.status, 200);
    assert.equal((await memory.json()).entries[0].chunks[0].text, 'alpha\nbeta');
    assert.equal((await fetch(`${base}/api/chunks/search?fileId=${file.fileId}`, { headers: { Origin: 'https://attacker.example' } })).status, 403);
    const created = await fetch(`${base}/api/plans`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ stages: [{ group: 'HAIKU', prompt: 'do task' }] }) });
    assert.equal(created.status, 201);
    const plan = await created.json();
    const next = await (await fetch(`${base}/api/plans/${plan.id}/next`)).json();
    assert.equal(next.stage.group, 'HAIKU');
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('identifiers matching object prototype keys are indexed safely', () => {
  const file = saveFileChunks('const __proto__ = 1; constructor prototype', 'prototype-test.js');
  assert.equal(searchFileChunks({ fileId: file.fileId, query: '__proto__' }).chunks.length, 1);
  assert.equal(searchFileChunks({ fileId: file.fileId, query: 'constructor' }).chunks.length, 1);
  const second = saveFileChunks('const __proto__ = 1; constructor prototype', 'other.js');
  assert.notEqual(file.fileId, second.fileId);
});

test('approved stage requests use the Groq stage worker and build mode, without forwarding internal flag', async () => {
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
    fs.writeFileSync(path.join(temp, 'data', 'mode.json'), JSON.stringify({ mode: 'plan' }));
    fs.writeFileSync(path.join(temp, 'data', 'config.json'), JSON.stringify({
      schemaVersion: 6,
      keys: [{ id: 'test-key', providerId: 'groq', apiKey: 'fake-test-key', enabled: true, status: 'Active', label: 'test' }],
      groups: { OPUS: [], SONNET: [], HAIKU: [{ providerId:'groq', modelId:'openai/gpt-oss-20b', displayName:'Groq worker: GPT-OSS 20B', enabled:true }] }, customProviders: []
    }));
    const seen = [];
    globalThis.fetch = async (url, options) => {
      seen.push({ url: String(url), body: JSON.parse(options.body) });
      return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    };
    const { default: route } = await import(pathToFileURL(path.join(temp, 'src/routes/openai.js')).href);
    const app = express(); app.use(express.json()); app.use('/v1', route);
    server = app.listen(0, '127.0.0.1'); await new Promise(resolve => server.once('listening', resolve));
    const response = await realFetch(`http://127.0.0.1:${server.address().port}/v1/chat/completions`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'HAIKU', gateway_plan_stage: true, messages: [{ role: 'user', content: '[DIFFICULTY: OPUS] stage work' }] })
    });
    assert.equal(response.status, 200);
    assert.equal(seen.length, 1);
    assert.match(seen[0].url, /api\.groq\.com/);
    assert.equal(seen[0].body.model, 'openai/gpt-oss-20b');
    assert.equal(seen[0].body.gateway_plan_stage, undefined);
    assert.match(seen[0].body.messages[0].content, /BUILD MODE ACTIVE/);
    assert.match((await response.json()).choices[0].message.content, /BUILD \| HAIKU/);
    assert.equal(JSON.parse(fs.readFileSync(path.join(temp, 'data', 'mode.json'))).mode, 'plan');
    assert.match((seen[0].body.model), /gpt-oss-20b/);
    const beforeNormal = seen.length;
    const normal = await realFetch(`http://127.0.0.1:${server.address().port}/v1/chat/completions`, {
      method:'POST', headers:{'Content-Type':'application/json'},
      body:JSON.stringify({model:'HAIKU',messages:[{role:'user',content:'[APPROVED PLAN HANDOFF] [DIFFICULTY: HAIKU]'}]})
    });
    assert.equal(normal.status,503); assert.equal(seen.length,beforeNormal, 'normal requests must not call configured Groq');
    let failures = 0;
    globalThis.fetch = async url => { failures++; assert.match(String(url), /api\.groq\.com/); return new Response('rate limit', { status: 429 }); };
    const failed = await realFetch(`http://127.0.0.1:${server.address().port}/v1/chat/completions`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'SONNET', gateway_plan_stage: true, messages: [{ role: 'user', content: 'stage' }] })
    });
    assert.equal(failed.status, 503);
    assert.equal(failures, 1, 'a rate-limited Groq key is not retried and the empty SONNET group has no main models');
  } finally {
    globalThis.fetch = realFetch;
    if (server) await new Promise(resolve => server.close(resolve));
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('MCP web-search bridge rejects invalid or cross-origin requests and relays a real MCP response', async () => {
  const { default: express } = await import('express');
  const { default: admin } = await import('../src/routes/admin.js');
  const app = express(); app.use(express.json()); app.use('/api', admin);
  const server = app.listen(0, '127.0.0.1'); await new Promise(r => server.once('listening', r));
  try {
    const url = `http://127.0.0.1:${server.address().port}/api/mcp/web-search`;
    const post = (body, origin) => fetch(url, { method:'POST', headers:{'Content-Type':'application/json', ...(origin ? {Origin:origin} : {})}, body:JSON.stringify(body) });
    assert.equal((await post({query:'test'}, 'https://attacker.example')).status, 403);
    assert.equal((await post({query:'', force_google:true})).status, 400);
    assert.equal((await post({query:'test', max_results:11})).status, 400);
    // Force Google avoids launching an external browser; no key is required to test transport.
    const response = await post({query:'Node.js official documentation',force_google:true});
    assert.equal(response.status, 200); const data = await response.json();
    assert.equal(typeof data.ok, 'boolean'); assert.equal(typeof data.content, 'string');
    assert.ok(data.content.length > 0);
  } finally { await new Promise(r => server.close(r)); }
});

test('MCP read-tool bridge rejects shell, invalid arguments and external origins', async () => {
  const { default: express } = await import('express');
  const { default: admin } = await import('../src/routes/admin.js');
  const app = express(); app.use(express.json()); app.use('/api', admin);
  const server = app.listen(0, '127.0.0.1'); await new Promise(r => server.once('listening', r));
  try {
    const url = `http://127.0.0.1:${server.address().port}/api/mcp/read-tool`;
    const post = (body, origin) => fetch(url, { method:'POST', headers:{'Content-Type':'application/json', ...(origin ? {Origin:origin} : {})}, body:JSON.stringify(body) });
    assert.equal((await post({name:'run_command',arguments:{command:'echo hi'}})).status,400);
    assert.equal((await post({name:'inspect_image',arguments:{}})).status,400);
    assert.equal((await post({name:'fetch_url',arguments:{url:'file:///tmp/foo'}})).status,400);
    assert.equal((await post({name:'ask_opus',arguments:{prompt:''}})).status,400);
    assert.equal((await post({name:'ask_opus',arguments:{prompt:'test'}},'https://attacker.example')).status,403);
  } finally { await new Promise(r => server.close(r)); }
});
