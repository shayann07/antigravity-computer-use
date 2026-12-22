// A saved record names its owner by process id. Windows gives a finished
// process's id to a new program, so an id in use is not proof of a live owner.
import test from 'node:test';import assert from 'node:assert/strict';
import fs from 'node:fs';import path from 'node:path';import {spawn} from 'node:child_process';import {fileURLToPath} from 'node:url';
import {testDirectory} from './paths.mjs';import {storageOperation} from '../server/storage.mjs';
import * as recovery from '../server/recovery.mjs';
import {serveDesktop} from '../server/desktop-service.mjs';
import {readInstallation} from '../scripts/install-cleanup.mjs';
import {holdIdleController} from '../scripts/controller-hold.mjs';

const folder=name=>fs.mkdtempSync(path.join(testDirectory('tmp'),'agcu-reused-'+name+'-'));
// This test process stands in for the unrelated program: it started long after
// the record was last written.
const HOUR=3600000,startedMs=Date.now()-process.uptime()*1000;
const stale=(file,value)=>{fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,JSON.stringify(value));const at=new Date(startedMs-HOUR);fs.utimesSync(file,at,at);return file;};
const endpoint=dir=>process.platform==='win32'?'\\\\.\\pipe\\agcu-reused-'+process.pid:path.join(dir,'missing.sock');
const runtime=()=>({permissionMode:'host-managed',status:()=>({state:'idle',task_open:false,permission_mode:'host-managed'}),async close(){}});

test('an id in use belongs to the recorded owner only when that process is older than the record',()=>{
 const dir=folder('identity');try{
  const old=stale(path.join(dir,'old.json'),{}),fresh=path.join(dir,'fresh.json');fs.writeFileSync(fresh,'{}');
  assert.equal(recovery.recordedProcessAlive(process.pid,old),false,'started after the record: another program');
  assert.equal(recovery.recordedProcessAlive(process.pid,fresh),true,'started before the record: the owner');
  const unknown={ticksOf:()=>null,startOf:()=>null};
  assert.equal(recovery.recordedProcessAlive(process.pid,old,unknown),true,'an unreadable start proves nothing');
  assert.equal(recovery.recordedProcessAlive(process.pid,path.join(dir,'missing.json')),true,'a missing record proves nothing');
  const exited={probe:()=>{throw Object.assign(Error('gone'),{code:'ESRCH'});}};
  assert.equal(recovery.recordedProcessAlive(process.pid,fresh,exited),false);
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});

test('a new controller serves over a record whose id another program now holds',async()=>{
 const dir=folder('serve');let service;try{
  stale(path.join(dir,'desktop-session.json'),{pid:process.pid,pipe:endpoint(dir),secret:'old'});
  service=await serveDesktop({directory:dir,runtime:runtime()});
  assert.notEqual(JSON.parse(fs.readFileSync(service.file)).secret,'old');
 }finally{await service?.shutdown();fs.rmSync(dir,{recursive:true,force:true});}
});

test('start, the double-click starter command, gets past a reused id',async()=>{
 const dir=folder('start');storageOperation('data',dir);
 const file=stale(path.join(dir,'desktop-session.json'),{pid:process.pid,pipe:endpoint(dir),secret:'old'});
 const run=(...words)=>new Promise((resolve,reject)=>{
  const child=spawn(process.execPath,[fileURLToPath(new URL('../scripts/desktop.mjs',import.meta.url)),...words],{windowsHide:true,env:{...process.env,AGCU_DATA_DIR:dir},stdio:['ignore','pipe','pipe']});
  let out='',err='';child.stdout.on('data',s=>out+=s);child.stderr.on('data',s=>err+=s);child.on('error',reject);child.on('exit',code=>resolve({code,reply:JSON.parse(out),err}));});
 try{
  const result=await run('start');
  assert.notEqual(result.reply.error?.code,'session_unresponsive');assert.equal(result.code,0,JSON.stringify(result));
  assert.notEqual(JSON.parse(fs.readFileSync(file)).pid,process.pid);
 }finally{await run('shutdown').catch(()=>{});for(let i=0;i<50&&fs.existsSync(file);i++)await new Promise(r=>setTimeout(r,100));fs.rmSync(dir,{recursive:true,force:true,maxRetries:20,retryDelay:100});}
});

test('the installer takes the lease over a reused id instead of asking the old controller',async()=>{
 const root=folder('hold');try{
  stale(path.join(root,'data','desktop-session.json'),{pid:process.pid});const asked=[];
  const lease=await holdIdleController(root,{acquireLease:async()=>'held',command:name=>{asked.push(name);return null;},sleep:async()=>{}});
  assert.equal(lease,'held');assert.deepEqual(asked,[]);
 }finally{fs.rmSync(root,{recursive:true,force:true});}
});

test('every check of a saved process id goes through the shared identity check',()=>{
 // Allowed: a child this process started itself, the shared helpers, and a
 // program launched moments ago.
 const allowed={'server/macos-build.mjs':1,'server/service-lease.mjs':2,'server/runtime.mjs':2,'server/sessions.mjs':0,'scripts/controller-hold.mjs':0};
 const root=fileURLToPath(new URL('..',import.meta.url)),found={};
 for(const dir of ['server','scripts'])for(const name of fs.readdirSync(path.join(root,dir))){
  if(!name.endsWith('.mjs'))continue;
  const count=(fs.readFileSync(path.join(root,dir,name),'utf8').match(/process\.kill\([^)]*,\s*0\)/g)||[]).length,key=dir+'/'+name;
  if(count>(allowed[key]??0))found[key]=count;
 }
 assert.deepEqual(found,{});
});
