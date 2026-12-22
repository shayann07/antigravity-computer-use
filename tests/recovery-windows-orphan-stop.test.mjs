import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';import path from 'node:path';
import {testDirectory} from './paths.mjs';
import {settleOrphanWindowsStop,priorUndispatchedActorsGone,persistRecoveryStop,readStopLatch,priorWindowsCleanupVerified,priorWindowsCrashActorsGone,priorUndispatchedCleanupVerified} from '../server/recovery.mjs';
import {checkKeyBurst} from '../server/runtime.mjs';

// Pids far above any Windows assigns in practice, so the real probe sees them
// as gone (Windows ignores the low two bits, so odd pids are not enough).
// A Stop left by a controller that has since exited has no
// guardian left to acknowledge it. On Windows it settles to an ordinary
// "stopped" only when the named guard is idle or stopped, its ledger is exactly
// empty, and its process, watchdog and workers are gone.
const guard='guard-2147483632-22e46e0c-7eec-49d9-a294-c4e573bf94f9.state';
const current='guard-16868-f8aedf3e-f1ed-402a-a9f2-6263f1413f53.state';
const gone=()=>{throw Object.assign(Error('gone'),{code:'ESRCH'});};
const liveOnly=pids=>pid=>{if(pids.includes(pid))return true;gone();};

function fixture(){
 const dir=fs.mkdtempSync(path.join(testDirectory('tmp'),'win-orphan-')),state=path.join(dir,guard),file=path.join(dir,'emergency.stop');
 fs.writeFileSync(state,'stopped|f8508f75-a993-41d2-9a7c-87260917a431|639314915196000000||9374727|');
 fs.writeFileSync(state+'.inputs','');
 fs.writeFileSync(state+'.watchdog','2147483628|639314893564519174');
 fs.writeFileSync(state+'.workers','2147483624:639314909183676709\n');
 persistRecoveryStop(file,guard,{unconfirmed:true,nonce:'5'.repeat(32)});
 return {dir,state,file};
}
// boot:0 means the boot time is unknown, so only the process probe counts.
const options=(extra={})=>({currentGuard:current,platform:'win32',probe:gone,boot:0,ticksOf:()=>null,...extra});

test('windows orphan Stop: refuses on another platform, its own guard, or live actors',()=>{
 const {dir,file}=fixture();
 try{
  assert.throws(()=>settleOrphanWindowsStop(file,options({platform:'darwin'})));
  assert.throws(()=>settleOrphanWindowsStop(file,options({currentGuard:guard})),/context/);
  for(const pid of [2147483632,2147483628,2147483624])assert.throws(()=>settleOrphanWindowsStop(file,options({probe:liveOnly([pid])})),/actors/,'live '+pid);
  assert(readStopLatch(file).unconfirmed);
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});

test('windows orphan Stop: refuses a held key or an active guard',()=>{
 const {dir,state,file}=fixture();
 try{
  fs.writeFileSync(state+'.inputs','k:87');assert.throws(()=>settleOrphanWindowsStop(file,options()),/ledger/);fs.writeFileSync(state+'.inputs','');
  fs.writeFileSync(state,'active|x|1||1|');assert.throws(()=>settleOrphanWindowsStop(file,options()),/idle or stopped/);
  fs.writeFileSync(state+'.workers','garbage');fs.writeFileSync(state,'idle||0|');assert.throws(()=>settleOrphanWindowsStop(file,options()),/actors/);
  assert(readStopLatch(file).unconfirmed);
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});

test('windows orphan Stop: settles to stopped when every actor is gone and nothing is held',()=>{
 const {dir,file}=fixture();
 try{
  const result=settleOrphanWindowsStop(file,options());
  assert.equal(result.prior_cleanup_verified,true);assert.equal(result.next_action,'report_and_wait_for_human');
  assert.equal(readStopLatch(file).value,'stopped');assert.equal(fs.existsSync(file+'.unconfirmed'),false);
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});

// After a restart Windows hands old process ids to new processes. Recorded
// start times (UTC .NET ticks) and a guard file written before this boot
// prove the recorded actors are gone even though their ids answer a probe.
const ticksToMs=t=>Number((BigInt(t)-621355968000000000n)/10000n);
test('windows orphan Stop: ids reused after a restart do not block settlement',()=>{
 const {dir,state,file}=fixture();
 const all=liveOnly([2147483632,2147483628,2147483624]);
 const boot=ticksToMs('639314915196000000')+3600000;
 try{
  // Guard written after this boot: the parent id may still be the controller.
  assert.throws(()=>settleOrphanWindowsStop(file,options({probe:all,boot})),/actors/);
  // Watchdog or worker started after this boot: still a live actor, even with
  // the parent gone.
  const children=liveOnly([2147483628,2147483624]),lateBoot=ticksToMs('639314909183676709')+30000;
  assert.throws(()=>settleOrphanWindowsStop(file,options({probe:liveOnly([2147483628]),boot:ticksToMs('639314893564519174')+30000})),/actors/,'watchdog inside the margin');
  assert.doesNotThrow(()=>priorUndispatchedActorsGone(path.dirname(file),{guard},{probe:children,boot,ticksOf:()=>null})||assert.fail('boot proof applies'));
  assert.equal(priorUndispatchedActorsGone(path.dirname(file),{guard},{probe:children,ticksOf:()=>null}),false,'boot proof is opt-in');
  assert.throws(()=>settleOrphanWindowsStop(file,options({probe:liveOnly([2147483624]),boot:lateBoot})),/actors/,'worker inside the margin');
  fs.utimesSync(state,new Date(boot-120000),new Date(boot-120000));
  assert(readStopLatch(file).unconfirmed);
  const result=settleOrphanWindowsStop(file,options({probe:all,boot}));
  assert.equal(result.prior_cleanup_verified,true);assert.equal(readStopLatch(file).value,'stopped');
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});

// Windows also reuses an id within one boot: a worker's number went to an
// unrelated program three hours later and the Stop could never settle.
const alive=ticks=>({probe:()=>true,ticksOf:()=>ticks});
const msToTicks=ms=>BigInt(Math.round(ms))*10000n+621355968000000000n;
test('windows orphan Stop: an id reused within this boot does not block settlement',()=>{
 const {dir,file}=fixture();
 try{
  const reused=options({probe:liveOnly([2147483624]),ticksOf:pid=>pid===2147483624?639335391293943582n:null});
  assert.equal(settleOrphanWindowsStop(file,reused).prior_cleanup_verified,true);
  assert.equal(readStopLatch(file).value,'stopped');
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});
test('windows orphan Stop: the recorded worker, an unreadable start or a near start still refuses',()=>{
 const {dir,file}=fixture(),worker=639314909183676709n;
 try{
  for(const ticks of [worker,worker-1n,worker+10000000n,null,undefined,'639335391293943582'])
   assert.throws(()=>settleOrphanWindowsStop(file,options({probe:liveOnly([2147483624]),ticksOf:()=>ticks})),/actors/,String(ticks));
  assert.throws(()=>settleOrphanWindowsStop(file,options({probe:liveOnly([2147483624]),ticksOf:()=>{throw Error('denied');}})),/actors/);
  assert(readStopLatch(file).unconfirmed);
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});
test('windows orphan Stop: a controller id is reused only by a process newer than its guard file',()=>{
 const {dir,state,file}=fixture(),written=fs.statSync(state).mtimeMs,only=liveOnly([2147483632]);
 try{
  assert.throws(()=>settleOrphanWindowsStop(file,options({probe:only,ticksOf:()=>msToTicks(written-5000)})),/actors/,'older than its last write');
  assert.throws(()=>settleOrphanWindowsStop(file,options({probe:only,ticksOf:()=>msToTicks(written+1000)})),/actors/,'inside the margin');
  assert.equal(settleOrphanWindowsStop(file,options({probe:only,ticksOf:()=>msToTicks(written+60000)})).prior_cleanup_verified,true);
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});
test('every Windows recovery proof tells a reused id from the recorded process',()=>{
 const {dir,state}=fixture(),children=[2147483628,2147483624,2147483620];
 const record={guard,children,dispatched:true,watchdogs_complete:true,open:true},unsent={guard,children:[],dispatched:false,open:true};
 const later=msToTicks(Date.now()+3600000);
 try{
  // A child without a recorded start is dated by the task record naming it.
  const check=(proof,rec)=>{
   assert.equal(proof(dir,rec,{platform:'win32',...alive(null)}),false,proof.name+' unreadable start');
   assert.equal(proof(dir,rec,{platform:'win32',...alive(639314893564519174n)}),false,proof.name+' recorded process');
   assert.equal(proof(dir,rec,{platform:'win32',...alive(later)}),true,proof.name+' reused ids');
  };
  assert.equal(priorWindowsCleanupVerified(dir,record,{platform:'win32',...alive(later)}),false,'no task record, no date for a child');
  fs.writeFileSync(path.join(dir,'task-state.json'),'{}');
  check(priorWindowsCleanupVerified,record);check(priorWindowsCrashActorsGone,record);check(priorUndispatchedCleanupVerified,unsent);
  fs.writeFileSync(state+'.inputs','k:87');assert.equal(priorWindowsCleanupVerified(dir,record,{platform:'win32',...alive(later)}),false,'a held key still refuses');
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});
test('the storage helper reads a real start time and refuses anything else',{skip:process.platform!=='win32'},async()=>{
 const {windowsProcessStartTicks}=await import('../server/recovery.mjs');
 const own=windowsProcessStartTicks(process.pid),expected=msToTicks(performance.timeOrigin);
 assert.equal(typeof own,'bigint');assert(own<=expected+10000000n&&own>expected-300000000n,own+' vs '+expected);
 for(const pid of [0,-4,1.5,'4',2147483632])assert.equal(windowsProcessStartTicks(pid),null,String(pid));
});

test('key bursts are checked before dispatch so the observation survives a refusal',()=>{
 const refused=keys=>assert.throws(()=>checkKeyBurst(keys),e=>e.code==='bad_keys',keys);
 refused('w:9000,w+a:6100');
 refused(Array.from({length:33},()=>'w:10').join(','));
 refused('w:12x');refused('w+:100');refused('esc:50');refused('w+ctrl:50');refused('ALT:50');
 for(const ok of ['w:1200,w+a:800,none:200','w + a:4999,none:1','enter','ctrl+a',undefined])assert.doesNotThrow(()=>checkKeyBurst(ok),String(ok));
 assert.throws(()=>checkKeyBurst('w:9000,w+a:6100'),/15100 ms/);
 // Virtual gamepad controls pass the shape check; the host checks their values.
 for(const ok of ['pad.rt=0.8+pad.lx=-0.5:800,none:100','w+pad.a:200','PAD.LT:50'])assert.doesNotThrow(()=>checkKeyBurst(ok),ok);
 refused('w=1:10');refused('w.a:10');refused('pad.a+esc:10');
});

// The live failure: a fresh controller starts under the orphan Stop and the
// agent calls ready. This goes through Runtime.ready, not the helper directly.
test('windows orphan Stop: ready on a fresh controller settles it',{skip:process.platform!=='win32'},async()=>{
 const {Runtime}=await import('../server/runtime.mjs');const {EventEmitter}=await import('node:events');
 const {dir,file}=fixture();const taskFile=path.join(dir,'task-state.json');fs.writeFileSync(taskFile,JSON.stringify({schema:1,open:false}));
 const guardian=new EventEmitter();guardian.send=()=>{};guardian.request=async()=>({state:'stopped',controls_visible:true});
 const r=new Runtime({guardian,driver:{async abort(){}},sessions:{register(){}},latchFile:file,taskFile});
 try{
  assert.equal(r.lastControlReason,'guardian_stop_unconfirmed');
  const ready=await r.ready();
  assert.equal(ready.prior_stop_check,undefined,JSON.stringify(ready));
  assert.equal(ready.prior_cleanup_verified,true,JSON.stringify(ready));
  assert.equal(readStopLatch(file).value,'stopped');
 }finally{fs.rmSync(dir,{recursive:true,force:true});try{fs.rmSync(r.guardFile,{force:true});fs.rmSync(r.guardFile+'.inputs',{force:true});}catch{}}
});

// The loop seen on the live install: a task opened by this controller, then an
// unconfirmed Stop from an exited controller arrives. ready refuses while the
// task is open and points to end; end (no input was sent) settles it.
test('windows orphan Stop: an open task that sent nothing ends and clears it',{skip:process.platform!=='win32'},async()=>{
 const {Runtime}=await import('../server/runtime.mjs');const {EventEmitter}=await import('node:events');
 const dir=fs.mkdtempSync(path.join(testDirectory('tmp'),'win-orphan-open-')),file=path.join(dir,'emergency.stop'),taskFile=path.join(dir,'task-state.json');
 fs.writeFileSync(taskFile,JSON.stringify({schema:1,open:false}));
 const guardian=new EventEmitter();guardian.send=()=>{};let native='idle';guardian.request=async()=>({state:native,controls_visible:true});
 const r=new Runtime({guardian,driver:{async abort(){}},sessions:{register(){}},latchFile:file,taskFile});
 try{
  const first=await r.ready();assert.equal(r.taskOpen,true,JSON.stringify(first));
  const state=path.join(dir,guard);
  fs.writeFileSync(state,'stopped|f8508f75-a993-41d2-9a7c-87260917a431|639314915196000000||9374727|');fs.writeFileSync(state+'.inputs','');
  fs.writeFileSync(state+'.watchdog','2147483628|639314893564519174');fs.writeFileSync(state+'.workers','2147483624:639314909183676709\n');
  persistRecoveryStop(file,guard,{unconfirmed:true,nonce:'6'.repeat(32)});native='stopped';guardian.emit('state','stopped','human_stop');
  assert.equal(r.lastControlReason,'guardian_stop_unconfirmed');
  const refused=await r.ready();
  assert.equal(refused.error.code,'guardian_stop_unconfirmed');assert.equal(refused.prior_stop_check,'A task is open');assert.equal(refused.next_action,'end_unsent_task',JSON.stringify(refused));
  const ended=await r.finish();assert.equal(ended.ended,true);assert.equal(r.lastControlReason,'prior_cleanup_verified');
  assert.equal(readStopLatch(file).value,'stopped');assert.equal(!!readStopLatch(file).unconfirmed,false);
  const again=await r.ready();assert.notEqual(again.error?.code,'guardian_stop_unconfirmed',JSON.stringify(again));
 }finally{fs.rmSync(dir,{recursive:true,force:true});try{fs.rmSync(r.guardFile,{force:true});fs.rmSync(r.guardFile+'.inputs',{force:true});}catch{}}
});

test('windows orphan Stop: an open task that sent input is not pointed to end and end refuses',{skip:process.platform!=='win32'},async()=>{
 const {Runtime}=await import('../server/runtime.mjs');const {EventEmitter}=await import('node:events');
 const dir=fs.mkdtempSync(path.join(testDirectory('tmp'),'win-orphan-sent-')),file=path.join(dir,'emergency.stop'),taskFile=path.join(dir,'task-state.json');
 fs.writeFileSync(taskFile,JSON.stringify({schema:1,open:false}));
 const guardian=new EventEmitter();guardian.send=()=>{};let native='idle';guardian.request=async()=>({state:native,controls_visible:true});
 const r=new Runtime({guardian,driver:{async abort(){}},sessions:{register(){}},latchFile:file,taskFile});
 try{
  await r.ready();r.dispatchStarted=true;
  const state=path.join(dir,guard);
  fs.writeFileSync(state,'stopped|x|1||1|');fs.writeFileSync(state+'.inputs','');fs.writeFileSync(state+'.watchdog','2147483628|1');fs.writeFileSync(state+'.workers','2147483624:1\n');
  persistRecoveryStop(file,guard,{unconfirmed:true,nonce:'7'.repeat(32)});native='stopped';guardian.emit('state','stopped','human_stop');
  const refused=await r.ready();assert.equal(refused.next_action,'inspect_diagnostics');
  await assert.rejects(()=>r.finish(),e=>e.code==='guardian_stop_unconfirmed');
  assert.equal(readStopLatch(file).unconfirmed,true);
 }finally{fs.rmSync(dir,{recursive:true,force:true});try{fs.rmSync(r.guardFile,{force:true});fs.rmSync(r.guardFile+'.inputs',{force:true});}catch{}}
});
