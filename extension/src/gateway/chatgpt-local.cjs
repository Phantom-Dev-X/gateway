'use strict';
/* Experimental local transport: the host owns the request API; a paired Chrome
 * extension can claim each request ONCE and return a correlated result. No
 * HTTP endpoint can enqueue work. Never log bodies, tokens, URLs or replies. */
const http=require('node:http');const crypto=require('node:crypto');
const MAX_REQUEST=160_000, MAX_REPLY=500_000;
class BridgeError extends Error {constructor(code,message,uncertain=false){super(message);this.name='BridgeError';this.code=code;this.uncertain=uncertain;}}
function createLocalTransport({extensionId,token=crypto.randomBytes(32).toString('base64url'),timeoutMs=600000,probeMs=60000}={}) {
 if(!/^[a-p]{32}$/.test(extensionId||''))throw new Error('A specific Chrome extension ID is required.');
 if(!/^[A-Za-z0-9_-]{43,128}$/.test(token))throw new Error('A strong pairing token is required.');
 let pending,closed=false,lastSeen=0;const tainted=new Set();const expectedOrigin='chrome-extension://'+extensionId;
 function equalToken(s){const a=Buffer.from(String(s||'')),b=Buffer.from(token);return a.length===b.length&&crypto.timingSafeEqual(a,b)}
 function json(res,status,body){res.writeHead(status,{'Content-Type':'application/json','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'});res.end(JSON.stringify(body));}
 function finish(error,result){if(!pending)return;const p=pending;if(error?.uncertain)tainted.add(p.session);else if(!error&&['ack','fresh'].includes(p.action))tainted.delete(p.session);pending=undefined;clearTimeout(p.timer);clearTimeout(p.probe);p.signal?.removeEventListener('abort',p.abort);if(error)p.reject(error);else p.resolve(result);}
 const server=http.createServer((req,res)=>{
  if(req.method!=='POST'||!['/hello','/claim','/result'].includes(req.url)||req.headers.origin!==expectedOrigin||!/^Bearer /.test(req.headers.authorization||'')||!equalToken((req.headers.authorization||'').slice(7))||req.headers['content-type']!=='application/json')return json(res,403,{error:'forbidden'});
  let chunks=[],bytes=0,failed=false;
  req.on('data',chunk=>{bytes+=chunk.length;if(bytes>MAX_REPLY){failed=true;req.destroy();return}chunks.push(chunk)});
  req.on('end',()=>{
   if(failed)return;let data;try{data=JSON.parse(Buffer.concat(chunks).toString('utf8'))}catch{return json(res,400,{error:'bad_request'})}
   if(!data||typeof data!=='object'||Array.isArray(data))return json(res,400,{error:'bad_request'});
   if(req.url==='/hello'){lastSeen=Date.now();if(Object.keys(data).length!==0)return json(res,400,{error:'bad_request'});return json(res,200,{service:'kairo-chatgpt-v1'});}
   if(req.url==='/claim'){
    lastSeen=Date.now();if(Object.keys(data).length!==0)return json(res,400,{error:'bad_request'});
    if(!pending||pending.claimed)return json(res,200,{work:null});
    pending.claimed=true;return json(res,200,{work:pending.action?{id:pending.id,session:pending.session,kind:'control',action:pending.action}:{id:pending.id,session:pending.session,prompt:pending.prompt}});
   }
   if(!pending||!pending.claimed||data.id!==pending.id)return json(res,409,{error:'unknown_request'});
   if(data.ok===true&&typeof data.text==='string'&&data.text.trim()&&data.text.length<=MAX_REPLY&&Object.keys(data).every(k=>['id','ok','text'].includes(k))){json(res,200,{accepted:true});finish(null,data.text);return;}
   if(data.ok===false&&typeof data.code==='string'&&/^[A-Z_]{1,60}$/.test(data.code)&&typeof data.sendAttempted==='boolean'&&Object.keys(data).every(k=>['id','ok','code','sendAttempted'].includes(k))){json(res,200,{accepted:true});
    const explanations={NOT_CONNECTED:'This Kairo chat is not connected. Click Connect / refresh ChatGPT.',UNCERTAIN_PREVIOUS_SEND:'A previous message may already have been sent. Open and inspect that ChatGPT chat, then confirm it in the dialog or click Connect / refresh ChatGPT.',CHAT_URL_UNCONFIRMED:'The ChatGPT conversation URL could not be confirmed.',EXISTING_DRAFT:'The selected ChatGPT chat contains a draft or attachment.',SESSION_MISMATCH:'This Chrome tab is already paired to a different Kairo chat.',CHAT_CHANGED_BEFORE_SEND:'The selected ChatGPT conversation changed.',CHAT_CHANGED:'The selected ChatGPT conversation changed after sending.',LOGIN_REQUIRED:'Choose a Chrome profile already signed into ChatGPT.',VERIFICATION_REQUIRED:'Complete the verification in Chrome yourself.',GENERATION_IN_PROGRESS:'A ChatGPT response is already generating.',TAB_UNAVAILABLE:'The paired tab was closed, reloaded, or unavailable.',COMPLETION_UNCONFIRMED:'A response was observed, but completion was not confirmed.',RESPONSE_TIMEOUT:'No complete ChatGPT response was confirmed.',INPUT_NOT_ACCEPTED:'The ChatGPT composer did not accept the message exactly.',ATTACHMENTS_STATE_UNKNOWN:'The ChatGPT attachment area could not be recognized.',CONTEXT_FULL:'ChatGPT reports the conversation context is full and the automatic summary chat could not be confirmed.',INPUT_NOT_UNIQUE:'The ChatGPT composer could not be identified uniquely.'};
    const message=(explanations[data.code]||`ChatGPT browser bridge error (${data.code}).`)+(data.sendAttempted?' A send may have occurred: check ChatGPT before retrying.':' No new send was reported.');
    finish(new BridgeError(data.code,message,data.sendAttempted));return;}
   return json(res,400,{error:'bad_request'});
  });
 });
 server.on('clientError',(_e,socket)=>socket.destroy());
 return {
  token,
  async listen(port=0){if(closed)throw Error('closed');await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(port,'127.0.0.1',()=>{server.off('error',reject);resolve()})});return server.address().port},
  isAlive(maxAge=12000){return lastSeen>0&&Date.now()-lastSeen<maxAge;},
  isClaimed(){return !!pending?.claimed;},
  isPending(){return !!pending;},
  request({session,prompt,signal,action}){
   if(closed)return Promise.reject(new BridgeError('DISCONNECTED','The local bridge is closed.'));
   if(tainted.has(session)&&!['connect','fresh','ack'].includes(action))return Promise.reject(new BridgeError('UNCERTAIN_PREVIOUS_SEND','A previous send may have reached ChatGPT. Check that chat, then confirm it in the dialog or click Connect / refresh ChatGPT.'));
   if(pending)return Promise.reject(new BridgeError('BUSY','A ChatGPT request is already in progress.'));
   if(!/^[A-Za-z0-9_-]{1,128}$/.test(session||'')||(action?!['connect','fresh','ack'].includes(action):typeof prompt!=='string'||!prompt.trim()||Buffer.byteLength(prompt)>MAX_REQUEST))return Promise.reject(new BridgeError('INVALID_REQUEST','Invalid or oversized request; nothing was sent.'));
   if(signal?.aborted)return Promise.reject(new BridgeError('CANCELLED','Cancelled before dispatch.'));
   return new Promise((resolve,reject)=>{
    const abort=()=>finish(new BridgeError('CANCELLED','Cancelled. If claimed, check the ChatGPT chat before retrying.',!!pending?.claimed));
    pending={id:crypto.randomUUID(),session,prompt,action,claimed:false,resolve,reject,signal,abort};
    pending.timer=setTimeout(()=>finish(new BridgeError('TIMEOUT','The browser did not complete the request. If it was claimed, check ChatGPT before retrying.',!!pending?.claimed)),timeoutMs);
    // A completely silent bridge (not installed, not paired, or its Extension ID
    // does not match) is detected early: fail with a clear message instead of
    // waiting out the full timeout. Nothing was claimed, so nothing was sent.
    pending.probe=setTimeout(()=>{if(pending&&!pending.claimed&&lastSeen===0)finish(new BridgeError('TIMEOUT','The Chrome bridge never answered. Open its popup in the chosen Chrome profile and check that the Extension ID, port and token match Kairo, then click Connect / refresh again. Nothing was sent.',false))},Math.min(probeMs,timeoutMs));
    signal?.addEventListener('abort',abort,{once:true});
   });
  },
  async close(){closed=true;finish(new BridgeError('DISCONNECTED','The bridge stopped; if a request was claimed, check ChatGPT before retrying.',!!pending?.claimed));server.closeAllConnections?.();if(server.listening)await new Promise(r=>server.close(r));}
 };
}
module.exports={createLocalTransport,BridgeError};
