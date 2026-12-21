const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const esbuild = require('esbuild');
let root;
const vscode = {
  Uri: { file: fsPath => ({ fsPath }) },
  Range: class { constructor(start,end) { this.start=start; this.end=end; } },
  WorkspaceEdit: class { constructor(){ this.ops=[]; } replace(uri,range,text){ this.ops.push({type:'replace',uri,text}); } deleteFile(uri){ this.ops.push({type:'delete',uri}); } },
  workspace: {
    get workspaceFolders(){return [{uri:{fsPath:root}}]}, textDocuments:[],
    async openTextDocument(uri){
      const existing=this.textDocuments.find(d=>d.uri.fsPath===uri.fsPath); if(existing)return existing;
      let content=fs.readFileSync(uri.fsPath,'utf8');
      const doc={uri,isDirty:false,getText:()=>content,positionAt:n=>n,setText:t=>{content=t;doc.isDirty=true;},async save(){fs.writeFileSync(uri.fsPath,content);doc.isDirty=false;return true;}};
      this.textDocuments.push(doc); return doc;
    },
    async applyEdit(edit){for(const op of edit.ops){if(op.type==='delete')fs.unlinkSync(op.uri.fsPath);else (await this.openTextDocument(op.uri)).setText(op.text);}return true;}
  }
};
const old=Module._load; Module._load=function(r,p,i){return r==='vscode'?vscode:old.call(this,r,p,i)};
const code=esbuild.buildSync({entryPoints:[path.resolve('src/agent/stageCheckpoint.ts')],bundle:true,write:false,platform:'node',format:'cjs',external:['vscode']}).outputFiles[0].text;
const mod=new Module(path.resolve('tests/checkpoint-bundle.cjs'),module);mod.filename=path.resolve('tests/checkpoint-bundle.cjs');mod.paths=module.paths;mod._compile(code,mod.filename);
const {StageCheckpoint}=mod.exports;
function setup(){root=fs.mkdtempSync(path.join(os.tmpdir(),'stage-checkpoint-'));vscode.workspace.textDocuments=[];}
async function write(cp,file,value){return cp.run('write_file',JSON.stringify({path:file,content:value}),async()=>{fs.writeFileSync(path.join(root,file),value);return {ok:true,output:'wrote'}});}
test('rolls back only current stage edits and created files, leaving completed-stage files intact',async()=>{
 setup();fs.writeFileSync(path.join(root,'finished.txt'),'completed work');fs.writeFileSync(path.join(root,'a.txt'),'before');const c=new StageCheckpoint(2);
 assert.equal((await write(c,'a.txt','after')).ok,true);assert.equal((await write(c,'new.txt','new content')).ok,true);
 const result=await c.rollback();assert.equal(result.ok,true,result.message);assert.equal(fs.readFileSync(path.join(root,'a.txt'),'utf8'),'before');assert.equal(fs.existsSync(path.join(root,'new.txt')),false);assert.equal(fs.readFileSync(path.join(root,'finished.txt'),'utf8'),'completed work');
});
test('external edit or unsaved editor change blocks undo without overwriting either file',async()=>{
 setup();fs.writeFileSync(path.join(root,'a.txt'),'before');fs.writeFileSync(path.join(root,'b.txt'),'original');const c=new StageCheckpoint(1);
 await write(c,'a.txt','stage');await write(c,'b.txt','stageB');fs.writeFileSync(path.join(root,'b.txt'),'user edit');
 const r=await c.rollback();assert.equal(r.ok,false);assert.match(r.message,/changed/);assert.equal(fs.readFileSync(path.join(root,'a.txt'),'utf8'),'stage');assert.equal(fs.readFileSync(path.join(root,'b.txt'),'utf8'),'user edit');
});
test('shell execution makes automatic undo unavailable',async()=>{
 setup();fs.writeFileSync(path.join(root,'a.txt'),'before');const c=new StageCheckpoint(1);await write(c,'a.txt','stage');await c.run('run_command','{}',async()=>({ok:true,output:'ran'}));
 const r=await c.rollback();assert.equal(r.ok,false);assert.match(r.message,/shell command/);assert.equal(fs.readFileSync(path.join(root,'a.txt'),'utf8'),'stage');
});
test('unexpected tool output is never assumed to be owned',async()=>{
 setup();fs.writeFileSync(path.join(root,'a.txt'),'before');const c=new StageCheckpoint(1);
 await c.run('write_file',JSON.stringify({path:'a.txt',content:'expected'}),async()=>{fs.writeFileSync(path.join(root,'a.txt'),'user change');return {ok:true,output:'ok'}});
 assert.equal((await c.rollback()).ok,false);assert.equal(fs.readFileSync(path.join(root,'a.txt'),'utf8'),'user change');
});
test('failed ambiguous edit never invokes a potentially mutating operation',async()=>{
 setup();fs.writeFileSync(path.join(root,'a.txt'),'repeat\nrepeat');const c=new StageCheckpoint(1);let ran=false;
 const r=await c.run('edit_file',JSON.stringify({path:'a.txt',target:'repeat',replacement:'x'}),async()=>{ran=true;return {ok:true,output:''}});
 assert.equal(r.ok,false);assert.equal(ran,false);assert.match(r.output,/not unique/);
});

test('a CRLF file can be edited in a stage, exactly as edit_file would edit it',async()=>{
  // The model writes LF targets even for CRLF files. edit_file converts to the file's own line
  // endings; the checkpoint's own copy of the rule did not, so every such edit was refused.
  setup();
  fs.writeFileSync(path.join(root,'win.txt'),'line1\r\nline2\r\nline3\r\n');
  const c=new StageCheckpoint(1);
  let ran=false;
  const r=await c.run('edit_file',JSON.stringify({path:'win.txt',target:'line2\n',replacement:'LINE2\n'}),async()=>{
    ran=true;
    fs.writeFileSync(path.join(root,'win.txt'),'line1\r\nLINE2\r\nline3\r\n');
    return {ok:true,output:'edited'};
  });
  assert.equal(r.ok,true,r.output);
  assert.equal(ran,true,'the edit was allowed to run');
  const undone=await c.rollback();
  assert.equal(undone.ok,true,undone.message);
  assert.equal(fs.readFileSync(path.join(root,'win.txt'),'utf8'),'line1\r\nline2\r\nline3\r\n','undo restores the CRLF file');
});

test('a target pasted with read_file line-number prefixes is editable in a stage too',async()=>{
  setup();
  fs.writeFileSync(path.join(root,'p.txt'),'alpha\nbeta\ngamma\n');
  const c=new StageCheckpoint(1);
  let ran=false;
  const r=await c.run('edit_file',JSON.stringify({path:'p.txt',target:'2\tbeta\n',replacement:'BETA\n'}),async()=>{
    ran=true;
    fs.writeFileSync(path.join(root,'p.txt'),'alpha\nBETA\ngamma\n');
    return {ok:true,output:'edited'};
  });
  assert.equal(r.ok,true,r.output);
  assert.equal(ran,true);
});
