// Offline only: no WhatsApp connection, no live Meta AI.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const Module = require('node:module');
const esbuild = require('esbuild');
function load(entry, name) {
  const code = esbuild.buildSync({ entryPoints: [path.resolve(entry)], bundle: true, write: false, platform: 'node', format: 'cjs' }).outputFiles[0].text;
  const m = new Module(path.resolve(`tests/${name}.cjs`), module); m.filename = path.resolve(`tests/${name}.cjs`); m.paths = module.paths; m._compile(code, m.filename); return m.exports;
}
const { buildMetaPrompt, parseMetaActionResponse, callMetaBridge } = load('src/gateway/meta.ts', 'meta-bundle');
const { GatewayClient } = load('src/gateway/client.ts', 'meta-client-bundle');
const tools = [{ type:'function', function:{ name:'read_file', parameters:{ type:'object', properties:{path:{type:'string'}, version:{type:'string',enum:['saved','editor']}}, required:['path'] } } }];
const valid = JSON.stringify({ status:'needs_results', actions:[{ action:'read_file', arguments:{path:'a.ts'} }] });
test('action translation preserves exact arguments and assigns unique OpenAI-style IDs', () => {
  const first = parseMetaActionResponse(valid, tools), second = parseMetaActionResponse(valid, tools);
  assert.equal(first.toolCalls[0].name, 'read_file'); assert.deepEqual(JSON.parse(first.toolCalls[0].arguments), {path:'a.ts'});
  assert.notEqual(first.toolCalls[0].id, second.toolCalls[0].id); assert.equal(first.finishReason, 'tool_calls');
});
test('malformed, partial, unknown, mixed and schema-invalid responses reject the entire batch', () => {
  const bad = ['{', '```json\n{}\n```', 'null', '{}', JSON.stringify({status:'complete', answer:'ok', actions:[]}),
    JSON.stringify({status:'needs_results', actions:[{action:'read_file',arguments:{path:'a'}},{action:'delete_everything',arguments:{}}]}),
    JSON.stringify({status:'needs_results',actions:[{action:'read_file',arguments:{path:4}}]}),
    JSON.stringify({status:'needs_results',actions:[{action:'read_file',arguments:{path:'a', version:'other'}}]}),
    JSON.stringify({status:'needs_results',actions:[{action:'read_file',arguments:{path:'a', ignored:'bad'}}]}),
    JSON.stringify({status:'needs_results',actions:[{action:'read_file'}]})];
  for (const text of bad) assert.throws(() => parseMetaActionResponse(text, tools), undefined, text);
  assert.equal(parseMetaActionResponse('{"status":"complete","answer":"done"}', tools).content, 'done');
});
test('prompt includes current instructions, latest goal and tool results, and refuses excess bytes', () => {
  const messages = [{role:'system',content:'protect unsaved work'}, {role:'user',content:'fix thing'}];
  for(let i=0;i<10;i++) messages.push({role:'tool',content:`result ${i}`});
  const prompt = buildMetaPrompt(messages, tools);
  assert.match(prompt, /protect unsaved work/); assert.match(prompt, /fix thing/); assert.match(prompt, /result 9/);
  assert.match(prompt, /older conversation may be omitted/); assert.doesNotMatch(prompt, /result 0/);
  assert.throws(() => buildMetaPrompt([{role:'user', content:'😀'.repeat(20000)}], tools), /nothing was sent/);
  const retried=[...messages, {role:'user',content:'[Kairo: previous reply was invalid]'}];
  const corrected=buildMetaPrompt(retried,tools); assert.match(corrected,/fix thing/); assert.match(corrected,/previous reply was invalid/);
});
test('actual bridge HTTP -> mocked Meta transport -> Kairo tool call and final answer', async () => {
  const { createKairoBridge } = await import(path.resolve('../studio-bot/src/kairo/bridge.js'));
  const token = 'a'.repeat(43); const prompts = [];
  const transport = { async request(msg) { prompts.push(msg); return prompts.length === 1 ? valid : '{"status":"complete","answer":"Found it."}'; }, detach() {} };
  const server = createKairoBridge({ token, getSessionStatus: () => 'connected', metaTransport: transport });
  await new Promise(r => server.listen(0,'127.0.0.1',r));
  try {
    const client = new GatewayClient('http://127.0.0.1:1', {getToken: async()=>token, getPort:()=>server.address().port});
    const body = {model:'META',messages:[{role:'system',content:'Be careful'}, {role:'user',content:'Read a.ts'}],tools,stream:true};
    const first = await client.chatStream(body, ()=>{});
    assert.equal(first.tool_calls[0].name,'read_file'); assert.equal(first.finish_reason,'tool_calls');
    const output=[];
    const second = await client.chatStream({...body,messages:[...body.messages,{role:'tool',content:'file content'}]},t=>output.push(t));
    assert.equal(second.content,'Found it.'); assert.deepEqual(output,['Found it.']); assert.equal(prompts.length,2); assert.match(prompts[1],/file content/);
  } finally { await new Promise(r=>server.close(r)); }
});
test('bridge errors are not resent or routed to the free API', async () => {
  const { createKairoBridge } = await import(path.resolve('../studio-bot/src/kairo/bridge.js'));
  let calls = 0; const token='b'.repeat(43);
  const server = createKairoBridge({token, metaTransport:{async request(){calls++;throw Error('timeout')},detach(){}}});
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  try {
    const client = new GatewayClient('http://127.0.0.1:1',{getToken:async()=>token,getPort:()=>server.address().port});
    await assert.rejects(client.chatStream({model:'META', messages:[{role:'user',content:'hello'}], tools, stream:true},()=>{}), /No automatic retry/);
    assert.equal(calls,1); await assert.rejects(callMetaBridge({getToken:async()=>undefined,getPort:()=>4318},'test'), /bridge token/);
  } finally { await new Promise(r=>server.close(r)); }
});

test('real Kairo agent executes a simulated read and sends its result back through the bridge', async () => {
  const fs = require('node:fs'), os = require('node:os');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kairo-meta-integration-'));
  fs.writeFileSync(path.join(root,'example.txt'),'harmless fixture');
  const vscode = { Uri:{file:p=>({fsPath:p,scheme:'file'})}, workspace:{isTrusted:true, workspaceFolders:[{uri:{fsPath:root}}], textDocuments:[], getConfiguration:()=>({get:(_k,d)=>d})} };
  const old = Module._load; Module._load = function(r,p,i) { return r === 'vscode' ? vscode : old.call(this,r,p,i); };
  let server, agent;
  try {
    const code=esbuild.buildSync({entryPoints:['src/agent/loop.ts'],bundle:true,write:false,platform:'node',format:'cjs',external:['vscode']}).outputFiles[0].text;
    const m=new Module(path.resolve('tests/meta-agent-bundle.cjs'),module);m.filename=path.resolve('tests/meta-agent-bundle.cjs');m.paths=module.paths;m._compile(code,m.filename);
    const {createKairoBridge}=await import(path.resolve('../studio-bot/src/kairo/bridge.js'));
    const token='c'.repeat(43), prompts=[], events=[];
    server=createKairoBridge({token,metaTransport:{async request(msg){prompts.push(msg);return prompts.length===1
      ? JSON.stringify({status:'needs_results',actions:[{action:'list_files',arguments:{dir:'.',depth:1}}]})
      : JSON.stringify({status:'complete',answer:'The fixture contains example.txt.'});},detach(){}}});
    await new Promise(r=>server.listen(0,'127.0.0.1',r));
    const gateway=new GatewayClient('http://127.0.0.1:1',{getToken:async()=>token,getPort:()=>server.address().port});
    agent=new m.exports.AgentLoop({gateway,post:e=>events.push(e),getMode:()=> 'teach',getRootName:()=> 'fixture',getPermissions:()=>({autoReads:true,autoEdits:false,autoTerminal:false,autoChecks:false,autoReview:false,confirmDestructive:true,planFirst:false})});
    const result=await agent.send('List files in this folder.',[],'META',{turnId:'fixture'});
    assert.equal(result.error,undefined,JSON.stringify(events.filter(e=>e.type==='error')));
    assert.ok(events.some(e=>e.type==='toolEnd'&&e.name==='list_files'&&e.ok),JSON.stringify(events));
    assert.equal(prompts.length,2);assert.match(prompts[1],/example.txt/);assert.match(result.output,/example.txt/);
    assert.equal(fs.readFileSync(path.join(root,'example.txt'),'utf8'),'harmless fixture');
  } finally { agent?.dispose(); if(server) await new Promise(r=>server.close(r)); Module._load=old; fs.rmSync(root,{recursive:true,force:true}); }
});

test('simulated Meta write still requires Kairo approval and denial preserves the file', async () => {
  const fs=require('node:fs'),os=require('node:os'); const root=fs.mkdtempSync(path.join(os.tmpdir(),'kairo-meta-deny-'));
  fs.writeFileSync(path.join(root,'example.txt'),'saved original');
  const dirty={uri:{fsPath:path.join(root,'example.txt'),scheme:'file'},isDirty:true,getText:()=> 'UNSAVED USER CONTENT'};
  const vscode={Uri:{file:p=>({fsPath:p,scheme:'file'})},workspace:{isTrusted:true,workspaceFolders:[{uri:{fsPath:root}}],textDocuments:[dirty],getConfiguration:()=>({get:(_k,d)=>d})}};
  const old=Module._load;Module._load=function(r,p,i){return r==='vscode'?vscode:old.call(this,r,p,i)};let server,agent;
  try{
    const code=esbuild.buildSync({entryPoints:['src/agent/loop.ts'],bundle:true,write:false,platform:'node',format:'cjs',external:['vscode']}).outputFiles[0].text;
    const m=new Module(path.resolve('tests/meta-deny-bundle.cjs'),module);m.filename=path.resolve('tests/meta-deny-bundle.cjs');m.paths=module.paths;m._compile(code,m.filename);
    const {createKairoBridge}=await import(path.resolve('../studio-bot/src/kairo/bridge.js'));const token='d'.repeat(43), events=[], prompts=[];
    server=createKairoBridge({token,metaTransport:{async request(msg){prompts.push(msg);return prompts.length===1?JSON.stringify({status:'needs_results',actions:[{action:'write_file',arguments:{path:'example.txt',content:'replace'}}]}):JSON.stringify({status:'complete',answer:'The edit was not applied.'});},detach(){}}});
    await new Promise(r=>server.listen(0,'127.0.0.1',r));
    const gateway=new GatewayClient('http://127.0.0.1:1',{getToken:async()=>token,getPort:()=>server.address().port});
    agent=new m.exports.AgentLoop({gateway,post:e=>{events.push(e);if(e.type==='approvalRequest')setImmediate(()=>agent.approve(e.callId,false));},getMode:()=> 'build',getRootName:()=> 'fixture',getPermissions:()=>({autoReads:true,autoEdits:false,autoTerminal:false,autoChecks:false,autoReview:false,confirmDestructive:true,planFirst:false})});
    await agent.send('Inspect an attempted write.',[],'META',{turnId:'fixture-deny'});
    assert.ok(events.some(e=>e.type==='approvalRequest'),JSON.stringify(events));
    assert.equal(fs.readFileSync(path.join(root,'example.txt'),'utf8'),'saved original');assert.equal(dirty.getText(),'UNSAVED USER CONTENT');
    assert.equal(prompts.length,2);assert.match(prompts[1],/not allow|not applied|not permitted/i);
  }finally{agent?.dispose();if(server)await new Promise(r=>server.close(r));Module._load=old;fs.rmSync(root,{recursive:true,force:true});}
});

test('HTML with correctly escaped quotes parses unchanged; unescaped HTML and prose are rejected', () => {
  const write = [{type:'function',function:{name:'write_file',parameters:{type:'object',properties:{path:{type:'string'},content:{type:'string'}},required:['path','content']}}}];
  const html = '<html lang="en">\n<body>Hello</body>\n</html>';
  const valid = JSON.stringify({status:'needs_results',actions:[{action:'write_file',arguments:{path:'index.html',content:html}}]});
  assert.equal(JSON.parse(parseMetaActionResponse(valid, write).toolCalls[0].arguments).content, html);
  const broken = '{"status":"needs_results","actions":[{"action":"write_file","arguments":{"path":"index.html","content":"<html lang="en">"}}]}';
  assert.throws(()=>parseMetaActionResponse(broken,write), /invalid JSON/);
  assert.throws(()=>parseMetaActionResponse('Let me help.\n'+valid,write), /invalid JSON/);
  const prompt=buildMetaPrompt([{role:'user',content:'make HTML'}],write);
  assert.match(prompt,/no explanation, introduction/i);assert.match(prompt,/escape each double quote/i);assert.match(prompt,/tool parameter inside the arguments object/i);
});

test('agent retries malformed response once without executing its proposed actions or clearing chat', async () => {
  const fs=require('node:fs'),os=require('node:os');const root=fs.mkdtempSync(path.join(os.tmpdir(),'kairo-meta-retry-'));
  const vscode={Uri:{file:p=>({fsPath:p,scheme:'file'})},workspace:{isTrusted:true,workspaceFolders:[{uri:{fsPath:root}}],textDocuments:[],getConfiguration:()=>({get:(_k,d)=>d})}};
  const old=Module._load;Module._load=function(r,p,i){return r==='vscode'?vscode:old.call(this,r,p,i)};let server,agent;
  try {
    const code=esbuild.buildSync({stdin:{contents:'export {AgentLoop} from "./src/agent/loop"; export {GatewayClient} from "./src/gateway/client";',resolveDir:process.cwd(),loader:'ts'},bundle:true,write:false,platform:'node',format:'cjs',external:['vscode']}).outputFiles[0].text;
    const m=new Module(path.resolve('tests/meta-retry-bundle.cjs'),module);m.filename=path.resolve('tests/meta-retry-bundle.cjs');m.paths=module.paths;m._compile(code,m.filename);
    const {createKairoBridge}=await import(path.resolve('../studio-bot/src/kairo/bridge.js'));const token='e'.repeat(43),events=[],prompts=[];
    const invalid=JSON.stringify({status:'needs_results',actions:[{action:'write_file',arguments:{path:'unsafe.txt',content:'do not write'}},{action:'not_a_tool',arguments:{}}]});
    const transport={async request(msg){prompts.push(msg);return prompts.length===1?invalid:JSON.stringify({status:'complete',answer:'Done testing.'})},detach(){}};
    server=createKairoBridge({token,metaTransport:transport});await new Promise(r=>server.listen(0,'127.0.0.1',r));
    const gateway=new m.exports.GatewayClient('http://127.0.0.1:1',{getToken:async()=>token,getPort:()=>server.address().port});
    agent=new m.exports.AgentLoop({gateway,post:e=>events.push(e),getMode:()=> 'build',getRootName:()=> 'fixture',getPermissions:()=>({autoReads:true,autoEdits:false,autoTerminal:false,autoChecks:false,autoReview:false,confirmDestructive:true,planFirst:false})});
    const result=await agent.send('Prepare the workspace.',[],'META',{turnId:'retry-test'});
    assert.equal(result.error,undefined);assert.equal(prompts.length,2);assert.match(prompts[1],/previous response was rejected/);assert.match(prompts[1],/unavailable action/);assert.match(prompts[1],/not_a_tool/);
    assert.ok(events.some(e=>e.type==='notice'&&/chat is not cleared/.test(e.text)));assert.ok(!events.some(e=>e.type==='toolStart'));assert.equal(fs.existsSync(path.join(root,'unsafe.txt')),false);
  }finally{agent?.dispose();if(server)await new Promise(r=>server.close(r));Module._load=old;fs.rmSync(root,{recursive:true,force:true})}
});

test('agent retries only invalid final replies, never timeout, and stops after a second invalid reply', async () => {
  const fs=require('node:fs'),os=require('node:os');const root=fs.mkdtempSync(path.join(os.tmpdir(),'kairo-meta-retry-'));
  const vscode={Uri:{file:p=>({fsPath:p,scheme:'file'})},workspace:{isTrusted:true,workspaceFolders:[{uri:{fsPath:root}}],textDocuments:[],getConfiguration:()=>({get:(_k,d)=>d})}};
  const old=Module._load;Module._load=function(r,p,i){return r==='vscode'?vscode:old.call(this,r,p,i)};
  try{
    const code=esbuild.buildSync({stdin:{contents:'export {AgentLoop} from "./src/agent/loop"; export {GatewayClient} from "./src/gateway/client";',resolveDir:process.cwd(),loader:'ts'},bundle:true,write:false,platform:'node',format:'cjs',external:['vscode']}).outputFiles[0].text;
    const m=new Module(path.resolve('tests/meta-retry2-bundle.cjs'),module);m.filename=path.resolve('tests/meta-retry2-bundle.cjs');m.paths=module.paths;m._compile(code,m.filename);
    const {createKairoBridge}=await import(path.resolve('../studio-bot/src/kairo/bridge.js'));
    for(const mode of ['invalid','timeout']){
      let calls=0;const token='f'.repeat(43),transport={async request(){calls++;if(mode==='timeout')throw Error('timeout');return 'Here is JSON: {broken'},detach(){}};
      const server=createKairoBridge({token,metaTransport:transport});await new Promise(r=>server.listen(0,'127.0.0.1',r));
      const agent=new m.exports.AgentLoop({gateway:new m.exports.GatewayClient('http://127.0.0.1:1',{getToken:async()=>token,getPort:()=>server.address().port}),post:()=>{},getMode:()=> 'teach',getRootName:()=> 'fixture',getPermissions:()=>({autoReads:true,autoEdits:false,autoTerminal:false,autoChecks:false,autoReview:false,confirmDestructive:true,planFirst:false})});
      try{const result=await agent.send('Hello.',[],'META',{turnId:'retry-limit'});assert.ok(result.error);assert.equal(calls,mode==='invalid'?2:1)}finally{agent.dispose();await new Promise(r=>server.close(r))}
    }
  }finally{Module._load=old;fs.rmSync(root,{recursive:true,force:true})}
});

test('an actual missing-file tool error is sent back to Meta as a tool result', async () => {
  const fs=require('node:fs'),os=require('node:os');const root=fs.mkdtempSync(path.join(os.tmpdir(),'kairo-meta-tool-error-'));
  const vscode={Uri:{file:p=>({fsPath:p,scheme:'file'})},workspace:{isTrusted:true,workspaceFolders:[{uri:{fsPath:root}}],textDocuments:[],getConfiguration:()=>({get:(_k,d)=>d})}};
  const old=Module._load;Module._load=function(r,p,i){return r==='vscode'?vscode:old.call(this,r,p,i)};let server,agent;
  try{
    const code=esbuild.buildSync({stdin:{contents:'export {AgentLoop} from "./src/agent/loop"; export {GatewayClient} from "./src/gateway/client";',resolveDir:process.cwd(),loader:'ts'},bundle:true,write:false,platform:'node',format:'cjs',external:['vscode']}).outputFiles[0].text;
    const m=new Module(path.resolve('tests/meta-tool-error-bundle.cjs'),module);m.filename=path.resolve('tests/meta-tool-error-bundle.cjs');m.paths=module.paths;m._compile(code,m.filename);
    const {createKairoBridge}=await import(path.resolve('../studio-bot/src/kairo/bridge.js'));const token='g'.repeat(43),prompts=[],events=[];
    const transport={async request(msg){prompts.push(msg);return prompts.length===1?JSON.stringify({status:'needs_results',actions:[{action:'read_file',arguments:{path:'missing.txt'}}]}):JSON.stringify({status:'complete',answer:'The file does not exist.'})},detach(){}};
    server=createKairoBridge({token,metaTransport:transport});await new Promise(r=>server.listen(0,'127.0.0.1',r));
    agent=new m.exports.AgentLoop({gateway:new m.exports.GatewayClient('http://127.0.0.1:1',{getToken:async()=>token,getPort:()=>server.address().port}),post:e=>events.push(e),getMode:()=> 'teach',getRootName:()=> 'fixture',getPermissions:()=>({autoReads:true,autoEdits:false,autoTerminal:false,autoChecks:false,autoReview:false,confirmDestructive:true,planFirst:false})});
    await agent.send('Read missing.txt.',[],'META',{turnId:'missing-file'});
    assert.equal(prompts.length,2);assert.ok(events.some(e=>e.type==='toolEnd'&&e.name==='read_file'&&!e.ok));
    assert.match(prompts[1],/missing\.txt/);assert.match(prompts[1],/not found|ENOENT|does not exist|no such file/i);
  }finally{agent?.dispose();if(server)await new Promise(r=>server.close(r));Module._load=old;fs.rmSync(root,{recursive:true,force:true})}
});
