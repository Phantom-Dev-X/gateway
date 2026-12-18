'use strict';
// Experimental: session-scoped pairing only. No cookie/profile access or prompt logs.
let polling=false, timer;
const BAD_PATH='CHAT_CHANGED_BEFORE_SEND';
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
  let result;
  try{
   if(b.session&&b.session!==work.session)result={ok:false,code:'SESSION_MISMATCH',sendAttempted:false};
   else {
    const tab=await chrome.tabs.get(b.tabId);const url=new URL(tab.url);
    if(url.origin!=='https://chatgpt.com'||url.pathname!==b.path)result={ok:false,code:BAD_PATH,sendAttempted:false};
    else {
     const live=await read();
     if(!live?.enabled||live.connectionId!==b.connectionId)return;
     if(!b.session){b.session=work.session;await save(b)}
     result=await chrome.tabs.sendMessage(b.tabId,{type:'KAIRO_BRIDGE_RUN',prompt:work.prompt,expectedPath:b.path});
     if(result?.ok===true&&typeof result.text==='string'&&typeof result.path==='string'){
      const newPath=result.path;
      if(newPath!==b.path&&!(b.path==='/'&&newPath.startsWith('/c/')))result={ok:false,code:'CHAT_CHANGED',sendAttempted:true};
      else {b.path=newPath;const state=await read();if(state?.connectionId===b.connectionId&&state.enabled)await save(b);}
     }
    }
   }
  }catch{result={ok:false,code:'TAB_UNAVAILABLE',sendAttempted:true}}
  const state=await read();if(!state?.enabled||state.connectionId!==b.connectionId)return;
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
   await chrome.alarms.create('kairo-chatgpt-poll',{periodInMinutes:0.5});reply({ok:true});poll().catch(()=>{});
  })().catch(()=>reply({ok:false}));return true;
 }
 if(m?.type==='BRIDGE_DISABLE'){
  (async()=>{const b=await read();if(b){b.enabled=false;await save(b)}clearTimeout(timer);await chrome.alarms.clear('kairo-chatgpt-poll');reply({ok:true})})().catch(()=>reply({ok:false}));return true;
 }
});
chrome.alarms.onAlarm.addListener(a=>{if(a.name==='kairo-chatgpt-poll')poll().catch(()=>{})});
