import test from 'node:test';import assert from 'node:assert/strict';
import fs from 'node:fs';import path from 'node:path';import {spawn} from 'node:child_process';import {fileURLToPath} from 'node:url';
import {testDirectory} from './paths.mjs';import {storageOperation} from '../server/storage.mjs';
import {endUnresponsiveController} from '../scripts/approved-restart.mjs';

const desktop=fileURLToPath(new URL('../scripts/desktop.mjs',import.meta.url)),service=new URL('../server/service-lease.mjs',import.meta.url).href;
const run=(dir,...words)=>new Promise((resolve,reject)=>{
 const child=spawn(process.execPath,[desktop,...words],{windowsHide:true,env:{...process.env,AGCU_DATA_DIR:dir},stdio:['ignore','pipe','pipe']});
 let out='',err='';child.stdout.on('data',s=>out+=s);child.stderr.on('data',s=>err+=s);child.on('error',reject);child.on('exit',code=>resolve({code,reply:JSON.parse(out),err}));});
const folder=name=>fs.mkdtempSync(path.join(testDirectory('tmp'),'agcu-restart-'+name+'-'));
const silent=async()=>{throw Error('no answer');};

test('restart without the person\'s yes is refused before anything is touched',async()=>{
 const dir=folder('flag');try{const {reply}=await run(dir,'restart');assert.equal(reply.error.code,'bad_arguments');}finally{fs.rmSync(dir,{recursive:true,force:true});}
});

test('an approved restart replaces a controller that holds the lease but never answers',async()=>{
 const dir=folder('live');storageOperation('data',dir);const file=path.join(dir,'desktop-session.json');
 const pipe=process.platform==='win32'?'\\\\.\\pipe\\agcu-hung-'+process.pid:path.join(dir,'missing.sock');
 // A real process that owns the installation's lease, wrote the record and is deaf.
 const hung=spawn(process.execPath,['--input-type=module','-e',`import fs from 'node:fs';import {acquireServiceLease} from ${JSON.stringify(service)};await acquireServiceLease(${JSON.stringify(dir)});fs.writeFileSync(${JSON.stringify(file)},JSON.stringify({pid:process.pid,pipe:${JSON.stringify(pipe)},secret:'x'}));console.log('up');setInterval(()=>{},1000);`],{windowsHide:true,stdio:['ignore','pipe','inherit']});
 const exited=new Promise(resolve=>hung.once('exit',resolve));
 try{
  await new Promise((resolve,reject)=>{hung.stdout.once('data',resolve);hung.once('exit',()=>reject(Error('fixture exited')));});
  const before=await run(dir,'ready');
  assert.equal(before.reply.error.code,'session_unresponsive');assert.equal(before.reply.next_action,'ask_then_restart_controller');
  assert.equal(before.reply.recovery.actor,'agent');assert.equal(before.reply.recovery.command,'restart');assert.equal(hung.exitCode,null,'ready alone never ends it');
  const after=await run(dir,'restart','--approved');
  assert.equal(after.code,0,JSON.stringify(after));assert.equal(after.reply.ok,true);await exited;
  assert.notEqual(JSON.parse(fs.readFileSync(file)).pid,hung.pid);
 }finally{hung.kill('SIGKILL');await run(dir,'shutdown').catch(()=>{});for(let i=0;i<50&&fs.existsSync(file);i++)await new Promise(r=>setTimeout(r,100));fs.rmSync(dir,{recursive:true,force:true,maxRetries:20,retryDelay:100});}
});

test('restart never ends a process it cannot prove is this controller, or one that answers',async()=>{
 const dir=folder('proof');const file=path.join(dir,'desktop-session.json');fs.writeFileSync(file,JSON.stringify({pid:4242}));
 const kills=[],base={file,directory:dir,alive:()=>true,confirmed:()=>true,kill:pid=>kills.push(pid),sleep:async()=>{},probe:silent,acquireLease:async()=>{throw Object.assign(Error('held'),{code:'service_already_running'});}};
 try{
  assert.deepEqual(await endUnresponsiveController({...base,alive:()=>false}),{ended:false});
  assert.deepEqual(await endUnresponsiveController({...base,probe:async()=>({ok:true})}),{ended:false,answered:true});
  assert.deepEqual(await endUnresponsiveController({...base,probe:async()=>({ok:false,error:{code:'x'}})}),{ended:false,answered:true},'a refusal is an answer');
  let calls=0;assert.deepEqual(await endUnresponsiveController({...base,probe:async()=>{if(++calls===3)fs.writeFileSync(file,JSON.stringify({pid:4242,secret:'new controller'}));throw Error('silent');}}),{ended:false},'the record changed meanwhile');
  await assert.rejects(endUnresponsiveController({...base,confirmed:()=>false}),{code:'restart_unverified'});
  await assert.rejects(endUnresponsiveController({...base,acquireLease:async()=>({release:async()=>{}})}),{code:'restart_unverified'});
  await assert.rejects(endUnresponsiveController({...base,acquireLease:async()=>{throw Object.assign(Error('slow'),{code:'service_lease_timeout'});}}),{code:'restart_unverified'});
  assert.deepEqual(kills,[]);
  let up=true;assert.deepEqual(await endUnresponsiveController({...base,alive:()=>up,kill:pid=>{kills.push(pid);up=false;}}),{ended:true});assert.deepEqual(kills,[4242]);
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});
