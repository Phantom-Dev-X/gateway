import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

test('archived message IDs and substring searches are served from the rebuilt index', async () => {
  const temp = fs.mkdtempSync(path.resolve('.test-memory-index-'));
  try {
    fs.mkdirSync(path.join(temp, 'src', 'utils'), { recursive: true });
    fs.mkdirSync(path.join(temp, 'data'));
    fs.writeFileSync(path.join(temp, 'package.json'), '{"type":"module"}');
    fs.copyFileSync(path.resolve('src/utils/memoryArchive.js'), path.join(temp, 'src/utils/memoryArchive.js'));

    const { saveSnapshot, recallMemory } = await import(pathToFileURL(path.join(temp, 'src/utils/memoryArchive.js')).href);
    let targetId;
    for (let i = 0; i < 5; i++) {
      const id = saveSnapshot({
        kind: 'mem',
        key: `task-${i}`,
        content: [{ role: 'user', content: i === 2 ? 'Find prefixuniqueauthneedleSuffix in this archived discussion.' : `Old discussion ${i}` }],
        meta: { files: [`src/file-${i}.js`] }
      });
      if (i === 2) targetId = id;
    }

    assert.equal(recallMemory({ id: targetId })[0].id, targetId);
    assert.ok(recallMemory({ query: 'uniqueauthneedle' }).some((entry) => entry.id === targetId));
    assert.ok(recallMemory({ query: 'authneedleSuffix in this' }).some((entry) => entry.id === targetId));
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});
