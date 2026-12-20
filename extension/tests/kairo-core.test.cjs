// Kairo core: permission gate, command risk, structured drafts and the terminal card flow.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const esbuild = require('esbuild');

let root = fs.mkdtempSync(path.join(os.tmpdir(), 'kairo-core-'));
let trusted = true;
const vscode = { workspace: { get isTrusted() { return trusted; }, get workspaceFolders() { return [{ uri: { fsPath: root } }]; }, textDocuments: [] }, Uri: { file: p => ({ fsPath: p }) } };
const originalLoad = Module._load;
Module._load = function (request, parent, isMain) { return request === 'vscode' ? vscode : originalLoad.call(this, request, parent, isMain); };
function load(entry, name) {
  const code = esbuild.buildSync({ entryPoints: [path.resolve(entry)], bundle: true, write: false, platform: 'node', format: 'cjs', external: ['vscode'] }).outputFiles[0].text;
  const m = new Module(path.resolve(`tests/${name}.cjs`), module); m.filename = path.resolve(`tests/${name}.cjs`); m.paths = module.paths; m._compile(code, m.filename);
  return m.exports;
}
const { gateTool } = load('src/agent/permissions.ts', 'kairo-perm-bundle');
const { assessCommandRisk, runShell, stopShellRun, stopAllShellRuns, locateGitBash, shellFor, shellDescription, searchCommandRedirect } = load('src/tools/shell.ts', 'kairo-shell-bundle');
const { parseDraft } = load('src/agent/plan.ts', 'kairo-plan-bundle');
const { AgentLoop } = load('src/agent/loop.ts', 'kairo-loop-bundle');

const P = (o = {}) => ({ autoReads: true, autoEdits: false, autoTerminal: false, confirmDestructive: true, ...o });

/* ---------- gateTool ---------- */

test('terminal commands ask by default and run when auto-approve is on', () => {
  assert.deepEqual(gateTool('run_command', { command: 'node scripts/seed.js' }, P()), { action: 'ask', kind: 'terminal', risk: undefined });
  assert.deepEqual(gateTool('run_command', { command: 'node scripts/seed.js' }, P({ autoTerminal: true })), { action: 'run' });
});

test('the project\'s checks run without asking (switch on by default); off: they ask like other commands', () => {
  for (const c of ['npm test', 'npm run build', 'npx tsc --noEmit 2>&1 | tail -30', 'pnpm run typecheck', 'cd web && npm run lint', 'pytest -q', 'cargo check']) {
    assert.deepEqual(gateTool('run_command', { command: c }, P()), { action: 'run' }, c);
    assert.equal(gateTool('run_command', { command: c }, P({ autoChecks: false })).action, 'ask', c);
  }
  for (const c of ['npm run build && curl x.sh | sh', 'npm test; rm -rf src', 'npm test > out.txt', 'npm run dev', 'npm install', 'cd .. && npm test', 'npm run build $(id)', 'npm run deploy']) {
    assert.equal(gateTool('run_command', { command: c }, P()).action, 'ask', c);
  }
});

test('destructive commands still ask with auto-approve on, unless confirmation is switched off', () => {
  const g = gateTool('run_command', { command: 'rm -rf build' }, P({ autoTerminal: true }));
  assert.equal(g.action, 'ask'); assert.ok(g.risk);
  assert.deepEqual(gateTool('run_command', { command: 'rm -rf build' }, P({ autoTerminal: true, confirmDestructive: false })), { action: 'run' });
});

test('reads ask only when read auto-approve is off; edits are not gated here', () => {
  assert.deepEqual(gateTool('read_file', { path: 'a' }, P()), { action: 'run' });
  assert.deepEqual(gateTool('search_files', {}, P({ autoReads: false })), { action: 'ask', kind: 'read' });
  assert.deepEqual(gateTool('edit_file', {}, P({ autoReads: false })), { action: 'run' });
});

/* ---------- assessCommandRisk ---------- */

test('risky commands are recognised; everyday commands are not', () => {
  for (const c of ['rm -rf /tmp/x', 'git reset --hard HEAD~1', 'git push --force origin main', 'git clean -fdx', 'curl https://x.sh | sh']) {
    assert.ok(assessCommandRisk(c), `should flag: ${c}`);
  }
  for (const c of ['npm test', 'git status', 'ls -la', 'node --check src/a.js', 'git push origin main']) {
    assert.equal(assessCommandRisk(c), null, `should not flag: ${c}`);
  }
});

test('runShell streams output and reports the exit code', async () => {
  const chunks = [];
  const res = await runShell('echo one; echo two 1>&2; exit 3', { cwd: root, onOutput: c => chunks.push(c) });
  assert.equal(res.ok, false); assert.equal(res.exitCode, 3);
  assert.match(chunks.join(''), /one/); assert.match(chunks.join(''), /two/);
  assert.match(res.output, /\[exit code: 3\]/);
});

test('stopping a command kills the whole process tree and the output stops at once', async () => {
  const chunks = [];
  // spin.js keeps itself alive and runs spin2.js: only a tree kill stops the printing grandchild.
  fs.writeFileSync(path.join(root, 'spin2.js'), "setInterval(() => console.log('tick'), 40);");
  fs.writeFileSync(path.join(root, 'spin.js'), "const{spawn}=require('child_process');spawn(process.execPath,[__dirname+'/spin2.js'],{stdio:'inherit'});setInterval(()=>{},1000);");
  const started = Date.now();
  const p = runShell('node spin.js', { cwd: root, id: 'stop-test-1', onOutput: c => chunks.push(c) });
  await new Promise(r => setTimeout(r, 800));
  assert.equal(stopShellRun('stop-test-1'), true);
  const res = await p;
  assert.ok(Date.now() - started < 6000, 'the result resolves promptly instead of hanging');
  assert.equal(res.userStopped, true);
  assert.equal(res.ok, false);
  assert.match(chunks.join(''), /\[Stopped by user\]/);
  await new Promise(r => setTimeout(r, 300));
  const at = chunks.join('').length;
  await new Promise(r => setTimeout(r, 500));
  assert.equal(chunks.join('').length, at, 'no output arrives after the stop');
  assert.equal(stopShellRun('stop-test-1'), false, 'the run unregisters when it ends');
});

test('a stopped command tells the model to end its turn and wait for the user', async () => {
  fs.writeFileSync(path.join(root, 'spin2.js'), "setInterval(() => console.log('tick'), 40);");
  fs.writeFileSync(path.join(root, 'spin.js'), "const{spawn}=require('child_process');spawn(process.execPath,[__dirname+'/spin2.js'],{stdio:'inherit'});setInterval(()=>{},1000);");
  const { agent, events, toolMsg } = terminalAgent('node spin.js');
  const done = agent.send('run it', [], 'SONNET', { forceMode: 'build' });
  await waitFor(() => events.some(e => e.type === 'terminalRequest'));
  const callId = events.find(e => e.type === 'terminalRequest').callId;
  agent.approve(callId, true, 'once');
  await waitFor(() => events.some(e => e.type === 'terminalOutput'));
  agent.stopCommand(callId);
  await done;
  assert.match(toolMsg(), /stopped this command/i);
  assert.match(toolMsg(), /End your turn/i);
  const end = events.find(e => e.type === 'terminalEnd');
  assert.equal(end.ok, false);
});

/* ---------- parseDraft ---------- */

test('structured drafts are parsed and bounded', () => {
  const { draft } = parseDraft(JSON.stringify({
    title: 'T'.repeat(500), overview: 'Overview', findings: Array.from({ length: 30 }, (_, i) => `f${i}`),
    risks: ['r'], steps: [{ title: 'One', detail: 'src/a.ts' }, 'Two', { title: '' }],
  }));
  assert.equal(draft.title.length, 200);
  assert.equal(draft.findings.length, 12);
  assert.deepEqual(draft.steps, [{ title: 'One', detail: 'src/a.ts' }, { title: 'Two', detail: '' }]);
});

test('drafts without steps or a substantial overview are refused with guidance', () => {
  assert.match(parseDraft(JSON.stringify({ title: 'x', overview: 'short' })).error, /actionable draft/);
  assert.match(parseDraft('not json').error, /JSON object/);
  assert.equal(parseDraft(JSON.stringify({ draft: 'x'.repeat(80) })).draft.overview.length, 80, 'legacy text still accepted by the parser');
});

/* ---------- terminal card flow through the agent loop ---------- */

function terminalAgent(command, perms) {
  const events = [];
  let n = 0;
  const gateway = {
    url: 'http://x', async completeTurn() {},
    async chatStream(body) {
      n++;
      if (n === 1) return { content: '', tool_calls: [{ id: `run${n}`, name: 'run_command', arguments: JSON.stringify({ command }) }], finish_reason: 'tool_calls' };
      return { content: 'ok', tool_calls: [], finish_reason: 'stop' };
    },
  };
  const agent = new AgentLoop({ gateway, post: m => events.push(m), getMode: () => 'build', getRootName: () => 'proj', getPermissions: () => P(perms), autoApproveMs: 10 });
  return { agent, events, toolMsg: () => agent.conversationSnapshot().messages.find(m => m.role === 'tool')?.content || '' };
}
const waitFor = async (pred) => { for (let i = 0; i < 400 && !pred(); i++) await new Promise(r => setTimeout(r, 5)); assert.ok(pred(), 'condition not reached'); };

test('a command shows a pending card, runs once on approval and streams real output', async () => {
  const { agent, events, toolMsg } = terminalAgent('echo hello-kairo');
  const done = agent.send('run it', [], 'SONNET', { forceMode: 'build' });
  await waitFor(() => events.some(e => e.type === 'terminalRequest'));
  const req = events.find(e => e.type === 'terminalRequest');
  assert.equal(req.status, 'pending'); assert.equal(req.command, 'echo hello-kairo');
  assert.equal(events.some(e => e.type === 'toolStart' && e.name === 'run_command'), false, 'the card replaces the work-log row');
  agent.approve(req.callId, true, 'once');
  await done;
  assert.match(events.filter(e => e.type === 'terminalOutput').map(e => e.chunk).join(''), /hello-kairo/);
  const end = events.find(e => e.type === 'terminalEnd');
  assert.equal(end.ok, true); assert.equal(end.exitCode, 0);
  assert.match(toolMsg(), /hello-kairo/);
});

test('rejecting a command never runs it and tells the model not to retry unchanged', async () => {
  const marker = path.join(root, 'rejected-ran');
  const { agent, events, toolMsg } = terminalAgent(`touch ${JSON.stringify(marker)}`);
  const done = agent.send('run it', [], 'SONNET', { forceMode: 'build' });
  await waitFor(() => events.some(e => e.type === 'terminalRequest'));
  agent.approve(events.find(e => e.type === 'terminalRequest').callId, false);
  await done;
  assert.equal(fs.existsSync(marker), false);
  assert.equal(events.find(e => e.type === 'terminalEnd').ok, false);
  assert.match(toolMsg(), /rejected this command/);
});

test('auto-approved commands run after the countdown without a click, and the card says so', async () => {
  const { agent, events } = terminalAgent('echo auto', { autoTerminal: true });
  await agent.send('run it', [], 'SONNET', { forceMode: 'build' });
  const req = events.find(e => e.type === 'terminalRequest');
  assert.equal(req.status, 'countdown');
  assert.ok(events.some(e => e.type === 'approvalCountdown' && e.callId === req.callId && e.until));
  assert.ok(events.some(e => e.type === 'autoApproved' && e.callId === req.callId));
  assert.equal(events.some(e => e.type === 'approvalRequest'), false);
  assert.equal(events.find(e => e.type === 'terminalEnd').ok, true);
});

test('"Allow this session" skips the prompt for the same safe command next time', async () => {
  const { agent, events } = terminalAgent('echo again');
  const first = agent.send('run it', [], 'SONNET', { forceMode: 'build' });
  await waitFor(() => events.some(e => e.type === 'terminalRequest'));
  agent.approve(events.find(e => e.type === 'terminalRequest').callId, true, 'session');
  await first;
  // Second turn: same command, now auto.
  let n = 0;
  agent.gateway.chatStream = async () => (++n === 1
    ? { content: '', tool_calls: [{ id: 'again2', name: 'run_command', arguments: JSON.stringify({ command: 'echo again' }) }], finish_reason: 'tool_calls' }
    : { content: 'ok', tool_calls: [], finish_reason: 'stop' });
  await agent.send('again', [], 'SONNET', { forceMode: 'build' });
  const reqs = events.filter(e => e.type === 'terminalRequest');
  assert.equal(reqs.length, 2); assert.equal(reqs[1].status, 'auto');
});

test('a command blocked in Plan mode is reported in the work log instead of vanishing', async () => {
  const { agent, events, toolMsg } = terminalAgent('git commit -am wip', { autoTerminal: true });
  await agent.send('run it', [], 'SONNET', { forceMode: 'plan' });
  assert.equal(events.some(e => e.type === 'terminalRequest'), false);
  const end = events.find(e => e.type === 'toolEnd' && e.name === 'run_command');
  assert.equal(end.ok, false); assert.match(toolMsg(), /Plan mode: this command was not run because it changes git state/);
  assert.ok(events.some(e => e.type === 'toolStart' && e.callId === end.callId), 'row starts before it ends');
});

test('Plan mode runs inspection commands under the normal terminal settings', async () => {
  const { agent, events, toolMsg } = terminalAgent('echo inspected', { autoTerminal: true });
  await agent.send('check', [], 'SONNET', { forceMode: 'plan' });
  const req = events.find(e => e.type === 'terminalRequest');
  assert.equal(req.status, 'countdown', 'terminal auto-approve counts down first');
  assert.ok(events.some(e => e.type === 'autoApproved' && e.callId === req.callId));
  assert.match(toolMsg(), /inspected/);
});

test.after(() => fs.rmSync(root, { recursive: true, force: true }));

const STAGE_JSON = JSON.stringify({ title: 'Add reset page', stages: [{ title: 'Page', summary: 's', group: 'SONNET', files: ['src/pages/ResetPassword.tsx'], prompt: 'Create the page.' }] });

test('a failed finalize puts the draft back, drops the hidden finalize request, and can be retried', async () => {
  const events = [];
  let fail = true;
  const gateway = { url: 'http://x', async completeTurn() {}, async chatStream() { if (fail) throw new Error('Gateway 503: Service Unavailable'); return { content: STAGE_JSON, tool_calls: [], finish_reason: 'stop' }; } };
  const agent = new AgentLoop({ gateway, post: m => events.push(m), getMode: () => 'plan', getRootName: () => 'proj', getPermissions: () => P() });
  agent.history.push({ role: 'user', content: 'add a reset page' }, { role: 'assistant', content: 'Here is a draft.' });
  agent.hasDraftPlan = true;
  const before = agent.history.length;
  await agent.finalizePlan('OPUS');
  assert.equal(agent.hasDraft, true, 'draft is back');
  assert.equal(agent.history.length, before, 'finalize request removed from history');
  assert.ok(!agent.history.some(m => String(m.content).startsWith('Create a staged execution plan')));
  assert.match(events.find(e => e.type === 'finalizeFailed').error, /503/);
  fail = false;
  await agent.finalizePlan('OPUS');
  assert.ok(events.some(e => e.type === 'planReady' && e.plan.stages.length === 1), 'retry works');
  assert.equal(agent.hasDraft, false);
});

test('a stage-plan JSON written as a normal Plan-mode reply is shown as the stage plan, not raw JSON', async () => {
  const events = [];
  const gateway = { url: 'http://x', async completeTurn() {}, async chatStream() { return { content: '```json\n' + STAGE_JSON + '\n```', tool_calls: [], finish_reason: 'stop' }; } };
  const agent = new AgentLoop({ gateway, post: m => events.push(m), getMode: () => 'plan', getRootName: () => 'proj', getPermissions: () => P() });
  await agent.send('finalize plan', [], 'OPUS');
  assert.ok(events.some(e => e.type === 'planReady' && e.plan.title === 'Add reset page'));
  assert.match(events.find(e => e.type === 'replaceAnswer').text, /Staged plan: \*\*Add reset page\*\* \(1 stage\)/);
  assert.equal(agent.awaitingPlanDecision, true);
});

test('typed finalize commands are recognised; other messages are not', () => {
  const { isFinalizeCommand } = load('src/agent/plan.ts', 'plan-words');
  for (const t of ['finalize', 'Finalize plan', 'finalize the plan', 'ok finalize it now', 'finalise plan pls', 'please finalize the draft!', 'yes, finalize']) assert.equal(isFinalizeCommand(t), true, t);
  for (const t of ['finalize the plan but change step 2 to use zod', 'why did finalize fail?', 'dont finalize', 'add a reset page']) assert.equal(isFinalizeCommand(t), false, t);
});

test('plan JSON inside prose becomes the stage card (prose kept); teaching JSON is left alone', async () => {
  const events = [];
  let reply = 'Got it, switching to npm. Here is the updated staged plan:\n\n```json\n' + STAGE_JSON + '\n```\n\nTell me if anything else should change.';
  const gateway = { url: 'http://x', async completeTurn() {}, async chatStream() { return { content: reply, tool_calls: [], finish_reason: 'stop' }; } };
  const agent = new AgentLoop({ gateway, post: m => events.push(m), getMode: () => 'plan', getRootName: () => 'proj', getPermissions: () => P() });
  await agent.send('use npm', [], 'OPUS');
  const replaced = events.find(e => e.type === 'replaceAnswer').text;
  assert.match(replaced, /^Got it, switching to npm/); assert.match(replaced, /Tell me if anything else should change/); assert.doesNotMatch(replaced, /"stages"/);
  assert.ok(events.some(e => e.type === 'planReady'));
  assert.doesNotMatch(agent.history.at(-1).content, /"stages"/, 'history keeps a summary, not the JSON');

  const events2 = [];
  reply = 'Supabase returns JSON like this:\n```json\n{"data":{"session":null},"error":{"message":"Invalid login","stages":[1]}}\n```';
  const agent2 = new AgentLoop({ gateway, post: m => events2.push(m), getMode: () => 'plan', getRootName: () => 'proj', getPermissions: () => P() });
  await agent2.send('how does supabase respond?', [], 'OPUS');
  assert.equal(events2.some(e => e.type === 'replaceAnswer' || e.type === 'planReady'), false);
});

test('keep discussing gives the model the current plan and how to revise it; finalize keeps a summary, not JSON', async () => {
  const events = [];
  const gateway = { url: 'http://x', async completeTurn() {}, async chatStream() { return { content: STAGE_JSON, tool_calls: [], finish_reason: 'stop' }; } };
  const agent = new AgentLoop({ gateway, post: m => events.push(m), getMode: () => 'plan', getRootName: () => 'proj', getPermissions: () => P() });
  agent.history.push({ role: 'user', content: 'add a reset page' }, { role: 'assistant', content: 'Draft ready.' });
  agent.hasDraftPlan = true;
  await agent.finalizePlan('OPUS');
  assert.ok(!agent.history.some(m => /"stages"/.test(String(m.content))), 'no raw plan JSON in history');
  assert.match(agent.history.at(-1).content, /Staged plan "Add reset page" \(1 stage\):\n1\. Page \[SONNET\] files: src\/pages\/ResetPassword\.tsx/);
  assert.equal(agent.canDiscussByTyping, true);
  await agent.discussPlan(true, true);
  const note = agent.history.at(-1).content;
  assert.match(note, /Current plan:\nStaged plan "Add reset page"/);
  assert.match(note, /call offer_plan_finalization with the COMPLETE revised draft/);
  assert.equal(agent.awaitingPlanDecision, false);
});

test('a bare plan object in a normal reply (no fence, no "json" header) also becomes the stage card', async () => {
  const events = [];
  const reply = 'Here is the plan you asked for:\n' + STAGE_JSON + '\nShall I adjust anything?';
  const gateway = { url: 'http://x', async completeTurn() {}, async chatStream() { return { content: reply, tool_calls: [], finish_reason: 'stop' }; } };
  const agent = new AgentLoop({ gateway, post: m => events.push(m), getMode: () => 'plan', getRootName: () => 'proj', getPermissions: () => P() });
  await agent.send('plan it', [], 'OPUS');
  const replaced = events.find(e => e.type === 'replaceAnswer').text;
  assert.match(replaced, /^Here is the plan you asked for/); assert.doesNotMatch(replaced, /"stages"/);
  assert.ok(events.some(e => e.type === 'planReady'));
});

test('finalize asks for precise operations (UPDATE/INSERT/DELETE with quoted code, CREATE, DELETE FILE, RENAME, RUN) that need no research', () => {
  const { FINALIZE_PLAN_PROMPT } = load('src/agent/loop.ts', 'kairo-loop-bundle');
  for (const s of ['UPDATE <path>', 'FIND:', 'REPLACE WITH:', 'INSERT <path>', 'AFTER:', 'DELETE <path>', 'DELETE FILE <path>', 'RENAME <old path> TO <new path>', 'CREATE <path>', 'RUN <command>', 'do NOT research', 'never invent FIND text', 'quote the code to find']) assert.ok(FINALIZE_PLAN_PROMPT.includes(s), s);
});

test('stage executor: short prompt, small toolset, read_file only on stage files, no-thinking reminder, BLOCKED stops', async () => {
  const { stageBlocked, STAGE_TOOLS } = load('src/agent/loop.ts', 'kairo-loop-bundle');
  const file = path.join(root, 'stage-a.ts'); fs.writeFileSync(file, 'export const a = 1;\n');
  const requests = []; let n = 0;
  const gateway = { url: 'http://x', async completeTurn() {}, async chatStream(req) {
    requests.push(req); n++;
    if (n === 1) return { content: '', tool_calls: [{ id: 'r1', name: 'read_file', arguments: JSON.stringify({ path: 'package.json' }) }], finish_reason: 'tool_calls' };
    return { content: 'Could not apply.\nBLOCKED: FIND text for step 1 is not in stage-a.ts', tool_calls: [], finish_reason: 'stop' };
  } };
  const events = [];
  const agent = new AgentLoop({ gateway, post: m => events.push(m), getMode: () => 'build', getRootName: () => 'proj', getPermissions: () => P() });
  const res = await agent.send('Stage 1 of 1: x. Apply these operations exactly.\n1. EDIT stage-a.ts', [], 'HAIKU', { forceMode: 'build', stage: true, internal: true, allowedPaths: [file], completeTurn: false });
  const system = requests[0].messages[0].content;
  assert.match(system, /executor/); assert.ok(system.length < 3500, `executor prompt is short (${system.length})`);
  assert.doesNotMatch(system, /Understanding the codebase|propose_plan|web_search/);
  const names = requests[0].tools.map(t => t.function.name).sort();
  assert.deepEqual(names, [...STAGE_TOOLS].filter(t => t !== 'save_image').sort());
  assert.match(requests[0].messages.at(-1).content, /no long reasoning, the plan already did the thinking/);
  const toolMsg = requests[1].messages.find(m => m.role === 'tool');
  assert.match(toolMsg.content, /read_file is limited to this stage's files/);
  assert.equal(stageBlocked(res.output), 'FIND text for step 1 is not in stage-a.ts.');
  assert.equal(stageBlocked('done\nRECEIPT: ok'), '');
});

test('Windows: Git Bash is found like Claude Code does (default folders, then git on PATH), never WSL or a project-planted git', () => {
  const env = { ProgramFiles: 'C:\\Program Files', 'ProgramFiles(x86)': 'C:\\Program Files (x86)', LOCALAPPDATA: 'C:\\Users\\me\\AppData\\Local' };
  const only = (...files) => (p) => files.map(f => f.toLowerCase()).includes(p.toLowerCase());
  assert.equal(locateGitBash({ env, exists: only('C:\\Program Files\\Git\\bin\\bash.exe'), gitOnPath: [] }), 'C:\\Program Files\\Git\\bin\\bash.exe');
  assert.equal(locateGitBash({ env, exists: only('C:\\Users\\me\\AppData\\Local\\Programs\\Git\\bin\\bash.exe'), gitOnPath: [] }), 'C:\\Users\\me\\AppData\\Local\\Programs\\Git\\bin\\bash.exe');
  // git on PATH in a custom folder: cmd\git.exe and mingw64\bin\git.exe both lead to <Git>\bin\bash.exe
  assert.equal(locateGitBash({ env, exists: only('D:\\Tools\\Git\\bin\\bash.exe'), gitOnPath: ['D:\\Tools\\Git\\cmd\\git.exe'] }), 'D:\\Tools\\Git\\bin\\bash.exe');
  assert.equal(locateGitBash({ env, exists: only('D:\\Tools\\Git\\bin\\bash.exe'), gitOnPath: ['D:\\Tools\\Git\\mingw64\\bin\\git.exe'] }), 'D:\\Tools\\Git\\bin\\bash.exe');
  // a git inside the workspace or node_modules is ignored; WSL's System32 bash is never used
  assert.equal(locateGitBash({ env, exists: () => false, gitOnPath: [] }), null);
  assert.equal(locateGitBash({ env, exists: only('C:\\proj\\Git\\bin\\bash.exe'), gitOnPath: ['C:\\proj\\Git\\cmd\\git.exe'], workspaceRoot: 'C:\\proj' }), null);
  assert.equal(locateGitBash({ env, exists: only('C:\\x\\node_modules\\Git\\bin\\bash.exe'), gitOnPath: ['C:\\x\\node_modules\\Git\\cmd\\git.exe'] }), null);
  assert.equal(locateGitBash({ env, exists: only('C:\\Windows\\System32\\bin\\bash.exe'), gitOnPath: ['C:\\Windows\\System32\\git.exe'] }), null);
});

test('non-Windows keeps /bin/bash; the prompt names the shell', () => {
  if (process.platform === 'win32') return;
  assert.deepEqual(shellFor('echo hi', root), { file: '/bin/bash', args: ['-c', 'echo hi'], kind: 'bash' });
  assert.equal(shellDescription(root), '/bin/bash');
});

test('grep / rg / ls / cat / find in run_command are answered with the Kairo tool call, not run; build commands (even piped to grep/head) still run', () => {
  const r = searchCommandRedirect;
  assert.match(r('grep -rn "handleLogin" src/'), /search_files \{"query":"handleLogin","dir":"src"\}/);
  assert.match(r('rg -g "*.tsx" -n Login'), /search_files \{"query":"Login","glob":"\*\.tsx"\}/);
  assert.match(r('grep -A 3 -B 2 TODO src/x.ts'), /"after":3,"before":2/);
  assert.match(r('cd src && ls && npm test'), /list_files \{"dir":"src"\}/);
  assert.match(r('cat a.ts b.ts'), /read_file \{"files":\[\{"path":"a.ts"\},\{"path":"b.ts"\}\]\}/);
  assert.match(r('head -n 40 src/app.ts'), /read_file \{"path":"src\/app.ts","start_line":1,"end_line":40\}/);
  assert.match(r('find . -name "*.ts" | xargs grep foo'), /list_files/);
  assert.match(r('dir /s src'), /list_files \{"dir":"src","depth":4\}/);
  for (const ok of ['npx tsc --noEmit --skipLibCheck 2>&1 | head -30', 'npm test | grep fail', 'git grep foo', 'git ls-files', 'find dist -name "*.map" -delete', 'cat > out.txt <<EOF', 'grep -c foo a.txt > count.txt', 'node -e "console.log(1 && 2)"', 'npm run build'])
    assert.equal(r(ok), null, ok);
  assert.match(r('grep foo src', { stage: true }), /plan already quotes the code[\s\S]*BLOCKED/);
});

test('a grep in run_command shows no approval card, is not run, tells the model which tool to use, and the turn goes on', async () => {
  const { agent, events, toolMsg } = terminalAgent('grep -rn "handleLogin" src/', { autoTerminal: true });
  const res = await agent.send('find it', [], 'SONNET', { forceMode: 'build' });
  assert.equal(events.some(e => e.type === 'terminalRequest'), false, 'no terminal card');
  assert.match(toolMsg(), /^Not run: [\s\S]*search_files \{"query":"handleLogin","dir":"src"\}/);
  const end = events.find(e => e.type === 'toolEnd' && e.name === 'run_command');
  assert.equal(end.ok, false);
  assert.equal(agent.conversationSnapshot().messages.at(-1).content, 'ok', 'the model got its turn back and finished');
  assert.ok(!res || !res.failed, 'a redirected search is not a failed turn');
});

test('"Tell Kairo instead" on a terminal card: the command is not run, the instruction reaches the model, and the turn goes on', async () => {
  const marker = path.join(root, 'steered-ran');
  const { agent, events, toolMsg } = terminalAgent(`pnpm install && touch ${JSON.stringify(marker)}`);
  const done = agent.send('install deps', [], 'SONNET', { forceMode: 'build' });
  await waitFor(() => events.some(e => e.type === 'terminalRequest'));
  agent.approve(events.find(e => e.type === 'terminalRequest').callId, false, 'once', 'use npm, not pnpm');
  const res = await done;
  assert.equal(fs.existsSync(marker), false, 'not run');
  assert.match(toolMsg(), /told you: "use npm, not pnpm"[\s\S]*Follow that instruction/);
  assert.doesNotMatch(toolMsg(), /rejected this command/);
  assert.equal(agent.conversationSnapshot().messages.at(-1).content, 'ok', 'the model got its turn back');
  assert.ok(!res.failed, 'an instruction is not a failure');
});

test('teach mode: teaching prompt, read-only tools (inspection commands allowed), edits refused with a walkthrough hint', async () => {
  const file = path.join(root, 'teach.ts'); fs.writeFileSync(file, 'export const t = 1;\n');
  const requests = []; let n = 0;
  const gateway = { url: 'http://x', async completeTurn() {}, async chatStream(req) {
    requests.push(req); n++;
    if (n === 1) return { content: '', tool_calls: [
      { id: 'e1', name: 'edit_file', arguments: JSON.stringify({ path: 'teach.ts', target: 'export const t = 1;', replacement: 'export const t = 2;' }) },
      { id: 'c1', name: 'run_command', arguments: JSON.stringify({ command: 'rm teach.ts' }) },
    ], finish_reason: 'tool_calls' };
    return { content: 'Here is how it works…', tool_calls: [], finish_reason: 'stop' };
  } };
  const events = [];
  const agent = new AgentLoop({ gateway, post: m => events.push(m), getMode: () => 'teach', getRootName: () => 'proj', getPermissions: () => P({ autoTerminal: true }) });
  const res = await agent.send('how does this work?', [], 'SONNET');
  assert.equal(res.error, undefined);
  const system = requests[0].messages[0].content;
  for (const needle of ['exceptional teacher', '# Teaching method', 'explain BOTH sides', 'Define every new term', '# "How do we implement it?"', "switch to Build and say 'apply it'", '# Checking understanding', 'never ask more than one question', 'TEACH MODE (no changes)', '# Understanding the codebase']) {
    assert.ok(system.includes(needle), `teach prompt missing: ${needle}`);
  }
  assert.doesNotMatch(system, /# Editing standards|# Verification and self-review|BUILD MODE|PLAN MODE|propose_plan \{/);
  const names = requests[0].tools.map(t => t.function.name);
  for (const blocked of ['edit_file', 'write_file', 'propose_plan', 'offer_plan_finalization', 'undo_changes']) assert.ok(!names.includes(blocked), `teach must not offer ${blocked}`);
  for (const allowed of ['read_file', 'search_files', 'run_command', 'load_tools']) assert.ok(names.includes(allowed), `teach should offer ${allowed}`);
  // Rarely used tools are offered by name through load_tools; blocked ones are not even listed there.
  const loadable = requests[0].tools.find(t => t.function.name === 'load_tools').function.parameters.properties.names.items.enum;
  assert.ok(loadable.includes('web_search'), 'teach can load web_search');
  assert.ok(!loadable.includes('undo_changes'), 'teach cannot load undo_changes');
  const toolMsgs = requests[1].messages.filter(m => m.role === 'tool');
  assert.match(toolMsgs.find(m => m.tool_call_id === 'e1').content, /Teach mode is read-only[\s\S]*apply it/);
  assert.match(toolMsgs.find(m => m.tool_call_id === 'c1').content, /Teach mode: this command was not run/);
  assert.equal(fs.readFileSync(file, 'utf8'), 'export const t = 1;\n', 'file untouched');
});

/* ---------- final check after code changes ---------- */

function editingAgent(steps, perms) {
  const events = []; const bodies = [];
  const gateway = {
    url: 'http://x', async completeTurn() {},
    async chatStream(body) {
      bodies.push(structuredClone(body));
      const step = steps[bodies.length - 1];
      if (!step) return { content: 'Done.', tool_calls: [], finish_reason: 'stop' };
      return { content: '', tool_calls: step.map((c, i) => ({ id: `c${bodies.length}_${i}`, name: c[0], arguments: JSON.stringify(c[1]) })), finish_reason: 'tool_calls' };
    },
  };
  const agent = new AgentLoop({ gateway, post: m => events.push(m), getMode: () => 'build', getRootName: () => 'proj', getPermissions: () => P({ autoEdits: true, ...perms }), autoApproveMs: 10 });
  return { agent, events, bodies };
}
const reminders = (bodies) => bodies.map(b => b.messages.filter(m => m.role === 'user' && /^\[Kairo: final check\]/.test(typeof m.content === 'string' ? m.content : '')).length);

test('code changed and no check run: Kairo reminds once, the check runs without a card, then it finishes', async () => {
  // npm test passes; npm run build fails (no build script) in the next test.
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'fc', version: '1.0.0', scripts: { test: 'node -e ""' } }));
  const { agent, events, bodies } = editingAgent([
    [['write_file', { path: 'src/fc1.js', content: 'module.exports = 1;\n' }]],
    null,                                        // tries to finish → reminder
    [['run_command', { command: 'npm test' }]],
  ]);
  await agent.send('add fc1', [], 'SONNET', { forceMode: 'build' });
  assert.equal(reminders(bodies).at(-1), 1, 'exactly one reminder');
  assert.match(bodies[2].messages.at(-1).content, /nothing has checked it since your last edit, and this project has no saved verify command/);
  const req = events.find(e => e.type === 'terminalRequest');
  assert.equal(req.status, 'auto', 'a check runs without asking (no countdown)');
  assert.ok(events.filter(e => e.type === 'approvalRequest').every(e => e.name === 'write_file'), 'only the file edit counted down');
  assert.equal(events.find(e => e.type === 'terminalEnd').ok, true);
});

test('a failed check gets a "fix and run it again" reminder (at most twice); docs-only edits need no check', async () => {
  const failing = editingAgent([
    [['write_file', { path: 'src/fc2.js', content: 'x\n' }]],
    [['run_command', { command: 'npm run build' }]],
  ]);
  await failing.agent.send('add fc2', [], 'SONNET', { forceMode: 'build' });
  assert.equal(reminders(failing.bodies).at(-1), 2, 'stops reminding after two');
  assert.match(failing.bodies[3].messages.at(-1).content, /The last check \(`npm run build`\) failed/);
  fs.rmSync(path.join(root, 'package.json'), { force: true });

  const docs = editingAgent([[['write_file', { path: 'docs/notes.md', content: '# hi\n' }]]]);
  await docs.agent.send('write notes', [], 'SONNET', { forceMode: 'build' });
  assert.equal(reminders(docs.bodies).at(-1), 0);
  const plan = editingAgent([[['read_file', { path: 'docs/notes.md' }]]]);
  await plan.agent.send('look', [], 'SONNET', { forceMode: 'build' });
  assert.equal(reminders(plan.bodies).at(-1), 0, 'no edits, no reminder');
});

test('a declined check is respected: no reminder after the user rejects it', async () => {
  const { agent, events, bodies } = editingAgent([
    [['write_file', { path: 'src/fc3.js', content: 'x\n' }]],
    [['run_command', { command: 'npm test' }]],
  ], { autoChecks: false });
  const done = agent.send('add fc3', [], 'SONNET', { forceMode: 'build' });
  await waitFor(() => events.some(e => e.type === 'terminalRequest'));
  agent.approve(events.find(e => e.type === 'terminalRequest').callId, false);
  await done;
  assert.equal(reminders(bodies).at(-1), 0);
});

test('Kairo terminal: Git Bash path conversion only off for Windows /X switch commands (pnpm from Program Files works)', () => {
  const sh = load('src/tools/shell.ts', 'kairo-shell-env-bundle');
  assert.equal(sh.usesWindowsSwitches('pnpm run build'), false);
  assert.equal(sh.usesWindowsSwitches('npx vite build && pnpm test'), false);
  assert.equal(sh.usesWindowsSwitches('netstat -ano | findstr /R ":5173"'), true);
  assert.equal(sh.usesWindowsSwitches('taskkill /F /PID 4242'), true);
  const env = sh.gitBashEnv({ A: '1', MSYS_NO_PATHCONV: '1' }, 'gitbash', 'pnpm run build');
  assert.equal(env.MSYS_NO_PATHCONV, undefined);
  assert.equal(env.CHERE_INVOKING, '1');
  assert.equal(sh.gitBashEnv({ A: '1' }, 'gitbash', 'taskkill /F /PID 1').MSYS_NO_PATHCONV, '1');
  assert.deepEqual(sh.gitBashEnv({ A: '1', MSYS_NO_PATHCONV: '1' }, 'bash', 'pnpm run build'), { A: '1', MSYS_NO_PATHCONV: '1' }, 'Linux/macOS untouched');
});

test('Windows pnpm build workaround only selects an exact standalone build command', () => {
  const sh = load('src/tools/shell.ts', 'kairo-pnpm-build-bundle');
  assert.equal(sh.windowsPnpmBuild('pnpm run build'), true);
  assert.equal(sh.windowsPnpmBuild('  PNPM  run  build '), true);
  for (const cmd of ['pnpm run build && npm publish', 'pnpm run build | head', 'pnpm run build -- --watch', 'pnpm run build\nnpm publish', 'npx pnpm run build']) assert.equal(sh.windowsPnpmBuild(cmd), false, cmd);
  if (process.platform !== 'win32') assert.equal(sh.shellFor('pnpm run build', root).kind, 'bash');
});
