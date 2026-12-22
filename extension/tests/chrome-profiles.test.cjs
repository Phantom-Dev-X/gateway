// Batch 3 foundation: Chrome profile discovery, launching, and link-session matching.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const Module = require('node:module');
const esbuild = require('esbuild');

function load(entry, name) {
  const code = esbuild.buildSync({ entryPoints: [path.resolve(entry)], bundle: true, write: false, platform: 'node', format: 'cjs', external: ['vscode'] }).outputFiles[0].text;
  const m = new Module(path.resolve(`tests/${name}.cjs`), module); m.filename = path.resolve(`tests/${name}.cjs`); m.paths = module.paths; m._compile(code, m.filename); return m.exports;
}

const { chromeUserDataDir, listChromeProfiles, chromeExecutable, openChromeProfile, LinkSession } = load('src/host/chromeProfiles.ts', 'chrome-profiles-bundle');

function fakeUserData(root, profiles) {
  for (const [dir, name] of profiles) {
    fs.mkdirSync(path.join(root, dir), { recursive: true });
    if (name !== null) {
      fs.writeFileSync(path.join(root, dir, 'Preferences'), JSON.stringify({ profile: { name } }));
    }
  }
}

test('profile discovery lists profiles in order with their Chrome names', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kairo-chrome-'));
  try {
    fakeUserData(root, [['Default', 'Personal'], ['Profile 2', 'Worker B'], ['Profile 1', 'Boss'], ['Profile 10', 'Worker C']]);
    const list = listChromeProfiles(root);
    assert.deepEqual(list.map((p) => p.dir), ['Default', 'Profile 1', 'Profile 2', 'Profile 10']);
    assert.deepEqual(list.map((p) => p.name), ['Personal', 'Boss', 'Worker B', 'Worker C']);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('profile discovery survives missing folders and broken Preferences', () => {
  assert.deepEqual(listChromeProfiles(null), []);
  const missing = path.join(os.tmpdir(), 'kairo-no-such-dir-' + Date.now());
  assert.deepEqual(listChromeProfiles(missing), []);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kairo-chrome-'));
  try {
    fs.mkdirSync(path.join(root, 'Profile 1'), { recursive: true }); // no Preferences at all
    const list = listChromeProfiles(root);
    assert.equal(list.length, 1);
    assert.equal(list[0].name, 'Profile 1', 'falls back to the folder name');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('userDataDir points at the right OS location', () => {
  assert.match(chromeUserDataDir('win32', { LOCALAPPDATA: 'C:\\Users\\x\\AppData\\Local' }), /Google[\\\/]Chrome[\\\/]User Data$/);
  assert.match(chromeUserDataDir('darwin', {}, '/home/x'), /Application Support\/Google\/Chrome$/);
  assert.match(chromeUserDataDir('linux', {}, '/home/x'), /\.config\/google-chrome$/);
});

test('chromeExecutable picks the first existing candidate; openChromeProfile spawns it', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kairo-chrome-bin-'));
  try {
    const fake = path.join(root, 'chrome');
    fs.writeFileSync(fake, '#!/bin/sh\nexit 0\n'); fs.chmodSync(fake, 0o755);
    assert.equal(chromeExecutable('linux', {}, '/none', [path.join(root, 'nope'), fake]), fake);
    assert.equal(chromeExecutable('linux', {}, '/none', [path.join(root, 'nope')]), null);
    const child = openChromeProfile('Profile 3', 'https://chat.deepseek.com/', fake);
    assert.ok(child, 'the profile window spawns');
    const missing = openChromeProfile('Profile 3', 'https://chat.deepseek.com/', null);
    assert.equal(missing, null);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('LinkSession matches each account only once (heartbeats repeat)', () => {
  const s = new LinkSession(['known-1']);
  assert.equal(s.observe('known-1'), null, 'already-linked accounts are ignored');
  assert.equal(s.observe('new-2'), 'new-2', 'the first sighting links');
  assert.equal(s.observe('new-2'), null, 'and only once');
  assert.equal(s.observe(null), null);
  assert.equal(s.observe('new-3'), 'new-3');
});

/* ---------------- names, and who is allowed to pair ---------------- */

test('profile names come from Local State first, then Preferences, then the folder', () => {
  const os = require('node:os');
  const fsx = require('node:fs');
  const pathx = require('node:path');
  const dir = fsx.mkdtempSync(pathx.join(os.tmpdir(), 'kairo-profiles-'));
  for (const p of ['Default', 'Profile 1', 'Profile 2']) fsx.mkdirSync(pathx.join(dir, p), { recursive: true });
  // Local State names two of them; Profile 2 only has Preferences; nothing else will be found.
  fsx.writeFileSync(pathx.join(dir, 'Local State'), JSON.stringify({ profile: { info_cache: {
    Default: { name: 'Work' },
    'Profile 1': { name: 'Client A' },
  } } }));
  fsx.writeFileSync(pathx.join(dir, 'Profile 2', 'Preferences'), JSON.stringify({ profile: { name: 'Client B' } }));
  const list = listChromeProfiles(dir);
  const byDir = Object.fromEntries(list.map((p) => [p.dir, p.name]));
  assert.equal(byDir['Default'], 'Work');
  assert.equal(byDir['Profile 1'], 'Client A');
  assert.equal(byDir['Profile 2'], 'Client B');
  // With nothing readable at all, the folder name is still better than an empty label.
  const bare = fsx.mkdtempSync(pathx.join(os.tmpdir(), 'kairo-bare-'));
  fsx.mkdirSync(pathx.join(bare, 'Profile 3'));
  assert.equal(listChromeProfiles(bare)[0].name, 'Profile 3');
});

test('only a login echoing this step’s nonce may pair a profile', () => {
  const nonce = load('src/host/linkNonce.ts', 'kairo-link-nonce');
  assert.equal(nonce.acceptsLink('abc123', 'abc123'), true);
  assert.equal(nonce.acceptsLink('abc123', 'def456'), false, 'another profile\'s heartbeat');
  assert.equal(nonce.acceptsLink('abc123', ''), false, 'an old bridge with no nonce');
  assert.equal(nonce.acceptsLink('', 'whatever'), true, 'no nonce issued yet: nothing to match');
});
