'use strict';
(()=>{
if(globalThis.__kairoBridgeDriverLoaded)return;globalThis.__kairoBridgeDriverLoaded=true;

/* Preliminary browser-page adapter. No network, storage, credentials, retries, or
 * privileged tool execution. Callers must bind requests to a user-selected tab. */
const INPUT='[contenteditable="true"][role="textbox"][data-composer-markdown]';
const RESPONSE='[data-dil-response][data-dil-message-id]';
const STOP='button[aria-label="Stop generating" i],button[aria-label="Stop" i],button[data-testid="stop-button"]';
const SEND='button[type="submit"][aria-label="Send"]';
// Only strip a single trailing slash on a one-segment conversation route.
function normalizePath(path){return typeof path==='string'&&/^\/c\/[^/]+\/$/.test(path)?path.slice(0,-1):path;}
class PageError extends Error {
  constructor(code, message, sendAttempted=false){ super(message); this.name='PageError'; this.code=code; this.sendAttempted=sendAttempted; }
}
function createPageDriver({document,location,getComputedStyle,delay=ms=>new Promise(r=>setTimeout(r,ms)),now=()=>Date.now(),timeoutMs=60000,pollMs=600,stableMs=1500,readyMs=30000,maxWaitMs=540000}) {
  let running=false, poisoned=false;
  const fail=(code,msg,attempted=false)=>{throw new PageError(code,msg,attempted)};
  const visible=e=>!!e&&e.getClientRects().length>0&&getComputedStyle(e).visibility!=='hidden';
  const matches=(root,sel)=>[...root.querySelectorAll(sel)].filter(visible);
  // ProseMirror paragraphs represent newline-delimited plain text. innerText
  // inserts extra layout newlines between <p> elements and is not a reliable
  // comparison. Only recognize a small, explicit subset; unknown markup fails closed.
  function composerText(editor){
    const kids=editor.childNodes;
    if(!kids)return {text:editor.innerText||'',method:'rendered'}; // test doubles
    const inline=(node,onlyChild=false)=>{
      if(node.nodeType===3)return node.nodeValue||'';
      if(node.nodeType!==1)return null;
      const tag=node.tagName.toLowerCase();
      // ChatGPT can transform a pasted URL into this generated rich-link span.
      // Do not fetch or log the URL; only reconstruct it when the attribute,
      // visible label and DOM text all match literally. The complete draft is
      // compared against the original prompt before any Send click.
      if(tag==='span'&&node.hasAttribute('data-rich-text-generated-autolink')){
        const href=node.getAttribute('text-link-href');
        const style=getComputedStyle(node);
        if(!href||!/^https?:\/\//i.test(href)||node.getAttribute('data-appearance')!=='inline-mention'||style.display==='none'||style.visibility==='hidden'||node.innerText!==href||node.textContent!==href||node.querySelector('img,video,audio,input,textarea,button,[data-attachment-id],[data-file-id]'))return null;
        return href;
      }
      if(node.getAttribute('contenteditable')==='false'){
        // Some editors wrap plain text in a locked span. Accept only a simple,
        // visible span with no metadata or embedded controls; the complete
        // reconstructed draft must still exactly match the original prompt.
        if(tag!=='span'||!node.getAttributeNames||node.getAttributeNames().some(a=>!['contenteditable','class','spellcheck'].includes(a.toLowerCase())))return null;
        const classes=node.getAttribute('class')||'';
        if(/mention|attachment|upload|image|token|file|reference|citation|chip/i.test(classes))return null;
        const style=getComputedStyle(node);if(style.display==='none'||style.visibility==='hidden')return null;
      }
      if(tag==='br')return (onlyChild||node.classList.contains('ProseMirror-trailingBreak'))?'':'\n';
      if(tag!=='span')return null;
      let value='';for(const child of node.childNodes){const part=inline(child,node.childNodes.length===1);if(part===null)return null;value+=part}return value;
    };
    const items=[...kids];
    if(items.every(n=>n.nodeType===1&&n.tagName.toLowerCase()==='p')){
      const lines=[];for(const p of items){if(p.getAttribute('contenteditable')==='false')return {text:null,method:'unsupported'};let value='';for(const n of p.childNodes){const part=inline(n,p.childNodes.length===1);if(part===null)return {text:null,method:'unsupported'};value+=part}lines.push(value)}
      return {text:lines.join('\n'),method:'paragraphs'};
    }
    let value='';for(const n of items){const part=inline(n,items.length===1);if(part===null)return {text:null,method:'unsupported'};value+=part}
    return {text:value,method:'inline'};
  }
  function comparisonDetail(prompt, observed, accepted){
    const expected=prompt.replace(/\r\n/g,'\n');const actual=observed.text?.replace(/\r\n/g,'\n');
    let index=0;if(actual!==undefined&&actual!==null)while(index<expected.length&&index<actual.length&&expected[index]===actual[index])index++;
    const type=c=>c===undefined?'end':c==='\n'?'newline':c==='\r'?'carriage_return':c===' '?'space':c==='\u00a0'?'nbsp':c==='\t'?'tab':/[A-Za-z]/.test(c)?'letter':/[0-9]/.test(c)?'digit':'other';
    return {method:observed.method,accepted:!!accepted,expectedLength:expected.length,actualLength:actual==null?null:actual.length,firstMismatch:actual==null?null:index,expectedClass:actual==null?null:type(expected[index]),actualClass:actual==null?null:type(actual[index])};
  }
  const responseIds=()=>[...document.querySelectorAll(RESPONSE)].map(n=>n.getAttribute('data-dil-message-id')).filter(Boolean);
  async function send(prompt, opts={}) {
    if(running)fail('BUSY','A request is already running; nothing was sent.');
    if(poisoned)fail('UNCERTAIN_PREVIOUS_SEND','The previous send is uncertain. Reconnect only after checking the chat; no message was sent.');
    if(typeof prompt!=='string'||!prompt.trim()||prompt.length>60000)fail('INVALID_PROMPT','The message is empty or too long; nothing was sent.');
    running=true; let attempted=false,clickReturned=false,stopSeen=false,baseline=new Set();
    // Local-only aliases preserve route equality, not actual conversation IDs.
    const routeLabels=new Map(),routes=[],startedAt=now();let chats=0,others=0,lastRoutePath=null;
    function trackRoute(phase){
      let alias;
      if(location.origin!=='https://chatgpt.com')alias='offsite';
      else {
        const p=location.pathname;
        if(!routeLabels.has(p))routeLabels.set(p,p==='/'?'home':p.startsWith('/c/')?`chat-${++chats}`:`other-${++others}`);
        alias=routeLabels.get(p);
      }
      if(routes.length<12&&(!routes.length||routes[routes.length-1].route!==alias)){
        const current=location.origin==='https://chatgpt.com'?location.pathname:null;
        const id=p=>typeof p==='string'?/^\/c\/([^/]+)\/?$/.exec(p)?.[1]:undefined;
        const oldId=id(lastRoutePath),newId=id(current);
        routes.push({route:alias,phase,elapsedMs:Math.max(0,Math.min(120000,now()-startedAt)),sameConversation:oldId&&newId?oldId===newId:null});
        lastRoutePath=current;
      }
    }
    // ChatGPT mounts the composer asynchronously: the tab can report its
    // load as complete while the app is still rendering the message box, and
    // a mount in progress can briefly expose zero or several editors. Wait
    // for exactly one visible composer before checking it. Nothing is typed
    // while waiting; several editors fail only after staying ambiguous
    // briefly, and a missing composer waits out the ready window first.
    async function acquireComposer(){
      let editors=[],ambiguousSince=null;
      const readyDeadline=now()+readyMs;
      for(;;){
        if(opts.signal?.aborted)fail('CANCELLED','Cancelled before send.');
        editors=matches(document,INPUT);
        if(editors.length===1)break;
        if(editors.length>1){
          if(ambiguousSince===null)ambiguousSince=now();
          else if(now()-ambiguousSince>=2000)fail('INPUT_NOT_UNIQUE','Expected one composer; nothing was sent.');
        } else ambiguousSince=null;
        if(now()>=readyDeadline)fail('INPUT_NOT_UNIQUE','Expected one composer; nothing was sent.');
        await delay(125);
      }
      const editor=editors[0],form=editor.closest('form');
      if(!form)fail('FORM_NOT_FOUND','The composer form was not found; nothing was sent.');
      const attachments=form.querySelector('[data-composer-attachments]');
      if(!attachments)fail('ATTACHMENTS_STATE_UNKNOWN','The attachment area was not recognized; nothing was sent.');
      return {editor,form,attachments};
    }
    // The only recognized "full" state: a status notice with this exact heading
    // and exactly one usable "New chat" button inside it. Anything else is not
    // treated as a context-full state and never triggers an automatic move.
    function contextFullNotice(){
      for(const aside of matches(document,'aside[role="status"]')){
        const heading=aside.querySelector('h3');
        if(!heading||!/^\s*context window full\s*$/i.test(heading.innerText||''))continue;
        const buttons=[...aside.querySelectorAll('button')].filter(b=>/^\s*new chat\s*$/i.test((b.innerText||'').trim()));
        if(buttons.length!==1)return {aside,button:null};
        const button=buttons[0];
        if(!visible(button)||button.disabled||button.getAttribute('aria-disabled')==='true')return {aside,button:null};
        return {aside,button};
      }
      return null;
    }
    // After the New chat click: wait for the summary conversation to open and
    // settle so the response baseline below only tracks the coming reply.
    async function settleOnSummaryChat(oldPath){
      const movedBy=now()+45000;
      for(;;){
        if(now()>=movedBy)return false;
        const p=location.origin==='https://chatgpt.com'?normalizePath(location.pathname):null;
        if(p&&p!==oldPath&&/^\/c\/[A-Za-z0-9._~:%-]{1,256}$/.test(p))break;
        await delay(250);
      }
      const settleBy=now()+45000;let quiet=null;
      while(now()<settleBy){
        if(matches(document,STOP).length||matches(document,INPUT).length!==1)quiet=null;
        else if(quiet===null)quiet=now();
        if(quiet!==null&&now()-quiet>=stableMs)return true;
        await delay(250);
      }
      return false;
    }

    try {
      if(opts.signal?.aborted)fail('CANCELLED','Cancelled before send.');
      if(location.origin!=='https://chatgpt.com')fail('WRONG_SITE','The selected tab is not ChatGPT.');
      const pageText=((document.title||'')+' '+(document.body?.innerText||'').slice(0,10000)).toLowerCase();
      if(/just a moment|verify you are human|checking your browser|enable javascript and cookies/.test(pageText))fail('VERIFICATION_REQUIRED','Complete verification normally; nothing was sent.');
      if(matches(document,'a,button').some(e=>/^(log in|sign in)$/i.test((e.innerText||'').trim())))fail('LOGIN_REQUIRED','Sign in normally in the chosen profile; nothing was sent.');
      if(matches(document,STOP).length)fail('GENERATION_IN_PROGRESS','Another response may be generating; nothing was sent.');
      const first=await acquireComposer();
      let editor=first.editor,form=first.form,attachments=first.attachments;
      const hasAttachment=()=>!!(attachments.innerText||'').trim()||!!attachments.querySelector('img,video,audio,[data-attachment-id],[data-file-id]');
      if((editor.innerText||'').trim()||hasAttachment())fail('EXISTING_DRAFT','A draft or attachment exists; nothing was overwritten or sent.');
      baseline=new Set(responseIds());let path=normalizePath(location.pathname),contextMoved=false;
      editor.focus(); const accepted=document.execCommand('insertText',false,prompt);
      await delay(300);
      if(opts.signal?.aborted)fail('CANCELLED','Cancelled before send; inserted text may remain as a draft.');
      if(location.origin!=='https://chatgpt.com'||normalizePath(location.pathname)!==path||!editor.isConnected)fail('CHAT_CHANGED_BEFORE_SEND','Chat changed; nothing was sent.');
      const observed=composerText(editor), normalized=prompt.replace(/\r\n/g,'\n');
      if(!accepted||observed.text===null||observed.text.replace(/\r\n/g,'\n')!==normalized){
        const error=new PageError('INPUT_NOT_ACCEPTED','Text was not inserted exactly; nothing was sent. Check the draft.');
        error.diagnostic=comparisonDetail(prompt,observed,accepted);throw error;
      }
      let sends=[];
      for(let i=0;i<16;i++) { sends=matches(form,SEND); if(sends.length===1&&!sends[0].disabled&&sends[0].getAttribute('aria-disabled')!=='true')break; await delay(125); }
      if(sends.length!==1||sends[0].disabled||sends[0].getAttribute('aria-disabled')==='true'){
        // ChatGPT refuses new messages when the conversation's context is full:
        // Send stays disabled and a notice offers "New chat" with an automatic
        // summary. Nothing was sent, so move this pending prompt to that new
        // conversation and send it there; the saved link then follows it.
        const notice=contextFullNotice();
        if(!notice?.button)fail(notice?'CONTEXT_FULL':'SEND_UNAVAILABLE',notice?'ChatGPT reports the conversation context is full and the automatic summary chat could not be started. Nothing was sent.':'One enabled Send button was not found; nothing was sent.');
        trackRoute('expected');notice.button.click();
        if(!await settleOnSummaryChat(path))fail('CONTEXT_FULL','ChatGPT reports the conversation context is full and the summary chat could not be confirmed. Nothing was sent.');
        contextMoved=true;
        path=normalizePath(location.pathname);
        baseline=new Set(responseIds());
        const next=await acquireComposer();editor=next.editor;form=next.form;attachments=next.attachments;
        // The summary chat may show a fresh empty composer or carry the prompt
        // already typed before the move. Only foreign drafts block here.
        const carried=composerText(editor);
        const carriedNorm=carried.text===null?null:carried.text.replace(/\r\n/g,'\n');
        if(hasAttachment()||(carriedNorm!==null&&carriedNorm!==''&&carriedNorm!==normalized))
          fail('EXISTING_DRAFT','A draft or attachment exists; nothing was overwritten or sent.');
        if(carriedNorm!==normalized){
          editor.focus(); const acceptedMove=document.execCommand('insertText',false,prompt);
          await delay(300);
          if(opts.signal?.aborted)fail('CANCELLED','Cancelled before send; inserted text may remain as a draft.');
          if(location.origin!=='https://chatgpt.com'||normalizePath(location.pathname)!==path||!editor.isConnected)fail('CHAT_CHANGED_BEFORE_SEND','Chat changed; nothing was sent.');
          const observedMove=composerText(editor);
          if(!acceptedMove||observedMove.text===null||observedMove.text.replace(/\r\n/g,'\n')!==normalized){
            const error=new PageError('INPUT_NOT_ACCEPTED','Text was not inserted exactly; nothing was sent. Check the draft.');
            error.diagnostic=comparisonDetail(prompt,observedMove,acceptedMove);throw error;
          }
        }
        sends=[];
        for(let i=0;i<16;i++) { sends=matches(form,SEND); if(sends.length===1&&!sends[0].disabled&&sends[0].getAttribute('aria-disabled')!=='true')break; await delay(125); }
        if(sends.length!==1||sends[0].disabled||sends[0].getAttribute('aria-disabled')==='true')fail('SEND_UNAVAILABLE','One enabled Send button was not found; nothing was sent.');
      }
      if(opts.signal?.aborted)fail('CANCELLED','Cancelled before send; inserted text may remain as a draft.');
      if(location.origin!=='https://chatgpt.com'||normalizePath(location.pathname)!==path||!editor.isConnected)fail('CHAT_CHANGED_BEFORE_SEND','Chat changed; nothing was sent.');
      const recheck=composerText(editor);
      if(recheck.text===null||recheck.text.replace(/\r\n/g,'\n')!==normalized||hasAttachment())fail('COMPOSER_CHANGED','Draft or attachments changed before Send; nothing was sent.');
      if(matches(document,STOP).length)fail('GENERATION_IN_PROGRESS','Another response may be generating; nothing was sent.');
      // Once click is attempted, never retry automatically, including on exceptions.
      trackRoute('before_click');attempted=true; sends[0].click();clickReturned=true; await delay(150);trackRoute('after_click');
      stopSeen=matches(document,STOP).length>0;let stopGoneSince=null,responseId=null,previous='',lastChange=now();
      // Long replies stream for minutes. timeoutMs is an inactivity budget: any
      // visible Stop button or changing text resets it. maxWaitMs is the
      // absolute cap so a frozen tab can never hang the request forever.
      let deadline=now()+timeoutMs;const hardDeadline=now()+maxWaitMs;
      while(now()<deadline&&now()<hardDeadline) {
        trackRoute('waiting');
        if(opts.signal?.aborted)fail('CANCELLED_AFTER_SEND','Cancelled after Send was attempted; check ChatGPT before retrying.',true);
        if(location.origin!=='https://chatgpt.com')fail('TAB_CHANGED','Tab left ChatGPT after Send; check the chat before retrying.',true);
        // The selected tab can change ChatGPT conversation URLs during a send.
        // Follow it instead of rejecting a response solely because the path changed.
        const ids=[...new Set(responseIds().filter(id=>!baseline.has(id)))];
        if(ids.length>1)fail('AMBIGUOUS_RESPONSES','Multiple new replies appeared; no reply selected.',true);
        const stops=matches(document,STOP);
        if(stops.length){stopSeen=true;stopGoneSince=null;deadline=now()+timeoutMs;}
        else if(stopSeen&&stopGoneSince===null)stopGoneSince=now();
        if(ids.length===1){
          if(responseId&&responseId!==ids[0]){previous='';lastChange=now();stopGoneSince=stops.length?null:now();}
          responseId=ids[0];const nodes=[...document.querySelectorAll(RESPONSE)].filter(n=>n.getAttribute('data-dil-message-id')===responseId);
          if(nodes.length!==1)fail('AMBIGUOUS_RESPONSE_NODE','Reply was missing or duplicated.',true);
          const text=nodes[0].innerText||'';if(text!==previous){previous=text;lastChange=now();deadline=now()+timeoutMs;}
          if(stopSeen&&!stops.length&&stopGoneSince!==null&&text.trim()&&now()-lastChange>=stableMs&&now()-stopGoneSince>=stableMs)return {text,completion:'heuristic_stop_disappeared',...(contextMoved?{refreshed:true}:{})};
        }
        await delay(pollMs);
      }
      const unfinished=new PageError(responseId?'COMPLETION_UNCONFIRMED':'RESPONSE_TIMEOUT','Reply or completion could not be confirmed; check the chat before retrying.',true);
      unfinished.diagnostic={kind:'completion',stopObserved:stopSeen,replyChars:previous.length};
      throw unfinished;
    } catch(e) {
      if(attempted)poisoned=true;
      if(e instanceof PageError){
        if(attempted)e.sendAttempted=true;
        if(attempted&&['CHAT_CHANGED','TAB_CHANGED'].includes(e.code)){
          trackRoute('error');let count=null;try{if(location.origin==='https://chatgpt.com')count=Math.min(99,new Set(responseIds().filter(id=>!baseline.has(id))).size)}catch{}
          e.diagnostic={kind:'route_trace',where:'page',routes,clickReturned,newResponses:count,stopObserved:stopSeen};
        }
        throw e;
      }
      throw new PageError('UNEXPECTED_ERROR','Unexpected page error; check the chat before retrying.',attempted);
    }
    finally { running=false; }
  }
  function acknowledge(){if(running)return false;poisoned=false;return true;}
  return {send,acknowledge};
}


let driver;
// A provisional ChatGPT link (before the first send promotes the conversation
// to its final URL) must keep matching the promoted /c/ page of that chat.
const sameChat=(expected,actual)=>expected===actual||(typeof expected==='string'&&/^\/c\/local-chatgpt(%3A|:)/i.test(expected)&&typeof actual==='string'&&/^\/c\/[A-Za-z0-9._~:%-]{1,256}$/.test(actual));
chrome.runtime.onMessage.addListener((message,sender,respond)=>{
 if(sender.id!==chrome.runtime.id)return;
 if(message?.type==='KAIRO_BRIDGE_PREPARE'){
  const expected=typeof message.expectedPath==='string'?normalizePath(message.expectedPath):'/';
  const hasReplies=document.querySelector('[data-dil-response][data-dil-message-id]');
  if(location.origin!=='https://chatgpt.com'||!sameChat(expected,normalizePath(location.pathname))||!(expected==='/'||/^\/c\/[A-Za-z0-9._~:%-]+$/.test(expected))||(expected==='/'&&hasReplies)){respond({ready:false,message:'The selected ChatGPT tab does not match the saved conversation.'});return}
  // Clear leftover drafts typed earlier: a connect must start from a clean
  // composer so a stale message is never sent and never blocks the next send.
  for(const editor of document.querySelectorAll('[contenteditable="true"][role="textbox"][data-composer-markdown]')){
   if(!(editor.innerText||'').trim())continue;
   editor.focus();
   try{
    const sel=getSelection();const range=document.createRange();range.selectNodeContents(editor);
    if(sel){sel.removeAllRanges();sel.addRange(range)}
    document.execCommand('delete');
   }catch{}
   if((editor.innerText||'').trim())editor.innerText='';
  }
  if(!driver)driver=createPageDriver({document,location,getComputedStyle});respond({ready:true});return;
 }
 if(message?.type==='KAIRO_BRIDGE_ACK'){respond({ok:!!driver?.acknowledge()});return;}
 if(message?.type==='KAIRO_BRIDGE_RUN'){
  if(!driver){respond({ok:false,code:'NOT_PREPARED',sendAttempted:false});return;}
  if(location.origin!=='https://chatgpt.com'||!sameChat(normalizePath(message.expectedPath),normalizePath(location.pathname))){respond({ok:false,code:'CHAT_CHANGED_BEFORE_SEND',sendAttempted:false});return;}
  driver.send(message.prompt).then(result=>respond({ok:true,text:result.text,path:location.pathname,...(result.refreshed===true?{refreshed:true}:{})})).catch(e=>respond({ok:false,code:/^[A-Z_]{1,60}$/.test(e.code||'')?e.code:'UNEXPECTED_ERROR',sendAttempted:!!e.sendAttempted,...(['INPUT_NOT_ACCEPTED','CHAT_CHANGED','TAB_CHANGED','COMPLETION_UNCONFIRMED','RESPONSE_TIMEOUT'].includes(e.code)&&e.diagnostic?{diagnostic:e.diagnostic}:{})}));
  return true;
 }
});
})();
