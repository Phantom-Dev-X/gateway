'use strict';
(()=>{
if(globalThis.__kairoBridgeDriverLoaded)return;globalThis.__kairoBridgeDriverLoaded=true;

/* Preliminary browser-page adapter. No network, storage, credentials, retries, or
 * privileged tool execution. Callers must bind requests to a user-selected tab. */
const INPUT='[contenteditable="true"][role="textbox"][data-composer-markdown]';
const RESPONSE='[data-dil-response][data-dil-message-id]';
const STOP='button[aria-label="Stop generating" i],button[aria-label="Stop" i],button[data-testid="stop-button"]';
const SEND='button[type="submit"][aria-label="Send"]';
class PageError extends Error {
  constructor(code, message, sendAttempted=false){ super(message); this.name='PageError'; this.code=code; this.sendAttempted=sendAttempted; }
}
function createPageDriver({document,location,getComputedStyle,delay=ms=>new Promise(r=>setTimeout(r,ms)),now=()=>Date.now(),timeoutMs=60000,pollMs=600,stableMs=1500}) {
  let running=false, poisoned=false;
  const fail=(code,msg,attempted=false)=>{throw new PageError(code,msg,attempted)};
  const visible=e=>!!e&&e.getClientRects().length>0&&getComputedStyle(e).visibility!=='hidden';
  const matches=(root,sel)=>[...root.querySelectorAll(sel)].filter(visible);
  const responseIds=()=>[...document.querySelectorAll(RESPONSE)].map(n=>n.getAttribute('data-dil-message-id')).filter(Boolean);
  async function send(prompt, opts={}) {
    if(running)fail('BUSY','A request is already running; nothing was sent.');
    if(poisoned)fail('UNCERTAIN_PREVIOUS_SEND','The previous send is uncertain. Reconnect only after checking the chat; no message was sent.');
    if(typeof prompt!=='string'||!prompt.trim()||prompt.length>60000)fail('INVALID_PROMPT','The message is empty or too long; nothing was sent.');
    running=true; let attempted=false;
    try {
      if(opts.signal?.aborted)fail('CANCELLED','Cancelled before send.');
      if(location.origin!=='https://chatgpt.com')fail('WRONG_SITE','The selected tab is not ChatGPT.');
      const pageText=((document.title||'')+' '+(document.body?.innerText||'').slice(0,10000)).toLowerCase();
      if(/just a moment|verify you are human|checking your browser|enable javascript and cookies/.test(pageText))fail('VERIFICATION_REQUIRED','Complete verification normally; nothing was sent.');
      if(matches(document,'a,button').some(e=>/^(log in|sign in)$/i.test((e.innerText||'').trim())))fail('LOGIN_REQUIRED','Sign in normally in the chosen profile; nothing was sent.');
      if(matches(document,STOP).length)fail('GENERATION_IN_PROGRESS','Another response may be generating; nothing was sent.');
      const editors=matches(document,INPUT);
      if(editors.length!==1)fail('INPUT_NOT_UNIQUE','Expected one composer; nothing was sent.');
      const editor=editors[0],form=editor.closest('form');
      if(!form)fail('FORM_NOT_FOUND','The composer form was not found; nothing was sent.');
      const attachments=form.querySelector('[data-composer-attachments]');
      if(!attachments)fail('ATTACHMENTS_STATE_UNKNOWN','The attachment area was not recognized; nothing was sent.');
      const hasAttachment=()=>!!(attachments.innerText||'').trim()||!!attachments.querySelector('img,video,audio,[data-attachment-id],[data-file-id]');
      if((editor.innerText||'').trim()||hasAttachment())fail('EXISTING_DRAFT','A draft or attachment exists; nothing was overwritten or sent.');
      const baseline=new Set(responseIds()),path=location.pathname;
      editor.focus(); const accepted=document.execCommand('insertText',false,prompt);
      await delay(300);
      if(opts.signal?.aborted)fail('CANCELLED','Cancelled before send; inserted text may remain as a draft.');
      if(location.origin!=='https://chatgpt.com'||location.pathname!==path||!editor.isConnected)fail('CHAT_CHANGED_BEFORE_SEND','Chat changed; nothing was sent.');
      if(!accepted||(editor.innerText||'').replace(/\r\n/g,'\n')!==prompt.replace(/\r\n/g,'\n'))fail('INPUT_NOT_ACCEPTED','Text was not inserted exactly; nothing was sent. Check the draft.');
      let sends=[];
      for(let i=0;i<16;i++) { sends=matches(form,SEND); if(sends.length===1&&!sends[0].disabled&&sends[0].getAttribute('aria-disabled')!=='true')break; await delay(125); }
      if(sends.length!==1||sends[0].disabled||sends[0].getAttribute('aria-disabled')==='true')fail('SEND_UNAVAILABLE','One enabled Send button was not found; nothing was sent.');
      if(opts.signal?.aborted)fail('CANCELLED','Cancelled before send; inserted text may remain as a draft.');
      if(location.origin!=='https://chatgpt.com'||location.pathname!==path||!editor.isConnected)fail('CHAT_CHANGED_BEFORE_SEND','Chat changed; nothing was sent.');
      if((editor.innerText||'').replace(/\r\n/g,'\n')!==prompt.replace(/\r\n/g,'\n')||hasAttachment())fail('COMPOSER_CHANGED','Draft or attachments changed before Send; nothing was sent.');
      if(matches(document,STOP).length)fail('GENERATION_IN_PROGRESS','Another response may be generating; nothing was sent.');
      // Once click is attempted, never retry automatically, including on exceptions.
      attempted=true; sends[0].click(); await delay(150);
      let stopSeen=matches(document,STOP).length>0, responseId=null,previous='',lastChange=now(),newPath=null;
      const deadline=now()+timeoutMs;
      while(now()<deadline) {
        if(opts.signal?.aborted)fail('CANCELLED_AFTER_SEND','Cancelled after Send was attempted; check ChatGPT before retrying.',true);
        if(location.origin!=='https://chatgpt.com')fail('TAB_CHANGED','Tab left ChatGPT after Send; check the chat before retrying.',true);
        const current=location.pathname;
        if(current!==path){ if(!newPath&&path==='/'&&current.startsWith('/c/'))newPath=current; else if(current!==newPath)fail('CHAT_CHANGED','Chat changed after Send; reply cannot be trusted.',true); }
        else if(newPath)fail('CHAT_CHANGED','Chat changed after Send; reply cannot be trusted.',true);
        const ids=[...new Set(responseIds().filter(id=>!baseline.has(id)))];
        if(ids.length>1)fail('AMBIGUOUS_RESPONSES','Multiple new replies appeared; no reply selected.',true);
        const stops=matches(document,STOP);if(stops.length)stopSeen=true;
        if(ids.length===1){
          if(responseId&&responseId!==ids[0])fail('RESPONSE_CHANGED','Response changed; no reply selected.',true);
          responseId=ids[0];const nodes=[...document.querySelectorAll(RESPONSE)].filter(n=>n.getAttribute('data-dil-message-id')===responseId);
          if(nodes.length!==1)fail('AMBIGUOUS_RESPONSE_NODE','Reply was missing or duplicated.',true);
          const text=nodes[0].innerText||'';if(text!==previous){previous=text;lastChange=now();}
          if(stopSeen&&!stops.length&&text.trim()&&now()-lastChange>=stableMs)return {text,completion:'heuristic_stop_disappeared'};
        }
        await delay(pollMs);
      }
      fail(responseId?'COMPLETION_UNCONFIRMED':'RESPONSE_TIMEOUT','Reply or completion could not be confirmed; check the chat before retrying.',true);
    } catch(e) { if(attempted)poisoned=true; if(e instanceof PageError){if(attempted)e.sendAttempted=true;throw e;} throw new PageError('UNEXPECTED_ERROR','Unexpected page error; check the chat before retrying.',attempted); }
    finally { running=false; }
  }
  return {send};
}


let driver;
chrome.runtime.onMessage.addListener((message,sender,respond)=>{
 if(sender.id!==chrome.runtime.id)return;
 if(message?.type==='KAIRO_BRIDGE_PREPARE'){
  if(driver){respond({ready:false,message:'Tab was already prepared. Reload it and use a new empty chat before reconnecting.'});return;}
  const hasReplies=document.querySelector('[data-dil-response][data-dil-message-id]');
  if(location.origin!=='https://chatgpt.com'||location.pathname!=='/'||hasReplies){respond({ready:false,message:'Choose a new empty ChatGPT chat.'});return}
  driver=createPageDriver({document,location,getComputedStyle});respond({ready:true});return;
 }
 if(message?.type==='KAIRO_BRIDGE_RUN'){
  if(!driver){respond({ok:false,code:'NOT_PREPARED',sendAttempted:false});return;}
  if(location.origin!=='https://chatgpt.com'||location.pathname!==message.expectedPath){respond({ok:false,code:'CHAT_CHANGED_BEFORE_SEND',sendAttempted:false});return;}
  driver.send(message.prompt).then(result=>respond({ok:true,text:result.text,path:location.pathname})).catch(e=>respond({ok:false,code:/^[A-Z_]{1,60}$/.test(e.code||'')?e.code:'UNEXPECTED_ERROR',sendAttempted:!!e.sendAttempted}));
  return true;
 }
});
})();
