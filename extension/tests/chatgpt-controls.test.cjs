const {test}=require('node:test'),assert=require('node:assert/strict'),esbuild=require('esbuild');
let chromium;try{chromium=require('playwright-core').chromium}catch{}const executablePath=process.env.CHROME_PATH;
test('ChatGPT controls follow the connection state and send the intended host messages',{skip:!chromium||!executablePath},async t=>{
 const browser=await chromium.launch({headless:true,executablePath});t.after(()=>browser.close());const page=await browser.newPage();
 await page.setContent('<div id="chatgptControls" hidden><button id="chatgptStatusBtn" hidden>ChatGPT ok</button><button id="chatgptProfileBtn">Chrome profile</button><button id="chatgptConnectBtn">Connect</button><button id="chatgptFreshBtn" hidden>Start fresh</button><button id="chatgptStopBtn" hidden>Stop</button></div><div id="modelOptions"></div><button id="buildMode"></button><button id="planMode"></button><button id="teachMode"></button><div id="modelDropdown"></div><button id="modelButton"></button><div id="moreMenu"></div><div id="currentModel"></div>');
 await page.evaluate(()=>{window.sent=[];window.acquireVsCodeApi=()=>({postMessage:m=>window.sent.push(m),getState:()=>null,setState:()=>{}})});
 const code=esbuild.buildSync({stdin:{contents:'import {initToolbar,renderModel,renderChatgptState} from "./src/webview/views/toolbar";window.testToolbar={initToolbar,renderModel,renderChatgptState}',resolveDir:process.cwd(),loader:'ts'},bundle:true,write:false,platform:'browser',format:'iife'}).outputFiles[0].text;
 await page.addScriptTag({content:code});await page.evaluate(()=>{window.testToolbar.initToolbar();window.testToolbar.renderModel('CHATGPT')});
 // Not configured: the one-time profile setup and Connect show; the rest stay hidden.
 assert.equal(await page.locator('#chatgptControls').isVisible(),true);
 assert.equal(await page.locator('#chatgptProfileBtn').isVisible(),true);
 assert.equal(await page.locator('#chatgptConnectBtn').isVisible(),true);
 assert.equal(await page.locator('#chatgptFreshBtn').isVisible(),false);
 assert.equal(await page.locator('#chatgptStopBtn').isVisible(),false);
 assert.equal(await page.locator('#chatgptStatusBtn').isVisible(),false);
 await page.locator('#chatgptProfileBtn').click();await page.locator('#chatgptConnectBtn').click();
 assert.deepEqual(await page.evaluate(()=>window.sent.map(m=>m.type)),['chatgptProfile','chatgptConnect']);
 // Configured but not connected: the profile button goes away.
 await page.evaluate(()=>window.testToolbar.renderChatgptState({profileConfigured:true,connected:false,connecting:false}));
 assert.equal(await page.locator('#chatgptProfileBtn').isVisible(),false);
 assert.equal(await page.locator('#chatgptConnectBtn').isVisible(),true);
 // While connecting only Stop shows, and it sends the stop message.
 await page.evaluate(()=>window.testToolbar.renderChatgptState({profileConfigured:true,connected:false,connecting:true}));
 assert.equal(await page.locator('#chatgptStopBtn').isVisible(),true);
 assert.equal(await page.locator('#chatgptConnectBtn').isVisible(),false);
 assert.equal(await page.locator('#chatgptFreshBtn').isVisible(),false);
 assert.equal(await page.locator('#chatgptStatusBtn').isVisible(),false);
 await page.locator('#chatgptStopBtn').click();
 assert.deepEqual(await page.evaluate(()=>window.sent.map(m=>m.type)),['chatgptProfile','chatgptConnect','chatgptStop']);
 // Connected: everything collapses to one status button; clicking reveals the actions.
 await page.evaluate(()=>window.testToolbar.renderChatgptState({profileConfigured:true,connected:true,connecting:false}));
 assert.equal(await page.locator('#chatgptStatusBtn').isVisible(),true);
 assert.equal(await page.locator('#chatgptConnectBtn').isVisible(),false);
 assert.equal(await page.locator('#chatgptFreshBtn').isVisible(),false);
 assert.equal(await page.locator('#chatgptProfileBtn').isVisible(),false);
 await page.locator('#chatgptStatusBtn').click();
 assert.equal(await page.locator('#chatgptConnectBtn').isVisible(),true);
 assert.equal(await page.locator('#chatgptFreshBtn').isVisible(),true);
 assert.equal(await page.locator('#chatgptProfileBtn').isVisible(),false);
 await page.locator('#chatgptFreshBtn').click();
 await page.locator('#chatgptStatusBtn').click();
 assert.equal(await page.locator('#chatgptFreshBtn').isVisible(),false);
 assert.deepEqual(await page.evaluate(()=>window.sent.map(m=>m.type)),['chatgptProfile','chatgptConnect','chatgptStop','chatgptFresh']);
 // The whole row follows the model picker.
 await page.evaluate(()=>window.testToolbar.renderModel('META'));assert.equal(await page.locator('#chatgptControls').isVisible(),false);
});
