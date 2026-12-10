// Several chats at once (0.16.29): the queue rules, the playback buffer, what other chats changed,
// per-chat "seen" file versions, and which empty chats the chat list keeps.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const esbuild = require('esbuild');

let root = fs.mkdtempSync(path.join(os.tmpdir(), 'kairo-chats-'));
let active;
const vscode = {
  Uri: { file: p => ({ fsPath: p }) },
  Range: class { constructor(start, end) { this.start = start; this.end = end; } },
  WorkspaceEdit: class { replace(uri, range, text) { this.uri = uri; this.text = text; } },
  workspace: {
    get workspaceFolders() { return [{ uri: { fsPath: root } }]; }, textDocuments: [],
    async openTextDocument(uri) {
      let content = fs.readFileSync(uri.fsPath, 'utf8');
      active = { uri, isDirty: false, getText: () => content, positionAt: n => n,
        setText(value) { content = value; }, async save() { fs.writeFileSync(uri.fsPath, content); return true; } };
      return active;
    },
    async applyEdit(edit) { active.setText(edit.text); return true; },
  },
};
const old = Module._load; Module._load = function (r, p, i) { return r === 'vscode' ? vscode : old.call(this, r, p, i); };
function bundle(contents, name) {
  const code = esbuild.buildSync({ stdin: { contents, resolveDir: path.resolve('.'), loader: 'ts' }, bundle: true, write: false, platform: 'node', format: 'cjs', external: ['vscode'] }).outputFiles[0].text;
  const m = new Module(path.resolve(`tests/${name}.cjs`), module); m.filename = path.resolve(`tests/${name}.cjs`); m.paths = module.paths; m._compile(code, m.filename);
  return m.exports;
}
const runs = bundle('export * from "./src/host/chatRuns";', 'chat-runs-bundle');
const tools = bundle('export * from "./src/tools/index"; export * from "./src/tools/runContext";', 'chat-tools-bundle');
const { ChatStore } = bundle('export * from "./src/host/chatStore";', 'chat-store-bundle');

const q = (id, chatId, mode, kind = 'send') => ({ id, chatId, mode, kind, text: id, attachments: [], model: 'SONNET', createdAt: 0 });

test('queue: one message per chat, at most one that changes files, none while another chat changes files', () => {
  const queue = [q('b1', 'A', 'build'), q('b2', 'B', 'build'), q('t1', 'C', 'teach'), q('a2', 'A', 'teach'), q('p1', 'D', 'plan', 'executePlan')];
  const free = () => true;
  assert.deepEqual(runs.startable(queue, free, false).map(x => x.id), ['b1', 't1']);
  // Another chat is changing files: only reading messages start.
  assert.deepEqual(runs.startable(queue, free, true).map(x => x.id), ['t1']);
  // A busy chat holds back all of its messages (in order), the others go on.
  assert.deepEqual(runs.startable(queue, id => id !== 'A', false).map(x => x.id), ['b2', 't1']);
  assert.equal(runs.changesFiles({ kind: 'executePlan', mode: 'plan' }), true);
  assert.equal(runs.changesFiles({ kind: 'send', mode: 'teach' }), false);
});

test('playback buffer merges streamed text and leaves out toasts and token counts', () => {
  const buf = { id: 'r', from: 3, events: [] };
  for (const e of [{ type: 'assistantDelta', text: 'Hel' }, { type: 'assistantDelta', text: 'lo' }, { type: 'toast', text: 'x' }, { type: 'usage', total: 5 },
    { type: 'terminalOutput', callId: 'c', chunk: 'a' }, { type: 'terminalOutput', callId: 'c', chunk: 'b' }, { type: 'terminalOutput', callId: 'd', chunk: 'z' }]) runs.keepEvent(buf, e);
  assert.deepEqual(buf.events, [{ type: 'assistantDelta', text: 'Hello' }, { type: 'terminalOutput', callId: 'c', chunk: 'ab' }, { type: 'terminalOutput', callId: 'd', chunk: 'z' }]);
  // The original events are not changed by merging.
  const first = { type: 'thinkingDelta', text: 'a' }; const b2 = { id: 'r', from: 0, events: [] };
  runs.keepEvent(b2, first); runs.keepEvent(b2, { type: 'thinkingDelta', text: 'b' });
  assert.equal(first.text, 'a'); assert.equal(b2.events[0].text, 'ab');
});

test('changes by others: this chat\'s own changes and older ones are left out; grouped per file with who did it', () => {
  const titles = { A: 'Fix login', B: 'Bank page' };
  const records = [
    { path: 'src/a.ts', ts: 5, source: 'ai', chatId: 'B' },
    { path: 'src/a.ts', ts: 8, source: 'human' },
    { path: 'src/b.ts', ts: 9, source: 'ai', chatId: 'A' },
    { path: 'src/c.ts', ts: 1, source: 'ai', chatId: 'B' },
    { path: 'src/d.ts', ts: 7, source: 'external' },
  ];
  const list = runs.changesByOthers(records, 'A', 2, id => titles[id]);
  assert.deepEqual(list, [
    { path: 'src/a.ts', who: ['chat “Bank page”', 'you'], count: 2 },
    { path: 'src/d.ts', who: ['a tool outside Kairo'], count: 1 },
  ]);
  assert.deepEqual(runs.changesByOthers(records, 'A', 2, id => titles[id], { onlyChats: true }).map(c => c.path), ['src/a.ts']);
  assert.deepEqual(runs.changesByOthers(records, 'A', 2, id => titles[id], { paths: new Set(['src/d.ts']) }).map(c => c.path), ['src/d.ts']);
  const text = runs.planConflictText(list);
  assert.match(text, /src\/a\.ts — by chat “Bank page” and you \(2 changes\)/);
  assert.match(text, /Rethink/); assert.match(text, /Run anyway/);
  assert.match(runs.rethinkMessage(list), /do not undo them/);
  assert.equal(runs.otherChatsNote([], new Set()), '');
  assert.match(runs.otherChatsNote(list, new Set(['src/a.ts'])), /src\/a\.ts .*← this chat changed it before/);
});

test('notes for chats running beside the one that changes files', () => {
  const w = { title: 'Fix login', task: 'fix the login form', changed: ['src/login.ts'], planned: ['src/auth.ts'] };
  assert.match(runs.busyWriterNote(w, 'plan'), /Avoid planning edits to these files/);
  assert.match(runs.busyWriterNote(w, 'plan'), /src\/login\.ts/);
  assert.match(runs.busyWriterNote(w, 'teach'), /may change while you explain/);
  assert.match(runs.busyWriterNote(w, 'build'), /runs after it/);
});

test('plan files and live state', () => {
  assert.deepEqual(runs.planFiles(JSON.stringify({ stages: [{ files: ['./src/a.ts', 'src\\b.ts'] }, { files: ['src/a.ts'] }, {}] })), ['src/a.ts', 'src/b.ts']);
  assert.deepEqual(runs.planFiles('not json'), []);
  assert.deepEqual(runs.planFiles(null), []);
  assert.equal(runs.liveState({ running: true, needsYou: true, queued: 0 }), 'needs');
  assert.equal(runs.liveState({ running: true, needsYou: false, queued: 2 }), 'running');
  assert.equal(runs.liveState({ running: false, needsYou: false, queued: 2 }), 'queued');
  assert.equal(runs.liveState({ running: false, needsYou: false, queued: 0 }), undefined);
});

test('each chat has its own record of the files it read: no blind overwrite of a file only another chat read', async () => {
  fs.writeFileSync(path.join(root, 'f.txt'), 'one\n');
  const run = (name, args) => tools.executeTool(name, JSON.stringify(args), async () => '', 'http://localhost:4000');
  const a = { chatId: 'A', seen: tools.newSeenScope() }, b = { chatId: 'B', seen: tools.newSeenScope() };
  await tools.runWithContext(a, () => run('read_file', { path: 'f.txt' }));
  let r = await tools.runWithContext(b, () => run('write_file', { path: 'f.txt', content: 'from B\n' }));
  assert.equal(r.ok, false); assert.match(r.output, /Read it first/);
  await tools.runWithContext(b, () => run('read_file', { path: 'f.txt' }));
  r = await tools.runWithContext(b, () => run('write_file', { path: 'f.txt', content: 'from B\n' }));
  assert.equal(r.ok, true);
  // A read the old version: B's change must be read before A may overwrite the file.
  r = await tools.runWithContext(a, () => run('write_file', { path: 'f.txt', content: 'from A\n' }));
  assert.equal(r.ok, false); assert.match(r.output, /changed after you last read it/);
  assert.equal(fs.readFileSync(path.join(root, 'f.txt'), 'utf8'), 'from B\n');
  // A restore (outside any chat) makes every chat read the file again.
  tools.forgetSeen(path.join(root, 'f.txt'));
  r = await tools.runWithContext(b, () => run('write_file', { path: 'f.txt', content: 'again\n' }));
  assert.equal(r.ok, false);
  tools.dropSeenScope(a.seen); tools.dropSeenScope(b.seen);
});

test('chat list keeps empty chats only while something runs or waits in them; leaving an empty idle chat drops it', () => {
  const data = {}; const mem = { get: (k, f) => data[k] ?? f, update: async (k, v) => { data[k] = v; } };
  const s = new ChatStore(mem);
  const first = s.current();
  const queued = s.createDetached('Queued build message');
  assert.equal(s.current().id, first.id, 'a detached chat is not opened');
  assert.deepEqual(s.list().map(c => c.id), []);
  assert.deepEqual(s.list(id => id === queued.id).map(c => c.id), [queued.id]);
  // Leaving the empty first chat drops it, unless something keeps it.
  s.select(queued.id, () => false);
  assert.equal(s.get(first.id), undefined);
  const busy = s.create();
  s.select(queued.id, id => id === busy.id);
  assert.ok(s.get(busy.id), 'a running empty chat is kept');
  // A chat with events still to play back is not empty.
  const bg = s.createDetached('Background');
  bg.pending = { id: 'r1', from: 0, events: [{ type: 'assistantDelta', text: 'hi' }] };
  assert.ok(s.list().some(c => c.id === bg.id));
});

test('saved after-turn reviews stay per-chat, and unfinished reviews are marked interrupted after restart', () => {
  const saved = { activeId: 'A', chats: [
    { id: 'A', title: 'one', updatedAt: 1, entries: [], messages: [], turnReviews: [{ turnId: 'ta', status: 'running' }] },
    { id: 'B', title: 'two', updatedAt: 1, entries: [], messages: [], turnReviews: [{ turnId: 'tb', status: 'done', verdict: 'ok', summary: 'Limited context.', issues: [] }] },
  ] };
  const store = new ChatStore({ get: () => structuredClone(saved), update: async () => {} });
  assert.equal(store.get('A').turnReviews[0].status, 'error');
  assert.match(store.get('A').turnReviews[0].error, /interrupted/);
  assert.equal(store.get('B').turnReviews[0].verdict, 'ok');
  assert.equal(store.get('B').turnReviews[0].turnId, 'tb');
});
