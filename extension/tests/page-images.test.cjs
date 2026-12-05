const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const esbuild = require('esbuild');
const code = esbuild.buildSync({ entryPoints: [path.resolve('src/agent/pageImages.ts')], bundle: true, write: false, platform: 'node', format: 'cjs' }).outputFiles[0].text;
const mod = { exports: {} }; new Function('module', 'exports', 'require', code)(mod, mod.exports, require);
const { pageImageRefs, fetchedUrl } = mod.exports;
const id = (c) => `image_${c.repeat(64)}`;

test('fetch_url screenshots: section image IDs are found in order, deduplicated, capped at 4', () => {
  const out = [
    'URL: https://example.com', '## Structure', 'imageId=' + id('9') + ' mentioned in text is ignored',
    `## Screenshot, section 1 of 3 (page pixels 0-1100), imageId=${id('a')}, described by gemini\nTEXT…`,
    '## Screenshot, section 2 of 3 (page pixels 1100-2200)\n(This section could not be turned into text: timeout)',
    `## Screenshot, section 3 of 3 (page pixels 2200-2950), imageId=${id('b')}, described by groq\nTEXT…`,
    `## Screenshot, section 3 of 3 (page pixels 2200-2950), imageId=${id('b')}`,
  ].join('\n\n');
  assert.deepEqual(pageImageRefs(out), [
    { id: id('a'), caption: 'Section 1 of 3 · 0–1100 px' },
    { id: id('b'), caption: 'Section 3 of 3 · 2200–2950 px' },
  ]);
  const many = [1, 2, 3, 4, 5].map((n) => `## Screenshot, section ${n} of 5 (page pixels 0-1), imageId=${id(String(n))}`).join('\n');
  assert.equal(pageImageRefs(many).length, 4);
});

test('fetch_url screenshots: simple-reader fallback and the URL title', () => {
  assert.deepEqual(pageImageRefs(`Screenshot of the top 900 px (imageId=${id('c')}, described by x):\n…`), [{ id: id('c'), caption: 'Top 900 px' }]);
  assert.deepEqual(pageImageRefs('no screenshots here'), []);
  assert.equal(fetchedUrl('{"url":"https://stripe.com/pricing","screenshot":true}'), 'https://stripe.com/pricing');
  assert.equal(fetchedUrl('not json'), '');
});
