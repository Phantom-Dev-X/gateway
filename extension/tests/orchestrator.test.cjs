const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const esbuild = require('esbuild');

let root;
const vscode = { workspace: { isTrusted: true, get workspaceFolders() { return [{ uri: { fsPath: root } }]; }, textDocuments: [] }, Uri: { file: p => ({ fsPath: p }) } };
const originalLoad = Module._load;
Module._load = function(request, parent, isMain) { if (request === 'vscode') return vscode; return originalLoad.call(this, request, parent, isMain); };
const bundle = esbuild.buildSync({ entryPoints: [path.resolve('src/loop.ts')], bundle: true, write: false, platform: 'node', format: 'cjs', external: ['vscode'] }).outputFiles[0].text;
const loaded = new Module(path.resolve('tests/fake-bundle.cjs'), module); loaded.filename = path.resolve('tests/fake-bundle.cjs'); loaded.paths = module.paths; loaded._compile(bundle, loaded.filename);
const { AgentLoop } = loaded.exports;

function fakeGateway(kind, events) {
  let stage = 1; let finished = false;
  const calls = [];
  return { calls, get finished() { return finished; }, url: 'http://localhost:4000',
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
      const name = review ? 'read_file' : kind === 'command' ? 'run_command' : 'write_file';
      const args = review ? { path: 'good.js' } : kind === 'command' ? { command: 'node evil.js' } : { path: kind === 'outside' ? 'outside.js' : 'good.js', content: kind === 'syntax' ? 'function ( { syntax error' : `require('fs').writeFileSync(${JSON.stringify(path.join(root, 'should-not-run'))}, 'bad');\n` };
      return { content: '', tool_calls: [{ id: 'call1', name, arguments: JSON.stringify(args) }], finish_reason: 'tool_calls' };
    }
  };
}
function setup(kind, autoCommands = false) {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-plan-'));
  const events = []; const gateway = fakeGateway(kind, events);
  const agent = new AgentLoop(gateway, m => events.push(m), () => 'plan', () => 'workspace', () => 5, () => '', () => autoCommands);
  agent.finalizedPlan = JSON.stringify({ title: 'Test', stages: [{ group: 'SONNET', prompt: 'implement', files: ['good.js'] }] });
  return { agent, gateway, events };
}
test('stages use Groq flag, syntax check does not run file, and final review completes', async () => {
  const { agent, gateway, events } = setup('normal');
  await agent.executePlan('OPUS');
  assert.equal(gateway.finished, true);
  assert.ok(fs.existsSync(path.join(root, 'good.js')));
  assert.equal(fs.existsSync(path.join(root, 'should-not-run')), false);
  assert.ok(gateway.calls.filter(x => x.chat).every(x => x.chat.gateway_plan_stage));
  assert.equal(gateway.calls.find(x => x.chat).chat.model, 'SONNET');
  assert.ok(gateway.calls.find(x => x.complete).complete.checks.some(c => c.name.startsWith('node --check') && c.passed));
  assert.ok(events.some(e => e.type === 'planFinished'));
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
  for (let i = 0; i < 20 && !events.some(e => e.type === 'approvalRequest'); i++) await new Promise(r => setTimeout(r, 5));
  assert.ok(events.some(e => e.type === 'approvalRequest'));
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
  agent.history = [{ role: 'user', content: 'Please build something' }];
  gateway.chatStream = async () => ({ content: JSON.stringify({ title: 'test', stages: [{ group: 'HAIKU', files: ['good.js'], prompt: 'Make good.js' }] }), tool_calls: [], finish_reason: 'stop' });
  await agent.finalizePlan('SONNET');
  assert.ok(events.some(e => e.type === 'planReady'));
  assert.equal(gateway.calls.some(c => c.complete), false);
  assert.equal(fs.existsSync(path.join(root, 'good.js')), false);
});

test('opt-in automatic shell commands run without a separate approval in an approved stage', async () => {
  const { agent, gateway, events } = setup('command', true);
  fs.writeFileSync(path.join(root, 'evil.js'), "require('fs').writeFileSync('auto-command-ran', 'yes')");
  await agent.executePlan('SONNET');
  assert.equal(fs.existsSync(path.join(root, 'auto-command-ran')), true);
  assert.equal(events.some(e => e.type === 'approvalRequest'), false);
  // This command did not produce a tracked file edit; the stage must not advance.
  assert.equal(gateway.calls.some(c => c.complete), false);
});
test('plan mode stays read-only even if auto commands are enabled', async () => {
  const { agent, events } = setup('command', true);
  fs.writeFileSync(path.join(root, 'evil.js'), "require('fs').writeFileSync('must-not-run', 'bad')");
  const result = await agent.send('plan only', [], 'SONNET');
  assert.equal(fs.existsSync(path.join(root, 'must-not-run')), false);
  assert.equal(events.some(e => e.type === 'approvalRequest'), false);
  assert.equal(result.failed, true);
  assert.ok(events.some(e => e.type === 'toolEnd' && /Plan mode is read-only/.test(e.summary || '')));
});

test('image attachments become placeholders instead of raw image data in model context', async () => {
  const { agent, gateway } = setup('normal');
  const imageId = 'image_' + 'a'.repeat(64);
  const raw = 'data:image/png;base64,c2VjcmV0';
  let calls = 0, sent;
  gateway.analyzeImage = async (dataUrl, name, provider) => { calls++; assert.equal(dataUrl, raw); assert.equal(name, 'mock.png'); assert.equal(provider, 'groq'); return { imageId, cached: false }; };
  gateway.chatStream = async body => { sent = body; return { content: 'Image noted.', tool_calls: [], finish_reason: 'stop' }; };
  const result = await agent.send('Explain the colors', [{ name: 'mock.png', content: raw, kind: 'image' }], 'SONNET');
  assert.equal(result.error, undefined); assert.equal(calls, 1);
  assert.match(sent.messages.find(m => m.role === "user").content, new RegExp(imageId));
  assert.ok(!JSON.stringify(sent.messages).includes(raw));
  assert.ok(sent.tools.some(t => t.function.name === 'inspect_image'));
  assert.ok(sent.tools.some(t => t.function.name === 'save_image'));
});
test('failed image analysis stops the turn without sending a fake placeholder', async () => {
  const { agent, gateway } = setup('normal');
  let called = false;
  gateway.analyzeImage = async () => { throw Error('No active vision key'); };
  gateway.chatStream = async () => { called = true; throw Error('should not send'); };
  const result = await agent.send('describe', [{ name: 'x.png', content: 'data:image/png;base64,x', kind: 'image' }], 'SONNET');
  assert.match(result.error, /No active vision key/); assert.equal(called, false); assert.equal(agent.isBusy, false);
});
test('save_image writes original image as a new file and refuses to overwrite it', async () => {
  setup('normal');
  const code = esbuild.buildSync({ entryPoints: [path.resolve('src/tools.ts')], bundle: true, write: false, platform: 'node', format: 'cjs', external: ['vscode'] }).outputFiles[0].text;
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
