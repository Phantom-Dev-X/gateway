import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { EventEmitter } from 'node:events';
import { pathToFileURL } from 'node:url';

const temp = fs.mkdtempSync(path.resolve('.test-vision-'));
fs.cpSync(path.resolve('src'), path.join(temp, 'src'), { recursive: true });
fs.cpSync(path.resolve('mcp'), path.join(temp, 'mcp'), { recursive: true });
fs.writeFileSync(path.join(temp, 'package.json'), '{"type":"module"}');
fs.mkdirSync(path.join(temp, 'data'), { recursive: true });
fs.writeFileSync(path.join(temp, 'data', 'config.json'), JSON.stringify({ keys: [
  { id: 'mi', providerId: 'mistral', apiKey: 'fake-key', enabled: true, status: 'Active' }
], customProviders: [], groups: { OPUS: [], SONNET: [], HAIKU: [] } }));
after(() => fs.rmSync(temp, { recursive: true, force: true }));
const load = (p) => import(pathToFileURL(path.join(temp, p)).href);

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0WkAAAAASUVORK5CYII=';

test('Anthropic image blocks (messages and tool results) become image parts, then text descriptions', async () => {
  const { convertAnthropicMessages } = await load('src/routes/anthropic.js');
  const { describeImageParts, hasImageParts } = await load('src/utils/imageParts.js');
  const converted = convertAnthropicMessages([
    { role: 'user', content: [{ type: 'text', text: 'What is wrong here?' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: png } }] },
    { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'screenshot', input: {} }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: [{ type: 'text', text: 'Captured.' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: png } }] }] }
  ]);
  assert.ok(hasImageParts(converted));
  const tool = converted.find((m) => m.role === 'tool');
  assert.ok(Array.isArray(tool.content) && tool.content.some((p) => p.type === 'image_url'));
  let calls = 0;
  const analyze = async ({ dataUrl }) => { calls++; assert.match(dataUrl, /^data:image\/png;base64,/); return { imageId: 'image_abc', summary: 'Screenshot of an error dialog. TEXT: "Access denied".', describedBy: 'Mistral / mistral-small-latest' }; };
  const { messages, described, failed } = await describeImageParts(converted, { analyze });
  assert.equal(described, 2); assert.equal(failed, 0); assert.equal(calls, 2);
  assert.equal(hasImageParts(messages), false);
  const user = messages.find((m) => m.role === 'user');
  assert.equal(typeof user.content, 'string');
  assert.match(user.content, /What is wrong here\?/);
  assert.match(user.content, /imageId=image_abc/);
  assert.match(user.content, /Access denied/);
  assert.match(user.content, /inspect_image/);
  assert.equal(typeof messages.find((m) => m.role === 'tool').content, 'string');
  assert.ok(!JSON.stringify(messages).includes(png), 'raw image data must not reach the chat model');
});

test('an image that cannot be described becomes an honest note, never a failed request', async () => {
  const { describeImageParts } = await load('src/utils/imageParts.js');
  const msgs = [{ role: 'user', content: [{ type: 'text', text: 'hi' }, { type: 'image_url', image_url: { url: `data:image/png;base64,${png}` } }] }];
  const { messages, failed } = await describeImageParts(msgs, { analyze: async () => { throw new Error('Every image model failed'); } });
  assert.equal(failed, 1);
  assert.match(messages[0].content, /could not be turned into text \(Every image model failed\)/);
  const remote = [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'https://example.com/a.png' } }] }];
  const fetched = await describeImageParts(remote, {
    fetchImpl: async () => new Response(Buffer.from(png, 'base64'), { status: 200, headers: { 'content-type': 'image/png' } }),
    analyze: async ({ dataUrl }) => ({ imageId: 'image_r', summary: dataUrl.startsWith('data:image/png;base64,') ? 'downloaded ok' : 'wrong' })
  });
  assert.match(fetched.messages[0].content, /downloaded ok/);
  const notImage = await describeImageParts(remote, { fetchImpl: async () => new Response('<html>', { status: 200, headers: { 'content-type': 'text/html' } }), analyze: async () => ({}) });
  assert.match(notImage.messages[0].content, /not a PNG, JPEG, WebP or GIF/);
});

test('Anthropic route describes images before routing (no image reaches the chat model)', async () => {
  const { default: express } = await import('express');
  const { default: anthropic } = await load('src/routes/anthropic.js');
  const app = express(); app.use(express.json({ limit: '10mb' })); app.use('/v1', anthropic);
  const server = app.listen(0, '127.0.0.1'); await new Promise((r) => server.once('listening', r));
  const nativeFetch = globalThis.fetch; const bodies = [];
  globalThis.fetch = async (endpoint, opts) => {
    const body = JSON.parse(opts.body); bodies.push({ endpoint: String(endpoint), body });
    if (JSON.stringify(body).includes('image_url')) return new Response(JSON.stringify({ choices: [{ message: { content: 'Photo of a red bicycle against a white wall.' } }] }), { status: 200 });
    return new Response(JSON.stringify({ error: { message: 'no chat model in this test' } }), { status: 500 });
  };
  try {
    await nativeFetch(`http://127.0.0.1:${server.address().port}/v1/messages`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'SONNET', max_tokens: 100, messages: [{ role: 'user', content: [{ type: 'text', text: 'Describe' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: png } }] }] }) });
    assert.ok(bodies.length >= 1, 'the image model was called');
    assert.match(bodies[0].endpoint, /mistral/);
    for (const b of bodies.slice(1)) assert.ok(!JSON.stringify(b.body).includes('image_url'), 'chat request still carried an image');
  } finally { globalThis.fetch = nativeFetch; await new Promise((r) => server.close(r)); }
});

test('admin API: GET/PUT/reset the image chain, and /state includes it', async () => {
  const { default: express } = await import('express');
  const { default: admin } = await load('src/routes/admin.js');
  const app = express(); app.use(express.json()); app.use('/api', admin);
  const server = app.listen(0, '127.0.0.1'); await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}/api`;
  try {
    const got = await (await fetch(`${base}/vision`)).json();
    assert.equal(got.models.length, 10);
    assert.equal(got.models.find((m) => m.providerId === 'mistral').ready, true);
    assert.equal(got.models.find((m) => m.providerId === 'gemini').ready, false);
    const moved = [got.models[6], ...got.models.filter((_, i) => i !== 6)].map(({ ready, ...m }) => m);
    const put = await fetch(`${base}/vision`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ models: moved }) });
    assert.equal(put.status, 200);
    assert.equal((await put.json()).models[0].providerId, 'mistral');
    assert.equal((await fetch(`${base}/vision`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ models: 'x' }) })).status, 400);
    const state = await (await fetch(`${base}/state`)).json();
    assert.equal(state.vision[0].providerId, 'mistral');
    const reset = await (await fetch(`${base}/vision/reset`, { method: 'POST' })).json();
    assert.equal(reset.models[0].providerId, 'gemini');
  } finally { await new Promise((r) => server.close(r)); }
});

test('fetch_url page capture: DevTools pipe client, section screenshots and formatted answer', async () => {
  const { capturePage, formatPage, cdpOverPipe } = await load('mcp/pageCapture.js');
  // A fake browser that answers DevTools messages on fd 3 (in) / fd 4 (out).
  const toBrowser = new PassThrough(); const fromBrowser = new PassThrough();
  const child = new EventEmitter(); child.stdio = [null, null, null, toBrowser, fromBrowser]; child.kill = () => {};
  const clips = []; let buf = '';
  toBrowser.on('data', (chunk) => {
    buf += chunk.toString();
    let i;
    while ((i = buf.indexOf('\0')) >= 0) {
      const msg = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1);
      const reply = (result) => fromBrowser.write(`${JSON.stringify({ id: msg.id, result })}\0`);
      if (msg.method === 'Target.createTarget') reply({ targetId: 'T' });
      else if (msg.method === 'Target.attachToTarget') reply({ sessionId: 'S' });
      else if (msg.method === 'Page.navigate') { reply({ frameId: 'F' }); setTimeout(() => fromBrowser.write(`${JSON.stringify({ method: 'Page.loadEventFired', sessionId: 'S', params: {} })}\0`), 5); }
      else if (msg.method === 'Runtime.evaluate' && msg.params.returnByValue) {
        assert.match(msg.params.expression, /getComputedStyle/);
        reply({ result: { value: { title: 'Acme', url: 'https://acme.test/', lang: 'en', description: 'Tools', outline: ['<header> @y0 1440x80px', 'H1 @y120: Build faster', 'link-button @y220: "Start" -> /signup'], styles: { h1: { color: '#111111', font: '700 48px/56px Inter' }, primaryButton: { color: '#ffffff', background: '#4f46e5', radius: '8px' } }, palette: ['text #111111 (40x)', 'background #4f46e5 (3x)'], fonts: ['Inter, sans-serif (44x)'], cssVariables: ['--brand: #4f46e5'], text: 'Build faster\nStart', html: '', height: 2600 } } });
      } else if (msg.method === 'Page.captureScreenshot') { clips.push(msg.params.clip); reply({ data: 'AAAA' }); }
      else reply({});
    }
  });
  const page = await capturePage('https://acme.test/', { browser: '/fake/edge', spawnImpl: (bin, args) => { assert.ok(args.includes('--remote-debugging-pipe')); return child; } });
  assert.deepEqual(clips.map((c) => [c.y, c.height]), [[0, 1100], [1100, 1100], [2200, 400]]);
  assert.equal(page.sections.length, 3);
  const text = formatPage(page, { described: [{ index: 1, total: 3, top: 0, bottom: 1100, imageId: 'image_1', by: 'Gemini / gemini-3-flash-preview', text: 'Hero with indigo Start button.' }] });
  for (const want of ['Title: Acme', 'H1 @y120: Build faster', 'background #4f46e5', 'Inter', '--brand: #4f46e5', 'Screenshot, section 1 of 3 (page pixels 0-1100), imageId=image_1', 'Hero with indigo Start button.']) assert.ok(text.includes(want), want);
  assert.ok(!text.includes('## HTML'));
  assert.ok(formatPage({ ...page, html: '<main>x</main>' }, { includeHtml: true }).includes('<main>x</main>'));
  // Errors from the browser reject the pending call instead of hanging.
  const a = new PassThrough(); const b = new PassThrough();
  const cdp = cdpOverPipe(a, b);
  const p = cdp.send('Page.navigate', { url: 'x' });
  b.write(`${JSON.stringify({ id: 1, error: { message: 'Cannot navigate' } })}\0`);
  await assert.rejects(p, /Cannot navigate/);
});
