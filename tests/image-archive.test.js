import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { after } from 'node:test';
const temp = fs.mkdtempSync(path.resolve('.test-images-'));
fs.cpSync(path.resolve('src'), path.join(temp, 'src'), { recursive: true });
fs.writeFileSync(path.join(temp, 'package.json'), '{"type":"module"}');
const { analyzeImage, inspectImage, recallImage, recallImageNote, imageInspectionStatus, originalImage, findImages, deleteImage } = await import(pathToFileURL(path.join(temp, 'src/utils/imageArchive.js')).href);
after(() => fs.rmSync(temp, { recursive: true, force: true }));

const url = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0WkAAAAASUVORK5CYII=';
test('image cache analyzes once, indexes description, and re-inspects only on request', async () => {
  let calls = 0;
  const vision = async (_url, prompt) => { calls++; await new Promise(r => setTimeout(r, 5)); return prompt.startsWith('Provide a careful') ? 'The button says Save.' : 'Layout: blue navigation. Colors: estimated #1122aa. Text: Save.'; };
  const [a, b] = await Promise.all([analyzeImage({ dataUrl: url, filename: 'screen.png' }, vision), analyzeImage({ dataUrl: url, filename: 'screen.png' }, vision)]);
  try {
    assert.equal(a.imageId, b.imageId); assert.equal(calls, 1);
    assert.match(recallImage(a.imageId).summary, /blue navigation/);
    assert.ok(findImages('blue').some(item => item.imageId === a.imageId));
    assert.ok(findImages('blue navigation').some(item => item.imageId === a.imageId));
    assert.ok(fs.readFileSync(originalImage(a.imageId).path).length > 0);
    assert.equal(imageInspectionStatus(a.imageId, 'What does the button say?').cached, false);
    await assert.rejects(inspectImage(a.imageId, 'What does the button say?', { reason: 'Text is unclear', visionFn: vision }), /permission/);
    assert.equal(calls, 1);
    const first = await inspectImage(a.imageId, 'What does the button say?', { approved: true, reason: 'Text is unclear', visionFn: vision });
    const again = await inspectImage(a.imageId, 'What does the button say?', { visionFn: vision });
    assert.equal(first.answer, 'The button says Save.'); assert.equal(again.cached, true); assert.equal(calls, 2);
    assert.equal(recallImage(a.imageId).refinements[0].noteId, first.noteId);
    assert.equal(recallImageNote(first.noteId).question, 'What does the button say?');
    assert.match(recallImage(a.imageId).summary, /blue navigation/);
    assert.ok(findImages('button').some(item => item.imageId === a.imageId));
  } finally { deleteImage(a.imageId); }
  assert.equal(recallImage(a.imageId), null);
});
test('rejects malformed, mismatched or unsupported image data before making a vision call', async () => {
  let calls = 0; const vision = async () => { calls++; return 'bad'; };
  await assert.rejects(analyzeImage({ dataUrl: 'data:image/jpeg;base64,aGVsbG8=' }, vision));
  await assert.rejects(analyzeImage({ dataUrl: 'https://example.com/image.jpg' }, vision));
  await assert.rejects(analyzeImage({ dataUrl: 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=' }, vision));
  assert.equal(calls, 0);
});

test('HTTP image analysis, memory, original and inspection use the first ready model of the image chain (Groq here)', async () => {
  const { default: express } = await import('express');
  fs.mkdirSync(path.join(temp, 'data'), { recursive: true });
  fs.writeFileSync(path.join(temp, 'data', 'config.json'), JSON.stringify({ keys: [
    { id: 'test', providerId: 'groq', apiKey: 'fake-key', enabled: true, status: 'Active', label: 'test' }
  ], customProviders: [], groups: { OPUS: [], SONNET: [], HAIKU: [] } }));
  const { default: admin } = await import(pathToFileURL(path.join(temp, 'src/routes/admin.js')).href);
  const app = express(); app.use(express.json()); app.use('/api', admin);
  const server = app.listen(0, '127.0.0.1'); await new Promise(r => server.once('listening', r));
  const nativeFetch = globalThis.fetch; let calls = 0;
  globalThis.fetch = async (endpoint, opts) => {
    assert.match(String(endpoint), /api\.groq\.com/); calls++;
    const body = JSON.parse(opts.body);
    assert.equal(body.model, 'qwen/qwen3.8-27b');
    assert.match(body.messages[0].content[1].image_url.url, /^data:image\/png;base64,/);
    return new Response(JSON.stringify({ choices: [{ message: { content: 'Layout: violet card. Colors estimated #aa44cc.' } }] }), { status: 200 });
  };
  const base = `http://127.0.0.1:${server.address().port}/api`;
  try {
    const request = () => nativeFetch(`${base}/images/analyze`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ dataUrl: url, filename: 'design.png', provider: 'groq' }) });
    const first = await (await request()).json();
    const second = await (await request()).json();
    // Default path: describe, then the check pass (the only ready model checks itself here).
    assert.equal(calls, 2); assert.equal(first.cached, false); assert.equal(second.cached, true);
    assert.match(first.describedBy, /checked by/);
    const recalled = await (await nativeFetch(`${base}/memory?id=${first.imageId}`)).json();
    assert.match(recalled.entries[0].summary, /violet/);
    const searched = await (await nativeFetch(`${base}/memory?query=images%3Aviolet`)).json();
    assert.equal(searched.entries[0].imageId, first.imageId);
    const image = await nativeFetch(`${base}/images/${first.imageId}/original`);
    assert.equal(image.headers.get('content-type'), 'image/png');
    assert.equal(Buffer.from(await image.arrayBuffer()).toString('base64'), url.split(',')[1]);
    const secret = 'test-image-approval-secret-1234567890';
    process.env.IMAGE_INSPECTION_APPROVAL_SECRET = secret;
    const inspect = approved => nativeFetch(`${base}/images/${first.imageId}/inspect`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(approved ? { 'X-Image-Approval-Secret': secret } : {}) }, body: JSON.stringify({ question: 'What color is the card?', reason: 'The original description omitted its color.', approved: true }) });
    assert.equal((await inspect(false)).status, 403);
    assert.equal(calls, 2);
    const approved = await (await inspect(true)).json();
    assert.equal(approved.cached, false);
    assert.equal((await (await inspect(false)).json()).cached, true);
    assert.equal(calls, 3);
    delete process.env.IMAGE_INSPECTION_APPROVAL_SECRET;
    const originalDescription = await (await nativeFetch(`${base}/memory?id=${first.imageId}`)).json();
    assert.equal(originalDescription.entries[0].refinements[0].noteId, approved.noteId);
    const note = await (await nativeFetch(`${base}/memory?id=${approved.noteId}`)).json();
    assert.equal(note.entries[0].question, 'What color is the card?');
    assert.equal((await nativeFetch(`${base}/images/${first.imageId}/original`, { headers: { Origin: 'https://attacker.example' } })).status, 403);
    assert.equal((await nativeFetch(`${base}/images/${first.imageId}`, { method: 'DELETE' })).status, 200);
    assert.equal((await nativeFetch(`${base}/memory?id=${first.imageId}`)).status, 404);
  } finally { globalThis.fetch = nativeFetch; await new Promise(r => server.close(r)); }
});

test('image chain fails over across models and providers, and reports who described the image', async () => {
  fs.mkdirSync(path.join(temp, 'data'), { recursive: true });
  fs.writeFileSync(path.join(temp, 'data', 'config.json'), JSON.stringify({ keys: [
    { id: 'or', providerId: 'openrouter', apiKey: 'fake-key', enabled: true, status: 'Active' },
    { id: 'mi', providerId: 'mistral', apiKey: 'fake-key-2', enabled: true, status: 'Active' }
  ], customProviders: [], groups: { OPUS: [], SONNET: [], HAIKU: [] } }));
  const original = globalThis.fetch; const seen = [];
  globalThis.fetch = async (endpoint, opts) => {
    const body = JSON.parse(opts.body); const checking = body.messages[0].content[0].text.startsWith('You are checking');
    seen.push(`${checking ? 'check' : 'describe'} ${new URL(String(endpoint)).hostname} ${body.model}`);
    if (/openrouter/.test(String(endpoint))) return new Response(JSON.stringify({ error: { message: 'rate limited' } }), { status: 429 });
    return new Response(JSON.stringify({ choices: [{ message: { content: checking ? 'Screenshot of a form. TEXT: "Sign in". One green button.\n8. CHECK NOTES: No corrections needed.' : 'Screenshot of a form. TEXT: "Sign in". One green button.' } }] }), { status: 200 });
  };
  try {
    const image = await analyzeImage({ dataUrl: url, filename: 'button.png' });
    assert.deepEqual(seen, [
      'describe openrouter.ai nvidia/nemotron-3.5-super-vl:free', 'describe openrouter.ai google/gemma-4-31b-it:free', 'describe api.mistral.ai mistral-small-latest',
      // The check prefers other models, then falls back to the describer checking itself.
      'check openrouter.ai nvidia/nemotron-3.5-super-vl:free', 'check openrouter.ai google/gemma-4-31b-it:free', 'check api.mistral.ai mistral-small-latest'
    ]);
    assert.equal(image.provider, 'mistral'); assert.equal(image.model, 'mistral-small-latest');
    assert.match(image.describedBy, /mistral.*checked by.*mistral/i); assert.match(image.summary, /Sign in/); assert.match(image.summary, /CHECK NOTES/);
    assert.equal(image.checkedBy.providerId, 'mistral');
    deleteImage(image.imageId);
  } finally { globalThis.fetch = original; }
});

test('image chain: dashboard order and On/Off are respected; nothing ready gives a clear error', async () => {
  const store = await import(pathToFileURL(path.join(temp, 'src/config/store.js')).href);
  fs.writeFileSync(path.join(temp, 'data', 'config.json'), JSON.stringify({ keys: [
    { id: 'or', providerId: 'openrouter', apiKey: 'fake-key', enabled: true, status: 'Active' },
    { id: 'mi', providerId: 'mistral', apiKey: 'fake-key-2', enabled: true, status: 'Active' }
  ], customProviders: [], groups: { OPUS: [], SONNET: [], HAIKU: [] } }));
  const defaults = store.getVision();
  assert.equal(defaults[0].providerId, 'gemini');
  const reordered = [...defaults].sort((a, b) => (a.providerId === 'mistral' ? -1 : b.providerId === 'mistral' ? 1 : 0)).map((m) => (m.providerId === 'openrouter' ? { ...m, enabled: false } : m));
  store.updateVision(reordered);
  assert.equal(store.getVision()[0].providerId, 'mistral');
  assert.throws(() => store.updateVision([{ providerId: 'mistral' }]), /model/i);
  const original = globalThis.fetch; const seen = [];
  globalThis.fetch = async (endpoint, opts) => { seen.push(JSON.parse(opts.body).model); return new Response(JSON.stringify({ choices: [{ message: { content: 'A dark terminal window.' } }] }), { status: 200 }); };
  const other = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  try {
    const image = await analyzeImage({ dataUrl: other, filename: 'term.png' });
    assert.deepEqual(seen, ['mistral-small-latest', 'mistral-small-latest']); assert.equal(image.provider, 'mistral');
    deleteImage(image.imageId);
  } finally { globalThis.fetch = original; }
  store.updateVision(store.getVision().map((m) => ({ ...m, enabled: false })));
  await assert.rejects(analyzeImage({ dataUrl: other, filename: 'term.png' }), /No image model is ready/);
  assert.equal(store.resetVisionToDefault()[0].providerId, 'gemini');
});
