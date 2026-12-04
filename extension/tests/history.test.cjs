// Change history, checkpoints/restore, retention, archive + recall, search index and turn math.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const esbuild = require('esbuild');

function load(entry, name) {
  const code = esbuild.buildSync({ entryPoints: [path.resolve(entry)], bundle: true, write: false, platform: 'node', format: 'cjs', external: ['vscode'] }).outputFiles[0].text;
  const m = new Module(path.resolve(`tests/${name}.cjs`), module); m.filename = path.resolve(`tests/${name}.cjs`); m.paths = module.paths; m._compile(code, m.filename);
  return m.exports;
}
const { ChangeStore } = load('src/store/changeStore.ts', 'kairo-changes-bundle');
const { ArchiveStore, estimateTokens } = load('src/store/archiveStore.ts', 'kairo-archive-bundle');
const { SearchIndex, tokenize } = load('src/store/searchIndex.ts', 'kairo-search-bundle');
const { sideBySide, unifiedDiff } = load('src/store/diff.ts', 'kairo-diff-bundle');
const turns = load('src/host/turns.ts', 'kairo-turns-bundle');

async function setup(windowMs) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kairo-ws-'));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kairo-hist-'));
  const store = new ChangeStore(dir, root, windowMs);
  await store.init();
  const write = async (rel, content) => {
    const abs = path.join(root, rel);
    if (content === null) await fsp.rm(abs, { force: true });
    else { await fsp.mkdir(path.dirname(abs), { recursive: true }); await fsp.writeFile(abs, content); }
  };
  const read = (rel) => { try { return fs.readFileSync(path.join(root, rel), 'utf8'); } catch { return null; } };
  /** Simulate a Kairo tool write (what the tools/index.ts observer reports). */
  const ai = async (rel, content, tool = 'edit_file') => {
    const before = await store.readDisk(rel);
    await write(rel, content);
    return store.recordAi(rel, before, content === null ? null : Buffer.from(content), tool);
  };
  /** Simulate a save in the editor. */
  const human = async (rel, content) => {
    const before = await store.readDisk(rel);
    await write(rel, content);
    return store.recordHumanSave(rel, before, Buffer.from(content));
  };
  const cp = (turnId, phase = 'before', chatId = 'c1') => store.checkpoint({ chatId, turnId, phase, label: turnId, historyLen: 0 });
  return { root, dir, store, write, read, ai, human, cp };
}

const ctx = { chatId: 'c1', turnId: 'tX', historyLen: 0 };

test('restoring a checkpoint returns every file to its exact state, including created and deleted files', async () => {
  const { store, write, read, ai, cp } = await setup();
  await write('a.txt', 'A0\n'); await write('gone.txt', 'keep me\n');
  const c0 = cp('t1');
  store.setContext({ chatId: 'c1', turnId: 't1', task: 'first' });
  await ai('a.txt', 'A1\n'); await ai('new.txt', 'N1\n', 'write_file'); await ai('gone.txt', null, 'run_command');
  const c1 = cp('t1', 'after');
  store.setContext({ chatId: 'c1', turnId: 't2', task: 'second' });
  await ai('a.txt', 'A2\n'); await ai('new.txt', 'N2\n');
  // Back to after request 1:
  let plan = await store.planRestore(c1.id);
  assert.deepEqual(plan.targets.map(t => t.path).sort(), ['a.txt', 'new.txt']);
  await store.applyRestore(plan, write, ctx);
  assert.equal(read('a.txt'), 'A1\n'); assert.equal(read('new.txt'), 'N1\n'); assert.equal(read('gone.txt'), null);
  // Back to before request 1:
  plan = await store.planRestore(c0.id);
  const res = await store.applyRestore(plan, write, ctx);
  assert.equal(read('a.txt'), 'A0\n'); assert.equal(read('new.txt'), null); assert.equal(read('gone.txt'), 'keep me\n');
  assert.equal(plan.humanPaths.length, 0);
  // The restore itself can be undone (state before the restore = after request 1 restore).
  const undo = await store.planRestore(res.undo.id);
  await store.applyRestore(undo, write, ctx);
  assert.equal(read('a.txt'), 'A1\n'); assert.equal(read('new.txt'), 'N1\n'); assert.equal(read('gone.txt'), null);
});

test('your edits are reported before a restore and can be kept; untracked disk edits are detected as drift', async () => {
  const { store, write, read, ai, human, cp } = await setup();
  await write('a.txt', 'v0\n'); await write('b.txt', 'b0\n');
  const c0 = cp('t1');
  await ai('a.txt', 'v1\n'); await ai('b.txt', 'b1\n');
  await human('a.txt', 'v1 + my fix\n');
  await write('b.txt', 'b1 changed by git\n'); // no record: another tool
  const plan = await store.planRestore(c0.id);
  assert.deepEqual(plan.humanPaths.sort(), ['a.txt', 'b.txt']);
  assert.deepEqual(plan.drift.map(d => d.path), ['b.txt']);
  const keep = await store.planRestore(c0.id, true);
  assert.deepEqual(keep.targets, []); assert.deepEqual(keep.skipped.sort(), ['a.txt', 'b.txt']);
  await store.applyRestore(plan, write, ctx);
  assert.equal(read('a.txt'), 'v0\n'); assert.equal(read('b.txt'), 'b0\n');
  // The untracked edit was recorded first, so undoing the restore brings it back.
  const undoCp = store.list({ source: 'restore' })[0];
  assert.ok(undoCp);
  const external = store.list({ source: 'external' });
  assert.equal(external.length, 1); assert.equal(external[0].path, 'b.txt');
});

test('revert only undoes changes whose result is still on disk; later edits are protected', async () => {
  const { store, write, read, ai, human } = await setup();
  await write('a.txt', 'a0\n'); await write('b.txt', 'b0\n');
  store.setContext({ chatId: 'c1', turnId: 't1', task: 'refactor' });
  const ra = await ai('a.txt', 'a1\n'); const rb = await ai('b.txt', 'b1\n');
  await human('b.txt', 'b1 + mine\n');
  const res = await store.revert([ra.id, rb.id], write, { ...ctx, label: 'refactor' });
  assert.deepEqual(res.reverted, ['a.txt']);
  assert.equal(res.conflicts.length, 1); assert.equal(res.conflicts[0].path, 'b.txt'); assert.match(res.conflicts[0].reason, /by you/);
  assert.equal(read('a.txt'), 'a0\n'); assert.equal(read('b.txt'), 'b1 + mine\n');
  assert.ok(res.undo);
});

test('consecutive saves merge into one record per file; a Kairo change or checkpoint closes the session', async () => {
  const { store, write, ai, human, cp } = await setup();
  await write('a.txt', '1\n');
  await human('a.txt', '1\n2\n'); await human('a.txt', '1\n2\n3\n');
  let recs = store.list({ path: 'a.txt' });
  assert.equal(recs.length, 1); assert.equal(recs[0].saves, 2); assert.equal(recs[0].added, 2);
  const unified = await store.unified(recs);
  assert.match(unified, /\+2\n\+3/);
  await human('b.txt', 'x\n'); // other file, same session
  await human('a.txt', '1\n2\n3\n4\n'); // something else was logged in between: new record, same session
  recs = store.list({ path: 'a.txt' });
  assert.equal(recs.length, 2); assert.equal(recs[0].sessionId, recs[1].sessionId);
  cp('t9');
  await human('a.txt', '5\n');
  assert.notEqual(store.list({ path: 'a.txt' })[0].sessionId, recs[0].sessionId);
  await ai('a.txt', 'ai\n');
  const groups = store.groups();
  assert.equal(groups[0].kind, 'ai');
  assert.ok(groups.some(g => g.kind === 'human' && g.files.length === 2), 'a.txt and b.txt edited in one session form one group');
  assert.deepEqual(store.humanSinceLastAi(), []);
  await human('a.txt', 'ai + me\n');
  assert.equal(store.humanSinceLastAi().length, 1);
});

test('a save that matches the last Kairo write is not recorded as your edit', async () => {
  const { store, ai } = await setup();
  await ai('a.txt', 'same\n');
  assert.equal(await store.recordHumanSave('a.txt', undefined, Buffer.from('same\n')), null);
  assert.equal(store.list().length, 1);
});

test('history persists across restarts (append-only log + merged-save updates)', async () => {
  const s = await setup();
  await s.write('a.txt', '0\n');
  const c = s.cp('t1');
  s.store.setContext({ chatId: 'c1', turnId: 't1', task: 'persist me' });
  await s.ai('a.txt', '1\n');
  await s.human('a.txt', '1\n2\n'); await s.human('a.txt', '1\n2\n3\n');
  await s.store.flush();
  const again = new ChangeStore(s.dir, s.root);
  await again.init();
  assert.equal(again.list().length, 2);
  assert.equal(again.list({ source: 'human' })[0].saves, 2);
  assert.equal(again.search('persist')[0].task, 'persist me');
  const plan = await again.planRestore(c.id);
  await again.applyRestore(plan, s.write, ctx);
  assert.equal(s.read('a.txt'), '0\n');
});

test('retention seals old checkpoints (no longer restorable), frees blobs and keeps later points working', async () => {
  const s = await setup();
  await s.write('a.txt', 'v0\n');
  const cps = [];
  for (let i = 1; i <= 6; i++) { cps.push(s.cp(`t${i}`)); await s.ai('a.txt', `v${i}\n`); }
  const before = await s.store.blobs.sizeOnDisk();
  const res = await s.store.prune({ maxCheckpoints: 3, maxDays: 30, maxBytes: 1e9 });
  assert.equal(res.sealedCheckpoints, 3);
  assert.ok(res.freedBytes > 0 && (await s.store.blobs.sizeOnDisk()) < before);
  assert.deepEqual(await s.store.planRestore(cps[0].id), { sealed: true });
  assert.equal(s.store.isRestorable(s.store.getCheckpoint(cps[3].id)), true);
  await s.store.applyRestore(await s.store.planRestore(cps[3].id), s.write, ctx);
  assert.equal(s.read('a.txt'), 'v3\n');
  // Survives a restart.
  await s.store.flush();
  const again = new ChangeStore(s.dir, s.root); await again.init();
  assert.deepEqual(await again.planRestore(cps[1].id), { sealed: true });
  assert.ok(await again.planRestore(cps[4].id));
});

test('approved (completed) tasks can be sealed early; protected blobs from other stores survive', async () => {
  const s = await setup();
  await s.write('a.txt', '0\n');
  const old = s.cp('t1', 'before', 'done-chat'); await s.ai('a.txt', '1\n');
  const keep = s.cp('t2', 'before', 'open-chat'); await s.ai('a.txt', '2\n');
  const shared = await s.store.blobs.put('archived conversation');
  await s.store.prune({ maxCheckpoints: 100, maxDays: 30, maxBytes: 1e9 }, (c) => c.chatId !== 'done-chat', () => [shared]);
  assert.deepEqual(await s.store.planRestore(old.id), { sealed: true });
  assert.ok(await s.store.planRestore(keep.id));
  assert.equal((await s.store.blobs.get(shared)).toString(), 'archived conversation');
  await s.store.sealAll(() => [shared]);
  assert.equal(s.store.stats().records, 0);
  const fresh = s.cp('t3'); await s.ai('a.txt', '3\n');
  await s.store.applyRestore(await s.store.planRestore(fresh.id), s.write, ctx);
  assert.equal(s.read('a.txt'), '2\n', 'checkpoints made after clearing still restore');
});

test('side-by-side rows pair removed and added lines; unified diff is readable', () => {
  const a = Buffer.from('one\ntwo\nthree\nfour\n');
  const b = Buffer.from('one\nTWO\nthree\nfour\nfive\n');
  const { rows } = sideBySide(a, b);
  const changed = rows.find(r => r.left?.removed);
  assert.equal(changed.left.text, 'two'); assert.equal(changed.right.text, 'TWO'); assert.ok(changed.right.added);
  assert.ok(rows.some(r => r.right?.text === 'five' && !r.left));
  assert.match(unifiedDiff('x.txt', a, b), /--- a\/x.txt\n\+\+\+ b\/x.txt[\s\S]*-two\n\+TWO/);
  assert.equal(sideBySide(Buffer.from([0, 1, 2]), b).binary, true);
  assert.match(unifiedDiff('n.txt', null, b), /--- \/dev\/null/);
});

test('search index ranks exact terms, splits identifiers and matches prefixes', () => {
  const idx = new SearchIndex();
  idx.add('1', 'fixed the login validation in src/auth/loginForm.ts');
  idx.add('2', 'updated README badges');
  idx.add('3', 'validation of payment amounts');
  assert.equal(idx.search('login')[0].id, '1');
  assert.equal(idx.search('loginForm')[0].id, '1');
  assert.deepEqual(idx.search('valid').map(h => h.id).sort(), ['1', '3']);
  idx.remove('1');
  assert.equal(idx.search('login').length, 0);
  assert.ok(tokenize('src/auth/loginForm.ts').includes('auth'));
});

test('archive keeps full text in blobs, summarizes, and recall finds segments by meaning words', async () => {
  const s = await setup();
  const archive = new ArchiveStore(s.dir, s.store.blobs);
  await archive.init();
  const msgs = [
    { role: 'user', content: 'Why does the websocket reconnect loop spin forever?' },
    { role: 'assistant', content: null, tool_calls: [{ id: '1', type: 'function', function: { name: 'read_file', arguments: '{"path":"src/socket.ts"}' } }] },
    { role: 'tool', tool_call_id: '1', content: 'export function reconnect() { while(true) retry() }' },
    { role: 'assistant', content: 'The backoff timer is never awaited; I added exponential backoff with a 30s cap.' },
  ];
  const seg = await archive.archive('c1', msgs, 1, 1, { fromMsg: 0 });
  assert.equal(seg.toMsg, 4); assert.deepEqual(seg.files, ['src/socket.ts']);
  assert.match(seg.summary, /websocket reconnect/); assert.match(seg.summary, /exponential backoff/);
  const found = await archive.recall({ query: 'backoff timer', chatId: 'c1' });
  assert.match(found, new RegExp(seg.id)); assert.match(found, /never awaited/);
  const full = await archive.recall({ id: seg.id });
  assert.match(full, /while\(true\) retry/);
  const reloaded = new ArchiveStore(s.dir, s.store.blobs); await reloaded.init();
  assert.equal(reloaded.forChat('c1').length, 1);
  await reloaded.deleteChat('c1');
  const again = new ArchiveStore(s.dir, s.store.blobs); await again.init();
  assert.equal(again.forChat('c1').length, 0);
});

test('turn math: transcript cuts, archive cut points and thresholds', () => {
  const E = [
    { kind: 'user', text: 'one', attachments: [], turnId: 'a' }, { kind: 'assistant', text: 'r1' }, { kind: 'turnEnd', turnId: 'a', files: 0 },
    { kind: 'user', text: 'two', attachments: [], turnId: 'b' }, { kind: 'assistant', text: 'r2' }, { kind: 'turnEnd', turnId: 'b', files: 1 },
    { kind: 'user', text: 'three', attachments: [], turnId: 'c' }, { kind: 'error', text: 'stopped' },
  ];
  assert.equal(turns.cutEntries(E, 'b', 'before').length, 3);
  assert.equal(turns.cutEntries(E, 'b', 'after').length, 6);
  assert.equal(turns.cutEntries(E, 'c', 'after').length, 8);
  assert.equal(turns.cutEntries(E, 'zzz', 'before'), null);
  assert.equal(turns.rewindLength({ histStart: 4, histEnd: 9 }, 'before'), 4);
  assert.equal(turns.rewindLength({ histStart: 4 }, 'after'), null);
  const big = 'x'.repeat(4000);
  const msgs = [];
  for (let i = 0; i < 10; i++) msgs.push({ role: 'user', content: `q${i} ${big}` }, { role: 'assistant', content: null, tool_calls: [{ id: `c${i}`, type: 'function', function: { name: 'read_file', arguments: '{}' } }] }, { role: 'tool', tool_call_id: `c${i}`, content: big });
  const users = (from) => msgs.slice(from).filter(m => m.role === 'user').length;
  // Keeps exactly the last 7 requests, cutting at a request boundary.
  let cut = turns.chooseArchiveCut(msgs, 7);
  assert.equal(msgs[cut].role, 'user'); assert.equal(users(cut), 7); assert.equal(cut, 9);
  assert.equal(turns.chooseArchiveCut(msgs.slice(0, 21), 7), 0, '7 requests or fewer: nothing to archive');
  // Safety limit: when even the kept requests are too big, archive more but always keep the newest.
  cut = turns.chooseArchiveCut(msgs, 7, 6000);
  assert.ok(users(cut) < 7 && users(cut) >= 1 && msgs[cut].role === 'user');
  assert.equal(users(turns.chooseArchiveCut(msgs, 7, 10)), 1);
  assert.ok(estimateTokens(msgs.slice(cut)) < estimateTokens(msgs));
  assert.equal(turns.archiveThreshold(0, 128000), 108800);
  assert.equal(turns.archiveThreshold(0), 48000);
  assert.equal(turns.archiveThreshold(30000, 128000), 30000);
  const carry = turns.buildCarryover('Fix login', msgs.slice(0, 2), [], ['src/a.ts'], 'chat1');
  assert.match(carry, /Fix login/); assert.match(carry, /src\/a.ts/); assert.match(carry, /recall_history/);
});
