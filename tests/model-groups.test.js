// 0.16.30: weak free models leave OPUS (schema 7), and the dashboard can move or remove models.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

function tempGateway(config) {
  const temp = fs.mkdtempSync(path.resolve('.test-model-groups-'));
  fs.cpSync(path.resolve('src'), path.join(temp, 'src'), { recursive: true });
  fs.writeFileSync(path.join(temp, 'package.json'), '{"type":"module"}');
  fs.mkdirSync(path.join(temp, 'data'));
  if (config) fs.writeFileSync(path.join(temp, 'data', 'config.json'), JSON.stringify(config));
  return temp;
}

test('schema 7 removes exactly the weak free models from OPUS of an existing config; the defaults no longer have them', async () => {
  const temp = tempGateway({
    schemaVersion: 6,
    keys: [],
    groups: {
      OPUS: [
        { id: 'opus-1', providerId: 'gemini', modelId: 'gemini-3-flash-preview', displayName: 'Gemini', enabled: true },
        { id: 'opus-3', providerId: 'openrouter', modelId: 'nvidia/nemotron-3-ultra-550b-a55b:free', displayName: 'Free Nemotron', enabled: true },
        { id: 'opus-kilo-main', providerId: 'kilo', modelId: 'particle-ai/particle-1:free', displayName: 'Particle', enabled: true },
        { id: 'opus-kilo-backup', providerId: 'kilo', modelId: 'nvidia/nemotron-3-ultra-550b-a55b:free', displayName: 'Kilo Nemotron', enabled: true },
        { id: 'opus-nvidia-main', providerId: 'nvidia', modelId: 'nvidia/nemotron-3-ultra-550b-a55b', displayName: 'NVIDIA Nemotron', enabled: true }
      ],
      SONNET: [{ id: 's-free', providerId: 'openrouter', modelId: 'nvidia/nemotron-3-ultra-550b-a55b:free', displayName: 'Kept in SONNET', enabled: true }],
      HAIKU: []
    },
    customProviders: []
  });
  try {
    const store = await import(pathToFileURL(path.join(temp, 'src/config/store.js')).href);
    const { DEFAULT_GROUPS } = await import(pathToFileURL(path.join(temp, 'src/config/providers.js')).href);
    const groups = store.getGroups();
    assert.deepEqual(groups.OPUS.map((m) => m.id), ['opus-1', 'opus-nvidia-main']);
    assert.deepEqual(groups.SONNET.map((m) => m.id), ['s-free'], 'only OPUS is changed');
    assert.equal(JSON.parse(fs.readFileSync(path.join(temp, 'data', 'config.json'), 'utf8')).schemaVersion, 7);
    assert.ok(!DEFAULT_GROUPS.OPUS.some((m) => /:free$/.test(m.modelId) && (m.providerId === 'openrouter' || m.providerId === 'kilo')));
    // Added back by hand after the migration: it stays (the migration runs once).
    store.addModelToGroup('OPUS', { providerId: 'kilo', modelId: 'particle-ai/particle-1:free' });
    assert.ok(store.getGroups().OPUS.some((m) => m.modelId === 'particle-ai/particle-1:free'));
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('move a model between plans (before the Groq workers, no duplicates) and remove it completely', async () => {
  const temp = tempGateway({
    schemaVersion: 7,
    keys: [],
    groups: {
      OPUS: [{ id: 'o1', providerId: 'gemini', modelId: 'g', displayName: 'G', enabled: true }, { id: 'o2', providerId: 'mistral', modelId: 'm', displayName: 'M', enabled: false, contextWindow: 64000 }],
      SONNET: [{ id: 's1', providerId: 'cohere', modelId: 'c', displayName: 'C', enabled: true }, { id: 'sw', providerId: 'groq', modelId: 'w', displayName: 'Worker', enabled: true }],
      HAIKU: [{ id: 'h1', providerId: 'gemini', modelId: 'G', displayName: 'Same as o1', enabled: true }]
    },
    customProviders: []
  });
  try {
    const store = await import(pathToFileURL(path.join(temp, 'src/config/store.js')).href);
    const r = store.moveModelToGroup('OPUS', 'o2', 'SONNET');
    assert.equal(r.duplicate, false);
    let g = store.getGroups();
    assert.deepEqual(g.OPUS.map((m) => m.id), ['o1']);
    assert.deepEqual(g.SONNET.map((m) => m.id), ['s1', 'o2', 'sw'], 'main models go before the Groq workers');
    assert.equal(g.SONNET[1].contextWindow, 64000, 'settings are kept');
    assert.equal(g.SONNET[1].enabled, false);
    // Already in the target: only removed from the source.
    const dup = store.moveModelToGroup('OPUS', 'o1', 'HAIKU');
    assert.equal(dup.duplicate, true);
    g = store.getGroups();
    assert.deepEqual(g.OPUS, []);
    assert.deepEqual(g.HAIKU.map((m) => m.id), ['h1']);
    assert.throws(() => store.moveModelToGroup('SONNET', 's1', 'SONNET'), /already in that group/);
    assert.throws(() => store.moveModelToGroup('SONNET', 's1', 'GPT'), /Unknown group/);
    assert.throws(() => store.moveModelToGroup('SONNET', 'nope', 'HAIKU'), /not in this group/);
    const removed = store.removeModelFromGroup('SONNET', 's1');
    assert.equal(removed.id, 's1');
    assert.deepEqual(store.getGroups().SONNET.map((m) => m.id), ['o2', 'sw']);
    assert.throws(() => store.removeModelFromGroup('SONNET', 's1'), /not in this group/);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});
