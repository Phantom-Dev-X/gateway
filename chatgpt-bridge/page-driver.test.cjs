'use strict';
const {test}=require('node:test');const assert=require('node:assert/strict');
const {createPageDriver}=require('./page-driver.cjs');
function harness(options={}){
 let t=0,sends=0,started=0,moved=false,chatSeq=0;const location={origin:'https://chatgpt.com',pathname:'/'};
 const elem=(more={})=>({getClientRects:()=>[{}],getAttribute:()=>null,...more});
 const attach={innerText:options.attachment?'file':'',querySelector:()=>null};
 const editor=elem({innerText:options.draft||'',isConnected:true,focus(){},closest:()=>form});
 const stop=elem();
 const newChat=elem({innerText:'New chat',click(){if(options.brokenMove)return;moved=true;location.pathname=options.movePath||'/c/local-chatgpt%3Asummary-'+(++chatSeq);editor.innerText=''}});
 const upgrade=elem({innerText:'Upgrade to Plus',click(){}});
 const aside=elem({querySelector:s=>s==='h3'?{innerText:options.contextHeading||'Context window full'}:null,querySelectorAll:s=>s.startsWith('button')?[newChat,upgrade]:[]});
 const send=elem({click(){sends++;started=t;if(options.navigate)location.pathname='/c/opaque-id';if(options.throwClick)throw Error('click error')}});
 Object.defineProperty(send,'disabled',{get:()=>(options.contextFull&&!moved)||!!options.disabledSend});
 send.getAttribute=n=>n==='aria-disabled'&&((options.contextFull&&!moved)||!!options.disabledSend)?'true':null;
 const form={querySelector:s=>s==='[data-composer-attachments]'?attach:null,querySelectorAll:s=>s.startsWith('button[type=')?[send]:[]};
 const response=id=>elem({isConnected:true,innerText:options.responseText?options.responseText(t-started):'model response',getAttribute:n=>n==='data-dil-message-id'?id:null});
 const stableResponse=elem({isConnected:true,innerText:'model response',getAttribute:n=>n==='data-dil-message-id'?'a':null});
 const document={title:'ChatGPT',body:{innerText:''},execCommand(_a,_b,p){editor.innerText=p;return options.accept!==false},querySelectorAll(s){
  if(s.startsWith('[contenteditable=')){
   if(options.editorsAt)return options.editorsAt({t,editor});
   if(options.noComposer||(options.composerAt!=null&&t<options.composerAt))return [];
   return options.twoEditors?[editor,editor]:[editor];
  }
  if(s.startsWith('button[aria-label='))return sends&&(options.stopVisible?options.stopVisible(t-started):t-started<800&&!options.noStop)?[stop]:[];
  if(s.startsWith('[data-dil-response]'))return sends&&t-started>=400&&!options.noReply?(options.twoReplies?[response('a'),response('b')]:options.stableResponse?[stableResponse]:[response(options.responseId?options.responseId(t-started):'a')]):[];
  if(s.startsWith('aside['))return options.contextFull?[aside]:[];
  return [];
 }};
 const delay=async ms=>{t+=ms;if(options.delay)options.delay({t,location,editor});};
 const driver=createPageDriver({document,location,getComputedStyle:()=>({visibility:'visible'}),delay,now:()=>t,timeoutMs:options.timeout||5000,pollMs:100,stableMs:options.stableMs||300,maxWaitMs:options.maxWait||50000});
 return {driver,editor,location,get sends(){return sends},get elapsedSinceSend(){return t-started}};
}
test('one new response and observed stop completion',async()=>{const h=harness({navigate:true});assert.deepEqual(await h.driver.send('a test'),{text:'model response',completion:'heuristic_stop_disappeared'});assert.equal(h.sends,1)});
test('draft is preserved and never sent',async()=>{const h=harness({draft:'mine'});await assert.rejects(h.driver.send('test'),e=>e.code==='EXISTING_DRAFT'&&!e.sendAttempted);assert.equal(h.editor.innerText,'mine');assert.equal(h.sends,0)});
test('unknown or ambiguous composer does not send',async()=>{const h=harness({twoEditors:true});await assert.rejects(h.driver.send('test'),e=>e.code==='INPUT_NOT_UNIQUE');assert.equal(h.sends,0)});
test('does not send an unaccepted edit',async()=>{const h=harness({accept:false});await assert.rejects(h.driver.send('test'),e=>e.code==='INPUT_NOT_ACCEPTED');assert.equal(h.sends,0)});
test('no stop observed means unconfirmed, and uncertain send is not repeated',async()=>{const h=harness({noStop:true,timeout:1200});await assert.rejects(h.driver.send('test'),e=>e.code==='COMPLETION_UNCONFIRMED'&&e.sendAttempted);await assert.rejects(h.driver.send('again'),e=>e.code==='UNCERTAIN_PREVIOUS_SEND');assert.equal(h.sends,1)});
test('ambiguous response errors without accepting either',async()=>{const h=harness({twoReplies:true});await assert.rejects(h.driver.send('test'),e=>e.code==='AMBIGUOUS_RESPONSES'&&e.sendAttempted);assert.equal(h.sends,1)});
test('click error does not retry',async()=>{const h=harness({throwClick:true});await assert.rejects(h.driver.send('test'),e=>e.code==='UNEXPECTED_ERROR'&&e.sendAttempted);await assert.rejects(h.driver.send('again'),e=>e.code==='UNCERTAIN_PREVIOUS_SEND');assert.equal(h.sends,1)});
test('route change before send stops safely',async()=>{const h=harness({delay:({t,location})=>{if(t===300)location.pathname='/c/other'}});await assert.rejects(h.driver.send('test'),e=>e.code==='CHAT_CHANGED_BEFORE_SEND');assert.equal(h.sends,0)});
test('cancel before send stops without changing draft',async()=>{const h=harness();const c=new AbortController();c.abort();await assert.rejects(h.driver.send('test',{signal:c.signal}),e=>e.code==='CANCELLED');assert.equal(h.sends,0);assert.equal(h.editor.innerText,'')});

test('streaming response waits for the final text and continuous stop-button disappearance',async()=>{const h=harness({navigate:true,stableMs:1500,timeout:8000,responseText:elapsed=>elapsed<1200?'partial response':'final response',stopVisible:elapsed=>elapsed<400||(elapsed>=900&&elapsed<1600)});const r=await h.driver.send('one');assert.equal(r.text,'final response');assert.ok(h.elapsedSinceSend>=3100,`finished too early at ${h.elapsedSinceSend}ms`);assert.equal(h.sends,1)});

test('same conversation ID with trailing slash does not cause a false chat change',async()=>{const h=harness({navigate:true,delay:({t,location})=>{if(t>700)location.pathname='/c/opaque-id/'}});const result=await h.driver.send('one');assert.equal(result.text,'model response');assert.equal(h.sends,1)});

test('first new chat may transition once while same uniquely observed response node remains connected',async()=>{const h=harness({navigate:true,stableResponse:true,delay:({t,location})=>{if(t>1000)location.pathname='/c/final-id'}});const r=await h.driver.send('one');assert.equal(r.text,'model response');assert.equal(h.sends,1);assert.equal(h.location.pathname,'/c/final-id')});


test('follows multiple post-send chat URL changes and gets one completed reply',async()=>{const h=harness({navigate:true,delay:({t,location})=>{if(t>600)location.pathname='/c/second';if(t>1100)location.pathname='/c/third'}});const r=await h.driver.send('test');assert.equal(r.text,'model response');assert.equal(h.location.pathname,'/c/third');assert.equal(h.sends,1)});
test('replacement response ID while streaming is accepted and stability is reset',async()=>{const h=harness({navigate:true,stableMs:300,responseId:elapsed=>elapsed<900?'temporary':'final',responseText:elapsed=>elapsed<900?'partial':'finished',stopVisible:elapsed=>elapsed<1000,delay:({t,location})=>{if(t>1150)location.pathname='/c/final'}});const r=await h.driver.send('test');assert.equal(r.text,'finished');assert.ok(h.elapsedSinceSend>=1300);assert.equal(h.sends,1)});
test('offsite navigation after Send stops and does not resend',async()=>{const h=harness({navigate:true,delay:({t,location})=>{if(t>800)location.origin='https://example.com'}});await assert.rejects(h.driver.send('test'),e=>e.code==='TAB_CHANGED'&&e.sendAttempted);await assert.rejects(h.driver.send('again'),e=>e.code==='UNCERTAIN_PREVIOUS_SEND');assert.equal(h.sends,1)});
test('an existing chat path change after Send is accepted',async()=>{const h=harness({delay:({t,location})=>{if(t>1000)location.pathname='/c/other'}});h.location.pathname='/c/original';const r=await h.driver.send('one');assert.equal(r.text,'model response');assert.equal(h.sends,1)});

test('a composer that appears after load completion is waited for before sending',async()=>{const h=harness({composerAt:2500,navigate:true});assert.deepEqual(await h.driver.send('a test'),{text:'model response',completion:'heuristic_stop_disappeared'});assert.equal(h.sends,1)});
test('a missing composer is waited out and fails without typing',async()=>{const h=harness({noComposer:true});await assert.rejects(h.driver.send('test'),e=>e.code==='INPUT_NOT_UNIQUE'&&!e.sendAttempted);assert.ok(h.elapsedSinceSend>=30000&&h.elapsedSinceSend<31000,`waited ${h.elapsedSinceSend}ms`);assert.equal(h.editor.innerText,'');assert.equal(h.sends,0)});
test('a persistently duplicated composer fails fast without sending',async()=>{const h=harness({twoEditors:true});await assert.rejects(h.driver.send('test'),e=>e.code==='INPUT_NOT_UNIQUE'&&!e.sendAttempted);assert.ok(h.elapsedSinceSend>=2000&&h.elapsedSinceSend<3000,`waited ${h.elapsedSinceSend}ms`);assert.equal(h.sends,0)});
test('a transient second composer is tolerated once one remains',async()=>{const h=harness({navigate:true,editorsAt:({t,editor})=>t<1000?[editor,editor]:[editor]});assert.deepEqual(await h.driver.send('a test'),{text:'model response',completion:'heuristic_stop_disappeared'});assert.equal(h.sends,1)});
test('cancel while waiting for the composer stops without typing',async()=>{const c=new AbortController();const h=harness({noComposer:true,delay:({t})=>{if(t>=500)c.abort()}});await assert.rejects(h.driver.send('test',{signal:c.signal}),e=>e.code==='CANCELLED'&&!e.sendAttempted);assert.equal(h.editor.innerText,'');assert.equal(h.sends,0)});

test('a long streaming reply keeps waiting past the inactivity budget until it finishes',async()=>{const h=harness({navigate:true,timeout:500,stableMs:100,responseText:elapsed=>elapsed<3800?'writing '+Math.floor(elapsed/200):'the final reply',stopVisible:elapsed=>elapsed<4000});const r=await h.driver.send('one');assert.equal(r.text,'the final reply');assert.ok(h.elapsedSinceSend>=4000,`finished too early at ${h.elapsedSinceSend}ms`);assert.equal(h.sends,1)});
test('a reply that never finishes is cut at the absolute cap with a redacted completion hint',async()=>{const h=harness({navigate:true,timeout:500,stableMs:100,maxWait:2500,responseText:elapsed=>'still going '+elapsed,stopVisible:()=>true});await assert.rejects(h.driver.send('one'),e=>e.code==='COMPLETION_UNCONFIRMED'&&e.sendAttempted&&e.diagnostic?.kind==='completion'&&e.diagnostic.stopObserved===true&&e.diagnostic.replyChars>0);assert.ok(h.elapsedSinceSend>=2500&&h.elapsedSinceSend<3000,`ended at ${h.elapsedSinceSend}ms`)});

test('a context-full conversation moves to the summary chat and the prompt is sent there',async()=>{const h=harness({contextFull:true});const r=await h.driver.send('a test');assert.equal(r.text,'model response');assert.equal(r.refreshed,true);assert.equal(h.location.pathname,'/c/local-chatgpt%3Asummary-1');assert.equal(h.sends,1);assert.equal(h.editor.innerText,'a test')});
test('a context-full move to the promoted /c/ link also resends',async()=>{const h=harness({contextFull:true,movePath:'/c/6b2653ae-f138-83ea-b8ab-c8735daece65'});const r=await h.driver.send('a test');assert.equal(r.text,'model response');assert.equal(r.refreshed,true);assert.equal(h.location.pathname,'/c/6b2653ae-f138-83ea-b8ab-c8735daece65');assert.equal(h.sends,1)});
test('a URL promotion after the moved send does not break the reply wait',async()=>{const h=harness({contextFull:true,navigate:true});const r=await h.driver.send('a test');assert.equal(r.text,'model response');assert.equal(r.refreshed,true);assert.equal(h.location.pathname,'/c/opaque-id');assert.equal(h.sends,1)});
test('a context-full notice without a usable New chat button never sends',async()=>{const h=harness({contextFull:true,brokenMove:true});await assert.rejects(h.driver.send('a test'),e=>e.code==='CONTEXT_FULL'&&!e.sendAttempted);assert.equal(h.sends,0);assert.equal(h.editor.innerText,'a test')});
test('a disabled send without the known context-full notice stops with no send',async()=>{const h=harness({disabledSend:true});await assert.rejects(h.driver.send('a test'),e=>e.code==='SEND_UNAVAILABLE'&&!e.sendAttempted);assert.equal(h.sends,0)});
test('a different notice heading is never treated as context-full',async()=>{const h=harness({contextFull:true,contextHeading:'Something else'});await assert.rejects(h.driver.send('a test'),e=>e.code==='SEND_UNAVAILABLE'&&!e.sendAttempted);assert.equal(h.sends,0)});
