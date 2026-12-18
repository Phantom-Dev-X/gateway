'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),path=require('node:path'),Module=require('node:module'),esbuild=require('esbuild'),fs=require('node:fs'),os=require('node:os');
test('ChatGPT actions go through existing approval and a denied write never runs',async()=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'kairo-chatgpt-'));fs.writeFileSync(path.join(root,'example.txt'),'original');
 const dirty={uri:{fsPath:path.join(root,'example.txt'),scheme:'file'},isDirty:true,getText:()=> 'UNSAVED USER CONTENT'};
 const vscode={Uri:{file:p=>({fsPath:p,scheme:'file'})},workspace:{isTrusted:true,workspaceFolders:[{uri:{fsPath:root}}],textDocuments:[dirty],getConfiguration:()=>({get:(_k,d)=>d})}};
 const old=Module._load;Module._load=function(r,p,i){return r==='vscode'?vscode:old.call(this,r,p,i)};let agent,connection;
 try{
  const code=esbuild.buildSync({stdin:{contents:'export {AgentLoop} from "./src/agent/loop";export {GatewayClient} from "./src/gateway/client";export {chatGPTConnection} from "./src/gateway/chatgpt";',resolveDir:process.cwd(),loader:'ts'},bundle:true,write:false,platform:'node',format:'cjs',external:['vscode']}).outputFiles[0].text;
  const filename=path.resolve('tests/chatgpt-agent-fixture.cjs'),m=new Module(filename,module);m.filename=filename;m.paths=module.paths;m._compile(code,filename);
  connection=m.exports.chatGPTConnection;const id='b'.repeat(32),port=await connection.start(id),token=connection.pairing().token;
  async function post(route,data){return fetch(`http://127.0.0.1:${port}/${route}`,{method:'POST',headers:{origin:'chrome-extension://'+id,authorization:'Bearer '+token,'content-type':'application/json'},body:JSON.stringify(data)})}
  const events=[],prompts=[];agent=new m.exports.AgentLoop({gateway:new m.exports.GatewayClient('http://127.0.0.1:1'),chatId:'chat-test',post:e=>{events.push(e);if(e.type==='approvalRequest')setImmediate(()=>agent.approve(e.callId,false))},getMode:()=> 'build',getRootName:()=> 'fixture',getPermissions:()=>({autoReads:true,autoEdits:false,autoTerminal:false,autoChecks:false,autoReview:false,confirmDestructive:true,planFirst:false})});
  const run=agent.send('Attempt the requested write.',[],'CHATGPT',{turnId:'turn-test'});let done=false;run.finally(()=>done=true);
  const worker=(async()=>{const end=Date.now()+5000;while(!done&&Date.now()<end){const work=(await (await post('claim',{})).json()).work;if(!work){await new Promise(r=>setTimeout(r,10));continue}prompts.push(work.prompt);const text=prompts.length===1?JSON.stringify({status:'needs_results',message:'I will prepare the file.',actions:[{action:'write_file',arguments:{path:'example.txt',content:'replacement'}}]}):JSON.stringify({status:'complete',answer:'The edit was not applied.'});await post('result',{id:work.id,ok:true,text})}})();
  const result=await run;await worker;
  assert.equal(result.error,undefined,JSON.stringify(events.filter(e=>e.type==='chatEnd')));assert.equal(prompts.length,2);assert.ok(events.some(e=>e.type==='approvalRequest'),JSON.stringify(events));assert.equal(fs.readFileSync(path.join(root,'example.txt'),'utf8'),'original');assert.equal(dirty.getText(),'UNSAVED USER CONTENT');assert.match(prompts[1],/not allow|not applied|not permitted|rejected/i);
 }finally{agent?.dispose();await connection?.stop();Module._load=old;fs.rmSync(root,{recursive:true,force:true})}
});
