'use strict';
// Windows-only profile discovery groundwork. Reads Chrome's profile labels from
// Local State; does not access, copy, or modify cookies, credentials, or profiles.
const fs=require('node:fs');
const path=require('node:path');
const {spawn}=require('node:child_process');
const fsapi=fs.promises;
const safeProfile=id=>typeof id==='string'&&/^(?:Default|Profile [1-9][0-9]*)$/.test(id);
function userDataPath(env=process.env){
 if(!env.LOCALAPPDATA)throw new Error('Windows LOCALAPPDATA is not available.');
 return path.win32.join(env.LOCALAPPDATA,'Google','Chrome','User Data');
}
async function listChromeProfiles({env=process.env,readFile=fsapi.readFile}={}){
 let data;
 try{data=JSON.parse(await readFile(path.win32.join(userDataPath(env),'Local State'),'utf8'))}
 catch{throw new Error('Chrome profile information could not be read. Open Chrome normally first.');}
 const cache=data?.profile?.info_cache;if(!cache||typeof cache!=='object'||Array.isArray(cache))return [];
 return Object.entries(cache).filter(([id,v])=>safeProfile(id)&&v&&typeof v==='object'&&!Array.isArray(v)).map(([id,v])=>({
  id, name:typeof v.name==='string'&&v.name.trim()?v.name.replace(/[\r\n\t]/g,' ').slice(0,100):id,
 })).sort((a,b)=>a.id==='Default'?-1:b.id==='Default'?1:a.name.localeCompare(b.name));
}
function chromeCandidates(env=process.env){return [env.PROGRAMFILES,env['PROGRAMFILES(X86)'],env.LOCALAPPDATA].filter(Boolean).map(base=>path.win32.join(base,'Google','Chrome','Application','chrome.exe'));}
async function findChrome({env=process.env,access=fsapi.access}={}){for(const candidate of chromeCandidates(env)){try{await access(candidate);return candidate}catch{}}throw new Error('Google Chrome could not be located in its standard Windows install folders.');}
async function launchChrome({executable,profileId,url='https://chatgpt.com/',spawnProcess=spawn}){
 if(typeof executable!=='string'||!path.win32.isAbsolute(executable)||!safeProfile(profileId))throw Error('Invalid Chrome executable or profile.');
 let u;if(url!==null){try{u=new URL(url)}catch{throw Error('Invalid ChatGPT address.')}
 if(u.origin!=='https://chatgpt.com'||!(u.pathname==='/'||/^\/c\/[A-Za-z0-9-]+\/?$/.test(u.pathname))||u.search||u.hash||u.username||u.password)throw Error('Only a verified ChatGPT conversation address can be opened.');}
 const args=[`--profile-directory=${profileId}`,...(u?[u.href]:['--start-minimized'])];
 const child=spawnProcess(executable,args,{detached:true,stdio:'ignore',shell:false});
 await new Promise((resolve,reject)=>{child.once('spawn',resolve);child.once('error',()=>reject(new Error('Could not start Chrome in the selected profile.')))});
 child.unref?.();return child;
}
module.exports={userDataPath,listChromeProfiles,chromeCandidates,findChrome,launchChrome};
