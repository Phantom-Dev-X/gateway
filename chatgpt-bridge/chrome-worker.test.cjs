'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),vm=require('node:vm'),fs=require('node:fs'),crypto=require('node:crypto');
const {createLocalTransport}=require('../extension/src/gateway/chatgpt-local.cjs');
const id='a'.repeat(32),token='x'.repeat(43);
async function harness(t){
 const server=createLocalTransport({extensionId:id,token,timeoutMs:2000});const port=await server.listen();t.after(()=>server.close());
 let bridge,handler,alarmHandler,sends=0,path='/',nextReply='model reply';
 const chrome={storage:{session:{async get(){return {bridge}},async set(o){bridge=structuredClone(o.bridge)}}},
  tabs:{async get(){return {url:'https://chatgpt.com'+path}},async sendMessage(_id,m){assert.equal(m.type,'KAIRO_BRIDGE_RUN');sends++;path='/c/random';return {ok:true,text:nextReply,path}}},
  runtime:{id,onMessage:{addListener(fn){handler=fn}}},alarms:{async create(){},async clear(){},onAlarm:{addListener(fn){alarmHandler=fn}}}};
 const context={chrome,crypto,URL,AbortSignal,fetch:(u,o)=>fetch(u,{...o,headers:{...o.headers,origin:'chrome-extension://'+id}}),setTimeout:()=>1,clearTimeout:()=>{},console};
 vm.runInNewContext(fs.readFileSync(require.resolve('./chrome/worker.js'),'utf8'),context);
 async function enable(){return new Promise(r=>handler({type:'BRIDGE_ENABLE',port,token,tabId:1},{id},r))}
 function alarm(){alarmHandler({name:'kairo-chatgpt-poll'})}
 await enable();await new Promise(r=>setTimeout(r,50)); // first empty poll
 return {server,alarm,get sends(){return sends},setPath(p){path=p},get bridge(){return bridge}};
}
test('Chrome worker and authenticated local transport deliver one paired response',async t=>{const h=await harness(t);const p=h.server.request({session:'sessionA',prompt:'hello'});h.alarm();assert.equal(await p,'model reply');assert.equal(h.sends,1);assert.equal(h.bridge.path,'/c/random');assert.equal(h.bridge.session,'sessionA')});
test('worker rejects another Kairo session without touching the page',async t=>{const h=await harness(t);let p=h.server.request({session:'sessionA',prompt:'one'});h.alarm();await p;await new Promise(r=>setTimeout(r,30));p=h.server.request({session:'sessionB',prompt:'two'});p.catch(()=>{});h.alarm();await assert.rejects(p,e=>e.code==='SESSION_MISMATCH'&&!e.uncertain);assert.equal(h.sends,1)});
test('worker stops if the user moved to a different chat',async t=>{const h=await harness(t);let p=h.server.request({session:'sessionA',prompt:'one'});h.alarm();await p;await new Promise(r=>setTimeout(r,30));h.setPath('/c/a-different-chat');p=h.server.request({session:'sessionA',prompt:'two'});p.catch(()=>{});h.alarm();await assert.rejects(p,e=>e.code==='CHAT_CHANGED_BEFORE_SEND'&&!e.uncertain);assert.equal(h.sends,1)});
