/** Experimental ChatGPT transport. Uses explicitly selected, real Chrome profiles.
 * Pairing credentials stay in VS Code SecretStorage; profiles/cookies are never copied. */
import { randomBytes } from "crypto";
import type { Memento, SecretStorage } from "vscode";
const { createLocalTransport } = require("./chatgpt-local.cjs") as { createLocalTransport: (options: {extensionId:string;token?:string})=> {
  token:string;listen(port?:number):Promise<number>;isAlive(maxAge?:number):boolean;isClaimed():boolean;isPending():boolean;
  request(value:{session:string;prompt?:string;action?:"connect"|"fresh"|"ack";signal?:AbortSignal}):Promise<string>;close():Promise<void>;
} };
const windows = require("./chatgpt-windows.cjs") as {
  listChromeProfiles:()=>Promise<{id:string;name:string}[]>;findChrome:()=>Promise<string>;
  launchChrome:(options:{executable:string;profileId:string;url?:string|null})=>Promise<unknown>;
};
type ProfileConfig={extensionId:string;profileId:string;port:number};
type Bridge=ReturnType<typeof createLocalTransport>;
type Runtime={bridge:Bridge;port:number;launchedAt:number;wake?:Promise<void>};
const CONFIGS_KEY="kairo.chatgpt.profiles.v2",SELECTED_KEY="kairo.chatgpt.selectedProfile.v2",SESSIONS_KEY="kairo.chatgpt.sessionProfiles.v1";
const secretKey=(profileId:string)=>"kairo.chatgpt.profile.token.v2."+profileId;
export class ChatGPTConnection {
  constructor(private readonly platform:string=process.platform,private readonly chrome=windows,private readonly timing:{wakeGuardMs?:number;wakeIntervalMs?:number}={}){}
  private global?:Memento;private workspace?:Memento;private secrets?:SecretStorage;
  private runtimes=new Map<string,Runtime>();private boots=new Map<string,Promise<Runtime>>();private generation=0;
  private legacy?:Runtime;private legacyStarting=false;private bindingWrites:Promise<void>=Promise.resolve();
  initialize(global:Memento,workspace:Memento,secrets:SecretStorage){this.global=global;this.workspace=workspace;this.secrets=secrets}
  profiles(){return this.chrome.listChromeProfiles()}
  private configs():Record<string,ProfileConfig>{return this.global?.get<Record<string,ProfileConfig>>(CONFIGS_KEY,{})||{}}
  configured():ProfileConfig|undefined{const selected=this.global?.get<string>(SELECTED_KEY);return selected?this.configs()[selected]:undefined}
  profileConfigured(profileId:string){return this.configs()[profileId]}
  /** Legacy transport retained for isolated tests, not used by profile setup. */
  async start(extensionId:string,options:{token?:string;port?:number}={}):Promise<number>{
    if(this.legacy||this.legacyStarting)throw Error("ChatGPT bridge is already running or starting.");
    this.legacyStarting=true;const generation=this.generation;const bridge=createLocalTransport({extensionId,...(options.token?{token:options.token}:{})});
    try{const port=await bridge.listen(options.port);if(generation!==this.generation){await bridge.close();throw Error("Bridge start was cancelled.")}this.legacy={bridge,port,launchedAt:0};return port}finally{this.legacyStarting=false}
  }
  async setupProfile(profileId:string,extensionId:string):Promise<{port:number;token:string;reused:boolean}>{
    if(!this.global||!this.secrets)throw Error("ChatGPT profile settings are unavailable.");
    if(this.platform!=="win32")throw Error("Automatic Chrome profile launching currently supports Windows only.");
    if(!/^[a-p]{32}$/.test(extensionId))throw Error("Invalid Chrome extension ID.");
    const profiles=await this.chrome.listChromeProfiles();if(!profiles.some(p=>p.id===profileId))throw Error("The selected Chrome profile is no longer available.");
    const saved=this.configs()[profileId],savedToken=await this.secrets.get(secretKey(profileId));
    if(saved&&saved.extensionId===extensionId&&savedToken){await this.global.update(SELECTED_KEY,profileId);const runtime=await this.ensureProfile(profileId);return {port:runtime.port,token:savedToken,reused:true}}
    const executable=await this.chrome.findChrome();const old=this.runtimes.get(profileId);if(old){this.runtimes.delete(profileId);await old.bridge.close()}
    const token=randomBytes(32).toString("base64url"),bridge=createLocalTransport({extensionId,token});let port:number|undefined;
    try{
      port=await bridge.listen();await this.chrome.launchChrome({executable,profileId,url:"https://chatgpt.com/"});
      await this.secrets.store(secretKey(profileId),token);await this.global.update(CONFIGS_KEY,{...this.configs(),[profileId]:{extensionId,profileId,port}});await this.global.update(SELECTED_KEY,profileId);
      this.runtimes.set(profileId,{bridge,port,launchedAt:Date.now()});return {port,token,reused:false};
    }catch(e){await bridge.close();throw e}
  }
  pairing():{port:number;token:string}|undefined{const c=this.configured(),r=c?this.runtimes.get(c.profileId):this.legacy;return r?{port:r.port,token:r.bridge.token}:undefined}
  private async ensureProfile(profileId:string):Promise<Runtime>{
    const existing=this.runtimes.get(profileId);if(existing)return existing;const boot=this.boots.get(profileId);if(boot)return boot;
    const generation=this.generation;
    const promise=(async()=>{const c=this.configs()[profileId];if(!c||!this.secrets)throw Error("The Chrome profile linked to this Kairo chat is not configured. Nothing was sent.");
      const token=await this.secrets.get(secretKey(profileId));if(!token)throw Error("The saved ChatGPT pairing token is missing. Set up that Chrome profile again; nothing was sent.");
      const bridge=createLocalTransport({extensionId:c.extensionId,token});
      try{await bridge.listen(c.port)}catch{throw Error("The saved ChatGPT bridge port is unavailable. Close another Kairo window using it, then reconnect. Nothing was sent.")}
      if(generation!==this.generation){await bridge.close();throw Error("Bridge start was cancelled.")}
      const runtime={bridge,port:c.port,launchedAt:0};this.runtimes.set(profileId,runtime);return runtime;
    })();this.boots.set(profileId,promise);try{return await promise}finally{this.boots.delete(profileId)}
  }
  private async dispatch(profileId:string|undefined,value:{session:string;prompt?:string;action?:"connect"|"fresh"|"ack";signal?:AbortSignal}):Promise<string>{
    if(!profileId){if(!this.legacy)throw Error("ChatGPT is not connected. Set up your Chrome profile first. Nothing was sent.");return this.legacy.bridge.request(value)}
    const runtime=await this.ensureProfile(profileId);
    // A request is already in flight: it will be answered busy. Never wake
    // Chrome for it; another click must not open another window.
    if(runtime.bridge.isPending())return runtime.bridge.request(value);
    // Wake the saved Chrome profile at most twice per request and no faster
    // than once per wakeGuardMs. A bridge that never answers (wrong Extension
    // ID, not installed or not paired) is reported early by the transport
    // itself; repeated Chrome launches would only keep opening windows.
    const guardMs=this.timing.wakeGuardMs??30000;let launches=0;
    const wake=async()=>{
      if(launches>=2||runtime.bridge.isAlive()||runtime.bridge.isClaimed()||Date.now()-runtime.launchedAt<guardMs)return;
      if(runtime.wake)return runtime.wake;
      runtime.wake=(async()=>{if(this.platform!=="win32")throw Error("Automatic Chrome profile launching currently supports Windows only.");const exe=await this.chrome.findChrome();await this.chrome.launchChrome({executable:exe,profileId});launches++;runtime.launchedAt=Date.now()})();
      try{await runtime.wake}finally{runtime.wake=undefined}
    };
    await wake();
    const timer=setInterval(()=>{void wake().catch(()=>undefined)},this.timing.wakeIntervalMs??4000);
    try{return await runtime.bridge.request(value)}finally{clearInterval(timer)}
  }
  private profileFor(session:string):string|undefined{const map=this.workspace?.get<Record<string,string>>(SESSIONS_KEY,{})||{};return Object.prototype.hasOwnProperty.call(map,session)?map[session]:undefined}
  /** Whether this Kairo chat is linked to a Chrome profile and ChatGPT conversation. */
  isBound(session:string):boolean{return !!this.profileFor(session)}
  private async bind(session:string,profileId:string){
    if(!this.workspace)return;const workspace=this.workspace;
    const next=this.bindingWrites.catch(()=>undefined).then(async()=>{const map=workspace.get<Record<string,string>>(SESSIONS_KEY,{})||{};await workspace.update(SESSIONS_KEY,{...map,[session]:profileId})});
    this.bindingWrites=next;await next;
  }
  async control(session:string,action:"connect"|"fresh"|"ack",signal?:AbortSignal):Promise<{status:string;pathKnown?:boolean}>{
    const linked=this.profileFor(session),profileId=linked||this.configured()?.profileId;
    if(!profileId&&!this.legacy)throw Error("ChatGPT is not connected. Set up your Chrome profile first. Nothing was sent.");
    // Bind before enqueueing: after a crash, a possible send is recovered in the same profile.
    if(profileId&&!linked)await this.bind(session,profileId);
    const text=await this.dispatch(profileId,{session,action,signal});let result:any;try{result=JSON.parse(text)}catch{throw Error("ChatGPT bridge returned an invalid connection result. Check the ChatGPT tab before trying again.")}
    if(!result||!['ready','uncertain'].includes(result.status))throw Error("ChatGPT bridge returned an invalid connection result. Check ChatGPT before trying again.");return result;
  }
  async request(session:string,prompt:string,signal?:AbortSignal):Promise<string>{
    const profileId=this.profileFor(session);if(!profileId&&!this.legacy)throw Error("This Kairo chat is not connected. Click Connect / refresh ChatGPT first. Nothing was sent.");
    try{return await this.dispatch(profileId,{session,prompt,signal})}
    catch(e){await this.offerUncertainCheck(session,e);throw e}
  }
  /** After an uncertain send (or a blocked retry), ask the user to check the chat and confirm. */
  private async offerUncertainCheck(session:string,e:unknown):Promise<void>{
    const err=e as {code?:string;uncertain?:boolean};
    if(err?.code!=="UNCERTAIN_PREVIOUS_SEND"&&!err?.uncertain)return;
    let vscode:any;try{vscode=require("vscode")}catch{/* offline tests have no vscode module */}
    if(typeof vscode?.window?.showWarningMessage!=="function")return;
    const response=await vscode.window.showWarningMessage("A previous ChatGPT send may have occurred.",{modal:true,detail:"Inspect the ChatGPT chat: if you see your message and its reply (or no message at all), confirm and Kairo continues here. Nothing is resent automatically."},"I checked the chat");
    if(response==="I checked the chat")await this.control(session,"ack").catch(()=>undefined);
  }
  async stop(){this.generation++;const all=[...this.runtimes.values(),...(this.legacy?[this.legacy]:[])];this.runtimes.clear();this.legacy=undefined;await Promise.all(all.map(r=>r.bridge.close()))}
}
export const chatGPTConnection=new ChatGPTConnection();
