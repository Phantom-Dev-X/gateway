'use strict';
const status=document.getElementById('status');document.getElementById('extid').textContent=chrome.runtime.id;
let lastDiagnostic;
async function display(){const {bridge}=await chrome.storage.local.get('bridge');const {lastBridgeDiagnostic,lastInspection}=await chrome.storage.session.get(['lastBridgeDiagnostic','lastInspection']);status.textContent=bridge?.enabled?'Paired with the local bridge. Kairo opens each saved chat when needed.':'Disconnected.';lastDiagnostic=lastBridgeDiagnostic||lastInspection?{...(lastBridgeDiagnostic?{lastError:lastBridgeDiagnostic}:{}),...(lastInspection?{currentTab:lastInspection}:{})}:null;document.getElementById('diagnostic').textContent=lastDiagnostic?JSON.stringify(lastDiagnostic,null,2):'No diagnostic yet.';document.getElementById('copyDiag').disabled=!lastDiagnostic;document.getElementById('clearDiag').disabled=!lastDiagnostic}
document.getElementById('copyDiag').onclick=async()=>{if(!lastDiagnostic)return;try{await navigator.clipboard.writeText(JSON.stringify(lastDiagnostic,null,2));status.textContent='Redacted diagnostic copied. Review before sharing.'}catch{status.textContent='Select and copy the diagnostic text below.'}};
document.getElementById('clearDiag').onclick=async()=>{try{await chrome.storage.session.remove(['lastBridgeDiagnostic','lastInspection']);await display();status.textContent='Diagnostic cleared. No messages or chats were deleted.'}catch{status.textContent='Could not clear diagnostic.'}};
// An explicit inspection reads counts only. It never types, clicks Send or reads text into the report.
document.getElementById('inspect').onclick=async()=>{
 try{
  const [tab]=await chrome.tabs.query({active:true,currentWindow:true});let u;try{u=new URL(tab?.url||'')}catch{}
  if(!tab?.id||u?.origin!=='https://chatgpt.com'){status.textContent='Open the ChatGPT tab you want to inspect first.';return}
  const result=await chrome.scripting.executeScript({target:{tabId:tab.id},func:()=>{
   if(location.origin!=='https://chatgpt.com')return null;
   const visible=e=>!!e&&e.getClientRects().length>0&&getComputedStyle(e).visibility!=='hidden';
   const editors=[...document.querySelectorAll('[contenteditable="true"][role="textbox"][data-composer-markdown]')].filter(visible);
   // Report only fixed tag names, counts and error categories. No text, HTML,
   // attributes, URLs, IDs or class values leave the selected tab.
   function structure(editor){
    const tags=new Set(['p','span','br','div','a','strong','em','code','pre','ul','ol','li','blockquote','hr','img','button']);
    const label=n=>n.nodeType===3?'text':n.nodeType===1?(tags.has(n.tagName.toLowerCase())?n.tagName.toLowerCase():'other'):'other_node';
    const auto=[...editor.querySelectorAll('span[data-rich-text-generated-autolink]')];
    const first=auto[0],href=first?.getAttribute('text-link-href');
    const firstAutolink=first?{hrefPresent:!!href,protocol:href&&/^https:\/\//i.test(href)?'https':href&&/^http:\/\//i.test(href)?'http':'other',appearanceIsInlineMention:first.getAttribute('data-appearance')==='inline-mention',visibleLabelMatches:!!href&&first.innerText===href,domTextMatches:!!href&&first.textContent===href,hidden:getComputedStyle(first).display==='none'||getComputedStyle(first).visibility==='hidden',hasEmbeddedControl:!!first.querySelector('img,video,audio,input,textarea,button,[data-attachment-id],[data-file-id]')}:null;
    const roots=[...editor.childNodes],rootCounts={};
    for(const node of roots.slice(0,10000)){const k=label(node);rootCounts[k]=(rootCounts[k]||0)+1}
    const paragraphs=roots.every(n=>n.nodeType===1&&n.tagName.toLowerCase()==='p');
    const stack=[];if(paragraphs){for(let i=roots.length-1;i>=0;i--){const p=roots[i];stack.push({n:p,depth:0,paragraph:true})}}else{for(let i=roots.length-1;i>=0;i--)stack.push({n:roots[i],depth:0,paragraph:false})}
    let visited=0,firstUnsupported=null,firstNonEditable=null,capped=false;
    while(stack.length){
     if(++visited>20000){capped=true;break}
     const {n,depth,paragraph}=stack.pop();const tag=label(n);
     let reason=null;
     if(n.nodeType===3)continue;
     if(n.nodeType!==1)reason='unexpected_node';
     else if(tag==='span'&&n.hasAttribute('data-rich-text-generated-autolink')){
      const target=n.getAttribute('text-link-href'),cs=getComputedStyle(n);
      if(target&&/^https?:\/\//i.test(target)&&n.getAttribute('data-appearance')==='inline-mention'&&cs.display!=='none'&&cs.visibility!=='hidden'&&n.innerText===target&&n.textContent===target&&!n.querySelector('img,video,audio,input,textarea,button,[data-attachment-id],[data-file-id]'))continue;
      reason='autolink_mismatch';
     }
     else if(n.getAttribute('contenteditable')==='false'){
      const names=n.getAttributeNames();const extras=names.filter(a=>!['contenteditable','class','spellcheck'].includes(a.toLowerCase()));
      const categories=[...new Set(extras.map(a=>a.startsWith('data-')?'data':a.startsWith('aria-')?'aria':a==='style'?'style':'other'))].sort();
      const cls=n.getAttribute('class')||'';const widget=/mention|attachment|upload|image|token|file|reference|citation|chip/i.test(cls);
      const cs=getComputedStyle(n),hidden=cs.display==='none'||cs.visibility==='hidden';
      const plainCandidate=tag==='span'&&!extras.length&&!widget&&!hidden;
      if(!firstNonEditable)firstNonEditable={tag,attributeKinds:categories,widgetClass:widget,hidden,hasText:!!(n.textContent||'').length,childElementCount:Math.min(99,n.children.length),plainCandidate};
      if(!plainCandidate)reason='noneditable';
     }
     else if(!paragraph&&tag!=='br'&&tag!=='span')reason='unsupported_tag';
     if(reason){firstUnsupported={reason,tag,depth:Math.min(depth,99)};break}
     if(tag==='br')continue;
     if(depth>=40){capped=true;break}
     for(let i=n.childNodes.length-1;i>=0;i--)stack.push({n:n.childNodes[i],depth:depth+1,paragraph:false});
    }
    return {rootMode:paragraphs?'paragraphs':'inline_or_mixed',rootCounts,firstUnsupported,firstNonEditable,autolinkCount:Math.min(999,auto.length),firstAutolink,visited:Math.min(visited,20000),capped:!!capped||roots.length>10000};
   }
   return {route:location.pathname==='/'?'home':location.pathname.startsWith('/c/')?'conversation':'other',assistantNodes:Math.min(99,document.querySelectorAll('[data-dil-response][data-dil-message-id]').length),stopVisible:[...document.querySelectorAll('button[aria-label="Stop generating" i],button[aria-label="Stop" i],button[data-testid="stop-button"]')].some(visible),visibleEditors:Math.min(99,editors.length),draftPresent:editors.length===1?!!(editors[0].innerText||'').trim():null,composerStructure:editors.length===1?structure(editors[0]):null};
  }});
  const data=result?.[0]?.result;if(!data){status.textContent='Could not inspect that tab. Nothing was sent.';return}
  await chrome.storage.session.set({lastInspection:{...data,capturedAt:new Date().toISOString()}});await display();status.textContent='Inspection captured; no message was typed or sent. Copy the diagnostic below.';
 }catch{status.textContent='Could not inspect that tab. Nothing was sent.'}
};
document.getElementById('connect').onclick=async()=>{
 const port=Number(document.getElementById('port').value),token=document.getElementById('token').value.trim();
 if(!Number.isInteger(port)||port<1||port>65535||!/^[A-Za-z0-9_-]{43,128}$/.test(token)){status.textContent='Enter the port and pairing token shown by Kairo.';return}
 try{
  const reply=await chrome.runtime.sendMessage({type:'BRIDGE_ENABLE',port,token});
  document.getElementById('token').value='';status.textContent=reply?.ok?'Paired. Return to Kairo and connect the chat you want to use.':'Pairing failed. Check that Kairo is running and the port, token, and extension ID match.';
 }catch{status.textContent='Could not connect this tab. No message was sent.'}
};
document.getElementById('disconnect').onclick=async()=>{await chrome.runtime.sendMessage({type:'BRIDGE_DISABLE'});status.textContent='Disconnected. Check ChatGPT before retrying if a message was in progress.'};
display().catch(()=>{status.textContent='Cannot read bridge state.'});
