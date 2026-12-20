'use strict';
// Experimental: session-scoped pairing only. No cookie/profile access or prompt logs.
let polling=false, timer;
const BAD_PATH='CHAT_CHANGED_BEFORE_SEND';
const normalizePath=p=>typeof p==='string'&&/^\/c\/[^/]+\/$/.test(p)?p.slice(0,-1):p;
async function read(){return (await chrome.storage.session.get('bridge')).bridge}
async function save(b){await chrome.storage.session.set({bridge:b})}
function schedule(){clearTimeout(timer);timer=setTimeout(()=>poll().catch(()=>{}),2000)}
async function post(b,endpoint,data){
 const response=await fetch(`http://127.0.0.1:${b.port}/${endpoint}`,{method:'POST',headers:{'Content-Type':'application/json','Authorization':`Bearer ${b.token}`},body:JSON.stringify(data),signal:AbortSignal.timeout(10000),cache:'no-store'});
 if(!response.ok)throw Error('bridge unavailable');return response.json();
}
async function poll(){
 if(polling)return;polling=true;
 try{
  let b=await read();if(!b?.enabled)return;
  const {work}=await post(b,'claim',{});if(!work)return;
  if(!work.id||typeof work.prompt!=='string'||typeof work.session!=='string')return;
  const current=await read();if(!current?.enabled||current.connectionId!==b.connectionId)return;
  // Do not show the previous request's error as the outcome of this request.
  try{await chrome.storage.session.remove(['lastBridgeDiagnostic','lastInspection'])}catch{/* diagnostic cleanup must never alter sends */}
  let result;
  try{
   if(b.session&&b.session!==work.session)result={ok:false,code:'SESSION_MISMATCH',sendAttempted:false};
   else {
    const tab=await chrome.tabs.get(b.tabId);const url=new URL(tab.url);
    if(url.origin!=='https://chatgpt.com'||normalizePath(url.pathname)!==normalizePath(b.path))result={ok:false,code:BAD_PATH,sendAttempted:false};
    else {
     const live=await read();
     if(!live?.enabled||live.connectionId!==b.connectionId)return;
     if(!b.session){b.session=work.session;await save(b)}
     result=await chrome.tabs.sendMessage(b.tabId,{type:'KAIRO_BRIDGE_RUN',prompt:work.prompt,expectedPath:b.path});
     if(result?.ok===true&&typeof result.text==='string'&&typeof result.path==='string'){
      const newPath=result.path;
      // Accept the path reported by the selected ChatGPT tab after a successful
      // reply. URL changes after Send are not an error; never send a second time.
      b.path=newPath;const state=await read();if(state?.connectionId===b.connectionId&&state.enabled)await save(b);
     }
    }
   }
  }catch{result={ok:false,code:'TAB_UNAVAILABLE',sendAttempted:true}}
  const state=await read();if(!state?.enabled||state.connectionId!==b.connectionId)return;
  if(result?.ok===false){
   const safe={code:/^[A-Z_]{1,60}$/.test(result.code||'')?result.code:'UNEXPECTED_ERROR',sendAttempted:result.sendAttempted!==false,recordedAt:new Date().toISOString()};
   const d=result.diagnostic,methods=['paragraphs','inline','unsupported','rendered'],classes=['end','newline','carriage_return','space','nbsp','tab','letter','digit','other'];
   if(safe.code==='INPUT_NOT_ACCEPTED'&&d&&methods.includes(d.method)&&typeof d.accepted==='boolean'){
    const num=n=>Number.isInteger(n)&&n>=0&&n<=300000?n:null;
    safe.detail={method:d.method,accepted:d.accepted,expectedLength:num(d.expectedLength),actualLength:num(d.actualLength),firstMismatch:num(d.firstMismatch),expectedClass:classes.includes(d.expectedClass)?d.expectedClass:null,actualClass:classes.includes(d.actualClass)?d.actualClass:null};
   }
   if(['CHAT_CHANGED','TAB_CHANGED'].includes(safe.code)&&d?.kind==='route_trace'&&['page','worker'].includes(d.where)&&Array.isArray(d.routes)){
    const validRoute=r=>r==='home'||r==='offsite'||/^(chat|other)-(?:[1-9]|1[0-2])$/.test(r);
    const phases=['before_click','after_click','waiting','error','expected','received'];
    safe.detail={kind:'route_trace',where:d.where,routes:d.routes.slice(0,12).filter(x=>x&&validRoute(x.route)&&phases.includes(x.phase)&&Number.isInteger(x.elapsedMs)&&x.elapsedMs>=0&&x.elapsedMs<=120000).map(x=>({route:x.route,phase:x.phase,elapsedMs:x.elapsedMs,sameConversation:typeof x.sameConversation==='boolean'?x.sameConversation:null})),clickReturned:d.clickReturned===true,newResponses:Number.isInteger(d.newResponses)&&d.newResponses>=0&&d.newResponses<=99?d.newResponses:null,stopObserved:d.stopObserved===true,continuityFailure:['ineligible_route','extra_transition','no_prior_response','node_disconnected','response_not_unique','node_changed'].includes(d.continuityFailure)?d.continuityFailure:null};
   }
   try{await chrome.storage.session.set({lastBridgeDiagnostic:safe})}catch{/* never block a result on diagnostics */}
  }
  if(result?.ok===true&&typeof result.text==='string')await post(b,'result',{id:work.id,ok:true,text:result.text});
  else await post(b,'result',{id:work.id,ok:false,code:/^[A-Z_]{1,60}$/.test(result?.code||'')?result.code:'UNEXPECTED_ERROR',sendAttempted:result?.sendAttempted!==false});
 }catch{/* no prompt/token details in logs; server reports timeout/uncertainty */}
 finally{polling=false;if((await read())?.enabled)schedule()}
}
chrome.runtime.onMessage.addListener((m,sender,reply)=>{
 if(sender.id!==chrome.runtime.id)return;
 if(m?.type==='BRIDGE_ENABLE'){
  (async()=>{
   const old=await read();
   if(old?.enabled||polling||!Number.isInteger(m.port)||m.port<1||m.port>65535||!/^[A-Za-z0-9_-]{43,128}$/.test(m.token||'')||!Number.isInteger(m.tabId)){reply({ok:false});return}
   const tab=await chrome.tabs.get(m.tabId);const url=new URL(tab.url);
   if(url.origin!=='https://chatgpt.com'||url.pathname!=='/'){reply({ok:false});return}
   const b={enabled:true,port:m.port,token:m.token,tabId:m.tabId,path:'/',session:null,connectionId:crypto.randomUUID()};
   const hello=await post(b,'hello',{});if(hello?.service!=='kairo-chatgpt-v1'){reply({ok:false});return}
   await save(b);
   try{await chrome.storage.session.remove(['lastBridgeDiagnostic','lastInspection'])}catch{}
   await chrome.alarms.create('kairo-chatgpt-poll',{periodInMinutes:0.5});reply({ok:true});poll().catch(()=>{});
  })().catch(()=>reply({ok:false}));return true;
 }
 if(m?.type==='BRIDGE_DISABLE'){
  (async()=>{const b=await read();if(b){b.enabled=false;await save(b)}clearTimeout(timer);await chrome.alarms.clear('kairo-chatgpt-poll');reply({ok:true})})().catch(()=>reply({ok:false}));return true;
 }
});
chrome.alarms.onAlarm.addListener(a=>{if(a.name==='kairo-chatgpt-poll')poll().catch(()=>{})});
