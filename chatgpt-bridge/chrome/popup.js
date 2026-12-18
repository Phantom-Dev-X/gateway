'use strict';
const status=document.getElementById('status');document.getElementById('extid').textContent=chrome.runtime.id;
async function display(){const {bridge}=await chrome.storage.session.get('bridge');status.textContent=bridge?.enabled?'Paired with the local bridge. Keep this ChatGPT tab open.':'Disconnected.'}
document.getElementById('connect').onclick=async()=>{
 const port=Number(document.getElementById('port').value),token=document.getElementById('token').value.trim();
 if(!Number.isInteger(port)||port<1||port>65535||!/^[A-Za-z0-9_-]{43,128}$/.test(token)){status.textContent='Enter the port and pairing token shown by Kairo.';return}
 const [tab]=await chrome.tabs.query({active:true,currentWindow:true});let u;try{u=new URL(tab.url)}catch{}
 if(!tab?.id||u?.origin!=='https://chatgpt.com'||u.pathname!=='/'){status.textContent='Open a new empty ChatGPT chat first; nothing was sent.';return}
 try{
  await chrome.scripting.executeScript({target:{tabId:tab.id},files:['content.js']});
  const ready=await chrome.tabs.sendMessage(tab.id,{type:'KAIRO_BRIDGE_PREPARE'});
  if(!ready?.ready){status.textContent=ready?.message||'Could not prepare this tab.';return}
  const reply=await chrome.runtime.sendMessage({type:'BRIDGE_ENABLE',port,token,tabId:tab.id});
  document.getElementById('token').value='';status.textContent=reply?.ok?'Paired. Keep Chrome and this ChatGPT tab open.':'Pairing failed. Check that Kairo is running and the port, token, and extension ID match.';
 }catch{status.textContent='Could not connect this tab. No message was sent.'}
};
document.getElementById('disconnect').onclick=async()=>{await chrome.runtime.sendMessage({type:'BRIDGE_DISABLE'});status.textContent='Disconnected. Check ChatGPT before retrying if a message was in progress.'};
display().catch(()=>{status.textContent='Cannot read bridge state.'});
