'use strict';
// One explicitly paired Chrome profile, with separate persistent chats. Never
// log prompts, replies, credentials, paths, or chat IDs.
let polling=false,timer;
const pathOk=p=>typeof p==='string'&&/^\/c\/[A-Za-z0-9._~:%-]{1,256}\/?$/.test(p);
// A provisional conversation link (before the first send promotes the chat to
// its final URL) must keep matching the promoted /c/ page of that same chat.
const provisional=p=>typeof p==='string'&&/^\/c\/local-chatgpt(%3A|:)/i.test(p);
const sameChat=(a,b)=>a===b||(provisional(a)&&pathOk(b));
const normalize=p=>pathOk(p)?p.replace(/\/$/,''):p;
const sessionOk=s=>typeof s==='string'&&/^[A-Za-z0-9_-]{1,128}$/.test(s)&&!['__proto__','constructor','prototype'].includes(s);
const seed='Kairo connection check. Reply only KAIRO_READY. No tools or actions are requested.';
async function read(){return (await chrome.storage.local.get(['bridge','sessions']));}
// Tab IDs are only trusted in the same Chrome browser session; they may be reused after a restart.
async function browserEpoch(){let {browserEpoch:id}=await chrome.storage.session.get('browserEpoch');if(!id){id=crypto.randomUUID();await chrome.storage.session.set({browserEpoch:id})}return id;}
async function setSession(id,value){const {sessions={}}=await read();const copy={...sessions};copy[id]=value;await chrome.storage.local.set({sessions:copy});}
const sessionFrom=(sessions,id)=>Object.prototype.hasOwnProperty.call(sessions||{},id)?sessions[id]:undefined;
async function post(b,endpoint,data){const response=await fetch(`http://127.0.0.1:${b.port}/${endpoint}`,{method:'POST',headers:{'Content-Type':'application/json','Authorization':`Bearer ${b.token}`},body:JSON.stringify(data),signal:AbortSignal.timeout(10000),cache:'no-store'});if(!response.ok)throw Error('bridge unavailable');return response.json();}
function schedule(){clearTimeout(timer);timer=setTimeout(()=>poll().catch(()=>{}),2000)}
async function actualPath(id){try{const t=await chrome.tabs.get(id),u=new URL(t.url);return u.origin==='https://chatgpt.com'&&pathOk(u.pathname)?normalize(u.pathname):null}catch{return null}}
async function waitTab(id,expected){
 const deadline=Date.now()+45000;
 while(Date.now()<deadline){
  const tab=await chrome.tabs.get(id);let u;try{u=new URL(tab.url||'')}catch{}
  if(tab.status==='complete'&&u?.origin==='https://chatgpt.com'&&sameChat(expected,normalize(u.pathname)))return tab;
  await new Promise(r=>setTimeout(r,500));
 }
 throw Error('tab unavailable');
}
async function openTab(record,expected){
 if(Number.isInteger(record?.tabId)&&record.epoch===await browserEpoch()){try{const t=await chrome.tabs.get(record.tabId),u=new URL(t.url||'');if(u.origin==='https://chatgpt.com'&&sameChat(expected,normalize(u.pathname))){await waitTab(t.id,expected);return t.id}}catch{}}
 const tab=await chrome.tabs.create({url:'https://chatgpt.com'+expected,active:false});
 if(!Number.isInteger(tab?.id))throw Error('tab unavailable');await waitTab(tab.id,expected);return tab.id;
}
async function prepare(id,expected){await chrome.scripting.executeScript({target:{tabId:id},files:['content.js']});const ready=await chrome.tabs.sendMessage(id,{type:'KAIRO_BRIDGE_PREPARE',expectedPath:expected});if(!ready?.ready)throw Error('tab unavailable');}
function safeDiagnostic(result){
 const safe={code:/^[A-Z_]{1,60}$/.test(result.code||'')?result.code:'UNEXPECTED_ERROR',sendAttempted:result.sendAttempted!==false,recordedAt:new Date().toISOString()};const d=result.diagnostic;
 if(safe.code==='INPUT_NOT_ACCEPTED'&&d&&['paragraphs','inline','unsupported','rendered'].includes(d.method)&&typeof d.accepted==='boolean'){
  const num=n=>Number.isInteger(n)&&n>=0&&n<=300000?n:null,classes=['end','newline','carriage_return','space','nbsp','tab','letter','digit','other'];
  safe.detail={method:d.method,accepted:d.accepted,expectedLength:num(d.expectedLength),actualLength:num(d.actualLength),firstMismatch:num(d.firstMismatch),expectedClass:classes.includes(d.expectedClass)?d.expectedClass:null,actualClass:classes.includes(d.actualClass)?d.actualClass:null};
   }
   if(['COMPLETION_UNCONFIRMED','RESPONSE_TIMEOUT'].includes(safe.code)&&d?.kind==='completion'){
    const n=x=>Number.isInteger(x)&&x>=0&&x<=300000?x:null;
    safe.detail={kind:'completion',stopObserved:d.stopObserved===true,replyChars:n(d.replyChars)};
   }
 return safe;
}
async function seedChat(id,old,reuse=false){
 const tabId=await openTab(reuse?old:null,'/');const rec={path:null,tabId,epoch:await browserEpoch(),pending:true,phase:'seeding',...(old?.path?{previous:{path:old.path,tabId:old.tabId}}:{})};await setSession(id,rec);
 let dispatched=false;
 try{
  await prepare(tabId,'/');dispatched=true;const r=await chrome.tabs.sendMessage(tabId,{type:'KAIRO_BRIDGE_RUN',expectedPath:'/',prompt:seed});
  const discovered=pathOk(r?.path)?normalize(r.path):await actualPath(tabId);if(discovered)rec.path=discovered;
  if(r?.ok===true&&rec.path){await setSession(id,rec);return {ok:true,text:JSON.stringify({status:'ready'}),rec};}
  rec.pending=r?.sendAttempted!==false;if(!rec.pending)rec.phase='seed-unsent';await setSession(id,!rec.pending&&old?old:rec);
  return {ok:false,code:r?.ok===true?'CHAT_URL_UNCONFIRMED':r?.code||'TAB_UNAVAILABLE',sendAttempted:r?.ok===true||r?.sendAttempted!==false,diagnostic:r?.diagnostic};
 }catch{rec.pending=dispatched;if(!dispatched)rec.phase='seed-unsent';await setSession(id,!dispatched&&old?old:rec);return {ok:false,code:'TAB_UNAVAILABLE',sendAttempted:dispatched};}
}
async function handleControl(work,sessions){
 let rec=sessionFrom(sessions,work.session);
 if(work.action==='fresh')return seedChat(work.session,rec);
 if(work.action==='ack'){
  if(!rec?.pending)return {ok:true,text:JSON.stringify({status:'ready'})};
  if(!rec.path&&Number.isInteger(rec.tabId)&&rec.epoch===await browserEpoch())rec.path=await actualPath(rec.tabId);
  if(!pathOk(rec.path))return {ok:false,code:'CHAT_URL_UNCONFIRMED',sendAttempted:false};
  const tabId=await openTab(rec,normalize(rec.path));await prepare(tabId,normalize(rec.path));
  const reply=await chrome.tabs.sendMessage(tabId,{type:'KAIRO_BRIDGE_ACK'});if(!reply?.ok)return {ok:false,code:'GENERATION_IN_PROGRESS',sendAttempted:false};
  rec.tabId=tabId;rec.epoch=await browserEpoch();rec.pending=false;await setSession(work.session,rec);return {ok:true,text:JSON.stringify({status:'ready'})};
 }
 if(work.action!=='connect')return {ok:false,code:'INVALID_REQUEST',sendAttempted:false};
 if(!rec)return seedChat(work.session,null);
 if(rec.pending){
  if(!rec.path&&Number.isInteger(rec.tabId)&&rec.epoch===await browserEpoch()){const p=await actualPath(rec.tabId);if(p){rec.path=p;await setSession(work.session,rec)}}
  if(pathOk(rec.path)){rec.tabId=await openTab(rec,normalize(rec.path));rec.epoch=await browserEpoch();await setSession(work.session,rec)}
  return {ok:true,text:JSON.stringify({status:'uncertain',pathKnown:!!rec.path})};
 }
 if(rec.path!==null&&rec.path!==undefined&&!pathOk(rec.path))return {ok:false,code:'CHAT_URL_UNCONFIRMED',sendAttempted:false};
 if(!pathOk(rec.path)){if(rec.phase==='seed-unsent')return seedChat(work.session,rec,true);return {ok:false,code:'CHAT_URL_UNCONFIRMED',sendAttempted:false};}
 rec.tabId=await openTab(rec,normalize(rec.path));rec.epoch=await browserEpoch();await prepare(rec.tabId,normalize(rec.path));await setSession(work.session,rec);return {ok:true,text:JSON.stringify({status:'ready'})};
}
async function handleMessage(work,sessions){
 const rec=sessionFrom(sessions,work.session);if(!rec)return {ok:false,code:'NOT_CONNECTED',sendAttempted:false};
 if(rec.pending)return {ok:false,code:'UNCERTAIN_PREVIOUS_SEND',sendAttempted:false};
 if(!pathOk(rec.path))return {ok:false,code:'CHAT_URL_UNCONFIRMED',sendAttempted:false};
 const expected=normalize(rec.path),tabId=await openTab(rec,expected);rec.tabId=tabId;rec.epoch=await browserEpoch();await setSession(work.session,rec);await prepare(tabId,expected);
 // Persist uncertainty before dispatch so a Chrome/PC crash cannot silently resend.
 rec.pending=true;await setSession(work.session,rec);
 try{
  const result=await chrome.tabs.sendMessage(tabId,{type:'KAIRO_BRIDGE_RUN',expectedPath:expected,prompt:work.prompt});
  if(result?.ok===true&&typeof result.text==='string'){
   // A context-full recovery deliberately moved the conversation to its
   // summary chat: the saved link must follow it so the same conversation
   // reopens next time. Any other later route change never replaces an
   // established link; reopening must use the saved URL.
   if(result.refreshed===true&&pathOk(result.path)){rec.path=normalize(result.path);rec.tabId=tabId;rec.epoch=await browserEpoch();}
   if(pathOk(rec.path)){await setSession(work.session,rec);return {...result,rec};}
   await setSession(work.session,rec);return {ok:false,code:'CHAT_URL_UNCONFIRMED',sendAttempted:true};
  }
  rec.pending=result?.sendAttempted!==false;await setSession(work.session,rec);return result||{ok:false,code:'TAB_UNAVAILABLE',sendAttempted:true};
 }catch{return {ok:false,code:'TAB_UNAVAILABLE',sendAttempted:true};}
}
async function poll(){
 if(polling)return;polling=true;
 try{
  const {bridge:b,sessions={}}=await read();if(!b?.enabled)return;
  const {work}=await post(b,'claim',{});if(!work||!work.id||!sessionOk(work.session))return;
  try{await chrome.storage.session.remove(['lastBridgeDiagnostic','lastInspection'])}catch{}
  let result;
  // Keep proving the bridge is alive while a long send or connect runs. A
  // silent bridge makes the host think Chrome closed and wake it with a new
  // window; heartbeats never delay or change the work itself. Only setTimeout
  // is used so every worker environment can run this unchanged.
  let beating=true;
  const beat=()=>{if(!beating)return;void post(b,'hello',{}).catch(()=>{});if(beating)setTimeout(beat,5000)};
  setTimeout(beat,5000);
  try{result=work.kind==='control'?await handleControl(work,sessions):typeof work.prompt==='string'?await handleMessage(work,sessions):{ok:false,code:'INVALID_REQUEST',sendAttempted:false};}
  catch{result={ok:false,code:'TAB_UNAVAILABLE',sendAttempted:true};}
  beating=false;
  const current=(await read()).bridge;if(!current?.enabled||current.connectionId!==b.connectionId)return;
  if(result?.ok===false)try{await chrome.storage.session.set({lastBridgeDiagnostic:safeDiagnostic(result)})}catch{}
  if(result?.ok===true&&typeof result.text==='string'){
   await post(b,'result',{id:work.id,ok:true,text:result.text});
   // Only clear the persisted pending marker after the result was accepted.
   if(result.rec){result.rec.pending=false;await setSession(work.session,result.rec)}
  }else await post(b,'result',{id:work.id,ok:false,code:/^[A-Z_]{1,60}$/.test(result?.code||'')?result.code:'UNEXPECTED_ERROR',sendAttempted:result?.sendAttempted!==false});
 }catch{/* keep pending markers on all uncertain outcomes */}
 finally{polling=false;if((await read()).bridge?.enabled)schedule()}
}
chrome.runtime.onMessage.addListener((m,sender,reply)=>{
 if(sender.id!==chrome.runtime.id)return;
 if(m?.type==='BRIDGE_ENABLE'){
  (async()=>{
   if(polling||!Number.isInteger(m.port)||m.port<1||m.port>65535||!/^[A-Za-z0-9_-]{43,128}$/.test(m.token||'')){reply({ok:false});return}
   const b={enabled:true,port:m.port,token:m.token,connectionId:crypto.randomUUID()};const hello=await post(b,'hello',{});if(hello?.service!=='kairo-chatgpt-v1'){reply({ok:false});return}
   await chrome.storage.local.setAccessLevel?.({accessLevel:'TRUSTED_CONTEXTS'});await chrome.storage.local.set({bridge:b});
   try{await chrome.storage.session.remove(['lastBridgeDiagnostic','lastInspection'])}catch{}
   await chrome.alarms.create('kairo-chatgpt-poll',{periodInMinutes:0.5});reply({ok:true});poll().catch(()=>{});
  })().catch(()=>reply({ok:false}));return true;
 }
 if(m?.type==='BRIDGE_DISABLE'){
  (async()=>{const {bridge:b}=await read();if(b){b.enabled=false;await chrome.storage.local.set({bridge:b})}clearTimeout(timer);await chrome.alarms.clear('kairo-chatgpt-poll');reply({ok:true})})().catch(()=>reply({ok:false}));return true;
 }
});
chrome.alarms.onAlarm.addListener(a=>{if(a.name==='kairo-chatgpt-poll')poll().catch(()=>{})});
chrome.runtime.onStartup.addListener(()=>poll().catch(()=>{}));
