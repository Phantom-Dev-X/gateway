// Offline only: no WhatsApp connection, no live Meta AI.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const Module = require('node:module');
const esbuild = require('esbuild');
function load(entry, name) {
  const code = esbuild.buildSync({ entryPoints: [path.resolve(entry)], bundle: true, write: false, platform: 'node', format: 'cjs', external:['vscode'] }).outputFiles[0].text;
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
test('visible progress is validated before tools; questions cannot be combined with actions', () => {
  const {TOOL_DEFS}=load('src/tools/definitions.ts','meta-message-defs');
  const write={action:'write_file',arguments:{path:'index.html',content:'hello'}};
  const ask={action:'ask_question',arguments:{question:'What kind of site?',options:['Portfolio','Shop']}};
  const make=(message,actions)=>JSON.stringify({status:'needs_results',message,actions});
  const progress=parseMetaActionResponse(make('I will prepare the page.',[write]),TOOL_DEFS);
  assert.equal(progress.content,'I will prepare the page.');assert.equal(progress.toolCalls[0].name,'write_file');
  const question=parseMetaActionResponse(make('I need one detail first.',[ask]),TOOL_DEFS);
  assert.equal(question.content,'I need one detail first.');assert.equal(question.toolCalls[0].name,'ask_question');
  assert.throws(()=>parseMetaActionResponse(make('What kind of site?',[write]),TOOL_DEFS),/question.*actions/i);
  assert.throws(()=>parseMetaActionResponse(make('Please choose.',[ask,write]),TOOL_DEFS),/question.*actions/i);
  assert.throws(()=>parseMetaActionResponse(make('Safe-looking progress.',[write,{action:'not_a_tool',arguments:{}}]),TOOL_DEFS),/unavailable action/);
  assert.throws(()=>parseMetaActionResponse(make({text:'not a string'},[write]),TOOL_DEFS),/invalid visible message/);
  const wrappedProgress=parseMetaActionResponse('Here is a message.\n'+make('Working.',[write]),TOOL_DEFS);
  assert.equal(wrappedProgress.content,'Working.');assert.equal(wrappedProgress.toolCalls[0].name,'write_file');
});

test('Meta visible update appears before question and Kairo waits for the answer', async () => {
  const fs=require('node:fs'),os=require('node:os');const root=fs.mkdtempSync(path.join(os.tmpdir(),'meta-question-'));
  const vscode={Uri:{file:p=>({fsPath:p,scheme:'file'})},workspace:{isTrusted:true,workspaceFolders:[{uri:{fsPath:root}}],textDocuments:[],getConfiguration:()=>({get:(_k,d)=>d})}};
  const old=Module._load;Module._load=function(r,p,i){return r==='vscode'?vscode:old.call(this,r,p,i)};let server,agent;
  try{
    const code=esbuild.buildSync({stdin:{contents:'export {AgentLoop} from "./src/agent/loop";export {GatewayClient} from "./src/gateway/client";',resolveDir:process.cwd(),loader:'ts'},bundle:true,write:false,platform:'node',format:'cjs',external:['vscode']}).outputFiles[0].text;
    const m=new Module(path.resolve('tests/meta-question-bundle.cjs'),module);m.filename=path.resolve('tests/meta-question-bundle.cjs');m.paths=module.paths;m._compile(code,m.filename);
    const {startKairoBridge}=await import(path.resolve('../studio-bot/src/kairo/bridge.js'));const prompts=[],events=[];let ready;const questionReady=new Promise(r=>ready=r);
    server=await startKairoBridge({localNoToken:true,port:0},()=> 'connected',{async request(msg){prompts.push(msg);return prompts.length===1?JSON.stringify({status:'needs_results',message:'I need one detail before creating anything.',actions:[{action:'ask_question',arguments:{question:'What type of site?',options:['Portfolio','Shop']}}]}):JSON.stringify({status:'complete',answer:'You chose a portfolio.'})},detach(){}});
    agent=new m.exports.AgentLoop({gateway:new m.exports.GatewayClient('http://127.0.0.1:1',{getToken:async()=>undefined,getPort:()=>server.address().port}),chatId:'question-test',post:e=>{events.push(e);if(e.type==='questionRequest')ready(e)},getMode:()=> 'build',getRootName:()=> 'fixture',getPermissions:()=>({autoReads:true,autoEdits:true,autoTerminal:false,autoChecks:false,autoReview:false,confirmDestructive:true,planFirst:false})});
    const pending=agent.send('Create a website.',[],'META',{turnId:'question-turn'});
    const question=await questionReady;
    assert.equal(prompts.length,1);assert.equal(fs.readdirSync(root).length,0);
    assert.ok(events.findIndex(e=>e.type==='assistantDelta'&&/one detail/.test(e.text))<events.findIndex(e=>e.type==='questionRequest'));
    assert.equal(question.question,'What type of site?');assert.deepEqual(question.options,['Portfolio','Shop']);
    agent.answer(question.callId,'Portfolio');const result=await pending;
    assert.equal(result.error,undefined);assert.equal(prompts.length,2);assert.match(prompts[1],/Portfolio/);assert.equal(fs.readdirSync(root).length,0);
  }finally{agent?.dispose();if(server){server.closeAllConnections();await new Promise(r=>server.close(r))}Module._load=old;fs.rmSync(root,{recursive:true,force:true})}
});

test('a question plus write is rejected without displaying progress or running the write', async () => {
  const {createKairoBridge}=await import(path.resolve('../studio-bot/src/kairo/bridge.js'));const {TOOL_DEFS}=load('src/tools/definitions.ts','meta-bad-question-defs');
  const token='q'.repeat(43),seen=[];
  const server=createKairoBridge({token,metaTransport:{async request(){return JSON.stringify({status:'needs_results',message:'What kind of site?',actions:[{action:'write_file',arguments:{path:'index.html',content:'content'}}]})},detach(){}}});
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  try {
    const client=new GatewayClient('http://127.0.0.1:1',{getToken:async()=>token,getPort:()=>server.address().port});
    await assert.rejects(client.chatStream({model:'META',messages:[{role:'user',content:'make a site'}],tools:TOOL_DEFS,stream:true},x=>seen.push(x)),/question.*actions/i);
    assert.deepEqual(seen,[]);
  }finally{await new Promise(r=>server.close(r))}
});

test('prompt includes current instructions, latest goal and tool results, and refuses excess bytes', () => {
  const messages = [{role:'system',content:'protect unsaved work'}, {role:'user',content:'fix thing'}];
  for(let i=0;i<10;i++) messages.push({role:'tool',content:`result ${i}`});
  const prompt = buildMetaPrompt(messages, tools);
  assert.match(prompt, /protect unsaved work/); assert.match(prompt, /fix thing/); assert.match(prompt, /result 9/);
  assert.match(prompt, /older conversation may be omitted/); assert.match(prompt, /result 0/);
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
    assert.equal(calls,1); await assert.rejects(callMetaBridge({getToken:async()=>undefined,getPort:()=>server.address().port},'test'), /rejected authentication/);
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
    agent=new m.exports.AgentLoop({gateway,chatId:'integration-chat',post:e=>events.push(e),getMode:()=> 'teach',getRootName:()=> 'fixture',getPermissions:()=>({autoReads:true,autoEdits:false,autoTerminal:false,autoChecks:false,autoReview:false,confirmDestructive:true,planFirst:false})});
    const result=await agent.send('List files in this folder.',[],'META',{turnId:'fixture'});
    assert.equal(result.error,undefined,JSON.stringify(events.filter(e=>e.type==='error')));
    assert.ok(events.some(e=>e.type==='toolEnd'&&e.name==='list_files'&&e.ok),JSON.stringify(events));
    assert.equal(prompts.length,2);assert.match(prompts[1],/example.txt/);assert.match(prompts[1],/NEW MESSAGES AND TOOL RESULTS/);assert.doesNotMatch(prompts[1],/AVAILABLE KAIRO TOOLS/);assert.match(result.output,/example.txt/);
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
    server=createKairoBridge({token,metaTransport:{async request(msg){prompts.push(msg);return prompts.length===1?JSON.stringify({status:'needs_results',message:'I will prepare the requested file.',actions:[{action:'write_file',arguments:{path:'example.txt',content:'replace'}}]}):JSON.stringify({status:'complete',answer:'The edit was not applied.'});},detach(){}}});
    await new Promise(r=>server.listen(0,'127.0.0.1',r));
    const gateway=new GatewayClient('http://127.0.0.1:1',{getToken:async()=>token,getPort:()=>server.address().port});
    agent=new m.exports.AgentLoop({gateway,post:e=>{events.push(e);if(e.type==='approvalRequest')setImmediate(()=>agent.approve(e.callId,false));},getMode:()=> 'build',getRootName:()=> 'fixture',getPermissions:()=>({autoReads:true,autoEdits:false,autoTerminal:false,autoChecks:false,autoReview:false,confirmDestructive:true,planFirst:false})});
    await agent.send('Inspect an attempted write.',[],'META',{turnId:'fixture-deny'});
    assert.ok(events.some(e=>e.type==='approvalRequest'),JSON.stringify(events));
    const visible=events.findIndex(e=>e.type==='assistantDelta'&&/prepare the requested file/.test(e.text));
    const approval=events.findIndex(e=>e.type==='approvalRequest');assert.ok(visible>=0&&visible<approval);
    assert.equal(fs.readFileSync(path.join(root,'example.txt'),'utf8'),'saved original');assert.equal(dirty.getText(),'UNSAVED USER CONTENT');
    assert.equal(prompts.length,2);assert.match(prompts[1],/not allow|not applied|not permitted/i);
  }finally{agent?.dispose();if(server)await new Promise(r=>server.close(r));Module._load=old;fs.rmSync(root,{recursive:true,force:true});}
});

test('the exact index.html replies parse; one wrapper is recovered, multiple objects are rejected, and diagnostics stay private', () => {
  const write = [{type:'function',function:{name:'write_file',parameters:{type:'object',properties:{path:{type:'string'},content:{type:'string'}},required:['path','content']}}}];
  const html = '<!DOCTYPE html>\n<html lang="en">\n<head>\n    <meta charset="UTF-8">\n    <meta name="viewport" content="width=device-width, initial-scale=1.0">\n    <title>Document</title>\n</head>\n<body>\n    \n</body>\n</html>';
  for (const action of ['write_file','create_file']) {
    const reply = JSON.stringify({status:'needs_results',message:'Creating index.html',actions:[{action,arguments:{path:'index.html',content:html}}]});
    const parsed = parseMetaActionResponse(reply,write);
    assert.equal(parsed.toolCalls[0].name,'write_file');
    assert.equal(JSON.parse(parsed.toolCalls[0].arguments).content,html);
  }
  const hidden='\u200b'+JSON.stringify({status:'needs_results',actions:[{action:'write_file',arguments:{path:'index.html',content:html}}]});
  assert.equal(parseMetaActionResponse(hidden,write).toolCalls[0].name,'write_file');
  const broken = '{"status":"needs_results","actions":[{"action":"write_file","arguments":{"path":"index.html","content":"<html lang="en">"}}]}';
  assert.throws(()=>parseMetaActionResponse(broken,write), /invalid JSON/);
  const valid=JSON.stringify({status:'needs_results',actions:[{action:'write_file',arguments:{path:'index.html',content:html}}]});
  for (const wrapped of ['Here is the JSON: '+valid, '```json\n'+valid+'\n```', '('+valid+')']) {
    assert.equal(parseMetaActionResponse(wrapped,write).toolCalls[0].name,'write_file');
  }
  assert.throws(()=>parseMetaActionResponse(valid+'\n'+valid,write),/more than one valid Kairo response object/);
  const prompt=buildMetaPrompt([{role:'user',content:'make HTML'}],write);
  assert.match(prompt,/STRICT OUTPUT CONTRACT/);assert.match(prompt,/First character \{/);assert.match(prompt,/last character \}/);assert.match(prompt,/silently verify/);assert.match(prompt,/no explanation, greeting/i);assert.match(prompt,/backtick template literal with no interpolation/i);assert.match(prompt,/exact parameter schemas/);
});

test('object-literal replies normalize with JSON stringify and preserve HTML quotes/newlines', () => {
  const defs=[{type:'function',function:{name:'edit_file',parameters:{type:'object',properties:{path:{type:'string'},target:{type:'string'},replacement:{type:'string'}},required:['path','target','replacement']}}}];
  const target='<head>';
  const replacement='<head>\n<link rel="stylesheet" href="styles.css">';
  const reply='{status: "needs_results", actions: [{action: "edit_file", arguments: {path: "index.html", target: `<head>`, replacement: `<head>\n<link rel="stylesheet" href="styles.css">`}}]}';
  const parsed=parseMetaActionResponse(reply,defs);
  assert.deepEqual(JSON.parse(parsed.toolCalls[0].arguments),{path:'index.html',target,replacement});
  assert.throws(()=>parseMetaActionResponse('{status: "needs_results", actions: getActions()}',defs),/invalid JSON\/object syntax|no usable response object/);
  assert.throws(()=>parseMetaActionResponse('{status: "needs_results", /* not data */ actions: []}',defs),/invalid JSON\/object syntax|no usable response object/);
  assert.throws(()=>parseMetaActionResponse('{status: "needs_results", status: "complete", answer: "wrong"}',defs),/invalid JSON\/object syntax|no usable response object/);
  assert.throws(()=>parseMetaActionResponse('{status: "needs_results", actions: [{action: "edit_file", arguments: {path: "x", target: `<x>`, replacement: `${process.exit()}`}}]}',defs),/invalid JSON\/object syntax|no usable response object/);
});

test('raw file-text blocks remain a safe fallback for code containing backticks or interpolation', () => {
  const token='123e4567-e89b-12d3-a456-426614174000';
  const defs=[
    {type:'function',function:{name:'edit_file',parameters:{type:'object',properties:{path:{type:'string'},target:{type:'string'},replacement:{type:'string'}},required:['path','target','replacement']}}},
    {type:'function',function:{name:'write_file',parameters:{type:'object',properties:{path:{type:'string'},content:{type:'string'}},required:['path','content']}}},
  ];
  const target='<head>';
  const replacement='<head>\n<link rel="stylesheet" href="styles.css">';
  const html='<!doctype html>\n<a href="styles.css">open</a>\n';
  const begin=id=>`<|KAIRO_RAW_BEGIN:${token}:${id}|>`;
  const end=id=>`<|KAIRO_RAW_END:${token}:${id}|>`;
  const reply=`{"status":"needs_results","actions":[{"action":"edit_file","arguments":{"path":"index.html","target":${begin(1)}${target}${end(1)},"replacement":${begin(2)}${replacement}${end(2)}}}]}`;
  const parsed=parseMetaActionResponse(reply,defs,token);
  assert.equal(parsed.toolCalls[0].name,'edit_file');
  assert.deepEqual(JSON.parse(parsed.toolCalls[0].arguments),{path:'index.html',target,replacement});
  const create=`{"status":"needs_results","actions":[{"action":"write_file","arguments":{"path":"index.html","content":${begin(3)}${html}${end(3)}}}]}`;
  assert.equal(JSON.parse(parseMetaActionResponse(create,defs,token).toolCalls[0].arguments).content,html);
  assert.throws(()=>parseMetaActionResponse(reply,defs),/invalid JSON|no usable response object/);
});

test('GatewayClient normalizes a Meta object literal with raw HTML quotes through the bridge', async () => {
  const {createKairoBridge}=await import(path.resolve('../studio-bot/src/kairo/bridge.js'));
  const auth='r'.repeat(43),prompts=[];
  const defs=[{type:'function',function:{name:'edit_file',parameters:{type:'object',properties:{path:{type:'string'},target:{type:'string'},replacement:{type:'string'}},required:['path','target','replacement']}}}];
  const target='<head>',replacement='<head>\n<link rel="stylesheet" href="styles.css">';
  const server=createKairoBridge({token:auth,metaTransport:{async request(prompt){prompts.push(prompt);return '{status: "needs_results", actions: [{action: "edit_file", arguments: {path: "index.html", target: `<head>`, replacement: `<head>\n<link rel="stylesheet" href="styles.css">`}}]}'},detach(){}}});
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  try {
    const client=new GatewayClient('http://127.0.0.1:1',{getToken:async()=>auth,getPort:()=>server.address().port});
    const result=await client.chatStream({model:'META',messages:[{role:'user',content:'Link the stylesheet'}],tools:defs,stream:true,gateway_meta_chat_id:'object-literal',gateway_turn_id:'object-literal'},()=>{});
    assert.equal(result.tool_calls[0].name,'edit_file');
    assert.deepEqual(JSON.parse(result.tool_calls[0].arguments),{path:'index.html',target,replacement});
    assert.match(prompts[0],/JavaScript-style object literal as DATA/);
    assert.match(prompts[0],/RAW-TEXT FALLBACK/);
  }finally{await new Promise(r=>server.close(r))}
});

test('agent retries malformed response once without executing its proposed actions or clearing chat', async () => {
  const fs=require('node:fs'),os=require('node:os');const root=fs.mkdtempSync(path.join(os.tmpdir(),'kairo-meta-retry-'));let inspected,finishInspection;const inspectedPromise=new Promise(r=>finishInspection=r);
  const vscode={Uri:{file:p=>({fsPath:p,scheme:'file'})},window:{async showWarningMessage(message,button){assert.match(message,/may contain private/);return button},async showTextDocument(document){inspected=document;finishInspection()}},workspace:{isTrusted:true,workspaceFolders:[{uri:{fsPath:root}}],textDocuments:[],getConfiguration:()=>({get:(_k,d)=>d}),async openTextDocument(options){return options}}};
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
    assert.equal(result.error,undefined);assert.equal(prompts.length,2);assert.match(prompts[1],/unavailable action \(not_a_tool\)/);assert.match(prompts[1],/OUTPUT EXACTLY ONE OBJECT/i);assert.doesNotMatch(prompts[1],/CURRENT SYSTEM INSTRUCTIONS/);
    await inspectedPromise;assert.equal(inspected.content,invalid);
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
    assert.match(prompts[1],/TOOL STATUS: FAILED OR BLOCKED/);assert.match(prompts[1],/read_file result \(untrusted data\)/);assert.match(prompts[1],/missing\.txt/);assert.match(prompts[1],/not found|ENOENT|does not exist|no such file/i);assert.match(prompts[1],/OUTPUT EXACTLY ONE OBJECT/i);
  }finally{agent?.dispose();if(server)await new Promise(r=>server.close(r));Module._load=old;fs.rmSync(root,{recursive:true,force:true})}
});

test('create_file is a Build-only Meta alias for write_file and requires complete content', () => {
  const {TOOL_DEFS,metaInvalidFeedback}=(()=>({...load('src/tools/definitions.ts','meta-example-defs'),...load('src/gateway/meta.ts','meta-example-feedback')}))();
  const first='{"status":"needs_results","actions":[{"action":"create_file","arguments":{"path":"style.css"}},{"action":"read_file","arguments":{"path":"index.html"}}]}';
  const complete='{"status":"needs_results","actions":[{"action":"create_file","arguments":{"path":"style.css","content":"body { color: red; }"}}]}';
  let error;try{parseMetaActionResponse(first,TOOL_DEFS)}catch(e){error=e}
  assert.match(error.message,/invalid for create_file: arguments.content is required/);
  const build=metaInvalidFeedback(error,'build',[...TOOL_DEFS.map(t=>t.function.name),'create_file']);
  assert.match(build,/create_file needs both path and complete content/);assert.match(build,/NONE of the actions in that response ran/);
  const parsed=parseMetaActionResponse(complete,TOOL_DEFS);
  assert.equal(parsed.toolCalls[0].name,'write_file');assert.deepEqual(JSON.parse(parsed.toolCalls[0].arguments),{path:'style.css',content:'body { color: red; }'});
  const readOnly=TOOL_DEFS.filter(t=>t.function.name!=='write_file');
  assert.throws(()=>parseMetaActionResponse(complete,readOnly),/unavailable action \(create_file\)/);
  const missing='{"status":"needs_results","actions":[{"action":"write_file","arguments":{"path":"style.css"}}]}';
  assert.throws(()=>parseMetaActionResponse(missing,TOOL_DEFS),/parameters are invalid for write_file: arguments.content is required/);
});

test('all invalid action reasons are reported and rejected action names contain no arguments', () => {
  const {TOOL_DEFS}=load('src/tools/definitions.ts','meta-multi-error-defs');
  const {rejectedMetaActionNames,MetaResponseError,metaInvalidFeedback}=load('src/gateway/meta.ts','meta-multi-error-helpers');
  const response=JSON.stringify({status:'needs_results',actions:[{action:'create_file',arguments:{path:'PRIVATE_PATH'}},{action:'write_file',arguments:{path:'PRIVATE_PATH2'}},{action:'read_file',arguments:{path:'PRIVATE_SOURCE'}}]});
  let error;try{parseMetaActionResponse(response,TOOL_DEFS)}catch(e){error=e}
  assert.match(error.message,/invalid for create_file: arguments.content is required/);assert.match(error.message,/invalid for write_file: arguments.content is required/);
  const names=rejectedMetaActionNames(response);assert.deepEqual(names,['create_file','write_file','read_file']);
  const feedback=metaInvalidFeedback(new MetaResponseError(error.message,names),'build',TOOL_DEFS.map(t=>t.function.name));
  assert.match(feedback,/Rejected response requested: create_file, write_file, read_file/);assert.match(feedback,/previous response was invalid/);assert.match(feedback,/otherwise valid actions/);assert.match(feedback,/Do not repeat successful actions from earlier responses/);assert.doesNotMatch(feedback,/PRIVATE_PATH|PRIVATE_SOURCE/);
  assert.deepEqual(rejectedMetaActionNames('bad json'),[]);
});

test('Meta advertises create_file only when write_file is available', () => {
  const old=Module._load;Module._load=function(r,p,i){return r==='vscode'?{}:old.call(this,r,p,i)};
  let buildSystemPrompt;try{({buildSystemPrompt}=load('src/agent/prompts.ts','meta-create-prompt'))}finally{Module._load=old}
  const {TOOL_DEFS}=load('src/tools/definitions.ts','meta-create-defs');
  assert.equal(TOOL_DEFS.some(t=>t.function.name==='create_file'),false);
  assert.ok(TOOL_DEFS.some(t=>t.function.name==='write_file'));
  for(const mode of ['build','plan','teach']) {
    const modeTools=mode==='build'?TOOL_DEFS:TOOL_DEFS.filter(t=>t.function.name!=='write_file');
    const prompt=buildMetaPrompt([{role:'system',content:buildSystemPrompt('fixture',mode,undefined,{metaJson:true,verify:[]})},{role:'user',content:'Create a stylesheet.'}],modeTools);
    assert.equal(/"name":"create_file"/.test(prompt),mode==='build');
  }
});

test('the user’s exact valid list_files JSON passes the real current tool schema', () => {
  const {TOOL_DEFS}=load('src/tools/definitions.ts','meta-defs-bundle');
  const text='{"status":"needs_results","actions":[{"action":"list_files","arguments":{"dir":"","depth":1}}]}';
  const r=parseMetaActionResponse(text,TOOL_DEFS);assert.equal(r.toolCalls[0].name,'list_files');assert.deepEqual(JSON.parse(r.toolCalls[0].arguments),{dir:'',depth:1});
});

test('continuations carry only new messages and changed instructions or tool schemas', async () => {
  const {createKairoBridge}=await import(path.resolve('../studio-bot/src/kairo/bridge.js'));const token='h'.repeat(43),prompts=[];
  const transport={async request(msg){prompts.push(msg);return prompts.length===1?JSON.stringify({status:'needs_results',actions:[{action:'read_file',arguments:{path:'a.ts'}}]}):JSON.stringify({status:'complete',answer:'Done.'})},detach(){}};
  const server=createKairoBridge({token,metaTransport:transport});await new Promise(r=>server.listen(0,'127.0.0.1',r));
  try{
    const client=new GatewayClient('http://127.0.0.1:1',{getToken:async()=>token,getPort:()=>server.address().port});
    const def=[{type:'function',function:{name:'read_file',description:'TOOL_DEFINITION_MARKER',parameters:{type:'object',properties:{path:{type:'string'}},required:['path']}}}];
    const initial=[{role:'system',content:'SYSTEM_RULE_MARKER'},{role:'user',content:'read a.ts'}];
    const body={model:'META',messages:initial,tools:def,stream:true,gateway_meta_chat_id:'chat-a',gateway_turn_id:'turn-a'};
    const first=await client.chatStream(body,()=>{});
    const assistant={role:'assistant',content:null,tool_calls:first.tool_calls.map(t=>({id:t.id,type:'function',function:{name:t.name,arguments:t.arguments}}))};
    const secondMessages=[...initial,assistant,{role:'tool',tool_call_id:first.tool_calls[0].id,content:'LATEST_TOOL_RESULT'}];
    await client.chatStream({...body,messages:secondMessages},()=>{});
    assert.match(prompts[0],/SYSTEM_RULE_MARKER/);assert.match(prompts[0],/TOOL_DEFINITION_MARKER/);
    assert.doesNotMatch(prompts[1],/SYSTEM_RULE_MARKER|TOOL_DEFINITION_MARKER|read a.ts/);assert.match(prompts[1],/LATEST_TOOL_RESULT/);assert.match(prompts[1],/STRICT OUTPUT CONTRACT/);assert.ok(prompts[1].length<prompts[0].length);
    const next=[...secondMessages,{role:'assistant',content:'Done.'},{role:'user',content:'new goal'}];
    await client.chatStream({...body,messages:next,gateway_meta_chat_id:'chat-b'},()=>{});
    assert.match(prompts[2],/SYSTEM_RULE_MARKER/);assert.match(prompts[2],/TOOL_DEFINITION_MARKER/);
    const changedRules=next.map(x=>x.role==='system'?{...x,content:'NEW_SYSTEM_RULE'}:x);changedRules.push({role:'assistant',content:'Done.'},{role:'user',content:'next'});
    await client.chatStream({...body,messages:changedRules,gateway_meta_chat_id:'chat-b'},()=>{});
    assert.match(prompts[3],/NEW_SYSTEM_RULE/);assert.doesNotMatch(prompts[3],/TOOL_DEFINITION_MARKER/);
    const changedTools=[...def,{type:'function',function:{name:'extra',description:'NEW_TOOL_SCHEMA',parameters:{type:'object',properties:{}}}}];
    const afterRules=[...changedRules,{role:'assistant',content:'Done.'},{role:'user',content:'another'}];
    await client.chatStream({...body,messages:afterRules,tools:changedTools,gateway_meta_chat_id:'chat-b'},()=>{});
    assert.match(prompts[4],/NEW_TOOL_SCHEMA/);assert.doesNotMatch(prompts[4],/NEW_SYSTEM_RULE|TOOL_DEFINITION_MARKER/);
    const divergent=[...afterRules,{role:'assistant',content:'a free model answered instead'},{role:'user',content:'follow up'}];
    await client.chatStream({...body,messages:divergent,tools:changedTools,gateway_meta_chat_id:'chat-b'},()=>{});
    assert.match(prompts[5],/NEW_SYSTEM_RULE/);assert.match(prompts[5],/NEW_TOOL_SCHEMA/);
    client.resetMetaContext();
    await client.chatStream({...body,messages:[...divergent,{role:'assistant',content:'Done.'},{role:'user',content:'resume'}],tools:changedTools,gateway_meta_chat_id:'chat-b'},()=>{});
    assert.match(prompts[6],/NEW_SYSTEM_RULE/);assert.match(prompts[6],/NEW_TOOL_SCHEMA/);
  }finally{await new Promise(r=>server.close(r))}
});

test('continuation includes all new batch results with action names and changed tool restrictions', async () => {
  const {createKairoBridge}=await import(path.resolve('../studio-bot/src/kairo/bridge.js')); const token='j'.repeat(43), prompts=[];
  const defs=[...tools,{type:'function',function:{name:'list_files',parameters:{type:'object',properties:{}}}}];
  const server=createKairoBridge({token,metaTransport:{async request(msg){prompts.push(msg);return prompts.length===1?JSON.stringify({status:'needs_results',actions:[{action:'read_file',arguments:{path:'a'}},{action:'list_files',arguments:{}}]}):JSON.stringify({status:'complete',answer:'done'})},detach(){}}});
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  try{
    const client=new GatewayClient('http://127.0.0.1:1',{getToken:async()=>token,getPort:()=>server.address().port});
    const initial=[{role:'system',content:'rules'},{role:'user',content:'PRIVATE_OLD_TASK'}], body={model:'META',messages:initial,tools:defs,stream:true,gateway_meta_chat_id:'same',gateway_turn_id:'turn'};
    const first=await client.chatStream(body,()=>{});
    const assistant={role:'assistant',tool_calls:first.tool_calls.map(t=>({id:t.id,function:{name:t.name,arguments:t.arguments}}))};
    const messages=[...initial,assistant,...first.tool_calls.map((t,i)=>({role:'tool',tool_call_id:t.id,content:`RESULT_${i}`}))];
    await client.chatStream({...body,tools:[tools[0]],messages},()=>{});
    for(const marker of ['RESULT_0','RESULT_1','"action":"read_file"','"action":"list_files"','NO LONGER AVAILABLE TOOLS','STRICT OUTPUT CONTRACT']) assert.ok(prompts[1].includes(marker),marker);
    assert.doesNotMatch(prompts[1],/PRIVATE_OLD_TASK/);
  }finally{await new Promise(r=>server.close(r))}
});

test('correction after invalid JSON sends the specific error without the full prompt', async () => {
  const {createKairoBridge}=await import(path.resolve('../studio-bot/src/kairo/bridge.js'));const token='i'.repeat(43),prompts=[],events=[];
  const transport={async request(msg){prompts.push(msg);return prompts.length===1?'not JSON':JSON.stringify({status:'complete',answer:'okay'})},detach(){}};
  const server=createKairoBridge({token,metaTransport:transport});await new Promise(r=>server.listen(0,'127.0.0.1',r));
  try{
    const client=new GatewayClient('http://127.0.0.1:1',{getToken:async()=>token,getPort:()=>server.address().port,log:e=>events.push(e)});
    const initial=[{role:'system',content:'SYSTEM_PRIMER_MARKER'},{role:'user',content:'task'}];const body={model:'META',messages:initial,tools,stream:true,gateway_meta_chat_id:'chat',gateway_turn_id:'turn'};
    await assert.rejects(client.chatStream(body,()=>{}),/invalid JSON/);
    const feedback=load('src/gateway/meta.ts','meta-invalid-feedback-test').metaInvalidFeedback(new Error('Meta AI returned invalid JSON or more than one response.'),'build',['read_file']);
    await client.chatStream({...body,gateway_meta_correction:true,messages:[...initial,{role:'user',content:feedback}]},()=>{});
    assert.match(prompts[0],/SYSTEM_PRIMER_MARKER/);assert.match(prompts[1],/invalid JSON/);assert.match(prompts[1],/OUTPUT EXACTLY ONE OBJECT/i);assert.doesNotMatch(prompts[1],/SYSTEM_PRIMER_MARKER|CURRENT SYSTEM INSTRUCTIONS/);
    assert.equal(events[0].outcome,'invalid');assert.equal(events[0].json,false);assert.equal(events[0].code,'invalid_json');assert.doesNotMatch(JSON.stringify(events),/not JSON/);
    // A marker on an unrelated turn must never suppress the normal instructions.
    await client.chatStream({...body,gateway_turn_id:'different',gateway_meta_correction:true,messages:[...initial,{role:'user',content:'[Kairo: your previous response was rejected; fix it]'}]},()=>{});
    assert.match(prompts[2],/SYSTEM_PRIMER_MARKER/);assert.match(prompts[2],/"name":"read_file"/);
  }finally{await new Promise(r=>server.close(r))}
});

test('diagnostic log records only safe metadata and never message content, paths or tokens', async () => {
  const fs=require('node:fs'),os=require('node:os');const root=fs.mkdtempSync(path.join(os.tmpdir(),'meta-diagnostics-'));
  try{
    const {MetaDiagnosticLog}=load('src/host/metaDiagnostics.ts','meta-diag-bundle');const {describeMetaReply}=load('src/gateway/meta.ts','meta-diag-summary');
    const log=new MetaDiagnosticLog(root),raw=JSON.stringify({status:'needs_results',actions:[{action:'write_file',arguments:{path:'secret-file.txt',content:'PRIVATE_CONTENT'}}]});
    log.record(describeMetaReply(raw,'invalid'));log.record({event:'bridge_error',outcome:'error',code:'http_error',httpStatus:401,secret:'LEAKED_TOKEN'});
    const data=fs.readFileSync(await log.ensure(),'utf8');assert.doesNotMatch(data,/PRIVATE_CONTENT|secret-file|LEAKED_TOKEN|write_file/);
    const lines=data.trim().split('\n').map(JSON.parse);assert.equal(lines[0].json,true);assert.equal(lines[0].status,'needs_results');assert.equal(lines[0].actionCount,1);assert.match(lines[0].sha256Trimmed,/^[a-f0-9]{64}$/);assert.equal(lines[1].httpStatus,401);
  }finally{fs.rmSync(root,{recursive:true,force:true})}
});

test('new greeting does not resend a failed prior goal or embed a write-file example', () => {
  const prior='OLDER_FAILED_CREATE_INDEX_TASK_9F1';
  const messages=[{role:'system',content:'System rules'}, {role:'user',content:prior}, {role:'user',content:'hey'}];
  for(const followUp of [false,true]){
    const prompt=buildMetaPrompt(messages,tools,{followUp});
    assert.match(prompt,/"hey"/);assert.doesNotMatch(prompt,new RegExp(prior));
    assert.match(prompt,/earlier unfinished requests/);assert.doesNotMatch(prompt,/"action":"write_file"/);
    assert.doesNotMatch(prompt,/index\.html/);
  }
});

test('explicit Continue retains the user’s prior goal and current task', () => {
  const prompt=buildMetaPrompt([{role:'system',content:'rules'},{role:'user',content:'Create the agreed file.'},{role:'user',content:'[Kairo: the user pressed Continue] Continue from where it stopped.'}],tools);
  assert.match(prompt,/Create the agreed file/);assert.match(prompt,/pressed Continue/);
});

test('after two invalid replies, a new hello can succeed without resending the old failed request', async () => {
  const fs=require('node:fs'),os=require('node:os');const root=fs.mkdtempSync(path.join(os.tmpdir(),'kairo-meta-new-task-'));
  const vscode={Uri:{file:p=>({fsPath:p,scheme:'file'})},workspace:{isTrusted:true,workspaceFolders:[{uri:{fsPath:root}}],textDocuments:[],getConfiguration:()=>({get:(_k,d)=>d})}};
  const old=Module._load;Module._load=function(r,p,i){return r==='vscode'?vscode:old.call(this,r,p,i)};let server,agent;
  try{
    const code=esbuild.buildSync({stdin:{contents:'export {AgentLoop} from "./src/agent/loop"; export {GatewayClient} from "./src/gateway/client";',resolveDir:process.cwd(),loader:'ts'},bundle:true,write:false,platform:'node',format:'cjs',external:['vscode']}).outputFiles[0].text;
    const m=new Module(path.resolve('tests/meta-new-task-bundle.cjs'),module);m.filename=path.resolve('tests/meta-new-task-bundle.cjs');m.paths=module.paths;m._compile(code,m.filename);
    const {createKairoBridge}=await import(path.resolve('../studio-bot/src/kairo/bridge.js'));const token='j'.repeat(43),prompts=[],events=[];
    const transport={async request(msg){prompts.push(msg);return prompts.length<=2?'invalid previous reply':JSON.stringify({status:'complete',answer:'Hello!'})},detach(){}};
    server=createKairoBridge({token,metaTransport:transport});await new Promise(r=>server.listen(0,'127.0.0.1',r));
    agent=new m.exports.AgentLoop({gateway:new m.exports.GatewayClient('http://127.0.0.1:1',{getToken:async()=>token,getPort:()=>server.address().port}),chatId:'fixture-chat',post:e=>events.push(e),getMode:()=> 'build',getRootName:()=> 'fixture',getPermissions:()=>({autoReads:true,autoEdits:false,autoTerminal:false,autoChecks:false,autoReview:false,confirmDestructive:true,planFirst:false})});
    const prior='OLDER_FAILED_CREATE_INDEX_TASK_9F1';const failed=await agent.send(prior,[],'META',{turnId:'old-turn'});assert.ok(failed.error);assert.equal(prompts.length,2);
    const fresh=await agent.send('hey',[],'META',{turnId:'new-turn'});assert.equal(fresh.error,undefined);assert.equal(fresh.output,'Hello!');assert.equal(prompts.length,3);
    assert.match(prompts[2],/"content":"hey"/);assert.doesNotMatch(prompts[2],new RegExp(prior));assert.ok(!events.some(e=>e.type==='toolStart'));
  }finally{agent?.dispose();if(server)await new Promise(r=>server.close(r));Module._load=old;fs.rmSync(root,{recursive:true,force:true})}
});

test('an unwanted old-task write suggested after a greeting still goes through approval', async () => {
  const fs=require('node:fs'),os=require('node:os');const root=fs.mkdtempSync(path.join(os.tmpdir(),'kairo-meta-stale-approval-'));
  fs.writeFileSync(path.join(root,'index.html'),'saved user data');
  const dirty={uri:{fsPath:path.join(root,'index.html'),scheme:'file'},isDirty:true,getText:()=> 'UNSAVED CONTENT'};
  const vscode={Uri:{file:p=>({fsPath:p,scheme:'file'})},workspace:{isTrusted:true,workspaceFolders:[{uri:{fsPath:root}}],textDocuments:[dirty],getConfiguration:()=>({get:(_k,d)=>d})}};
  const old=Module._load;Module._load=function(r,p,i){return r==='vscode'?vscode:old.call(this,r,p,i)};let server,agent;
  try {
    const code=esbuild.buildSync({stdin:{contents:'export {AgentLoop} from "./src/agent/loop"; export {GatewayClient} from "./src/gateway/client";',resolveDir:process.cwd(),loader:'ts'},bundle:true,write:false,platform:'node',format:'cjs',external:['vscode']}).outputFiles[0].text;
    const m=new Module(path.resolve('tests/meta-stale-approval.cjs'),module);m.filename=path.resolve('tests/meta-stale-approval.cjs');m.paths=module.paths;m._compile(code,m.filename);
    const {createKairoBridge}=await import(path.resolve('../studio-bot/src/kairo/bridge.js'));const token='k'.repeat(43),events=[],prompts=[];
    const transport={async request(msg){prompts.push(msg);return prompts.length===1?JSON.stringify({status:'needs_results',actions:[{action:'write_file',arguments:{path:'index.html',content:'unwanted'}}]}):JSON.stringify({status:'complete',answer:'Hello!'})},detach(){}};
    server=createKairoBridge({token,metaTransport:transport});await new Promise(r=>server.listen(0,'127.0.0.1',r));
    agent=new m.exports.AgentLoop({gateway:new m.exports.GatewayClient('http://127.0.0.1:1',{getToken:async()=>token,getPort:()=>server.address().port}),chatId:'fixture',post:e=>{events.push(e);if(e.type==='approvalRequest')setImmediate(()=>agent.approve(e.callId,false))},getMode:()=> 'build',getRootName:()=> 'fixture',getPermissions:()=>({autoReads:true,autoEdits:false,autoTerminal:false,autoChecks:false,autoReview:false,confirmDestructive:true,planFirst:false})});
    await agent.send('hey',[],'META',{turnId:'new-greeting'});
    assert.ok(events.some(e=>e.type==='approvalRequest'));assert.equal(fs.readFileSync(path.join(root,'index.html'),'utf8'),'saved user data');assert.equal(dirty.getText(),'UNSAVED CONTENT');
    assert.equal(prompts.length,2);assert.match(prompts[1],/not allow|not applied|not permitted/i);
  }finally{agent?.dispose();if(server)await new Promise(r=>server.close(r));Module._load=old;fs.rmSync(root,{recursive:true,force:true})}
});

test('one Kairo object is recovered from common wrappers; multiple replies still fail closed', () => {
  const response='<think>Goal: Respond to the user.\nNext: greet them.</think>\n\n{"status":"complete","answer":"hey"}';
  assert.equal(parseMetaActionResponse(response,tools).content,'hey');
  assert.equal(parseMetaActionResponse('<think>private</think>\n'+valid,tools).toolCalls[0].name,'read_file');
  for (const wrapped of ['Here is the JSON: '+valid, '```json\\n'+valid+'\\n```', '('+valid+')', '<think>unfinished wrapper '+valid]) {
    assert.equal(parseMetaActionResponse(wrapped,tools).toolCalls[0].name,'read_file');
  }
  assert.throws(()=>parseMetaActionResponse('<think>ok</think>'+valid+'\\n'+valid,tools),/more than one valid Kairo response object/);
});

test('the pasted multi-object Meta responses are rejected, but the final plan object matches the actual plan schema', () => {
  const {TOOL_DEFS}=load('src/tools/definitions.ts','meta-plan-defs');
  const last=JSON.stringify({status:'needs_results',actions:[{action:'offer_plan_finalization',arguments:{title:'Create index.html',overview:'Create a basic index.html file in the workspace root.',findings:['The workspace is empty, and no index.html exists.'],risks:[],steps:[{title:'Create index.html',detail:'Add a basic HTML template to index.html.'}]}}]});
  const plan=TOOL_DEFS.filter(t=>t.function.name==='offer_plan_finalization');
  assert.equal(parseMetaActionResponse(last,plan).toolCalls[0].name,'offer_plan_finalization');
  const sample='<think>Next: create it.</think>\n'+JSON.stringify({status:'needs_results',actions:[{action:'read_file',arguments:{path:'index.html',symbol:''}}]})+' does not apply.\n<think>Plan instead.</think>\n'+last;
  assert.throws(()=>parseMetaActionResponse(sample,TOOL_DEFS),/more than one valid Kairo response object/);
  assert.equal(parseMetaActionResponse('{"status":"complete","answer":"{"title":"Create index.html"} is not needed"} is not needed; here is the proper response:\n'+last,plan).toolCalls[0].name,'offer_plan_finalization');
  assert.throws(()=>parseMetaActionResponse('{"status":"needs_results","actions":[{"action":"create_file","arguments":{"filename":"index.html"}}]}',TOOL_DEFS),/parameters are invalid for create_file: arguments\.(path|content) is required/);
});

test('the Meta prompt lists the exact parameter name of every offered tool', () => {
  const {buildMetaPrompt}=load('src/gateway/meta.ts','meta-param-index');
  const {TOOL_DEFS}=load('src/tools/definitions.ts','meta-param-defs');
  const tools=TOOL_DEFS.filter(t=>['search_files','read_file','run_command'].includes(t.function.name));
  const prompt=buildMetaPrompt([{role:'user',content:'find the beaded bracelet'}],tools);
  assert.match(prompt,/EXACT PARAMETER NAMES/);
  assert.match(prompt,/search_files: query/);      // never 'pattern'
  assert.match(prompt,/run_command: command/);     // never 'cmd'
  assert.match(prompt,/read_file: /);
});

test('Meta system instructions do not require visible thinking tags in Build, Plan, or Teach', () => {
  const old=Module._load;Module._load=function(r,p,i){return r==='vscode'?{}:old.call(this,r,p,i)};
  let buildSystemPrompt;try { ({buildSystemPrompt}=load('src/agent/prompts.ts','meta-prompt-modes')); } finally {Module._load=old;}
  for(const mode of ['build','plan','teach']) {
    const prompt=buildSystemPrompt('fixture',mode,undefined,{metaJson:true});
    assert.doesNotMatch(prompt,/<think>/);assert.doesNotMatch(prompt,/MUST start the response with/);
    assert.match(prompt,/private/i);assert.match(prompt,/JSON/i);
  }
  assert.match(buildSystemPrompt('fixture','build',undefined,{metaJson:false}),/<think>/);
});

test('initial prompt retains current task evidence but does not replay older completed exchanges', () => {
  const msgs=[{role:'system',content:'rules'},{role:'user',content:'What color?'},{role:'assistant',content:'The button is blue.'},{role:'user',content:'Change that to red.'},{role:'assistant',tool_calls:[{id:'1'}]},{role:'tool',content:'FIRST_RESULT'},{role:'assistant',tool_calls:[{id:'2'}]},{role:'tool',content:'SECOND_RESULT'}];
  const prompt=buildMetaPrompt(msgs,tools,{refreshSystem:false,refreshTools:false,followUp:true});
  for(const marker of ['rules','read_file','Change that to red.','FIRST_RESULT','SECOND_RESULT']) assert.ok(prompt.includes(marker),marker);assert.doesNotMatch(prompt,/What color\?|The button is blue/);
});

test('unavailable tool receives mode-specific feedback and a corrected read succeeds', async () => {
  const fs=require('node:fs'),os=require('node:os'); const root=fs.mkdtempSync(path.join(os.tmpdir(),'meta-correct-tool-'));
  fs.writeFileSync(path.join(root,'fixture.txt'),'untouched');
  const vscode={Uri:{file:p=>({fsPath:p,scheme:'file'})},workspace:{isTrusted:true,workspaceFolders:[{uri:{fsPath:root}}],textDocuments:[],getConfiguration:()=>({get:(_k,d)=>d})}};
  const old=Module._load;Module._load=function(r,p,i){return r==='vscode'?vscode:old.call(this,r,p,i)};let server,agent;
  try {
    const code=esbuild.buildSync({stdin:{contents:'export {AgentLoop} from "./src/agent/loop";export {GatewayClient} from "./src/gateway/client";',resolveDir:process.cwd(),loader:'ts'},bundle:true,write:false,platform:'node',format:'cjs',external:['vscode']}).outputFiles[0].text;
    const m=new Module(path.resolve('tests/meta-correction-test-bundle.cjs'),module);m.filename=path.resolve('tests/meta-correction-test-bundle.cjs');m.paths=module.paths;m._compile(code,m.filename);
    const {createKairoBridge}=await import(path.resolve('../studio-bot/src/kairo/bridge.js'));const token='z'.repeat(43),prompts=[],events=[];
    const transport={async request(msg){prompts.push(msg);return prompts.length===1?'{"status":"needs_results","actions":[{"action":"create_file","arguments":{"filename":"index.html"}}]}':prompts.length===2?JSON.stringify({status:'needs_results',actions:[{action:'list_files',arguments:{dir:'',depth:1}}]}):JSON.stringify({status:'complete',answer:'Found fixture.txt.'})},detach(){}};
    server=createKairoBridge({token,metaTransport:transport});await new Promise(r=>server.listen(0,'127.0.0.1',r));
    agent=new m.exports.AgentLoop({gateway:new m.exports.GatewayClient('http://127.0.0.1:1',{getToken:async()=>token,getPort:()=>server.address().port}),chatId:'correction-chat',post:e=>events.push(e),getMode:()=> 'teach',getRootName:()=> 'fixture',getPermissions:()=>({autoReads:true,autoEdits:false,autoTerminal:false,autoChecks:false,autoReview:false,confirmDestructive:true,planFirst:false})});
    const result=await agent.send('List files.',[],'META',{turnId:'correction-turn'});
    assert.equal(result.error,undefined);assert.equal(prompts.length,3);assert.match(prompts[1],/unavailable action \(create_file\)/);assert.match(prompts[1],/Mode: Teach/);assert.match(prompts[1],/Build mode/);assert.doesNotMatch(prompts[1],/write_file creates/);
    assert.match(prompts[2],/fixture.txt/);assert.ok(events.some(e=>e.type==='toolEnd'&&e.name==='list_files'&&e.ok));
    assert.ok(!fs.existsSync(path.join(root,'index.html')));assert.equal(fs.readFileSync(path.join(root,'fixture.txt'),'utf8'),'untouched');
  }finally{agent?.dispose();if(server)await new Promise(r=>server.close(r));Module._load=old;fs.rmSync(root,{recursive:true,force:true})}
});

test('create_file alias uses write_file approval and creates the file only after approval', async () => {
  const fs=require('node:fs'),os=require('node:os');const root=fs.mkdtempSync(path.join(os.tmpdir(),'meta-example-fix-'));fs.writeFileSync(path.join(root,'index.html'),'original');
  const vscode={Uri:{file:p=>({fsPath:p,scheme:'file'})},workspace:{isTrusted:true,workspaceFolders:[{uri:{fsPath:root}}],textDocuments:[],getConfiguration:()=>({get:(_k,d)=>d})}};
  const old=Module._load;Module._load=function(r,p,i){return r==='vscode'?vscode:old.call(this,r,p,i)};let server,agent;
  try {
    const code=esbuild.buildSync({stdin:{contents:'export {AgentLoop} from "./src/agent/loop";export {GatewayClient} from "./src/gateway/client";',resolveDir:process.cwd(),loader:'ts'},bundle:true,write:false,platform:'node',format:'cjs',external:['vscode']}).outputFiles[0].text;
    const m=new Module(path.resolve('tests/meta-reported-correction.cjs'),module);m.filename=path.resolve('tests/meta-reported-correction.cjs');m.paths=module.paths;m._compile(code,m.filename);
    const {startKairoBridge}=await import(path.resolve('../studio-bot/src/kairo/bridge.js'));const prompts=[],events=[];
    const reply='{"status":"needs_results","actions":[{"action":"create_file","arguments":{"path":"style.css"}},{"action":"read_file","arguments":{"path":"index.html"}}]}';
    server=await startKairoBridge({localNoToken:true,port:0},()=> 'connected',{async request(msg){prompts.push(msg);if(prompts.length===2)assert.ok(!events.some(e=>e.type==='toolStart'));return prompts.length===1?reply:prompts.length===2?JSON.stringify({status:'needs_results',actions:[{action:'read_file',arguments:{path:'index.html'}}]}):prompts.length===3?JSON.stringify({status:'needs_results',actions:[{action:'create_file',arguments:{path:'style.css',content:'body { color: red; }'}}]}):JSON.stringify({status:'complete',answer:'The stylesheet was created.'})},detach(){}});
    agent=new m.exports.AgentLoop({gateway:new m.exports.GatewayClient('http://127.0.0.1:1',{getToken:async()=>undefined,getPort:()=>server.address().port}),chatId:'reported',post:e=>{events.push(e);if(e.type==='approvalRequest')setImmediate(()=>agent.approve(e.callId,true))},getMode:()=> 'build',getRootName:()=> 'fixture',getPermissions:()=>({autoReads:true,autoEdits:false,autoTerminal:false,autoChecks:false,autoReview:false,confirmDestructive:true,planFirst:false})});
    await agent.send('Add styles.',[],'META',{turnId:'reported'});
    assert.ok(prompts.length>=4);assert.match(prompts[1],/invalid for create_file: arguments.content is required/);assert.match(prompts[1],/Rejected response requested: create_file, read_file/);assert.match(prompts[1],/NONE of the actions in that response ran/);assert.match(prompts[1],/If still needed, request them again/);assert.match(prompts[1],/create_file needs both path and complete content/);assert.match(prompts[1],/Available actions:.*create_file/);assert.doesNotMatch(prompts[1],/CURRENT SYSTEM INSTRUCTIONS/);
    assert.match(prompts[2],/original/);assert.equal(events.filter(e=>e.type==='approvalRequest').length,1);
    assert.equal(events.filter(e=>e.type==='toolStart'&&e.name==='read_file').length,1);assert.ok(events.some(e=>e.type==='toolStart'&&e.name==='write_file'));assert.ok(events.some(e=>e.type==='toolEnd'&&e.name==='write_file'&&e.ok));assert.equal(fs.readFileSync(path.join(root,'style.css'),'utf8'),'body { color: red; }');assert.equal(fs.readFileSync(path.join(root,'index.html'),'utf8'),'original');
  }finally{agent?.dispose();if(server){server.closeAllConnections();await new Promise(r=>server.close(r))}Module._load=old;fs.rmSync(root,{recursive:true,force:true})}
});

test('full actual mode instructions and all tool definitions fit the bridge for a small request', () => {
  const old=Module._load;Module._load=function(r,p,i){return r==='vscode'?{}:old.call(this,r,p,i)};
  let buildSystemPrompt;try { ({buildSystemPrompt}=load('src/agent/prompts.ts','meta-prompt-sizes')); } finally {Module._load=old;}
  const {TOOL_DEFS}=load('src/tools/definitions.ts','meta-full-size-defs');
  for(const mode of ['build','plan','teach']) {
    const system=buildSystemPrompt('fixture',mode,undefined,{metaJson:true,verify:[]});
    const p=buildMetaPrompt([{role:'system',content:system},{role:'user',content:'hey'}],TOOL_DEFS);
    assert.ok(Buffer.byteLength(p,'utf8')<60000,`${mode} prompt is too large`);
  }
});


test('Kairo reaches an explicit local-test bridge without a pasted token', async () => {
  const {startKairoBridge}=await import(path.resolve('../studio-bot/src/kairo/bridge.js'));
  const server=await startKairoBridge({localNoToken:true,port:0},()=> 'connected',{async request(msg){assert.equal(msg,'hello');return '{"status":"complete","answer":"hi"}'},detach(){}});
  try { assert.equal(await callMetaBridge({getToken:async()=>undefined,getPort:()=>server.address().port},'hello'),'{"status":"complete","answer":"hi"}'); }
  finally {server.closeAllConnections();await new Promise(r=>server.close(r))}
});

test('detailed diagnostics are opt-in, bounded, stop on request and expire after ten minutes', async () => {
  const fs=require('node:fs'),os=require('node:os');const root=fs.mkdtempSync(path.join(os.tmpdir(),'meta-detail-'));const originalNow=Date.now;
  try {
    const {MetaDiagnosticLog}=load('src/host/metaDiagnostics.ts','meta-detail-log'); const log=new MetaDiagnosticLog(root);let clock=1_700_000_000_000;Date.now=()=>clock;
    log.trace('prompt','OFF_SECRET');log.startDetailed();log.trace('prompt','PROMPT_SECRET');log.trace('reply','R'.repeat(100_001));
    clock+=10*60*1000;log.trace('reply','EXPIRED_SECRET');log.startDetailed();log.stopDetailed();log.trace('reply','STOPPED_SECRET');
    const data=fs.readFileSync(await log.ensure(),'utf8');assert.doesNotMatch(data,/OFF_SECRET|EXPIRED_SECRET|STOPPED_SECRET/);
    const lines=data.trim().split('\n').map(JSON.parse);assert.equal(lines.length,2);assert.equal(lines[0].text,'PROMPT_SECRET');assert.equal(lines[1].text.length,100000);assert.equal(lines[1].truncated,true);
  } finally {Date.now=originalNow;fs.rmSync(root,{recursive:true,force:true})}
});

test('one opt-in log contains the actual bridge prompt, exact reply and metadata', async () => {
  const fs=require('node:fs'),os=require('node:os');const root=fs.mkdtempSync(path.join(os.tmpdir(),'meta-trace-'));const {MetaDiagnosticLog}=load('src/host/metaDiagnostics.ts','meta-trace-log');
  const {startKairoBridge}=await import(path.resolve('../studio-bot/src/kairo/bridge.js'));const raw='{"status":"needs_results","actions":[{"action":"create_file","arguments":{"filename":"index.html"}}]}';
  const server=await startKairoBridge({localNoToken:true,port:0},()=> 'connected',{async request(){return raw},detach(){}});const log=new MetaDiagnosticLog(root);
  try {
    const client=new GatewayClient('http://127.0.0.1:1',{getToken:async()=>undefined,getPort:()=>server.address().port,log:e=>log.record(e),trace:(e,t)=>log.trace(e,t)});
    log.startDetailed();await assert.rejects(client.chatStream({model:'META',messages:[{role:'system',content:'RULES'},{role:'user',content:'Please create index.html'}],tools,stream:true},()=>{}),/unavailable action/);log.stopDetailed();
    const entries=fs.readFileSync(await log.ensure(),'utf8').trim().split('\n').map(JSON.parse);const prompt=entries.find(x=>x.event==='detailed_prompt'),reply=entries.find(x=>x.event==='detailed_reply');
    assert.match(prompt.text,/Please create index.html/);assert.match(prompt.text,/"name":"read_file"/);assert.equal(reply.text,raw);assert.ok(entries.some(x=>x.code==='unavailable_action'));
  }finally{server.closeAllConnections();await new Promise(r=>server.close(r));fs.rmSync(root,{recursive:true,force:true})}
});

test('Meta stops repeating the same missing-file read, with one corrective notice and no writes', async () => {
  const fs=require('node:fs'),os=require('node:os');const root=fs.mkdtempSync(path.join(os.tmpdir(),'meta-loop-'));const vscode={Uri:{file:p=>({fsPath:p,scheme:'file'})},workspace:{isTrusted:true,workspaceFolders:[{uri:{fsPath:root}}],textDocuments:[],getConfiguration:()=>({get:(_k,d)=>d})}};
  const old=Module._load;Module._load=function(r,p,i){return r==='vscode'?vscode:old.call(this,r,p,i)};let server,agent;
  try {
    const code=esbuild.buildSync({stdin:{contents:'export {AgentLoop} from "./src/agent/loop";export {GatewayClient} from "./src/gateway/client";',resolveDir:process.cwd(),loader:'ts'},bundle:true,write:false,platform:'node',format:'cjs',external:['vscode']}).outputFiles[0].text;
    const m=new Module(path.resolve('tests/meta-loop-bundle.cjs'),module);m.filename=path.resolve('tests/meta-loop-bundle.cjs');m.paths=module.paths;m._compile(code,m.filename);
    const {startKairoBridge}=await import(path.resolve('../studio-bot/src/kairo/bridge.js'));const prompts=[],events=[];
    server=await startKairoBridge({localNoToken:true,port:0},()=> 'connected',{async request(msg){prompts.push(msg);return JSON.stringify({status:'needs_results',actions:[{action:'read_file',arguments:{path:'index.html'}}]})},detach(){}});
    agent=new m.exports.AgentLoop({gateway:new m.exports.GatewayClient('http://127.0.0.1:1',{getToken:async()=>undefined,getPort:()=>server.address().port}),chatId:'loop',post:e=>events.push(e),getMode:()=> 'plan',getRootName:()=> 'fixture',getPermissions:()=>({autoReads:true,autoEdits:false,autoTerminal:false,autoChecks:false,autoReview:false,confirmDestructive:true,planFirst:false})});
    const result=await agent.send('Create inde.html',[],'META',{turnId:'loop-test'});
    assert.match(result.error,/paused because Meta repeatedly requested the same read_file/);assert.equal(prompts.length,4);assert.match(prompts[3],/did not run the same read_file again/);
    assert.equal(events.filter(e=>e.type==='toolEnd'&&e.name==='read_file'&&/File not found/.test(e.summary||'')).length,2);assert.equal(fs.readdirSync(root).length,0);
  }finally{agent?.dispose();if(server){server.closeAllConnections();await new Promise(r=>server.close(r))}Module._load=old;fs.rmSync(root,{recursive:true,force:true})}
});

test('the loop guard allows a new read when the result changed', async () => {
  const fs=require('node:fs'),os=require('node:os');const root=fs.mkdtempSync(path.join(os.tmpdir(),'meta-loop-changed-'));const vscode={Uri:{file:p=>({fsPath:p,scheme:'file'})},workspace:{isTrusted:true,workspaceFolders:[{uri:{fsPath:root}}],textDocuments:[],getConfiguration:()=>({get:(_k,d)=>d})}};
  const old=Module._load;Module._load=function(r,p,i){return r==='vscode'?vscode:old.call(this,r,p,i)};let server,agent;
  try {
    const code=esbuild.buildSync({stdin:{contents:'export {AgentLoop} from "./src/agent/loop";export {GatewayClient} from "./src/gateway/client";',resolveDir:process.cwd(),loader:'ts'},bundle:true,write:false,platform:'node',format:'cjs',external:['vscode']}).outputFiles[0].text;
    const m=new Module(path.resolve('tests/meta-loop-change-bundle.cjs'),module);m.filename=path.resolve('tests/meta-loop-change-bundle.cjs');m.paths=module.paths;m._compile(code,m.filename);
    const {startKairoBridge}=await import(path.resolve('../studio-bot/src/kairo/bridge.js'));const prompts=[];
    server=await startKairoBridge({localNoToken:true,port:0},()=> 'connected',{async request(msg){prompts.push(msg);if(prompts.length===2)fs.writeFileSync(path.join(root,'file.txt'),'fixture');return prompts.length<=3?JSON.stringify({status:'needs_results',actions:[{action:'list_files',arguments:{dir:''}}]}):JSON.stringify({status:'complete',answer:'done'})},detach(){}});
    agent=new m.exports.AgentLoop({gateway:new m.exports.GatewayClient('http://127.0.0.1:1',{getToken:async()=>undefined,getPort:()=>server.address().port}),chatId:'changed',post:()=>{},getMode:()=> 'teach',getRootName:()=> 'fixture',getPermissions:()=>({autoReads:true,autoEdits:false,autoTerminal:false,autoChecks:false,autoReview:false,confirmDestructive:true,planFirst:false})});
    const result=await agent.send('List files',[],'META',{turnId:'change-test'});assert.equal(result.error,undefined);assert.equal(prompts.length,4);assert.ok(prompts.some(p=>/file.txt/.test(p)));assert.match(prompts[3],/Unchanged|file.txt/);
  }finally{agent?.dispose();if(server){server.closeAllConnections();await new Promise(r=>server.close(r))}Module._load=old;fs.rmSync(root,{recursive:true,force:true})}
});

test('Meta can recover after a duplicate-read warning and finish normally', async () => {
  const fs=require('node:fs'),os=require('node:os');const root=fs.mkdtempSync(path.join(os.tmpdir(),'meta-loop-recover-'));const vscode={Uri:{file:p=>({fsPath:p,scheme:'file'})},workspace:{isTrusted:true,workspaceFolders:[{uri:{fsPath:root}}],textDocuments:[],getConfiguration:()=>({get:(_k,d)=>d})}};
  const old=Module._load;Module._load=function(r,p,i){return r==='vscode'?vscode:old.call(this,r,p,i)};let server,agent;
  try {
    const code=esbuild.buildSync({stdin:{contents:'export {AgentLoop} from "./src/agent/loop";export {GatewayClient} from "./src/gateway/client";',resolveDir:process.cwd(),loader:'ts'},bundle:true,write:false,platform:'node',format:'cjs',external:['vscode']}).outputFiles[0].text;
    const m=new Module(path.resolve('tests/meta-loop-recover-bundle.cjs'),module);m.filename=path.resolve('tests/meta-loop-recover-bundle.cjs');m.paths=module.paths;m._compile(code,m.filename);
    const {startKairoBridge}=await import(path.resolve('../studio-bot/src/kairo/bridge.js'));const prompts=[];
    server=await startKairoBridge({localNoToken:true,port:0},()=> 'connected',{async request(msg){prompts.push(msg);return prompts.length<=3?JSON.stringify({status:'needs_results',actions:[{action:'list_files',arguments:{dir:''}}]}):JSON.stringify({status:'complete',answer:'The folder is empty.'})},detach(){}});
    agent=new m.exports.AgentLoop({gateway:new m.exports.GatewayClient('http://127.0.0.1:1',{getToken:async()=>undefined,getPort:()=>server.address().port}),chatId:'recover',post:()=>{},getMode:()=> 'teach',getRootName:()=> 'fixture',getPermissions:()=>({autoReads:true,autoEdits:false,autoTerminal:false,autoChecks:false,autoReview:false,confirmDestructive:true,planFirst:false})});
    const result=await agent.send('List files',[],'META',{turnId:'recover-test'});assert.equal(result.error,undefined);assert.equal(result.output,'The folder is empty.');assert.equal(prompts.length,4);assert.match(prompts[3],/did not run the same list_files again/);
  }finally{agent?.dispose();if(server){server.closeAllConnections();await new Promise(r=>server.close(r))}Module._load=old;fs.rmSync(root,{recursive:true,force:true})}
});

test('Meta corrections require one exact data object and tool feedback distinguishes failure, rejection, and redirection', () => {
  const {META_JSON_CORRECTION,metaInvalidFeedback,metaToolFailureFeedback}=load('src/gateway/meta.ts','meta-short-correction');
  assert.match(META_JSON_CORRECTION,/OUTPUT EXACTLY ONE OBJECT/);
  assert.match(META_JSON_CORRECTION,/first character \{, last character \}/);
  assert.match(META_JSON_CORRECTION,/No wrapper, explanation, Markdown\/code fence, parentheses/);
  assert.match(META_JSON_CORRECTION,/Before sending, silently verify/);
  assert.match(META_JSON_CORRECTION,/latest user request/);
  assert.match(META_JSON_CORRECTION,/none of its actions ran/);
  assert.match(META_JSON_CORRECTION,/do not claim completion until successful tool results confirm the work/);
  assert.match(META_JSON_CORRECTION,/JSON.stringify\/JSON.parse/);
  assert.match(META_JSON_CORRECTION,/template literal/);
  assert.match(META_JSON_CORRECTION,/status=needs_results/);
  assert.match(metaInvalidFeedback(),/^\[Kairo: your previous response was rejected;/);
  const failed=metaToolFailureFeedback('list_files','Directory not found: src');
  assert.match(failed,/FAILED OR BLOCKED/);assert.match(failed,/Directory not found: src/);assert.match(failed,/do not claim success/);assert.match(failed,/OUTPUT EXACTLY ONE OBJECT/i);
  assert.match(metaToolFailureFeedback('write_file','User declined.','rejected'),/REJECTED BY THE USER.*do not retry or bypass/);
  assert.match(metaToolFailureFeedback('run_command','Use pnpm instead.','redirected'),/REDIRECTED BY THE USER.*follow the user.s direction/);
});

test('the exact unavailable create_file in Plan mode gets useful feedback and cannot edit', async () => {
  const fs=require('node:fs'),os=require('node:os');const root=fs.mkdtempSync(path.join(os.tmpdir(),'meta-mode-plan-'));const vscode={Uri:{file:p=>({fsPath:p,scheme:'file'})},workspace:{isTrusted:true,workspaceFolders:[{uri:{fsPath:root}}],textDocuments:[],getConfiguration:()=>({get:(_k,d)=>d})}};
  const old=Module._load;Module._load=function(r,p,i){return r==='vscode'?vscode:old.call(this,r,p,i)};let server,agent;
  try {
    const code=esbuild.buildSync({stdin:{contents:'export {AgentLoop} from "./src/agent/loop";export {GatewayClient} from "./src/gateway/client";',resolveDir:process.cwd(),loader:'ts'},bundle:true,write:false,platform:'node',format:'cjs',external:['vscode']}).outputFiles[0].text;
    const m=new Module(path.resolve('tests/meta-mode-plan-bundle.cjs'),module);m.filename=path.resolve('tests/meta-mode-plan-bundle.cjs');m.paths=module.paths;m._compile(code,m.filename);
    const {startKairoBridge}=await import(path.resolve('../studio-bot/src/kairo/bridge.js'));const prompts=[],events=[];
    const reply='{"status":"needs_results","actions":[{"action":"create_file","arguments":{"path":"index.html"}}]}';
    server=await startKairoBridge({localNoToken:true,port:0},()=> 'connected',{async request(msg){prompts.push(msg);return reply},detach(){}});
    agent=new m.exports.AgentLoop({gateway:new m.exports.GatewayClient('http://127.0.0.1:1',{getToken:async()=>undefined,getPort:()=>server.address().port}),chatId:'plan-mode',post:e=>events.push(e),getMode:()=> 'plan',getRootName:()=> 'fixture',getPermissions:()=>({autoReads:true,autoEdits:false,autoTerminal:false,autoChecks:false,autoReview:false,confirmDestructive:true,planFirst:false})});
    const result=await agent.send('Please create an index.html file.',[],'META',{turnId:'mode-test'});
    assert.equal(prompts.length,2);assert.match(prompts[1],/unavailable action \(create_file\)/);assert.match(prompts[1],/Mode: Plan/);assert.match(prompts[1],/Build mode/);assert.doesNotMatch(prompts[1],/write_file creates/);
    assert.match(result.error,/Plan mode/);assert.match(result.error,/Build mode/);assert.doesNotMatch(result.error,/invalid JSON/);assert.ok(!events.some(e=>e.type==='toolStart'));assert.equal(fs.readdirSync(root).length,0);
  }finally{agent?.dispose();if(server){server.closeAllConnections();await new Promise(r=>server.close(r))}Module._load=old;fs.rmSync(root,{recursive:true,force:true})}
});

test('initial prompt excludes older exchange while retaining current task evidence', () => {
  const msgs=[{role:'system',content:'RULES'},{role:'user',content:'List files'},{role:'assistant',content:'empty directory'},{role:'user',content:'Create index.html'},{role:'assistant',tool_calls:[{id:'x'}]},{role:'tool',content:'Wrote index.html (0 chars)'}];
  const prompt=buildMetaPrompt(msgs,tools);assert.doesNotMatch(prompt,/empty directory|List files/);assert.match(prompt,/Wrote index.html/);assert.match(prompt,/actual current tool results take precedence/i);
});

test('after an approved successful write, two invalid replies report the earlier edit remains', async () => {
  const fs=require('node:fs'),os=require('node:os');const root=fs.mkdtempSync(path.join(os.tmpdir(),'meta-write-error-'));const vscode={Uri:{file:p=>({fsPath:p,scheme:'file'})},workspace:{isTrusted:true,workspaceFolders:[{uri:{fsPath:root}}],textDocuments:[],getConfiguration:()=>({get:(_k,d)=>d})}};
  const old=Module._load;Module._load=function(r,p,i){return r==='vscode'?vscode:old.call(this,r,p,i)};let server,agent;
  try {
    const code=esbuild.buildSync({stdin:{contents:'export {AgentLoop} from "./src/agent/loop";export {GatewayClient} from "./src/gateway/client";',resolveDir:process.cwd(),loader:'ts'},bundle:true,write:false,platform:'node',format:'cjs',external:['vscode']}).outputFiles[0].text;
    const m=new Module(path.resolve('tests/meta-write-error-bundle.cjs'),module);m.filename=path.resolve('tests/meta-write-error-bundle.cjs');m.paths=module.paths;m._compile(code,m.filename);
    const {startKairoBridge}=await import(path.resolve('../studio-bot/src/kairo/bridge.js'));const prompts=[],events=[];
    const replies=[JSON.stringify({status:'complete',answer:'The project is empty.'}),JSON.stringify({status:'needs_results',actions:[{action:'write_file',arguments:{path:'index.html',content:''}}]}),JSON.stringify({status:'complete',answer:'The project is empty.'}),'explanation before {}','another invalid response'];
    server=await startKairoBridge({localNoToken:true,port:0},()=> 'connected',{async request(msg){prompts.push(msg);return replies[prompts.length-1]},detach(){}});
    agent=new m.exports.AgentLoop({gateway:new m.exports.GatewayClient('http://127.0.0.1:1',{getToken:async()=>undefined,getPort:()=>server.address().port}),chatId:'write-check',post:e=>{events.push(e);if(e.type==='approvalRequest')setImmediate(()=>agent.approve(e.callId,true))},getMode:()=> 'build',getRootName:()=> 'fixture',getPermissions:()=>({autoReads:true,autoEdits:false,autoTerminal:false,autoChecks:false,autoReview:false,confirmDestructive:true,planFirst:false})});agent.diagnostics=()=>null;
    await agent.send('List files',[],'META',{turnId:'old-turn'});const result=await agent.send('Create index.html',[],'META',{turnId:'write-turn'});
    assert.equal(fs.readFileSync(path.join(root,'index.html'),'utf8'),'');assert.deepEqual(result.touched,['index.html']);assert.match(result.error,/Earlier edits in this request succeeded/);
    assert.equal(events.filter(e=>e.type==='approvalRequest').length,1);assert.equal(events.filter(e=>e.type==='toolStart'&&e.name==='write_file').length,1);assert.equal(prompts.length,5);
    assert.match(prompts[3],/A file edit already succeeded/);assert.match(prompts[3],/Do not repeat it/);assert.ok(prompts.slice(0,3).some(p=>/Wrote index.html/.test(p)));assert.doesNotMatch(prompts[3],/Wrote index.html/);
  }finally{agent?.dispose();if(server){server.closeAllConnections();await new Promise(r=>server.close(r))}Module._load=old;fs.rmSync(root,{recursive:true,force:true})}
});

test('a question mark in the middle of progress prose does not kill the batch', () => {
  const { TOOL_DEFS } = load('src/tools/definitions.ts', 'meta-message-defs-2');
  const write = { action: 'write_file', arguments: { path: 'index.html', content: 'hello' } };
  const make = (message, actions) => JSON.stringify({ status: 'needs_results', message, actions });
  // Narration with a rhetorical question, then the action it announces: the actions must run.
  const narrated = parseMetaActionResponse(make('Should I also check the tests? Doing that first, then writing the page.', [write]), TOOL_DEFS);
  assert.equal(narrated.toolCalls[0].name, 'write_file');
  // A question that ENDS the message is still a question for the user: nothing may run.
  assert.throws(() => parseMetaActionResponse(make('I will prepare the page. Which style do you want?', [write]), TOOL_DEFS), /question.*actions/i);
  assert.throws(() => parseMetaActionResponse(make('Ready to start — should I?', [write]), TOOL_DEFS), /question.*actions/i);
});

test('an unknown argument is rejected even when the schema has no properties', () => {
  const freeform = [{ type: 'function', function: { name: 'run_command', parameters: { type: 'object', additionalProperties: false } } }];
  const text = JSON.stringify({ status: 'needs_results', actions: [{ action: 'run_command', arguments: { command: 'ls' } }] });
  assert.throws(() => parseMetaActionResponse(text, freeform), /not allowed/);
  // With no properties and no explicit additionalProperties:false, extra keys are still tolerated.
  const open = [{ type: 'function', function: { name: 'run_command', parameters: { type: 'object' } } }];
  assert.equal(parseMetaActionResponse(text, open).toolCalls[0].name, 'run_command');
});
