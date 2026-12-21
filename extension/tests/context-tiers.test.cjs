// 0.16.19: three-tier history (3 word for word / 4 detailed / older short), shortened command
// output with read_output, older results of a long request as one-line notes, load_tools.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const esbuild = require('esbuild');

let root = fs.mkdtempSync(path.join(os.tmpdir(), 'kairo-tiers-'));
const vscode = { workspace: { isTrusted: true, get workspaceFolders() { return [{ uri: { fsPath: root } }]; }, textDocuments: [] }, Uri: { file: p => ({ fsPath: p }) } };
const originalLoad = Module._load;
Module._load = function (request, parent, isMain) { return request === 'vscode' ? vscode : originalLoad.call(this, request, parent, isMain); };
function load(entry, name) {
  const code = esbuild.buildSync({ entryPoints: [path.resolve(entry)], bundle: true, write: false, platform: 'node', format: 'cjs', external: ['vscode'] }).outputFiles[0].text;
  const m = new Module(path.resolve(`tests/${name}.cjs`), module); m.filename = path.resolve(`tests/${name}.cjs`); m.paths = module.paths; m._compile(code, m.filename);
  return m.exports;
}
const out = load('src/tools/outputStore.ts', 'tiers-output-bundle');
const comp = load('src/agent/compaction.ts', 'tiers-compaction-bundle');
const defs = load('src/tools/definitions.ts', 'tiers-defs-bundle');
const turns = load('src/host/turns.ts', 'tiers-turns-bundle');
const { ArchiveStore, transcriptText } = load('src/store/archiveStore.ts', 'tiers-archive-bundle');
const { BlobStore } = load('src/store/blobStore.ts', 'tiers-blob-bundle');
const { RequestSummaries } = load('src/host/summaries.ts', 'tiers-summaries-bundle');
const loop = load('src/agent/loop.ts', 'tiers-loop-bundle');
const { AgentLoop, loadedToolNames } = loop;
const P = (o = {}) => ({ autoReads: true, autoEdits: true, autoTerminal: false, confirmDestructive: true, ...o });

/* ---------- command output ---------- */

test('command output: short output is sent whole; long output sends the end, a header with error lines, and is saved', () => {
  assert.equal(out.modelOutput('ok\n', 0, () => { throw new Error('not saved'); }), 'ok\n\n[exit code: 0]');
  assert.equal(out.modelOutput('', 1), '(no output)\n[exit code: 1]');
  const lines = Array.from({ length: 900 }, (_, i) => (i === 120 ? 'src/a.ts(4,2): error TS2304: Cannot find name x' : i === 300 ? 'Tests: 0 failed' : `line ${i + 1} ${'x'.repeat(30)}`));
  let saved = '';
  const text = out.modelOutput(lines.join('\n'), 2, (t) => { saved = t; return 'out_0123456789'; });
  assert.equal(saved, lines.join('\n'), 'the full output is saved');
  assert.match(text, /^\[Long output: 900 lines, \d+ characters\. Showing the last \d+ lines \(\d+–900\)\./);
  assert.match(text, /mention errors or failures: 121\./, 'error line listed; "0 failed" is not');
  assert.match(text, /saved as out_0123456789: call read_output/);
  assert.match(text, /line 900 x+\n\[exit code: 2\]$/);
  assert.ok(text.length < out.OUTPUT_TAIL_CHARS + 600, 'only the end is sent');
});

test('read_output views: line ranges, last N, find with context, block, whole text in parts', () => {
  const text = ['alpha', 'beta', '', 'gamma start', 'gamma error here', 'gamma end', '', 'delta', 'ERROR again'].join('\n');
  assert.match(out.viewText(text, { lines: '4-6' }, 'Output out_1'), /lines 4–6 of 9:\n4\| gamma start\n5\| gamma error here\n6\| gamma end$/);
  assert.match(out.viewText(text, { lines: '-2' }, 'X'), /lines 8–9 of 9:\n8\| delta\n9\| ERROR again$/);
  const found = out.viewText(text, { find: 'error', context: 0 }, 'X');
  assert.match(found, /"error" found on 2 lines of 9:\n5\| gamma error here\n   …\n9\| ERROR again/);
  assert.match(out.viewText(text, { block: 5 }, 'X'), /block around line 5 \(lines 4–6 of 9\)/);
  assert.match(out.viewText(text, { find: 'zzz' }, 'X'), /no line contains "zzz"/);
  assert.match(out.viewText(text, { lines: 'abc' }, 'X'), /lines must look like/);
  const big = Array.from({ length: 3000 }, (_, i) => `row ${i} ${'y'.repeat(20)}`).join('\n');
  const p1 = out.viewText(big, {}, 'Big');
  assert.match(p1, /part 1 of \d+; call again with part 2/);
  assert.match(out.viewText(big, { part: 2 }, 'Big'), /part 2 of/);
});

test('saved outputs round-trip through the output folder; bad ids are refused', () => {
  out.setOutputDir(path.join(root, 'outputs'));
  const id = out.saveOutput('hello\nworld');
  assert.match(id, /^out_[a-f0-9]{10}$/);
  assert.equal(out.loadOutput(id), 'hello\nworld');
  assert.equal(out.loadOutput('../etc/passwd'), null);
  assert.equal(out.loadOutput('out_ffffffffff'), null);
});

/* ---------- older results of the current request ---------- */

function longRequest(n, size = 2000) {
  const msgs = [{ role: 'system', content: 'sys' }, { role: 'user', content: 'earlier request' }, { role: 'assistant', content: null, tool_calls: [{ id: 'old1', type: 'function', function: { name: 'read_file', arguments: '{"path":"old.ts"}' } }] }, { role: 'tool', tool_call_id: 'old1', content: 'O'.repeat(5000) }, { role: 'assistant', content: 'done' }, { role: 'user', content: 'fix the parser' }];
  for (let i = 1; i <= n; i++) {
    msgs.push({ role: 'assistant', content: i === 1 ? 'N'.repeat(2500) : `step ${i}`, tool_calls: [{ id: `c${i}`, type: 'function', function: { name: i === 2 ? 'ask_question' : 'read_file', arguments: JSON.stringify(i === 2 ? { question: 'which?' } : { path: `src/f${i}.ts` }) } }] });
    msgs.push({ role: 'tool', tool_call_id: `c${i}`, content: i === 3 ? 'short result' : `${'R'.repeat(size)} #${i}` });
  }
  return msgs;
}

test('0.16.30: making room mid-request: 4 latest results whole, then earlier requests too; under the limit nothing changes', () => {
  const { estimateTokens } = load('src/store/archiveStore.ts', 'tiers-archive-bundle');
  const msgs = longRequest(8);
  const before = JSON.stringify(msgs);
  assert.equal(comp.makeRoom(msgs, 1e9, false, estimateTokens).squeezed, false, 'plenty of room: nothing changes');
  const r = comp.makeRoom(msgs, 1000, false, estimateTokens);
  assert.equal(r.squeezed, true);
  assert.equal(JSON.stringify(msgs), before, 'the stored conversation is not changed');
  const tool = (id) => r.messages.find((m) => m.tool_call_id === id).content;
  assert.match(tool('c4'), /^\[Hidden to save room/);
  assert.match(tool('c5'), /^R+ #5$/, 'the latest 4 (c5–c8) stay whole');
  assert.match(tool('c2'), /^R+ #2$/, 'answers to ask_question are always kept');
  assert.match(tool('old1'), /^\[Hidden to save room: a read_file result from an earlier request \(old\.ts\), 5000 characters\. Call read_output with id "old1"/);
  assert.equal(comp.findHiddenText(msgs, 'old1'), 'O'.repeat(5000), 'read_output brings it back');
  assert.equal(r.messages.find((m) => m.role === 'user' && m.content === 'earlier request').content, 'earlier request', 'user messages are never touched');
  const forced = comp.makeRoom(longRequest(3), 1e9, true, estimateTokens);
  assert.match(forced.messages.find((m) => m.tool_call_id === 'old1').content, /^\[Hidden/, 'after a cut-off reply room is made even under the limit');
});

test('compaction: only the latest 10 results of the request in progress are sent whole; older ones become notes with their id', () => {
  assert.equal(comp.KEEP_RECENT_RESULTS, 10);
  const few = longRequest(10);
  assert.equal(comp.compactOlderResults(few), few, 'nothing changes with 10 results');
  const msgs = longRequest(14);
  const before = JSON.stringify(msgs);
  const sent = comp.compactOlderResults(msgs);
  assert.equal(JSON.stringify(msgs), before, 'the stored conversation is not changed');
  const tool = (id) => sent.find((m) => m.tool_call_id === id).content;
  assert.match(tool('c1'), /^\[Hidden to save room: an earlier read_file result \(src\/f1\.ts\), 2003 characters\. Call read_output with id "c1"/);
  assert.match(tool('c2'), /^R+ #2$/, 'answers to ask_question are always kept');
  assert.equal(tool('c3'), 'short result', 'short results are kept');
  assert.match(tool('c4'), /^\[Hidden/);
  assert.match(tool('c5'), /^R+ #5$/, 'the latest 10 (c5–c14) are whole');
  assert.equal(tool('old1'), 'O'.repeat(5000), 'earlier requests are not touched');
  const notes = sent.find((m) => m.tool_calls?.[0]?.id === 'c1').content;
  assert.match(notes, /^N{600}… \[The rest of these notes \(1900 more characters\) is hidden to save room; read_output with id "notes:c1"/);
  assert.equal(comp.findHiddenText(msgs, 'c1'), `${'R'.repeat(2000)} #1`);
  assert.equal(comp.findHiddenText(msgs, 'notes:c1'), 'N'.repeat(2500));
  assert.equal(comp.findHiddenText(msgs, 'nope'), null);
});

test('compaction: Kairo notes (auto-continue, Continue, self-check) do not start a new request', () => {
  const msgs = longRequest(12);
  msgs.push({ role: 'user', content: '[Kairo: the user pressed Continue] Continue the previous request.' });
  msgs.push({ role: 'assistant', content: null, tool_calls: [{ id: 'z', type: 'function', function: { name: 'read_file', arguments: '{}' } }] }, { role: 'tool', tool_call_id: 'z', content: 'Z'.repeat(900) });
  assert.equal(comp.currentRequestStart(msgs), 5);
  const sent = comp.compactOlderResults(msgs);
  assert.match(sent.find((m) => m.tool_call_id === 'c1').content, /^\[Hidden/, '13 results in the request: the oldest is hidden');
  assert.match(sent.find((m) => m.tool_call_id === 'c4').content, /^R+ #4$/, 'the Continue note did not restart the count');
  assert.equal(turns.isRequestStart({ role: 'user', content: '[Kairo handover] The previous attempt stopped' }), false);
  assert.equal(turns.isRequestStart({ role: 'user', content: '[Automatic self-check by Kairo — not written by the user]' }), false);
  assert.equal(turns.isRequestStart({ role: 'user', content: 'Please continue' }), true);
});

/* ---------- load_tools ---------- */

test('load_tools: rare tools are listed by name with one line each; names accept a string', () => {
  for (const n of ['git_info', 'get_diff', 'list_changes', 'undo_changes', 'recall_history', 'workspace_map', 'fetch_url', 'web_search', 'ask_haiku', 'ask_sonnet', 'ask_opus']) assert.ok(defs.LAZY_TOOLS[n], n);
  for (const n of ['read_file', 'search_files', 'edit_file', 'run_command', 'ask_question', 'find_edit_match']) assert.ok(!defs.LAZY_TOOLS[n], `${n} stays in full`);
  const d = defs.loadToolsDef(['git_info', 'web_search', 'read_file']);
  assert.deepEqual(d.function.parameters.properties.names.items.enum, ['git_info', 'web_search']);
  assert.match(d.function.description, /- git_info: read-only git facts/);
  assert.equal(defs.loadToolsDef(['read_file']), null);
  assert.deepEqual(defs.normalizeToolArgs('load_tools', { names: 'git_info, get_diff' }).args.names, ['git_info', 'get_diff']);
  assert.equal(defs.normalizeToolArgs('read_output', { id: 'out_1', lines: 40 }).args.lines, '40');
  const all = defs.TOOL_DEFS.filter((t) => defs.LAZY_TOOLS[t.function.name]).reduce((n, t) => n + JSON.stringify(t).length, 0);
  assert.ok(all > JSON.stringify(defs.loadToolsDef(Object.keys(defs.LAZY_TOOLS))).length * 4, 'the one-line list is much smaller than the full descriptions');
});

test('agent: rare tools load on demand and stay loaded; a rare tool called directly still runs; read_output brings back a hidden result', async () => {
  fs.writeFileSync(path.join(root, 'a.ts'), 'export const a = 1;\n');
  const requests = []; let n = 0;
  const gateway = { url: 'http://x', async completeTurn() {}, async chatStream(req) {
    requests.push(req); n++;
    if (n === 1) return { content: '', tool_calls: [{ id: 'l1', name: 'load_tools', arguments: JSON.stringify({ names: ['git_info', 'nope', 'web_search'] }) }], finish_reason: 'tool_calls' };
    if (n === 2) return { content: '', tool_calls: [{ id: 'w1', name: 'workspace_map', arguments: '{}' }], finish_reason: 'tool_calls' };
    if (n <= 14) return { content: '', tool_calls: [{ id: `r${n}`, name: 'read_file', arguments: JSON.stringify({ path: 'a.ts', start_line: 1, end_line: n }) }], finish_reason: 'tool_calls' };
    if (n === 15) return { content: '', tool_calls: [{ id: 'o1', name: 'read_output', arguments: JSON.stringify({ id: 'l1' }) }, { id: 'o2', name: 'read_output', arguments: JSON.stringify({ id: 'out_ffffffffff' }) }], finish_reason: 'tool_calls' };
    return { content: 'Done.', tool_calls: [], finish_reason: 'stop' };
  } };
  const agent = new AgentLoop({ gateway, post: () => {}, getMode: () => 'plan', getRootName: () => 'proj', getPermissions: () => P() });
  const res = await agent.send('look around', [], 'SONNET');
  assert.equal(res.error, undefined);
  const names = (i) => requests[i].tools.map((t) => t.function.name);
  assert.ok(!names(0).includes('git_info') && names(0).includes('load_tools') && names(0).includes('read_file') && names(0).includes('read_output'));
  assert.ok(names(1).includes('git_info') && names(1).includes('web_search'), 'loaded tools are sent in full');
  const loadResult = requests[1].messages.find((m) => m.tool_call_id === 'l1').content;
  assert.match(loadResult, /^Loaded git_info, web_search: the full descriptions/);
  assert.match(loadResult, /Not loaded: nope \(no such tool\)/);
  const mapResult = requests[2].messages.find((m) => m.tool_call_id === 'w1').content;
  // Called directly without load_tools, it is dispatched to its handler (the host registers
  // workspace_map; this unit test has no host, hence the runner's own "Unknown tool: …").
  assert.match(mapResult, /^Unknown tool: workspace_map/);
  assert.doesNotMatch(mapResult, /listed by name only|Available tools:/, 'not rejected as an unknown name');
  assert.ok(names(2).includes('workspace_map'), 'and is sent in full from then on');
  assert.ok(names(15).includes('git_info'), 'still loaded at the end of the request');
  const last = requests[15].messages;
  assert.match(last.find((m) => m.tool_call_id === 'o1').content, /^Earlier result l1 \(1 lines\):\n1\| Loaded git_info/);
  assert.match(last.find((m) => m.tool_call_id === 'o2').content, /No saved output or earlier result has the id/);
  assert.deepEqual([...loadedToolNames(last)].sort(), ['git_info', 'nope', 'read_file', 'read_output', 'web_search', 'workspace_map'].sort());
});

test('agent: build mode keeps get_diff in full (the instructions use it); stages get no load_tools', async () => {
  const requests = [];
  const gateway = { url: 'http://x', async completeTurn() {}, async chatStream(req) { requests.push(req); return { content: 'ok', tool_calls: [], finish_reason: 'stop' }; } };
  const agent = new AgentLoop({ gateway, post: () => {}, getMode: () => 'build', getRootName: () => 'proj', getPermissions: () => P() });
  await agent.send('hi', [], 'SONNET');
  const names = requests[0].tools.map((t) => t.function.name);
  assert.ok(names.includes('get_diff') && names.includes('load_tools') && !names.includes('git_info'));
  assert.match(requests[0].messages[0].content, /read_output with the id shows any part again/);
});

/* ---------- archive tiers ---------- */

test('archive: word-for-word transcript, model summaries (also patched later) survive a reload, recall in parts', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kairo-arc-'));
  const blobs = new BlobStore(path.join(dir, 'blobs')); await blobs.init();
  const archive = new ArchiveStore(dir, blobs); await archive.init();
  const big = 'B'.repeat(30000);
  const msgs = [
    { role: 'user', content: 'Rename the config loader' },
    { role: 'assistant', content: 'Reading it.', tool_calls: [{ id: 't1', type: 'function', function: { name: 'write_file', arguments: JSON.stringify({ path: 'src/config.ts', content: big }) } }] },
    { role: 'tool', tool_call_id: 't1', content: 'Wrote src/config.ts' },
    { role: 'assistant', content: 'Renamed loadConfig to readConfig.' },
  ];
  const full = transcriptText(msgs, { full: true });
  assert.ok(full.includes(big), 'word for word includes whole tool arguments');
  assert.ok(transcriptText(msgs).length < 3000, 'the summary input is shortened');
  const a = await archive.archive('c1', msgs, 5, 5, { fromMsg: 10 }, { detail: '- Asked: rename loader\n- Done: src/config.ts', short: 'Renamed loadConfig to readConfig.', by: 'gpt-oss-20b' });
  const b = await archive.archive('c1', msgs.slice(0, 1), 6, 6, { fromMsg: 14 });
  assert.equal(a.short, 'Renamed loadConfig to readConfig.');
  assert.equal(b.detail, undefined);
  await archive.setSummary(b.id, { detail: '- Asked: something', short: 'Short b.', by: 'gpt-oss-120b' });
  const again = new ArchiveStore(dir, blobs); await again.init();
  const [ra, rb] = again.forChat('c1');
  assert.equal(ra.detail, '- Asked: rename loader\n- Done: src/config.ts');
  assert.equal(rb.short, 'Short b.'); assert.equal(rb.summarizedBy, 'gpt-oss-120b');
  const p1 = await again.recall({ id: a.id, chatId: 'c1' });
  assert.match(p1, /^Archived request 5 \(arc_\w+\), word for word — part 1 of 3; call recall_history with this id and part 2/);
  const p3 = await again.recall({ id: a.id, chatId: 'c1', part: 3 });
  assert.match(p3, /part 3 of 3:/); assert.match(p3, /Renamed loadConfig to readConfig\./);
  assert.match(await again.recall({ query: 'readConfig', chatId: 'c1' }), new RegExp(a.id));
});

test('tiers: the 4 newest archived requests are detailed, older ones one line; keep 3 word for word by default', () => {
  const segs = Array.from({ length: 7 }, (_, i) => ({ id: `arc_${i + 1}`, fromTurn: i + 1, toTurn: i + 1, summary: `extractive ${i + 1}`, ...(i === 5 ? {} : { detail: `- Asked: thing ${i + 1}\n- Done: x`, short: `short ${i + 1}` }) }));
  const text = turns.earlierInChat(segs);
  assert.match(text, /^# Earlier in this chat\nThe conversation above holds only the latest requests word for word\. The 7 older requests are summarized here/);
  assert.match(text, /## Older requests \(short\)\n- arc_1 · request 1: short 1\n- arc_2 · request 2: short 2\n- arc_3 · request 3: short 3\n## Most recent archived requests \(detailed\)\n### arc_4 · request 4\n- Asked: thing 4/);
  assert.match(text, /### arc_6 · request 6\nextractive 6/, 'falls back to the extractive summary until the model summary arrives');
  assert.doesNotMatch(text, /short 4|short 7/);
  const msgs = [];
  for (let r = 1; r <= 6; r++) msgs.push({ role: 'user', content: `req ${r}` }, { role: 'assistant', content: `ans ${r}` }, { role: 'user', content: '[Kairo auto-continue] go' }, { role: 'assistant', content: 'more' });
  const cut = turns.chooseArchiveCut(msgs, 3);
  assert.equal(cut, 12, 'the 3 newest requests stay');
  assert.deepEqual(turns.requestRanges(msgs.slice(0, cut)), [[0, 4], [4, 8], [8, 12]], 'one range per request, notes included');
});

test('summaries: one call per request at a time, cached by content, wait gives up without stopping the call', async () => {
  const calls = []; let release;
  const gate = new Promise((r) => { release = r; });
  const s = new RequestSummaries(async (t) => { calls.push(t); await gate; return { detail: `D ${calls.length}`, short: `S ${calls.length}`, model: 'm' }; });
  const r1 = [{ role: 'user', content: 'one' }]; const r2 = [{ role: 'user', content: 'two' }];
  const p1 = s.start(r1); const p1b = s.start(r1); s.start(r2);
  assert.equal(p1, p1b, 'joined');
  assert.equal(await s.wait(r1, 20), null, 'not ready yet');
  assert.equal(calls.length, 1, 'the second request waits for the first (one at a time)');
  release();
  assert.deepEqual(await p1, { detail: 'D 1', short: 'S 1', by: 'm' });
  assert.deepEqual(await s.wait(r2, 1000), { detail: 'D 2', short: 'S 2', by: 'm' });
  assert.deepEqual(s.ready(r1), { detail: 'D 1', short: 'S 1', by: 'm' });
  assert.equal(calls.length, 2);
  const failing = new RequestSummaries(async () => null);
  assert.equal(await failing.start(r1), null);
  assert.equal(failing.ready(r1), null);
});

test('compaction: a call id the provider reused gets "#n", and read_output finds exactly that result', () => {
  const msgs = [{ role: 'user', content: 'go' }];
  for (let i = 1; i <= 13; i++) {
    const id = i <= 2 ? 'call_0' : `c${i}`; // the provider reused call_0 (e.g. across a Continue)
    msgs.push({ role: 'assistant', content: null, tool_calls: [{ id, type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: `f${i}.ts` }) } }] });
    msgs.push({ role: 'tool', tool_call_id: id, content: `${'X'.repeat(900)} result ${i}` });
  }
  const sent = comp.compactOlderResults(msgs);
  const notes = sent.filter((m) => m.role === 'tool' && m.content.startsWith('[Hidden')).map((m) => /id "([^"]+)"/.exec(m.content)[1]);
  assert.deepEqual(notes, ['call_0#1', 'call_0#2', 'c3']);
  assert.match(comp.findHiddenText(msgs, 'call_0#1'), /result 1$/);
  assert.match(comp.findHiddenText(msgs, 'call_0#2'), /result 2$/);
  assert.equal(comp.findHiddenText(msgs, 'call_0#3'), null);
  assert.match(comp.findHiddenText(msgs, 'c3'), /result 3$/);
});

test('compaction: a reused tool-call id from an earlier request still reads back the right result', () => {
  // Meta and DeepSeek restart their call ids (call_0, call_1 …) every reply, so the id of an older
  // result usually also exists in the request in progress. The note must name exactly one result.
  const old = 'O'.repeat(6000);
  const fresh = 'N'.repeat(6000);
  const id = 'call_0';
  const path = (p) => JSON.stringify({ path: p });
  const msgs = [
    { role: 'user', content: 'first request' },
    { role: 'assistant', content: null, tool_calls: [{ id, type: 'function', function: { name: 'read_file', arguments: path('old.ts') } }] },
    { role: 'tool', tool_call_id: id, content: old },
    { role: 'assistant', content: 'First answer.' },
    { role: 'user', content: 'second request' },
    { role: 'assistant', content: null, tool_calls: [{ id, type: 'function', function: { name: 'read_file', arguments: path('new.ts') } }] },
    { role: 'tool', tool_call_id: id, content: fresh },
  ];
  const room = comp.makeRoom(msgs, 0, true, () => 1);
  const note = room.messages[2].content;
  assert.match(note, /^\[Hidden to save room/, 'the older result was hidden to make room');
  const named = /read_output with id "([^"]+)"/.exec(note)[1];
  assert.equal(named, 'call_0#1', 'the older use of the id is named as the first one');
  assert.equal(comp.findHiddenText(msgs, named), old, 'and it reads back the OLD result, not the newer one sharing the id');
  // The request in progress is untouched and keeps the plain id.
  assert.equal(room.messages[6].content, fresh);
});

test('a text attachment is capped by bytes as well as characters, so a CJK file cannot break a turn', () => {
  // 60k characters of CJK is ~180 KB of UTF-8, which the Meta bridge (80 KB body) refuses outright.
  const cjk = '日'.repeat(60_000);
  const block = loop.buildAttachmentBlock({ name: 'notes.txt', path: 'notes.txt', content: cjk });
  assert.ok(Buffer.byteLength(block, 'utf8') <= 61_000, `block is ${Buffer.byteLength(block, 'utf8')} bytes`);
  assert.match(block, /truncated: this attachment is 60000 characters \(\d+ bytes\)/);
  assert.match(block, /read_file on "notes\.txt"/, 'still says how to get the rest');
  // ASCII is unchanged: 60k characters are 60k bytes.
  const ascii = 'a'.repeat(60_000);
  assert.match(loop.buildAttachmentBlock({ name: 'a.log', content: ascii }), /a{60000}/);
  // A small file is sent whole.
  const small = 'hello';
  assert.match(loop.buildAttachmentBlock({ name: 'x.txt', content: small }), /hello/);
});

test('a cut attachment never ends on half a character', () => {
  // Emoji are 4 bytes: the cut must land on a boundary, not inside a surrogate pair.
  const emoji = '🙂'.repeat(40_000);
  const block = loop.buildAttachmentBlock({ name: 'e.txt', content: emoji });
  assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(block), 'no lone high surrogate in the block');
  assert.ok(Buffer.byteLength(block, 'utf8') <= 61_000);
});
