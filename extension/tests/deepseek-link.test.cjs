// Offline: the LINKING flow and what happens to a profile when DeepSeek pushes back
// (captcha / invalidated login). Mocked network; real pool, rotator and connection code.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const Module = require('node:module');
const esbuild = require('esbuild');

const code = esbuild.buildSync({
  stdin: { contents: `
    export { deepseekRotator } from "./src/gateway/deepseek-rotation";
    export { deepseekAccounts } from "./src/gateway/deepseek-accounts";
    export { dsHash } from "./src/gateway/deepseek";
    export { listChromeProfiles, chromeUserDataDir, LinkSession } from "./src/host/chromeProfiles";
  `, resolveDir: process.cwd(), loader: 'ts' },
  bundle: true, write: false, platform: 'node', format: 'cjs', external: ['vscode', 'child_process'],
}).outputFiles[0].text;
const m = new Module(path.resolve('tests/link-bundle.cjs'), module);
m.filename = path.resolve('tests/link-bundle.cjs');
m.paths = module.paths;
m._compile(code, m.filename);
const { deepseekRotator, deepseekAccounts, dsHash, listChromeProfiles, LinkSession } = m.exports;

function freshPool() {
  const store = {
    data: new Map(),
    get(k, d) { return this.data.has(k) ? this.data.get(k) : d; },
    update(k, v) { this.data.set(k, v); return Promise.resolve(); },
  };
  deepseekAccounts.reset();
  deepseekAccounts.initialize(store);
  deepseekRotator.reset();
  deepseekRotator.restMs = 60_000;
  deepseekRotator.minIntervalMs = 0;
  return store;
}
const login = (n, token) => ({ token: token || `tok-${n}`, deviceId: `prof-${n}-0000`, hifLeim: 'h', shumeiDeviceId: `s-${n}` });

/* ---------------- finding the profiles on disk ---------------- */

test('Chrome profiles are found in numeric order with the names the user gave them', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kairo-chrome-'));
  fs.mkdirSync(path.join(root, 'Default'), { recursive: true });
  fs.writeFileSync(path.join(root, 'Default', 'Preferences'), JSON.stringify({ profile: { name: 'Main' } }));
  fs.mkdirSync(path.join(root, 'Profile 2'), { recursive: true });
  fs.writeFileSync(path.join(root, 'Profile 2', 'Preferences'), JSON.stringify({ profile: { name: 'Worker 1' } }));
  fs.mkdirSync(path.join(root, 'Profile 10'), { recursive: true });        // no Preferences at all
  fs.mkdirSync(path.join(root, 'Crashpad'), { recursive: true });          // not a profile

  const found = listChromeProfiles(root);
  assert.deepEqual(found.map((p) => p.dir), ['Default', 'Profile 2', 'Profile 10'], 'numeric order, Default first, junk ignored');
  assert.equal(found[0].name, 'Main', 'name comes from Preferences');
  assert.equal(found[1].name, 'Worker 1');
  assert.equal(found[2].name, 'Profile 10', 'falls back to the folder name when Preferences is missing');
  fs.rmSync(root, { recursive: true, force: true });
});

test('a missing Chrome folder is an empty list, not a crash', () => {
  assert.deepEqual(listChromeProfiles('/definitely/not/here'), []);
  assert.deepEqual(listChromeProfiles(null), []);
});

test('the wizard only counts each profile pairing ONCE (heartbeats repeat every few seconds)', () => {
  const s = new LinkSession(['already-linked']);
  assert.equal(s.observe('already-linked'), null, 'a pre-existing account is not a new link');
  assert.equal(s.observe('new-account'), 'new-account', 'a new account advances the wizard');
  assert.equal(s.observe('new-account'), null, 'its next heartbeat does not advance it again');
  assert.equal(s.observe(''), null);
  assert.equal(s.observe(null), null);
});

/* ---------------- linking several profiles ---------------- */

test('linking five profiles gives five accounts with their own labels and connections', () => {
  freshPool();
  const names = ['Main', 'Worker 1', 'Worker 2', 'Worker 3', 'Worker 4'];
  names.forEach((name, i) => {
    const id = deepseekAccounts.upsert(login(i + 1), { label: name });
    assert.ok(id, `profile ${name} linked`);
  });

  const list = deepseekAccounts.list();
  assert.equal(list.length, 5, 'five accounts, no duplicates');
  assert.deepEqual(list.map((a) => a.label), names, 'each keeps the Chrome profile name as its label');

  const conns = list.map((a) => deepseekAccounts.conn(a.id));
  assert.equal(new Set(conns).size, 5, 'each account has its OWN connection (own chats, own POW, own pacing)');
});

test('re-linking the same Chrome profile after a token rotation refreshes it in place', () => {
  freshPool();
  const first = deepseekAccounts.upsert(login(1, 'tok-old'), { label: 'Main' });
  const again = deepseekAccounts.upsert(login(1, 'tok-new'), { label: 'Main' });

  assert.equal(again, first, 'same profile = same account id');
  assert.equal(deepseekAccounts.list().length, 1, 'no ghost duplicate was minted');
  assert.equal(deepseekAccounts.list()[0].label, 'Main', 'the label survived the rotation');
});

/* ---------------- captcha: notified, out of the queue, and NOT revived by a heartbeat ---------------- */

test('a captcha parks the profile, tells the panel, and takes it out of the queue', () => {
  freshPool();
  const a = deepseekAccounts.upsert(login(1), { label: 'Main' });
  deepseekAccounts.upsert(login(2), { label: 'Worker 1' });

  let repaints = 0;
  const off = deepseekRotator.subscribe(() => { repaints++; });

  deepseekRotator.report(a, 'captcha', 'CHALLENGE_REQUIRED');

  assert.equal(deepseekRotator.blockKind(a), 'captcha', 'parked as a captcha, so the panel can show Solved');
  assert.ok(repaints > 0, 'the panel was notified immediately (no polling needed)');
  assert.equal(deepseekRotator.snapshot().find((s) => s.accountId === a).blocked, 'captcha', 'the snapshot carries the state');

  // Out of the ring: never handed a turn, never counted as an available profile.
  const picks = [];
  for (let i = 0; i < 6; i++) { const t = deepseekRotator.pick(); if (t) picks.push(t.accountId); }
  assert.ok(!picks.includes(a), 'the parked profile is never picked');
  assert.ok(deepseekRotator.hasAvailable(), 'the other profile keeps the run alive');
  off();
});

test('a bridge heartbeat does NOT quietly un-park a captcha profile', () => {
  freshPool();
  const a = deepseekAccounts.upsert(login(1), { label: 'Main' });
  deepseekRotator.report(a, 'captcha');
  assert.equal(deepseekRotator.blockKind(a), 'captcha');

  // The bridge posts its token every few seconds; upsert() treats that as "healthy again".
  for (let i = 0; i < 3; i++) deepseekAccounts.upsert(login(1), { label: 'Main' });

  assert.equal(deepseekRotator.blockKind(a), 'captcha', 'still parked — only the user can clear it');
  assert.equal(deepseekRotator.pick()?.accountId, undefined, 'and it is still not being handed work');
});

test('an invalidated login parks as "token" with instructions, not as a captcha', () => {
  freshPool();
  const a = deepseekAccounts.upsert(login(1), { label: 'Main' });
  deepseekRotator.report(a, 'auth', 'login expired');
  const view = deepseekRotator.snapshot().find((s) => s.accountId === a);
  assert.equal(view.blocked, 'token', 'the panel shows the paste-a-token flow, not Solved');
  assert.ok(!deepseekRotator.hasAvailable(), 'and it leaves the queue entirely');
});

test('a parked profile rejoins only when the user says Solved, and can then work again', () => {
  freshPool();
  const a = deepseekAccounts.upsert(login(1), { label: 'Main' });
  deepseekRotator.report(a, 'captcha');
  deepseekRotator.unblock(a);
  assert.equal(deepseekRotator.blockKind(a), null, 'un-parked');
  assert.equal(deepseekRotator.pick()?.accountId, a, 'and it is back in the ring immediately');
  const view = deepseekRotator.snapshot().find((s) => s.accountId === a);
  assert.equal(view.coolingUntil, 0, 'no leftover cool-down');
  assert.equal(view.blocked, null, 'and the panel no longer shows it parked');
});

test('one parked profile does not stall a queued turn — it waits for the survivor', async () => {
  freshPool();
  const a = deepseekAccounts.upsert(login(1), { label: 'Main' });
  const b = deepseekAccounts.upsert(login(2), { label: 'Worker 1' });
  deepseekRotator.report(a, 'captcha');
  deepseekRotator.restMs = 150;                       // b is merely resting, not parked
  deepseekRotator.report(b, 'ok');
  await deepseekRotator.waitForSlot(undefined, 3000);
  assert.ok(deepseekRotator.hasAvailable(), 'the queue resolved through the profile that was only resting');
});

test('when the LAST profile is parked the queue stops waiting and says what to do', async () => {
  freshPool();
  const a = deepseekAccounts.upsert(login(1), { label: 'Main' });
  deepseekRotator.report(a, 'captcha');
  await assert.rejects(() => deepseekRotator.waitForSlot(undefined, 2000), /captcha/i);
});

/* ---------------- POW after linking ---------------- */

test('linking does not burn a chat or a POW — a new profile is idle until its first turn', async () => {
  freshPool();
  const calls = { pow: 0, create: 0, completion: 0 };
  const a = deepseekAccounts.upsert(login(1), { label: 'Main' });
  const conn = deepseekAccounts.conn(a);
  conn.setFetch(async (url) => {
    const u = String(url);
    if (u.includes('create_pow_challenge')) { calls.pow++; return new Response('{}', { status: 500 }); }
    if (u.includes('chat_session/create')) { calls.create++; return new Response('{}', { status: 500 }); }
    calls.completion++;
    return new Response('{}', { status: 500 });
  });
  assert.deepEqual(calls, { pow: 0, create: 0, completion: 0 }, 'linking alone sends nothing to DeepSeek');
});
