const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const path = require('node:path');
const esbuild = require('esbuild');
function load(entry) {
  const code=esbuild.buildSync({entryPoints:[path.resolve(entry)],bundle:true,write:false,platform:'node',format:'cjs',external:['vscode']}).outputFiles[0].text;
  const m=new Module(path.resolve('tests/history-bundle.cjs'),module); m.filename=path.resolve('tests/history-bundle.cjs'); m.paths=module.paths; m._compile(code,m.filename); return m.exports;
}
const { ChatStore }=load('src/host/chatStore.ts');
function memory() { const data={}; return { data, get: (k,f) => data[k] ?? f, update: async(k,v)=> { data[k]=JSON.parse(JSON.stringify(v)); } }; }
test('conversations persist and restore separately per workspace; deleting is explicit', async () => {
  const ws1=memory(), ws2=memory(), s=new ChatStore(ws1), first=s.current();
  s.setEntries(first.id,[{kind:'user',text:'First project question',attachments:[]}]);
  s.setConversation(first.id,[{role:'user',content:'First project question'},{role:'assistant',content:'First response'}],[]);
  await s.save();
  const second=s.create();
  s.setEntries(second.id,[{kind:'user',text:'Second task',attachments:[]}]);
  s.setConversation(second.id,[{role:'user',content:'Second task'}],[]);
  await s.save();
  assert.equal(s.list().length,2);
  const reopened=new ChatStore(ws1); assert.equal(reopened.current().id,second.id);
  assert.equal(reopened.select(first.id).messages[1].content,'First response');
  assert.equal(new ChatStore(ws2).list().length,0);
  assert.equal(reopened.delete(second.id),true); assert.equal(reopened.list().length,1);
});
test('serialized saves keep the latest selected chat even with delayed writes', async () => {
  const m=memory(), s=new ChatStore(m), first=s.current();
  s.setEntries(first.id,[{kind:'user',text:'One',attachments:[]}]);
  const a=s.save(); const second=s.create(); s.setEntries(second.id,[{kind:'user',text:'Two',attachments:[]}]); const b=s.save();
  await Promise.all([a,b]); assert.equal(new ChatStore(m).current().id,second.id);
});
test('an otherwise empty ChatGPT-linked chat is listed, retained and restored separately',async()=>{
 const ws=memory(),store=new ChatStore(ws),first=store.current();first.chatgptLinked=true;await store.save();
 assert.equal(store.list().length,1);const second=store.create();assert.notEqual(first.id,second.id);second.chatgptLinked=true;await store.save();
 const restored=new ChatStore(ws);assert.equal(restored.list().length,2);assert.ok(restored.select(first.id));assert.ok(restored.select(second.id));
});
