'use strict';
const {test}=require('node:test');const assert=require('node:assert/strict');
const {createPageDriver}=require('./page-driver.cjs');
function harness(options={}){
 let t=0,sends=0,started=0;const location={origin:'https://chatgpt.com',pathname:'/'};
 const elem=(more={})=>({getClientRects:()=>[{}],getAttribute:()=>null,...more});
 const attach={innerText:options.attachment?'file':'',querySelector:()=>null};
 const editor=elem({innerText:options.draft||'',isConnected:true,focus(){},closest:()=>form});
 const stop=elem();
 const send=elem({disabled:false,click(){sends++;started=t;if(options.navigate)location.pathname='/c/opaque-id';if(options.throwClick)throw Error('click error')}});
 const form={querySelector:s=>s==='[data-composer-attachments]'?attach:null,querySelectorAll:s=>s.startsWith('button[type=')?[send]:[]};
 const response=id=>elem({innerText:'model response',getAttribute:n=>n==='data-dil-message-id'?id:null});
 const document={title:'ChatGPT',body:{innerText:''},execCommand(_a,_b,p){editor.innerText=p;return options.accept!==false},querySelectorAll(s){
  if(s.startsWith('[contenteditable='))return options.twoEditors?[editor,editor]:[editor];
  if(s.startsWith('button[aria-label='))return sends&&t-started<800&&!options.noStop?[stop]:[];
  if(s.startsWith('[data-dil-response]'))return sends&&t-started>=400&&!options.noReply?(options.twoReplies?[response('a'),response('b')]:[response('a')]):[];
  return [];
 }};
 const delay=async ms=>{t+=ms;if(options.delay)options.delay({t,location,editor});};
 const driver=createPageDriver({document,location,getComputedStyle:()=>({visibility:'visible'}),delay,now:()=>t,timeoutMs:options.timeout||5000,pollMs:100,stableMs:300});
 return {driver,editor,location,get sends(){return sends}};
}
test('one new response and observed stop completion',async()=>{const h=harness({navigate:true});assert.deepEqual(await h.driver.send('a test'),{text:'model response',completion:'heuristic_stop_disappeared'});assert.equal(h.sends,1)});
test('draft is preserved and never sent',async()=>{const h=harness({draft:'mine'});await assert.rejects(h.driver.send('test'),e=>e.code==='EXISTING_DRAFT'&&!e.sendAttempted);assert.equal(h.editor.innerText,'mine');assert.equal(h.sends,0)});
test('unknown or ambiguous composer does not send',async()=>{const h=harness({twoEditors:true});await assert.rejects(h.driver.send('test'),e=>e.code==='INPUT_NOT_UNIQUE');assert.equal(h.sends,0)});
test('does not send an unaccepted edit',async()=>{const h=harness({accept:false});await assert.rejects(h.driver.send('test'),e=>e.code==='INPUT_NOT_ACCEPTED');assert.equal(h.sends,0)});
test('no stop observed means unconfirmed, and uncertain send is not repeated',async()=>{const h=harness({noStop:true,timeout:1200});await assert.rejects(h.driver.send('test'),e=>e.code==='COMPLETION_UNCONFIRMED'&&e.sendAttempted);await assert.rejects(h.driver.send('again'),e=>e.code==='UNCERTAIN_PREVIOUS_SEND');assert.equal(h.sends,1)});
test('ambiguous response errors without accepting either',async()=>{const h=harness({twoReplies:true});await assert.rejects(h.driver.send('test'),e=>e.code==='AMBIGUOUS_RESPONSES'&&e.sendAttempted);assert.equal(h.sends,1)});
test('click error does not retry',async()=>{const h=harness({throwClick:true});await assert.rejects(h.driver.send('test'),e=>e.code==='UNEXPECTED_ERROR'&&e.sendAttempted);await assert.rejects(h.driver.send('again'),e=>e.code==='UNCERTAIN_PREVIOUS_SEND');assert.equal(h.sends,1)});
test('route change before send stops safely',async()=>{const h=harness({delay:({t,location})=>{if(t===300)location.pathname='/c/other'}});await assert.rejects(h.driver.send('test'),e=>e.code==='CHAT_CHANGED_BEFORE_SEND');assert.equal(h.sends,0)});
test('unexpected route change after send stops with uncertain outcome',async()=>{const h=harness({navigate:true,delay:({t,location})=>{if(t>700)location.pathname='/c/another'}});await assert.rejects(h.driver.send('test'),e=>e.code==='CHAT_CHANGED'&&e.sendAttempted);assert.equal(h.sends,1)});
test('cancel before send stops without changing draft',async()=>{const h=harness();const c=new AbortController();c.abort();await assert.rejects(h.driver.send('test',{signal:c.signal}),e=>e.code==='CANCELLED');assert.equal(h.sends,0);assert.equal(h.editor.innerText,'')});
