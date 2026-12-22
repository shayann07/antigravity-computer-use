import {execFile} from 'node:child_process';import {promisify} from 'node:util';import {fileURLToPath} from 'node:url';import {BUILD_ID,VERSION} from '../server/version.mjs';
import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';import path from 'node:path';
import {TaskOwnership} from '../server/task-ownership.mjs';import {serveDesktop} from '../server/desktop-service.mjs';import {request} from '../scripts/desktop.mjs';import {testDirectory} from './paths.mjs';
test('passive End is idempotent but cannot revoke an open task or grant',()=>{
 const owner=new TaskOwnership();owner.authorize('computer_end',undefined,{state:'idle',task_open:false,approved_apps:[]});
 owner.authorize('computer_end',undefined,{state:'stopped',task_open:false,approved_apps:[]});
 for(const state of [{state:'active',task_open:false},{state:'idle',task_open:true},{state:'idle',task_open:false,approved_apps:['app']}])assert.throws(()=>owner.authorize('computer_end',undefined,state),{code:'task_required'});
 owner.claim({state:'idle',task_open:false});assert.throws(()=>owner.authorize('computer_end',undefined,{state:'idle',task_open:false}),{code:'task_owned'});
});
// After a controller restart a Mac agent sent its old token and was told
// "Run ready once", which read like a usage error. A stale token now says so.
test('a well-formed token with no task held is reported as stale, not as missing',()=>{
 const owner=new TaskOwnership(),open={state:'idle',task_open:true};
 assert.throws(()=>owner.authorize('computer_type','a'.repeat(64),open),{code:'task_required',message:/no longer valid: its task ended or the controller restarted\. Run ready/});
 assert.throws(()=>owner.authorize('computer_type',undefined,open),{code:'task_required',message:/^Run ready once/});
 assert.throws(()=>owner.authorize('computer_type','not-a-token',open),{code:'task_required',message:/^Run ready once/});
});
test('unused claims expire; used claims never expire or transfer by age',()=>{
 let now=0;const owner=new TaskOwnership({now:()=>now}),idle={state:'idle',task_open:false};const old=owner.claim(idle);now=30001;const token=owner.claim(idle);assert.notEqual(token,old);assert.throws(()=>owner.authorize('computer_end',old,idle),{code:'task_owned'});owner.authorize('computer_ready',token,idle);now+=86400000;assert.throws(()=>owner.claim(idle),{code:'task_owned'});owner.authorize('computer_stop',null,idle);owner.ended();assert(owner.claim(idle));
});
test('two authenticated IPC clients cannot share grants or end another task',async()=>{
 const dir=fs.mkdtempSync(path.join(testDirectory('tmp'),'task-owner-'));let open=false,ends=0,stops=0;
 const runtime={status:()=>({state:'idle',task_open:open,build_id:BUILD_ID,build_version:VERSION,permission_mode:'standalone'}),async ready(){open=true;return {ready:true};},async finish(){ends++;open=false;return {ended:true};},async stop(){stops++;return {stopped:true};},async close(){}};
 const service=await serveDesktop({directory:dir,runtime,requireTaskOwnership:true});
 try{
  const saved=JSON.parse(fs.readFileSync(service.file)),a={...saved},b={...saved};
  const ready=await request(a,'ready');assert.equal(ready.ready,true);assert.match(ready.task_token,/^[a-f0-9]{64}$/);
  for(const command of ['ready','end','snapshot','shutdown']){const result=await request(b,command);assert.equal(result.ok,false,command);assert.equal(result.error.code,'task_owned');}
  assert.equal(ends,0);assert.equal(open,true);assert.equal((await request(b,'stop')).stopped,true);assert.equal(stops,1);
  assert.equal((await request(a,'end')).ended,true);assert.equal(ends,1);
  const next=await request(b,'ready');assert.equal(next.ready,true);assert.notEqual(next.task_token,ready.task_token);
  assert.equal((await request(a,'end')).error.code,'task_owned');await request(b,'end');
  const env={...process.env,AGCU_DATA_DIR:dir,AGCU_PERMISSION_MODE:'standalone'};delete env.CU_PLUGIN_DATA;delete env.CLAUDE_PLUGIN_DATA;
  const cli=async args=>JSON.parse((await promisify(execFile)(process.execPath,[fileURLToPath(new URL('../scripts/desktop.mjs',import.meta.url)),...args],{env,windowsHide:true,timeout:10000})).stdout);
  const cliReady=await cli(['ready']);assert.match(cliReady.task_token,/^[a-f0-9]{64}$/);assert.equal(cliReady.ready,true);
  assert(cliReady.task_command_prefix.endsWith('--task '+cliReady.task_token));
  assert.equal((await cli(['--task',cliReady.task_token,'end'])).ended,true);

  assert(!fs.readFileSync(path.join(dir,'desktop-receipts.jsonl'),'utf8').includes(ready.task_token),'task capability must not be logged');
 }finally{await service.shutdown();fs.rmSync(dir,{recursive:true,force:true});}
});
import {EventEmitter} from 'node:events';
test('trusted local End releases an abandoned capability only after cleanup, keeping Stop',async()=>{
 const dir=fs.mkdtempSync(path.join(testDirectory('tmp'),'local-end-owner-'));let open=false,state='idle';const guardian=new EventEmitter();
 const runtime={guardian,status:()=>({state,task_open:open}),async ready(){open=true;return {ready:state!=='stopped',state};},async stop(){state='stopped';return {stopped:true};},async finish(){open=false;return {ended:true,state};},async close(){}};
 const service=await serveDesktop({directory:dir,runtime,requireTaskOwnership:true});
 try{const session=JSON.parse(fs.readFileSync(service.file)),a={...session},b={...session};const first=await request(a,'ready');
  // Inert protocol event only: no native UI click or physical re-arm is simulated.
  guardian.emit('human_end');for(let i=0;i<40&&open;i++)await new Promise(r=>setTimeout(r,5));assert.equal(open,false);assert.equal(state,'stopped');
  const next=await request(b,'ready');assert.equal(next.ready,false);assert.equal(next.state,'stopped');assert.notEqual(next.task_token,first.task_token);assert.equal((await request(a,'end')).error.code,'task_owned');await request(b,'end');
 }finally{await service.shutdown();fs.rmSync(dir,{recursive:true,force:true});}
});
test('ready on a recovered task returns the runtime advice through IPC without issuing a token',async()=>{
 const dir=fs.mkdtempSync(path.join(testDirectory('tmp'),'recovered-claim-'));let recovered=true,open=true,undispatched=true,readies=0,ends=0;
 const runtime={status:()=>({state:'idle',task_open:open,recovered_task:recovered,build_id:BUILD_ID,build_version:VERSION,permission_mode:'standalone'}),
  async ready(){readies++;return undispatched?{ready:false,next_action:'end_recovered_task',replay_allowed:false,error:{code:'recovered_cleanup_unverified',message:'never sent input'}}:{ready:false,next_action:'inspect_prior_input_cleanup',replay_allowed:false,error:{code:'recovered_cleanup_unverified',message:'may have sent input'}};},
  async finish(){ends++;recovered=false;open=false;return {ended:true};},async close(){}};
 const service=await serveDesktop({directory:dir,runtime,requireTaskOwnership:true});
 try{
  const session=JSON.parse(fs.readFileSync(service.file));
  const advice=await request({...session},'ready');assert.equal(advice.ok,false);assert.equal(advice.next_action,'end_recovered_task');assert.equal(advice.task_token,undefined);assert.equal(readies,1);
  const env={...process.env,AGCU_DATA_DIR:dir,AGCU_PERMISSION_MODE:'standalone'};delete env.CU_PLUGIN_DATA;delete env.CLAUDE_PLUGIN_DATA;
  const cli=async args=>{try{return JSON.parse((await promisify(execFile)(process.execPath,[fileURLToPath(new URL('../scripts/desktop.mjs',import.meta.url)),...args],{env,windowsHide:true,timeout:10000})).stdout);}catch(error){return JSON.parse(error.stdout);}};
  const printed=await cli(['ready']);assert.equal(printed.next_action,'end_recovered_task');assert.equal(printed.recovery.actor,'agent');assert.equal(printed.recovery.command,'end');assert.equal(printed.task_token,undefined);
  undispatched=false;const locked=await request({...session},'ready');assert.equal(locked.next_action,'inspect_prior_input_cleanup');assert.equal(locked.task_token,undefined);
  undispatched=true;assert.equal((await request({...session},'end')).ended,true);assert.equal(ends,1);
  const next=await request({...session},'ready');assert.match(next.task_token,/^[a-f0-9]{64}$/);
 }finally{await service.shutdown();fs.rmSync(dir,{recursive:true,force:true});}
});

test('a used capability is released only by a human Stop or a long orphan with nothing held (#114)',async()=>{
 const {ORPHAN_TAKEOVER_MS}=await import('../server/task-ownership.mjs');
 const owner=new TaskOwnership();const token=owner.claim({state:'idle',task_open:false});owner.authorize('computer_snapshot',token,{state:'active',task_open:true});
 const orphan={state:'idle',task_open:true,task_liveness:'orphaned',last_activity_ms_ago:ORPHAN_TAKEOVER_MS+1,approved_apps:[],held_resources:{grants:0,input_held:false}};
 assert.equal(owner.releasable({state:'active',task_open:true,task_liveness:'active',last_activity_ms_ago:ORPHAN_TAKEOVER_MS*2}),false,'active work is never taken by age');
 assert.equal(owner.releasable({...orphan,last_activity_ms_ago:12*60*1000}),false,'a long think gap is not an orphan');
 assert.equal(owner.releasable({...orphan,approved_apps:['notepad']}),false,'a held grant keeps the owner');
 assert.equal(owner.releasable({...orphan,held_resources:{grants:0,input_held:true}}),false,'held input keeps the owner');
 assert.equal(owner.releasable({...orphan,recovered_task:true}),false,'recovery keeps its own path');
 for(const attempt of [state=>owner.claim(state),state=>owner.authorize('computer_end',null,state)]){
  assert.throws(()=>attempt(orphan),e=>e.code==='task_owned'&&e.message.includes('run stop'));
  assert.throws(()=>attempt({...orphan,held_resources:{grants:1,input_held:false}}),e=>e.code==='task_owned'&&!e.message.includes('run stop'));
 }
 assert.equal(owner.releasable(orphan),true);
 assert.equal(owner.releasable({state:'stopped',task_open:true}),true,'a human Stop ends ownership');
 assert.equal(new TaskOwnership().releasable({state:'stopped',task_open:true}),false,'nothing to release without an owner');
});

test('after a human Stop another caller can start a fresh task without a controller restart (#114)',async()=>{
 const dir=fs.mkdtempSync(path.join(testDirectory('tmp'),'stop-release-'));let open=false,state='idle',ends=0;
 const runtime={status:()=>({state,task_open:open,build_id:BUILD_ID,build_version:VERSION,permission_mode:'standalone'}),async ready(){open=true;state='active';return {ready:true};},async finish(){ends++;open=false;return {ended:true,state};},async stop(){state='stopped';return {stopped:true,task_ended:true};},async close(){}};
 const service=await serveDesktop({directory:dir,runtime,requireTaskOwnership:true});
 try{
  const saved=JSON.parse(fs.readFileSync(service.file)),a={...saved},b={...saved};
  const first=await request(a,'ready');assert.equal(first.ready,true);
  assert.equal((await request(b,'ready')).error.code,'task_owned','an active task stays protected');
  assert.equal((await request(b,'stop')).stopped,true);
  const next=await request(b,'ready');assert.equal(next.ready,true,JSON.stringify(next));assert.notEqual(next.task_token,first.task_token);assert.equal(ends,1);
  assert.equal((await request(a,'end')).error.code,'task_owned','the stopped owner cannot end the new task');
  await request(b,'end');
 }finally{await service.shutdown();fs.rmSync(dir,{recursive:true,force:true});}
});
// Fresh Mac install: ready failed with storage_permissions_failed before any
// task opened. Its used token stayed the owner, so every later ready waited
// 45 s for "another agent's task" and returned task_owned until a restart.
test('a ready that fails before opening a task does not leave its token owning the controller',async()=>{
 const dir=fs.mkdtempSync(path.join(testDirectory('tmp'),'task-owner-failed-ready-'));let open=false,fail=true;
 const runtime={status:()=>({state:'idle',task_open:open,build_id:BUILD_ID,build_version:VERSION,permission_mode:'standalone'}),async ready(){if(fail)throw Object.assign(Error('Private storage contains a link.'),{code:'storage_permissions_failed'});open=true;return {ready:true};},async finish(){open=false;return {ended:true};},async stop(){return {stopped:true};},async close(){}};
 const service=await serveDesktop({directory:dir,runtime,requireTaskOwnership:true});
 try{
  const saved=JSON.parse(fs.readFileSync(service.file)),a={...saved},b={...saved};
  const failed=await request(a,'ready');assert.equal(failed.ok,false);assert.equal(failed.error.code,'storage_permissions_failed');
  const status=await request(b,'status');assert.notEqual(status.owner,'other','a failed ready must not look like another agent\'s task');
  fail=false;const started=Date.now();const next=await request(b,'ready');
  assert.equal(next.ready,true);assert(Date.now()-started<5000,'the next ready must not wait for a turn');
  assert.equal((await request(b,'end')).ended,true);
 }finally{await service.shutdown();fs.rmSync(dir,{recursive:true,force:true});}
});
// A successful ready keeps its token: the open task stays owned.
test('settleReady keeps an owner whose task is open',()=>{
 const owner=new TaskOwnership();const token=owner.claim({state:'idle',task_open:false});owner.authorize('computer_ready',token,{state:'idle',task_open:false});
 owner.settleReady({state:'idle',task_open:true});assert.equal(owner.relation(token,{state:'idle',task_open:true}),'self');
 owner.settleReady({state:'idle',task_open:false,approved_apps:['x']});assert.equal(owner.relation(token,{state:'idle',task_open:false}),'self');
 owner.settleReady({state:'idle',task_open:false});assert.equal(owner.relation(token,{state:'idle',task_open:false}),'none');
});
// #222: after the host app restarts, the service can lose its lease
// while the agent holding the task token is gone too. The reply tells every
// caller to run end, then shutdown, so a caller without the token must be able to.
test('once ownership is lost, end and shutdown are accepted without the old token',async()=>{
 const dir=fs.mkdtempSync(path.join(testDirectory('tmp'),'lost-owner-'));let open=false,state='idle',ends=0;
 const runtime={status:()=>({state,task_open:open,build_id:BUILD_ID,build_version:VERSION,permission_mode:'standalone'}),async ready(){open=true;state='active';return {ready:true};},async finish(){ends++;open=false;return {ended:true,state};},async stop(){state='stopped';return {stopped:true};},async close(){}};
 const service=await serveDesktop({directory:dir,runtime,requireTaskOwnership:true});
 let closed=false;
 try{
  const saved=JSON.parse(fs.readFileSync(service.file)),a={...saved},b={...saved};
  assert.equal((await request(a,'ready')).ready,true);
  const held=await request(b,'end');assert.equal(held.error?.code,'task_owned','while ownership holds, only the token ends the task');assert.equal(ends,0);
  process.kill(service.ownership.pid,'SIGKILL');
  for(let i=0;i<100&&!service.ownership.lost;i++)await new Promise(r=>setTimeout(r,20));
  const refused=await request(b,'ready');assert.equal(refused.error?.code,'service_ownership_lost');
  const ended=await request(b,'end');assert.equal(ended.ended,true,JSON.stringify(ended));assert.equal(ends,1);
  const shut=await request(b,'shutdown');assert.equal(shut.closed,true,JSON.stringify(shut));closed=true;
 }finally{if(!closed)await service.shutdown().catch(()=>{});fs.rmSync(dir,{recursive:true,force:true});}
});
