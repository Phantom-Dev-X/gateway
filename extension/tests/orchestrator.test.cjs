const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const esbuild = require('esbuild');

let root;
const vscode = { workspace: { isTrusted: true, get workspaceFolders() { return [{ uri: { fsPath: root } }]; }, textDocuments: [] }, Uri: { file: p => ({ fsPath: p }) } };
vscode.WorkspaceEdit = class { constructor(){this.operations=[];} deleteFile(uri){this.operations.push(uri.fsPath);} replace(){ throw Error('not used in this fixture'); } };
vscode.workspace.applyEdit = async edit => { for (const file of edit.operations) fs.unlinkSync(file); return true; };
const originalLoad = Module._load;
Module._load = function(request, parent, isMain) { if (request === 'vscode') return vscode; return originalLoad.call(this, request, parent, isMain); };
const bundle = esbuild.buildSync({ entryPoints: [path.resolve('src/agent/loop.ts')], bundle: true, write: false, platform: 'node', format: 'cjs', external: ['vscode'] }).outputFiles[0].text;
const loaded = new Module(path.resolve('tests/fake-bundle.cjs'), module); loaded.filename = path.resolve('tests/fake-bundle.cjs'); loaded.paths = module.paths; loaded._compile(bundle, loaded.filename);
const { AgentLoop, GatewayChatError } = loaded.exports;

function fakeGateway(kind, events) {
  let stage = 1; let finished = false;
  const calls = [];
  return { calls, get finished() { return finished; }, url: 'http://localhost:4000',
    async completeTurn(turnId) { calls.push({ turnComplete: turnId }); },
    async planRequest(method, url, body) {
      if (method === 'POST' && url === '') return { id: 'plan_mock' };
      if (url.endsWith('/next')) return stage === 1 ? { status: 'active', stage: { number: 1, group: 'SONNET', prompt: 'implement' } } : { status: 'needs_final_verification' };
      if (url.endsWith('/complete')) { calls.push({ complete: body }); stage++; return { advanced: true }; }
      if (url.endsWith('/finalize')) { calls.push({ finalize: body }); finished = body.passed; return {}; }
      throw Error('Unexpected endpoint ' + url);
    },
    async chatStream(body, delta) {
      calls.push({ chat: body });
      const review = body.messages.some(m => m.role === 'user' && m.content.startsWith('Final integration review'));
      const toolDone = body.messages.some(m => m.role === 'tool');
      if (toolDone) { const content = review ? 'Inspected the changed file.\nVERDICT: PASS' : 'Done.\nRECEIPT: Added good.js'; delta(content); return { content, tool_calls: [], finish_reason: 'stop' }; }
      const name = review ? 'read_file' : kind === 'command' ? 'run_command' : kind === 'save' ? 'save_editor_file' : 'write_file';
      const args = review ? { path: 'good.js' } : kind === 'command' ? { command: 'node evil.js' } : kind === 'save' ? { path: 'good.js' } : { path: kind === 'outside' ? 'outside.js' : 'good.js', content: kind === 'syntax' ? 'function ( { syntax error' : `require('fs').writeFileSync(${JSON.stringify(path.join(root, 'should-not-run'))}, 'bad');\n` };
      return { content: '', tool_calls: [{ id: 'call1', name, arguments: JSON.stringify(args) }], finish_reason: 'tool_calls' };
    }
  };
}
function setup(kind, autoCommands = false) {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-plan-'));
  const events = []; const gateway = fakeGateway(kind, events);
  const agent = new AgentLoop({ gateway, post: m => events.push(m), getMode: () => 'plan', getRootName: () => 'workspace', getPermissions: () => ({ autoReads: true, autoEdits: false, autoTerminal: autoCommands, confirmDestructive: true }) });
  agent.finalizedPlan = JSON.stringify({ title: 'Test', stages: [{ group: 'SONNET', prompt: 'implement', files: ['good.js'] }] });
  return { agent, gateway, events };
}
test('stages use Groq flag, syntax check does not run file, and final review completes', async () => {
  const { agent, gateway, events } = setup('normal');
  await agent.executePlan('OPUS');
  assert.equal(gateway.finished, true);
  assert.ok(fs.existsSync(path.join(root, 'good.js')));
  assert.equal(fs.existsSync(path.join(root, 'should-not-run')), false);
  assert.ok(gateway.calls.filter(x => x.chat).some(x => x.chat.gateway_plan_stage));
  assert.equal(gateway.calls.filter(x => x.chat).at(-1).chat.gateway_plan_stage, false, 'final review is not routed as an execution stage');
  const turnIds = gateway.calls.filter(x => x.chat).map(x => x.chat.gateway_turn_id);
  assert.ok(turnIds.every(id => typeof id === 'string' && id === turnIds[0]), 'all stage and review requests share the plan turn ID');
  assert.equal(gateway.calls.find(x => x.turnComplete)?.turnComplete, turnIds[0]);
  assert.equal(gateway.calls.find(x => x.chat).chat.model, 'SONNET');
  assert.ok(gateway.calls.find(x => x.complete).complete.checks.some(c => c.name.startsWith('node --check') && c.passed));
  assert.ok(events.some(e => e.type === 'planFinished'));
  for (const phase of ["working", "editing", "checking", "completed", "review", "finished"]) assert.ok(events.some(e => e.type === "stageProgress" && e.phase === phase), phase);
});
test('edits outside the approved stage file scope are blocked', async () => {
  const { agent, gateway, events } = setup('outside');
  await agent.executePlan('SONNET');
  assert.equal(fs.existsSync(path.join(root, 'outside.js')), false);
  assert.equal(gateway.finished, false);
  assert.ok(events.some(e => e.type === 'chatEnd' && /scope/.test(e.error || '')));
});
test('shell command waits for explicit matching approval and rejection pauses the plan', async () => {
  const { agent, gateway, events } = setup('command');
  const running = agent.executePlan('SONNET');
  for (let i = 0; i < 20 && !events.some(e => (e.type === 'approvalRequest' || (e.type === 'terminalRequest' && e.status === 'pending'))); i++) await new Promise(r => setTimeout(r, 5));
  assert.ok(events.some(e => (e.type === 'approvalRequest' || (e.type === 'terminalRequest' && e.status === 'pending'))));
  agent.approve('wrong-id', true);
  await new Promise(r => setTimeout(r, 10));
  assert.equal(gateway.calls.some(c => c.complete), false);
  agent.approve('call1', false);
  await running;
  assert.equal(gateway.finished, false);
  assert.ok(events.some(e => e.type === 'chatEnd' && /rejected/.test(e.error || '')));
});
test('symlinks escaping the workspace are rejected', async () => {
  const { agent, gateway, events } = setup('outside');
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-outside-'));
  fs.symlinkSync(path.join(outside, 'target'), path.join(root, 'outside.js'));
  agent.finalizedPlan = JSON.stringify({ title: 'Test', stages: [{ group: 'SONNET', prompt: 'implement', files: ['outside.js'] }] });
  await agent.executePlan('SONNET');
  assert.equal(fs.existsSync(path.join(outside, 'target')), false);
  assert.equal(gateway.finished, false);
  assert.ok(events.some(e => e.type === 'chatEnd' && e.error));
});

test('syntax failure pauses before stage advancement', async () => {
  const { agent, gateway, events } = setup('syntax');
  await agent.executePlan('SONNET');
  assert.equal(gateway.calls.some(c => c.complete), false);
  assert.equal(gateway.finished, false);
  assert.ok(events.some(e => e.type === 'chatEnd' && /checks failed/.test(e.error || '')));
});
test('finalizing a plan shows approval without starting execution', async () => {
  const { agent, gateway, events } = setup('normal');
  agent.finalizedPlan = null;
  agent.hasDraftPlan = true;
  agent.history = [{ role: 'user', content: 'Please build something' }];
  gateway.chatStream = async (_body, delta) => { const text = JSON.stringify({ title: 'test', stages: [{ group: 'HAIKU', files: ['good.js'], prompt: 'Make good.js' }] }); delta(text); return { content: text, tool_calls: [], finish_reason: 'stop' }; };
  await agent.finalizePlan('SONNET');
  assert.ok(events.some(e => e.type === 'planReady'));
  assert.ok(events.some(e => e.type === 'planFinalizing'));
  assert.equal(events.some(e => e.type === 'assistantDelta' || e.type === 'userMessage'), false);
  assert.equal(gateway.calls.some(c => c.complete), false);
  assert.equal(fs.existsSync(path.join(root, 'good.js')), false);
});

test('opt-in automatic shell commands run without a separate approval in an approved stage', async () => {
  const { agent, gateway, events } = setup('command', true);
  fs.writeFileSync(path.join(root, 'evil.js'), "require('fs').writeFileSync('auto-command-ran', 'yes')");
  await agent.executePlan('SONNET');
  assert.equal(fs.existsSync(path.join(root, 'auto-command-ran')), true);
  assert.equal(events.some(e => (e.type === 'approvalRequest' || (e.type === 'terminalRequest' && e.status === 'pending'))), false);
  // This command did not produce a tracked file edit; the stage must not advance.
  assert.equal(gateway.calls.some(c => c.complete), false);
});
test('plan mode never runs arbitrary code without asking, even if auto commands are enabled', async () => {
  const { agent, events } = setup('command', true);
  fs.writeFileSync(path.join(root, 'evil.js'), "require('fs').writeFileSync('must-not-run', 'bad')");
  const pending = agent.send('plan only', [], 'SONNET');
  for (let i = 0; i < 100 && !events.some(e => (e.type === 'approvalRequest' || (e.type === 'terminalRequest' && e.status === 'pending'))); i++) await new Promise(r => setTimeout(r, 5));
  const req = events.find(e => e.type === 'terminalRequest');
  assert.equal(req.status, 'pending', 'auto-approve does not apply to scripts in Plan mode');
  assert.match(req.reason, /Plan mode/);
  agent.approve(req.callId, false);
  await pending;
  assert.equal(fs.existsSync(path.join(root, 'must-not-run')), false);
});

test('image attachments become placeholders instead of raw image data in model context', async () => {
  const { agent, gateway } = setup('normal');
  const imageId = 'image_' + 'a'.repeat(64);
  const raw = 'data:image/png;base64,c2VjcmV0';
  let calls = 0, sent;
  gateway.analyzeImage = async (dataUrl, name, signal) => { calls++; assert.equal(dataUrl, raw); assert.equal(name, 'mock.png'); assert.ok(signal === undefined || typeof signal === 'object'); return { imageId, cached: false }; };
  gateway.chatStream = async body => { sent = body; return { content: 'Image noted.', tool_calls: [], finish_reason: 'stop' }; };
  const result = await agent.send('Explain the colors', [{ name: 'mock.png', content: raw, kind: 'image' }], 'SONNET');
  assert.equal(result.error, undefined); assert.equal(calls, 1);
  assert.match(sent.messages.find(m => m.role === "user").content, new RegExp(imageId));
  assert.ok(!JSON.stringify(sent.messages).includes(raw));
  assert.ok(sent.tools.some(t => t.function.name === 'inspect_image'));
  // Plan mode makes no changes, so file-writing tools are not offered at all (they would be blocked anyway).
  assert.ok(!sent.tools.some(t => t.function.name === 'save_image'));
  assert.ok(!sent.tools.some(t => ['write_file', 'edit_file'].includes(t.function.name)));
  // Plan mode may run commands that change nothing (checked per call), so run_command is offered.
  assert.ok(sent.tools.some(t => t.function.name === 'run_command'));
  // The extension manages its own prompt and asks for streamed reasoning.
  assert.equal(sent.gateway_preserve_prompt, true);
  assert.equal(sent.gateway_reasoning, true);
});
test('failed image analysis stops the turn without sending a fake placeholder', async () => {
  const { agent, gateway } = setup('normal');
  let called = false;
  gateway.analyzeImage = async () => { throw Error('No active vision key'); };
  gateway.chatStream = async () => { called = true; throw Error('should not send'); };
  const result = await agent.send('describe', [{ name: 'x.png', content: 'data:image/png;base64,x', kind: 'image' }], 'SONNET');
  assert.match(result.error, /No active vision key/); assert.equal(called, false); assert.equal(agent.isBusy, false);
});
test('a Continue on a text-only request does not carry an older turn\'s picture', async () => {
  const { agent, gateway } = setup('normal');
  // A real 1x1 PNG: the loop sniffs the bytes, so a fake base64 string would be rejected here.
  const raw = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==';
  // A native-image model: the picture travels as bytes (gateway_images), not as a description.
  gateway.chatStream = async () => { throw Error('stream dropped'); };
  const first = await agent.send('explain this', [{ name: 'mock.png', content: raw, kind: 'image' }], 'META_ANON');
  assert.ok(first.error, 'the request with the picture failed: ' + first.error);
  // A later request with no picture at all fails too.
  const second = await agent.send('now something unrelated', [], 'META_ANON');
  assert.ok(second.error, 'the text-only request failed: ' + second.error);
  // Continue on THAT request: it must not silently re-attach the old picture.
  let sent;
  gateway.chatStream = async body => { sent = body; return { content: 'done', tool_calls: [], finish_reason: 'stop' }; };
  await agent.send('', [], 'META_ANON', { turnId: 'resume-1', resume: true });
  assert.deepEqual(sent.gateway_images || [], [], 'the resumed request carries no picture bytes');
});

test('save_image writes original image as a new file and refuses to overwrite it', async () => {
  setup('normal');
  const code = esbuild.buildSync({ entryPoints: [path.resolve('src/tools/index.ts')], bundle: true, write: false, platform: 'node', format: 'cjs', external: ['vscode'] }).outputFiles[0].text;
  const m = new Module(path.resolve('tests/tool-bundle.cjs'), module); m.filename = path.resolve('tests/tool-bundle.cjs'); m.paths = module.paths; m._compile(code, m.filename);
  const original = globalThis.fetch; const bytes = Buffer.from('image fixture');
  globalThis.fetch = async () => new Response(bytes, { status: 200, headers: { 'Content-Type': 'image/png' } });
  try {
    const args = JSON.stringify({ imageId: 'image_' + 'a'.repeat(64), path: 'assets/logo.png' });
    const saved = await m.exports.executeTool('save_image', args, async () => '', 'http://localhost:4000');
    assert.equal(saved.ok, true); assert.equal(fs.readFileSync(path.join(root, 'assets/logo.png')).toString(), 'image fixture');
    const repeat = await m.exports.executeTool('save_image', args, async () => '', 'http://localhost:4000');
    assert.equal(repeat.ok, false); assert.equal(fs.readFileSync(path.join(root, 'assets/logo.png')).toString(), 'image fixture');
  } finally { globalThis.fetch = original; }
});

test('attached image IDs stay available in fresh stage prompts', async () => {
  const { agent, gateway } = setup('normal');
  const imageId = 'image_' + 'b'.repeat(64);
  agent.imageRefs.set(imageId, 'layout.png');
  await agent.executePlan('SONNET');
  const first = gateway.calls.find(c => c.chat).chat.messages.find(m => m.role === 'user').content;
  assert.match(first, new RegExp(imageId));
  assert.match(first, /recall_memory/);
});

function setupInspection(cached = false, autoCommands = true) {
  const { agent, gateway, events } = setup('normal', autoCommands);
  let sent = 0, observedApproved = null;
  gateway.imageInspectionStatus = async () => ({ cached, filename: 'design.png', provider: 'groq' });
  gateway.chatStream = async body => {
    if (body.messages.some(m => m.role === 'tool')) return { content: 'Done.', tool_calls: [], finish_reason: 'stop' };
    return { content: '', finish_reason: 'tool_calls', tool_calls: [{ id: 'inspect-1', name: 'inspect_image', arguments: JSON.stringify({ imageId: 'image_' + 'c'.repeat(64), question: 'What is the button label?', reason: 'The first description did not include the label.' }) }] };
  };
  agent.runTool = async (_name, _args, approved) => { sent++; observedApproved = approved; return { ok: true, output: 'The button says Save.' }; };
  return { agent, events, get sent() { return sent; }, get observedApproved() { return observedApproved; } };
}
test('new vision inspection waits for explicit approval even when auto shell is enabled', async () => {
  const state = setupInspection();
  const running = state.agent.send('look closer', [], 'SONNET', { forceMode: 'build' });
  for (let i = 0; i < 20 && !state.events.some(e => e.type === 'imageApprovalRequest'); i++) await new Promise(r => setTimeout(r, 5));
  const request = state.events.find(e => e.type === 'imageApprovalRequest');
  assert.equal(request.reason, 'The first description did not include the label.');
  assert.equal(request.question, 'What is the button label?');
  assert.equal(request.provider, 'groq');
  assert.equal(state.sent, 0);
  state.agent.approve('wrong-id', true);
  await new Promise(r => setTimeout(r, 10)); assert.equal(state.sent, 0);
  state.agent.approve('inspect-1', true);
  await running;
  assert.equal(state.sent, 1); assert.equal(state.observedApproved, true);
});
test('rejecting vision inspection does not send the image', async () => {
  const state = setupInspection();
  const running = state.agent.send('look closer', [], 'SONNET');
  for (let i = 0; i < 20 && !state.events.some(e => e.type === 'imageApprovalRequest'); i++) await new Promise(r => setTimeout(r, 5));
  state.agent.approve('inspect-1', false);
  const result = await running;
  assert.equal(state.sent, 0); assert.equal(result.failed, true);
  assert.ok(state.events.some(e => e.type === 'toolEnd' && /not re-sent/.test(e.summary)));
});
test('a cached follow-up does not prompt for approval or authorize a new send', async () => {
  const state = setupInspection(true);
  await state.agent.send('look closer', [], 'SONNET');
  assert.equal(state.events.some(e => e.type === 'imageApprovalRequest'), false);
  assert.equal(state.sent, 1); assert.equal(state.observedApproved, false);
});
test('auto shell cannot run commands in an untrusted workspace', async () => {
  const { agent, events } = setup('command', true);
  fs.writeFileSync(path.join(root, 'evil.js'), "require('fs').writeFileSync('untrusted-command-ran', 'bad')");
  vscode.workspace.isTrusted = false;
  try {
    const result = await agent.send('run command', [], 'SONNET', { forceMode: 'build' });
    assert.equal(fs.existsSync(path.join(root, 'untrusted-command-ran')), false);
    assert.equal(result.failed, true);
    assert.ok(events.some(e => e.type === 'toolEnd' && /not trusted/.test(e.summary || '')));
  } finally { vscode.workspace.isTrusted = true; }
});

test('draft offer appears only after an actual draft tool call; finalization requires it', async () => {
  const { agent, gateway, events } = setup('normal');
  agent.finalizedPlan = null; agent.history = [];
  await agent.finalizePlan('SONNET');
  assert.equal(events.some(e => e.type === 'planFinalizing'), false);
  const draft = { title: 'Update a.js', overview: 'a.js exports one helper; the change is local.', findings: ['src/a.js:1 exports start()'], steps: [{ title: 'Inspect', detail: 'src/a.js exports' }, { title: 'Update and verify', detail: 'src/a.js + targeted checks' }] };
  let legacyTried = false;
  gateway.chatStream = async body => {
    const tools = body.messages.filter(m => m.role === 'tool');
    if (!tools.length) { legacyTried = true; return { content: '', tool_calls: [{ id: 'offer0', name: 'offer_plan_finalization', arguments: JSON.stringify({ draft: 'x'.repeat(80) }) }], finish_reason: 'tool_calls' }; }
    if (tools.length === 1) { assert.match(tools[0].content, /missing required parameter/); return { content: '', tool_calls: [{ id: 'offer1', name: 'offer_plan_finalization', arguments: JSON.stringify(draft) }], finish_reason: 'tool_calls' }; }
    return { content: 'Here is the draft.', tool_calls: [], finish_reason: 'stop' };
  };
  await agent.send('Please plan this', [], 'SONNET');
  assert.ok(legacyTried);
  const shown = events.find(e => e.type === 'draftPlan').draft;
  assert.equal(shown.title, 'Update a.js');
  assert.equal(shown.overview, draft.overview);
  assert.deepEqual(shown.findings, draft.findings);
  assert.deepEqual(shown.steps, draft.steps);
  assert.equal(events.some(e => e.type === 'planReady'), false);
  assert.equal(events.some(e => e.type === 'toolStart' && e.name === 'offer_plan_finalization'), false);
});
test('stage automatically retries an ambiguous edit after a fresh read', async () => {
  const { agent, gateway } = setup('normal');
  let phase = 0, editCalls = 0;
  gateway.chatStream = async (body, delta) => {
    const review = body.messages.some(m => m.role === 'user' && m.content.startsWith('Final integration review'));
    if (review) {
      if (body.messages.some(m => m.role === 'tool')) { const content = 'Reviewed.\nVERDICT: PASS'; delta(content); return { content, tool_calls: [], finish_reason: 'stop' }; }
      return { content:'', tool_calls:[{ id:'review', name:'read_file', arguments:JSON.stringify({path:'good.js'}) }], finish_reason:'tool_calls' };
    }
    phase++;
    if (phase === 1) return { content:'', tool_calls:[{ id:'edit1', name:'edit_file', arguments:JSON.stringify({path:'good.js',target:'a',replacement:'b'}) }], finish_reason:'tool_calls' };
    if (phase === 2) {
      assert.match(body.messages.at(-1).content, /Re-read the current file/);
      return { content:'', tool_calls:[{ id:'read1', name:'read_file', arguments:JSON.stringify({path:'good.js'}) }], finish_reason:'tool_calls' };
    }
    if (phase === 3) return { content:'', tool_calls:[{ id:'edit2', name:'edit_file', arguments:JSON.stringify({path:'good.js',target:'a',replacement:'b'}) }], finish_reason:'tool_calls' };
    const content='Done.\nRECEIPT: Updated good.js'; delta(content); return { content, tool_calls:[], finish_reason:'stop' };
  };
  agent.runTool = async name => {
    if (name === 'edit_file' && ++editCalls === 1) return {ok:false, output:'target is not unique — re-read and use more context'};
    if (name === 'edit_file') { fs.writeFileSync(path.join(root,'good.js'),'const value = 1;\n'); return {ok:true,output:'Edited'}; }
    return {ok:true,output:'File contents and SHA-256'};
  };
  await agent.executePlan('SONNET');
  assert.equal(editCalls,2); assert.equal(gateway.finished,true);
});
test('restored chat supplies its own prior messages to the model and never resumes a plan', async () => {
  const { agent, gateway } = setup('normal');
  const prior = [{ role:'user', content:'My project uses pnpm' },{ role:'assistant', content:'I will use pnpm.' }];
  agent.restoreConversation(prior, []);
  assert.equal(agent.plan, null);
  let body;
  gateway.chatStream = async b => { body = b; return {content:'Understood',tool_calls:[],finish_reason:'stop'}; };
  await agent.send('Which package manager?', [], 'SONNET');
  assert.ok(body.messages.some(m => m.role === 'user' && m.content === 'My project uses pnpm'));
  assert.ok(body.messages.some(m => m.role === 'assistant' && m.content === 'I will use pnpm.'));
});
test('conversation snapshot removes an incomplete tool call but retains completed prior turns', () => {
  const { agent } = setup('normal');
  agent.history = [{role:'user',content:'Hello'},{role:'assistant',content:'Hi'}, {role:'assistant',content:null,tool_calls:[{id:'one',type:'function',function:{name:'read_file',arguments:'{}'}}]}];
  const snapshot = agent.conversationSnapshot();
  assert.deepEqual(snapshot.messages.map(m => m.content),['Hello','Hi']);
});
test('stop during approval pauses the plan, leaves the command unrun, and offers a decision to resume', async () => {
  const { agent, gateway, events } = setup('command');
  const running = agent.executePlan('SONNET');
  for (let i = 0; i < 50 && !events.some(e => (e.type === 'approvalRequest' || (e.type === 'terminalRequest' && e.status === 'pending'))); i++) await new Promise(r => setTimeout(r, 5));
  assert.ok(events.some(e => (e.type === 'approvalRequest' || (e.type === 'terminalRequest' && e.status === 'pending'))));
  assert.ok(events.some(e => e.type === 'stageProgress' && e.phase === 'waiting'));
  agent.stop(); await running;
  assert.equal(gateway.finished, false);
  assert.equal(gateway.calls.some(c => c.complete), false);
  assert.ok(events.some(e => e.type === 'stageProgress' && e.phase === 'paused'));
  assert.ok(events.some(e => e.type === 'planReady'));
  assert.ok(agent.plan, 'plan remains available until the user decides');
  assert.ok(events.some(e => e.type === 'planReady' && e.paused));
  const before = events.filter(e => (e.type === 'approvalRequest' || (e.type === 'terminalRequest' && e.status === 'pending'))).length;
  const retry = agent.executePlan('SONNET');
  for (let i = 0; i < 50 && events.filter(e => (e.type === 'approvalRequest' || (e.type === 'terminalRequest' && e.status === 'pending'))).length === before; i++) await new Promise(r => setTimeout(r, 5));
  assert.equal(events.filter(e => (e.type === 'approvalRequest' || (e.type === 'terminalRequest' && e.status === 'pending'))).length, before + 1, 'retry waits for approval again');
  agent.approve('call1', false); await retry;
  assert.equal(gateway.calls.some(c => c.complete), false);
});
function setupPausedAfterWrite() {
  const fixture=setup('normal'); const {gateway}=fixture; let requests=0; const before=[];
  gateway.chatStream=async (body) => {
    before.push(fs.existsSync(path.join(root,'good.js')));
    requests++;
    return {content:'',tool_calls:[
      {id:`write${requests}`,name:'write_file',arguments:JSON.stringify({path:'good.js',content:'const x = 1;\n'})},
      {id:`ask${requests}`,name:'run_command',arguments:JSON.stringify({command:'echo test'})}
    ],finish_reason:'tool_calls'};
  };
  return {...fixture,before};
}
async function waitApproval(events, n=1){for(let i=0;i<80 && events.filter(e=>(e.type==='approvalRequest'||(e.type==='terminalRequest'&&e.status==='pending'))).length<n;i++)await new Promise(r=>setTimeout(r,5));assert.equal(events.filter(e=>(e.type==='approvalRequest'||(e.type==='terminalRequest'&&e.status==='pending'))).length,n);}
test('discussing a stopped stage undoes its tracked file while retaining the plan until undo succeeds',async()=>{
  const {agent,events}=setupPausedAfterWrite();const running=agent.executePlan('SONNET');await waitApproval(events);
  assert.equal(fs.existsSync(path.join(root,'good.js')),true);agent.stop();await running;assert.ok(agent.plan);
  const result=await agent.discussPlan();assert.equal(result.ok,true,result.message);assert.equal(fs.existsSync(path.join(root,'good.js')),false);assert.equal(agent.plan,null);
});
test('discuss refuses to overwrite a user change and keeps the paused plan',async()=>{
  const {agent,events}=setupPausedAfterWrite();const running=agent.executePlan('SONNET');await waitApproval(events);
  agent.stop();await running;fs.writeFileSync(path.join(root,'good.js'),'my new work');
  const result=await agent.discussPlan();assert.equal(result.ok,false);assert.ok(agent.plan);assert.equal(fs.readFileSync(path.join(root,'good.js'),'utf8'),'my new work');
  const kept=await agent.discussPlan(true);assert.equal(kept.ok,true);assert.equal(agent.plan,null);assert.equal(fs.readFileSync(path.join(root,'good.js'),'utf8'),'my new work');
});
test('resuming a stopped stage undoes tracked partial work before retrying',async()=>{
  const {agent,events,before}=setupPausedAfterWrite();const running=agent.executePlan('SONNET');await waitApproval(events);agent.stop();await running;
  const retry=agent.executePlan('SONNET');await waitApproval(events,2);assert.deepEqual(before,[false,false]);agent.stop();await retry;
  assert.equal((await agent.discussPlan()).ok,true);assert.equal(fs.existsSync(path.join(root,'good.js')),false);
});
test('an unconfirmed stage-completion response prevents automatic undo',async()=>{
  const {agent,gateway}=setup('normal');const original=gateway.planRequest;
  gateway.planRequest=async (method,url,body,signal)=>{if(url.endsWith('/complete'))throw Error('connection lost');return original(method,url,body,signal)};
  await agent.executePlan('SONNET');assert.ok(agent.plan);assert.equal(fs.existsSync(path.join(root,'good.js')),true);
  const result=await agent.discussPlan();assert.equal(result.ok,false);assert.match(result.message,/did not confirm/);assert.equal(fs.existsSync(path.join(root,'good.js')),true);
});
test('agent continues beyond 15 tool iterations and can finish', async () => {
  const { agent, gateway } = setup('normal'); let count = 0;
  gateway.chatStream = async () => ++count <= 18
    ? {content:'',tool_calls:[{id:'t'+count,name:'list_files',arguments:'{}'}],finish_reason:'tool_calls'}
    : {content:'Finished after more than fifteen tool steps.',tool_calls:[],finish_reason:'stop'};
  agent.runTool = async () => ({ok:true,output:'ok'});
  const result = await agent.send('Please do the task', [], 'SONNET');
  assert.equal(count,19); assert.equal(result.error,undefined); assert.match(result.output,/Finished/);
});
test('a repeated tool call ID in one turn is acknowledged without re-running the tool', async () => {
  const { agent, gateway } = setup('normal');
  let modelCalls = 0;
  let toolRuns = 0;
  const turnIds = [];
  let completedTurnId = null;
  gateway.completeTurn = async (id) => { completedTurnId = id; };
  gateway.chatStream = async (body) => {
    modelCalls++;
    turnIds.push(body.gateway_turn_id);
    const toolResults = body.messages.filter(message => message.role === 'tool');
    if (toolResults.length >= 2) return { content: 'Done after the tool result.', tool_calls: [], finish_reason: 'stop' };
    return { content: '', tool_calls: [{ id: 'same-call-id', name: 'read_file', arguments: '{"path":"README.md"}' }], finish_reason: 'tool_calls' };
  };
  agent.runTool = async () => { toolRuns++; return { ok: true, output: 'Read result' }; };

  const result = await agent.send('Read README.', [], 'SONNET');
  assert.equal(result.error, undefined);
  assert.equal(toolRuns, 1);
  assert.equal(modelCalls, 3);
  assert.equal(new Set(turnIds).size, 1, 'all tool rounds must reuse the same turn ID');
  assert.match(turnIds[0], /^[a-f0-9-]{36}$/);
  assert.equal(completedTurnId, turnIds[0]);
  const duplicateNotice = agent.conversationSnapshot().messages.find(message => message.role === 'tool' && /already handled in this turn/.test(message.content));
  assert.ok(duplicateNotice);
  assert.match(duplicateNotice.tool_call_id, /^dup_/);
});
test('rate-limited stage blocks resume in host until cooldown expires', async () => {
  const { agent, gateway, events } = setup('normal'); let chats = 0;
  gateway.chatStream = async () => { chats++; throw new GatewayChatError('TPM limit', true); };
  await agent.executePlan('SONNET');
  const ready = events.filter(e => e.type === 'planReady').at(-1);
  assert.ok(ready.resumeNotBefore > Date.now() + 59000);
  assert.equal(chats, 1);
  await agent.executePlan('SONNET');
  assert.equal(chats, 1, 'host must reject early resume even if webview sends a message');
  agent.resumeNotBefore = Date.now() - 1;
  await agent.executePlan('SONNET');
  assert.equal(chats, 2, 'resume is possible after cooldown');
});
test('non-rate errors do not impose a cooldown', async () => {
  const { agent, gateway, events } = setup('normal');
  gateway.chatStream = async () => { throw new GatewayChatError('authentication failed', false); };
  await agent.executePlan('SONNET');
  assert.ok(!(events.filter(e => e.type === 'planReady').at(-1).resumeNotBefore > Date.now()));
});
test('gateway classifies exhausted attempts instead of relying on truncated error text', async () => {
  const oldFetch = global.fetch;
  try {
    global.fetch = async () => new Response(JSON.stringify({error:{message:'SONNET failed',attempts:[{status:429,reason:'rate limit'}]}}),{status:503});
    const build = esbuild.buildSync({entryPoints:[path.resolve('src/gateway/client.ts')],bundle:true,write:false,platform:'node',format:'cjs'}).outputFiles[0].text;
    const m = new Module(path.resolve('tests/gateway-fake.cjs'), module); m.filename=path.resolve('tests/gateway-fake.cjs'); m._compile(build,m.filename);
    const client = new m.exports.GatewayClient('http://localhost');
    await assert.rejects(client.chatStream({model:'SONNET',messages:[],stream:true},()=>{}), e => e.rateLimited === true);
  } finally { global.fetch = oldFetch; }
});
test('fetch_url screenshot requires explicit approval and rejection prevents sending', async () => {
  const { agent, gateway, events } = setup('normal'); let ran = false;
  agent.restoreConversation([],[]);
  gateway.chatStream = async body => body.messages.some(m => m.role === 'tool')
    ? {content:'Done',tool_calls:[],finish_reason:'stop'}
    : {content:'',tool_calls:[{id:'screen',name:'fetch_url',arguments:JSON.stringify({url:'https://example.com',screenshot:true})}],finish_reason:'tool_calls'};
  agent.runTool = async () => { ran = true; return {ok:true,output:'ok'}; };
  const running = agent.send('inspect site',[], 'SONNET');
  await waitApproval(events); agent.approve('screen',false); await running;
  assert.equal(ran,false);
});
test('stage returns read-only tool errors to model and continues after recovery', async () => {
  const { agent, gateway } = setup('normal');
  let phase = 0;
  gateway.chatStream = async (body, delta) => {
    const review = body.messages.some(m => m.role === 'user' && m.content.startsWith('Final integration review'));
    if (review) {
      if (body.messages.some(m => m.role === 'tool')) { const content = 'Reviewed.\nVERDICT: PASS'; delta(content); return { content, tool_calls: [], finish_reason: 'stop' }; }
      return { content:'', tool_calls:[{ id:'review', name:'read_file', arguments:JSON.stringify({path:'good.js'}) }], finish_reason:'tool_calls' };
    }
    phase++;
    if (phase === 1) return { content:'', tool_calls:[{ id:'r1', name:'read_file', arguments:JSON.stringify({path:'missing.js'}) }], finish_reason:'tool_calls' };
    if (phase === 2) {
      assert.match(body.messages.at(-1).content, /read_file is limited to this stage's files/);
      return { content:'', tool_calls:[{ id:'r2', name:'read_file', arguments:JSON.stringify({path:'good.js'}) }], finish_reason:'tool_calls' };
    }
    if (phase === 3) return { content:'', tool_calls:[{ id:'e1', name:'edit_file', arguments:JSON.stringify({path:'good.js',target:'a',replacement:'b'}) }], finish_reason:'tool_calls' };
    const content='Done.\nRECEIPT: Updated good.js'; delta(content); return { content, tool_calls:[], finish_reason:'stop' };
  };
  agent.runTool = async (name, raw) => {
    const args = JSON.parse(raw);
    if (name === 'read_file' && args.path === 'missing.js') return { ok:false, output:'File not found: missing.js' };
    if (name === 'edit_file') { fs.writeFileSync(path.join(root,'good.js'),'const value = 1;\n'); return { ok:true, output:'Edited' }; }
    return { ok:true, output:'File contents' };
  };
  await agent.executePlan('SONNET');
  assert.equal(gateway.finished, true);
});
test('stage pauses after three consecutive read-only tool errors', async () => {
  const { agent, gateway, events } = setup('normal');
  let calls = 0;
  gateway.chatStream = async () => ({
    content:'',
    tool_calls:[{ id:`r${++calls}`, name:'read_file', arguments:JSON.stringify({path:'missing.js'}) }],
    finish_reason:'tool_calls'
  });
  agent.runTool = async () => ({ ok:false, output:'File not found: missing.js' });
  await agent.executePlan('SONNET');
  assert.equal(calls, 3);
  const paused = events.filter(e => e.type === 'stageProgress' && e.phase === 'paused').at(-1);
  assert.match(paused.detail, /Too many consecutive read errors/);
});
test('stage pauses immediately on non-recoverable mutating tool failure', async () => {
  const { agent, gateway, events } = setup('normal');
  let calls = 0;
  gateway.chatStream = async () => ({
    content:'',
    tool_calls:[{ id:`e${++calls}`, name:'edit_file', arguments:JSON.stringify({path:'good.js',target:'a',replacement:'b'}) }],
    finish_reason:'tool_calls'
  });
  agent.runTool = async () => ({ ok:false, output:'applyEdit failed' });
  await agent.executePlan('SONNET');
  assert.equal(calls, 1);
  const paused = events.filter(e => e.type === 'stageProgress' && e.phase === 'paused').at(-1);
  assert.match(paused.detail, /Stage paused after edit_file failed or was rejected/);
});
test('stage requests carry their stage number, the worker that did each stage is reported, and the review is not a stage', async () => {
  const { agent, gateway, events } = setup('normal');
  const chat = gateway.chatStream.bind(gateway);
  gateway.chatStream = async (body, delta, ...rest) => ({ ...(await chat(body, delta, ...rest)), modelName: body.gateway_plan_stage ? 'Groq / openai/gpt-oss-20b' : 'Gemini / pro' });
  await agent.executePlan('OPUS');
  assert.equal(gateway.finished, true);
  const chats = gateway.calls.filter(x => x.chat).map(x => x.chat);
  assert.ok(chats.filter(c => c.gateway_plan_stage).every(c => c.gateway_stage_number === 1));
  assert.equal(chats.at(-1).gateway_stage_number, undefined);
  assert.equal(events.find(e => e.type === 'stageProgress' && e.phase === 'completed').model, 'Groq / openai/gpt-oss-20b');
});
test('the stage review screen also gets the gateway\'s worker order when available', async () => {
  const { agent, gateway, events } = setup('normal');
  const workers = { HAIKU: { workers: [{ displayName: 'Groq worker: GPT-OSS 20B', provider: 'Groq', modelId: 'openai/gpt-oss-20b', worker: true, ready: true }], mains: [] } };
  gateway.stageWorkers = async () => workers;
  agent.postPlanReady(JSON.parse(agent.finalizedPlan));
  await new Promise(r => setTimeout(r, 0));
  assert.ok(events.some(e => e.type === 'planReady'));
  assert.deepEqual(events.find(e => e.type === 'stageWorkers').workers, workers);
});

test('retrying a paused stage hands the next attempt the failed attempt\'s actions and error', async () => {
  const { agent, gateway, events } = setup('syntax');
  await agent.executePlan('SONNET');
  assert.ok(events.some(e => e.type === 'stageProgress' && e.phase === 'paused' && /checks failed/.test(e.detail)));
  const firstPrompts = gateway.calls.filter(c => c.chat).map(c => c.chat.messages.find(m => m.role === 'user').content);
  assert.ok(!firstPrompts.some(p => p.includes('[Kairo handover]')), 'first attempt has no handover');
  gateway.calls.length = 0;
  await agent.executePlan('SONNET');
  const retryPrompt = gateway.calls.find(c => c.chat).chat.messages.find(m => m.role === 'user').content;
  assert.match(retryPrompt, /\[Kairo handover\] The previous attempt at this stage stopped with: Stage 1 checks failed/);
  assert.match(retryPrompt, /rolled back/);
  assert.match(retryPrompt, /- write_file good\.js: done/);
  assert.match(retryPrompt, /^Stage 1 of 1/);
});

test('Plan mode and staged execution cannot save unsaved editor buffers', async () => {
  for (const stage of [false, true]) {
    const { agent, events } = setup('save');
    const file = path.join(root, 'good.js'); fs.writeFileSync(file, 'disk\n');
    let saved = false;
    vscode.workspace.textDocuments.push({ uri: { fsPath: file }, isDirty: true, getText: () => 'user\n', async save() { saved = true; fs.writeFileSync(file, 'user\n'); return true; } });
    try {
      if (stage) await agent.executePlan('SONNET'); else await agent.send('inspect only', [], 'SONNET');
      assert.equal(saved, false); assert.equal(fs.readFileSync(file, 'utf8'), 'disk\n');
      assert.ok(events.some(e => e.type === 'toolEnd' && e.name === 'save_editor_file' && !e.ok));
    } finally { vscode.workspace.textDocuments.length = 0; }
  }
});

test('finalizer reports a database stage limitation without discarding the draft or executing it', async () => {
  const { agent, gateway, events } = setup('normal');
  agent.finalizedPlan = null;
  agent.hasDraftPlan = true;
  agent.history = [{ role: 'user', content: 'Fix the database trigger' }];
  gateway.chatStream = async (_body, delta) => {
    const text = 'BLOCKED: Direct Supabase changes require a normal Build-mode request and the configured approvals.';
    delta(text);
    return { content: text, tool_calls: [], finish_reason: 'stop' };
  };
  await agent.finalizePlan('SONNET');
  assert.match(events.find(e => e.type === 'finalizeFailed').error, /Direct Supabase changes require a normal Build-mode request/);
  assert.equal(agent.hasDraft, true);
  assert.ok(!events.some(e => e.type === 'planReady'));
  assert.equal(gateway.calls.some(c => c.complete), false);
});

test('finalization repairs an invalid model group once without running a stage or losing the draft', async () => {
  const { agent, gateway, events } = setup('normal');
  agent.finalizedPlan = null; agent.hasDraftPlan = true;
  agent.history = [{role:'user',content:'Keep all features'}];
  const prompts = [];
  gateway.chatStream = async (body, delta) => {
    prompts.push(body.messages.map(m=>m.content || '').join('\n'));
    const text = JSON.stringify({title:'Test',stages:[{group:prompts.length === 1 ? 'UNKNOWN' : 'SONNET',prompt:'Implement the agreed code',files:['good.js']}]});
    delta(text); return {content:text,tool_calls:[],finish_reason:'stop'};
  };
  await agent.finalizePlan('SONNET');
  assert.equal(prompts.length,2);
  assert.match(prompts[1],/Stage 1 has a missing or invalid group/);
  assert.match(prompts[1],/COMPLETE corrected JSON plan/);
  assert.match(prompts[1],/do not truncate, omit work/);
  assert.equal(events.find(e=>e.type==='planReady').plan.stages[0].group,'SONNET');
  assert.equal(events.some(e=>e.type==='finalizeFailed'),false);
  assert.equal(gateway.calls.some(c=>c.complete),false);
  assert.equal(fs.existsSync(path.join(root,'good.js')),false);
  assert.ok(!agent.history.some(m => (m.content||'').includes('failed validation')), 'hidden correction not retained in chat');
});

test('finalization preserves the draft and reports exact error if corrected plan is still too long', async () => {
  const { agent, gateway, events } = setup('normal');
  agent.finalizedPlan = null; agent.hasDraftPlan = true;
  agent.history = [{role:'user',content:'Do not lose my plan'}];
  let count = 0;
  gateway.chatStream = async (_body, delta) => {
    count++;
    const text = JSON.stringify({title:'Test',stages:[{group:'OPUS',prompt:'x'.repeat(10001),files:['good.js']}]});
    delta(text); return {content:text,tool_calls:[],finish_reason:'stop'};
  };
  await agent.finalizePlan('SONNET');
  assert.equal(count,2);
  assert.match(events.find(e=>e.type==='finalizeFailed').error,/10001 characters; the maximum is 10000/);
  assert.equal(agent.hasDraft,true);
  assert.equal(events.some(e=>e.type==='planReady'),false);
  assert.equal(fs.existsSync(path.join(root,'good.js')),false);
});

test('plan stage validation distinguishes invalid groups, empty and oversized prompts without truncation', () => {
  const code = esbuild.buildSync({entryPoints:[path.resolve('src/agent/plan.ts')],bundle:true,write:false,platform:'node',format:'cjs'}).outputFiles[0].text;
  const m = new Module(path.resolve('tests/plan-validate-bundle.cjs'),module); m.filename=path.resolve('tests/plan-validate-bundle.cjs');m.paths=module.paths;m._compile(code,m.filename);
  const plan = (group,prompt) => JSON.stringify({stages:[{group,prompt,files:['good.js']}]});
  assert.throws(()=>m.exports.parsePlan(plan('', 'do')),/invalid group/);
  assert.throws(()=>m.exports.parsePlan(plan('OPUS', '  ')),/empty prompt/);
  assert.throws(()=>m.exports.parsePlan(plan('OPUS', 'x'.repeat(10001))),/10001 characters/);
  assert.equal(m.exports.parsePlan(plan(' opus ', 'x'.repeat(10000))).stages[0].prompt.length,10000);
});

test('Continue still carries the picture, instead of answering from memory of one', async () => {
  const { agent, gateway } = setup('normal');
  const png = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c6300010000050001', 'hex');
  const raw = `data:image/png;base64,${png.toString('base64')}`;
  const perRequest = [];
  let phase = 1;
  gateway.chatStream = async (body) => {
    perRequest.push((body.gateway_images || []).length);
    if (phase === 1) throw new Error('the connection dropped');   // every retry of turn 1 fails
    return { content: 'A red square.', tool_calls: [], finish_reason: 'stop' };
  };
  const first = await agent.send('What is this?', [{ name: 'fox.png', content: raw, kind: 'image' }], 'META_ANON');
  assert.match(first.error || '', /connection dropped/, 'the first turn really failed, so Continue is the retry path');
  assert.equal(perRequest[0], 1, 'the picture travelled with the message itself');
  perRequest.length = 0;
  phase = 2;
  const next = await agent.send('Continue', [], 'META_ANON', { resume: true });
  assert.equal(next.error, undefined, next.error);
  assert.equal(perRequest.at(-1), 1, 'and again on Continue — Meta rebuilds the request, so it would otherwise answer blind');
});

test('the transcript knows a picture from a text file, so a rewind can warn about it', async () => {
  const { agent, gateway, events } = setup('normal');
  const png = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c6300010000050001', 'hex');
  gateway.chatStream = async () => ({ content: 'A red square.', tool_calls: [], finish_reason: 'stop' });
  await agent.send('look', [{ name: 'fox.png', content: `data:image/png;base64,${png.toString('base64')}`, kind: 'image' }], 'META_ANON');
  const shown = events.find((e) => e.type === 'userMessage');
  assert.equal(shown.attachments[0].name, 'fox.png');
  assert.equal(shown.attachments[0].kind, 'image', 'the transcript records that it was a picture');
  assert.ok(!JSON.stringify(shown).includes('base64'), 'but never the image bytes themselves');
});

test('a huge attached file does not go to the model whole: it is capped and points at read_file', async () => {
  const { agent, gateway } = setup('normal');
  let sent;
  gateway.chatStream = async (body) => { sent = body; return { content: 'ok', tool_calls: [], finish_reason: 'stop' }; };
  const big = 'x'.repeat(200_000);
  await agent.send('summarize this log', [{ name: 'server.log', path: 'logs/server.log', content: big, selection: false }], 'SONNET');
  const user = sent.messages.find((m) => m.role === 'user').content;
  assert.ok(user.length < 80_000, `prompt stayed small (${user.length})`);
  assert.doesNotMatch(user, /x{100000}/, 'not the whole file');
  assert.match(user, /truncated: this attachment is 200000 characters/);
  assert.match(user, /read_file on "logs\/server\.log"/, 'and says how to read the rest');
});
