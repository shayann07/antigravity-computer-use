import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';import path from 'node:path';
import {testDirectory} from './paths.mjs';
import {recordUnaskedStop,writeMacControllerMarker,macStopSettles,priorMacCleanupVerified,priorUndispatchedCleanupVerified,priorMacActiveActorsGone,macProcessStartSeconds,persistRecoveryStop,settlePriorStop,readStopLatch} from '../server/recovery.mjs';

// A guardian killed mid-task leaves "active" in its state file. On macOS that
// settles a stuck Stop only when every recorded actor is gone (by pid and
// recorded start time) and the input ledger is a plain file holding the empty
// ledger. Settling writes an ordinary "stopped" and never resumes the task.
const guard='guard-101-12345678-1234-1234-1234-123456789abc.state';
const EMPTY='{"keys":[],"buttons":[]}';
const ACTIVE='active|f156be59-b6d6-4aef-80ae-b6a5a4c41cc2|639304299518480000|aWQ=|21420859|0|';
const gone=()=>{throw Object.assign(Error('gone'),{code:'ESRCH'});};
const liveOnly=pids=>pid=>{if(pids.includes(pid))return true;gone();};
// Recorded start times of the fixture's actors.
const START={guardian:1794832541.463166,watchdog:1794832551.484657,worker:1794832550.474226};
const noStart=()=>{throw Error('start time must not be needed when every pid is gone');};

function fixture(name){
 const dir=fs.mkdtempSync(path.join(testDirectory('tmp'),name)),state=path.join(dir,guard);
 fs.writeFileSync(state,ACTIVE);fs.writeFileSync(state+'.inputs',EMPTY);
 fs.writeFileSync(state+'.guardian',`201|${START.guardian}`);
 fs.writeFileSync(state+'.watchdog',`202|${START.watchdog}`);
 fs.writeFileSync(state+'.worker-203',String(START.worker));
 return {dir,state};
}
const undispatched={guard,open:true,children:[],dispatched:false,watchdogs_complete:true};
const dispatched={guard,open:true,children:[102,103,202],dispatched:true,watchdogs_complete:true};
const checks=[
 ['undispatched',(dir,options)=>priorUndispatchedCleanupVerified(dir,undispatched,{platform:'darwin',...options})],
 ['dispatched',(dir,options)=>priorMacCleanupVerified(dir,dispatched,{platform:'darwin',...options})],
];

test('mac active state: happy path settles when every actor is gone and the ledger is empty',()=>{
 const {dir}=fixture('mac-active-happy-');
 try{for(const [kind,verify] of checks)assert.equal(verify(dir,{probe:gone,startOf:noStart}),true,kind);}
 finally{fs.rmSync(dir,{recursive:true,force:true});}
});

test('mac active state: a reused pid is told apart by its start time, both ways',()=>{
 const {dir,state}=fixture('mac-active-reuse-');
 try{for(const [kind,verify] of checks){
  // A new process now holds the guardian's pid: it started an hour later, so the guardian is gone.
  assert.equal(verify(dir,{probe:liveOnly([201]),startOf:()=>START.guardian+3600}),true,kind+' reused guardian pid');
  // The same process is still alive (start time matches within 2 s): not gone.
  assert.equal(verify(dir,{probe:liveOnly([201]),startOf:()=>START.guardian+1}),false,kind+' live guardian');
  // Live process whose start time cannot be read: not gone.
  assert.equal(verify(dir,{probe:liveOnly([201]),startOf:()=>null}),false,kind+' unknown start');
  // Another user's process (EPERM) at the pid is still identity-checked.
  const eperm=pid=>{if(pid===202)throw Object.assign(Error('perm'),{code:'EPERM'});gone();};
  assert.equal(verify(dir,{probe:eperm,startOf:()=>START.watchdog}),false,kind+' EPERM same start');
  // A task-record child is matched to its marker by pid, so a dispatched
  // task's watchdog is identity-checked by start time as well.
  assert.equal(verify(dir,{probe:eperm,startOf:()=>START.watchdog-600}),true,kind+' EPERM other start');
  // Worker markers carry their start time; a live worker with that start blocks.
  assert.equal(verify(dir,{probe:liveOnly([203]),startOf:()=>START.worker}),false,kind+' live worker');
  assert.equal(verify(dir,{probe:liveOnly([203]),startOf:()=>START.worker+90}),true,kind+' reused worker pid');
  // The controller (the pid in the guard name) has no recorded start time:
  // any live process there blocks, whatever its start time.
  assert.equal(verify(dir,{probe:liveOnly([101]),startOf:()=>1}),false,kind+' controller pid live');
 }
 // Children recorded by a dispatched task have no start time either.
 assert.equal(priorMacCleanupVerified(dir,dispatched,{platform:'darwin',probe:liveOnly([103]),startOf:()=>1}),false,'live child');
 // The plain .workers list is identity-checked too.
 fs.writeFileSync(state+'.workers','204:1794832000.5\n');
 assert.equal(priorMacActiveActorsGone(dir,undispatched,{probe:liveOnly([204]),startOf:()=>1794832000}),false);
 assert.equal(priorMacActiveActorsGone(dir,undispatched,{probe:liveOnly([204]),startOf:()=>1794839000}),true);
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});

test('mac active state: the ledger must exist, be a plain readable file, and be empty',()=>{
 const {dir,state}=fixture('mac-active-ledger-');const ledger=state+'.inputs',other=path.join(dir,'other-empty');
 const reset=()=>{fs.rmSync(ledger,{force:true,recursive:true});fs.writeFileSync(ledger,EMPTY);};
 try{for(const [kind,verify] of checks){
  const ok=()=>verify(dir,{probe:gone,startOf:noStart});
  fs.rmSync(ledger);assert.equal(ok(),false,kind+' missing ledger');reset();
  for(const held of ['{"keys":[42],"buttons":[]}','{"keys":[],"buttons":[0]}','','{"keys":[]}','garbage'])
  {fs.writeFileSync(ledger,held);assert.equal(ok(),false,kind+' ledger '+JSON.stringify(held));}reset();
  fs.writeFileSync(other,EMPTY);fs.rmSync(ledger);fs.linkSync(other,ledger);assert.equal(ok(),false,kind+' hard-linked ledger');fs.rmSync(other);reset();
  if(process.platform!=='win32'){fs.writeFileSync(other,EMPTY);fs.rmSync(ledger);fs.symlinkSync(other,ledger);assert.equal(ok(),false,kind+' symlinked ledger');fs.rmSync(ledger);fs.rmSync(other);reset();}
  fs.rmSync(ledger);fs.mkdirSync(ledger);assert.equal(ok(),false,kind+' directory ledger');reset();
  if(process.platform!=='win32'&&process.getuid?.()!==0){fs.chmodSync(ledger,0o000);assert.equal(ok(),false,kind+' unreadable ledger');fs.chmodSync(ledger,0o600);}
  assert.equal(ok(),true,kind+' restored');
 }}finally{fs.rmSync(dir,{recursive:true,force:true});}
});

test('mac active state: other evidence still fails closed',()=>{
 const {dir,state}=fixture('mac-active-closed-');
 try{for(const [kind,verify] of checks){
  const ok=(options={})=>verify(dir,{probe:gone,startOf:noStart,...options});
  fs.rmSync(state+'.guardian');assert.equal(ok(),false,kind+' missing guardian marker');fs.writeFileSync(state+'.guardian','nonsense');assert.equal(ok(),false,kind+' bad guardian marker');fs.writeFileSync(state+'.guardian',`201|${START.guardian}`);
  fs.writeFileSync(state+'.watchdog','garbage');assert.equal(ok(),false,kind+' bad watchdog marker');fs.writeFileSync(state+'.watchdog',`202|${START.watchdog}`);
  fs.writeFileSync(state+'.worker-203','garbage');assert.equal(ok(),false,kind+' bad worker marker');fs.writeFileSync(state+'.worker-203',String(START.worker));
  fs.writeFileSync(state+'.worker-x1','1');assert.equal(ok(),false,kind+' bad worker name');fs.rmSync(state+'.worker-x1');
  for(const bad of ['active|t|9||9|1|','active|t|9||9|0||extra','active|t|9|','paused|t|9||9|0|']){fs.writeFileSync(state,bad);assert.equal(ok(),false,kind+' '+bad);}
  fs.writeFileSync(state,ACTIVE);assert.equal(ok(),true,kind+' restored');
 }
 // Windows keeps its strict rule: "active" never settles there.
 assert.equal(priorUndispatchedCleanupVerified(dir,undispatched,{platform:'win32',probe:gone,startOf:noStart}),false);
 assert.equal(priorMacCleanupVerified(dir,dispatched,{platform:'win32',probe:gone,startOf:noStart}),false);
 // A dispatched task with complete watchdogs must have left its watchdog marker.
 fs.rmSync(state+'.watchdog');assert.equal(priorMacCleanupVerified(dir,dispatched,{platform:'darwin',probe:gone,startOf:noStart}),false);
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});

test('mac active state: settling writes an ordinary Stop for a human and never resumes the task',()=>{
 const {dir,state}=fixture('mac-active-settle-'),file=path.join(dir,'emergency.stop');
 try{
  persistRecoveryStop(file,guard,{unconfirmed:true,nonce:'b'.repeat(32)});
  assert.throws(()=>settlePriorStop(file,undispatched,{platform:'darwin',probe:liveOnly([201]),startOf:()=>START.guardian}));assert(readStopLatch(file).unconfirmed);
  const before=fs.readFileSync(state,'utf8'),ledger=fs.readFileSync(state+'.inputs','utf8');
  const result=settlePriorStop(file,undispatched,{platform:'darwin',probe:gone,startOf:noStart});
  assert.deepEqual(result,{stopped:true,task_ended:true,next_action:'report_and_wait_for_human',prior_cleanup_verified:true});
  assert.equal(readStopLatch(file).value,'stopped');assert.equal(readStopLatch(file).unconfirmed,false);
  assert.equal(fs.existsSync(file+'.unconfirmed'),false);
  // Read-only towards the old task: its state and ledger are left as found.
  assert.equal(fs.readFileSync(state,'utf8'),before);assert.equal(fs.readFileSync(state+'.inputs','utf8'),ledger);
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});

test('mac process start time is read from the live process',{skip:process.platform!=='darwin'},()=>{
 const start=macProcessStartSeconds(process.pid),expected=Date.now()/1000-process.uptime();
 assert(Math.abs(start-expected)<=2,`${start} vs ${expected}`);
 assert.equal(macProcessStartSeconds(4294967295),null);
});

test('mac orphan Stop: a controller that ended with its guardian settles only on full evidence',async()=>{
 const {settleOrphanMacStop}=await import('../server/recovery.mjs');
 const {dir,state}=fixture('mac-orphan-'),file=path.join(dir,'emergency.stop'),current='guard-999-12345678-1234-1234-1234-123456789abc.state';
 const options=(extra={})=>({currentGuard:current,platform:'darwin',probe:gone,startOf:noStart,...extra});
 try{
  fs.writeFileSync(state,'idle|t|9||9|0|');persistRecoveryStop(file,guard,{unconfirmed:true,nonce:'c'.repeat(32)});
  assert.throws(()=>settleOrphanMacStop(file,options({platform:'win32'})));
  assert.throws(()=>settleOrphanMacStop(file,options({currentGuard:guard})),/context/);
  assert.throws(()=>settleOrphanMacStop(file,options({probe:liveOnly([101])})),/unverified/);
  assert.throws(()=>settleOrphanMacStop(file,options({probe:liveOnly([201]),startOf:()=>START.guardian})),/unverified/);
  fs.writeFileSync(state+'.inputs','{"keys":[42],"buttons":[]}');assert.throws(()=>settleOrphanMacStop(file,options()),/unverified/);fs.writeFileSync(state+'.inputs',EMPTY);
  fs.writeFileSync(state,'idle|t|9||9|1|');assert.throws(()=>settleOrphanMacStop(file,options()),/unverified/);fs.writeFileSync(state,'idle|t|9||9|0|');
  assert(readStopLatch(file).unconfirmed);
  // A reused guardian pid (another start time) counts as gone.
  const result=settleOrphanMacStop(file,options({probe:liveOnly([201]),startOf:()=>START.guardian+3600}));
  assert.equal(result.prior_cleanup_verified,true);assert.equal(result.next_action,'report_and_wait_for_human');
  assert.equal(readStopLatch(file).value,'stopped');assert.equal(fs.existsSync(file+'.unconfirmed'),false);
  // An idle guard alone is no proof: a Stop that never reached the controls leaves it idle too.
  assert.equal(result.host_quit_idle,undefined);
  const again=(word,nonce,own)=>{fs.writeFileSync(state,word+'|t|9||9|0|');persistRecoveryStop(file,guard,{unconfirmed:true,nonce});if(own)recordUnaskedStop(file,own);return settleOrphanMacStop(file,options()).host_quit_idle;};
  assert.equal(again('idle','1'.repeat(32),'1'.repeat(32)),true);assert.equal(fs.existsSync(file+'.unasked'),false);
  assert.equal(again('idle','2'.repeat(32),'3'.repeat(32)),undefined,'a record of another Stop');
  assert.equal(again('stopped','4'.repeat(32),'4'.repeat(32)),undefined,'Esc or the bar');
  fs.writeFileSync(state,'stopped|t|9||9|0|');persistRecoveryStop(file,guard,{unconfirmed:true,nonce:'d'.repeat(32)});
  assert.equal(settleOrphanMacStop(file,options()).host_quit_idle,undefined);
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});

test('mac orphan Stop after the host app quit while idle: ready says to run ready again, and that opens the task',{skip:process.platform!=='darwin'},async()=>{
 const {Runtime}=await import('../server/runtime.mjs');const {EventEmitter}=await import('node:events');
 // ready asks the real system, so the guard names a process that has really ended.
 const {spawnSync}=await import('node:child_process');const ended=guard.replace('-101-',`-${spawnSync('/usr/bin/true').pid}-`);
 for(const [word,next,own=true] of [['idle','ready_again'],['stopped','report_and_wait_for_human'],['idle','report_and_wait_for_human',false]]){
  const {dir,state}=fixture('mac-idle-quit-'),file=path.join(dir,'emergency.stop'),taskFile=path.join(dir,'task-state.json');
  try{
   for(const name of fs.readdirSync(dir).filter(n=>/\.(controller|guardian|watchdog)$|worker-/.test(n)))fs.rmSync(path.join(dir,name));
   fs.rmSync(state);fs.rmSync(state+'.inputs');fs.writeFileSync(path.join(dir,ended+'.inputs'),EMPTY);
   fs.writeFileSync(path.join(dir,ended),word+'|t|9||9|0|');persistRecoveryStop(file,ended,{unconfirmed:true,nonce:'e'.repeat(32)});if(own)recordUnaskedStop(file,'e'.repeat(32));fs.writeFileSync(taskFile,JSON.stringify({schema:1,open:false}));
   const guardian=new EventEmitter();guardian.send=()=>{};guardian.request=async()=>({state:'idle',controls_visible:true});
   const r=new Runtime({guardian,driver:{async abort(){}},sessions:{register(){}},latchFile:file,taskFile,guardFile:path.join(dir,'guard-999-12345678-1234-1234-1234-123456789abc.state')});
   const reply=await r.ready();assert.equal(reply.ready,false);assert.equal(reply.next_action,next,JSON.stringify(reply));assert.equal(reply.prior_cleanup_verified,true);
  }finally{fs.rmSync(dir,{recursive:true,force:true});}
 }
});

test('mac stop proof: the controller and children are checked by pid and start time',()=>{
 const {dir,state}=fixture('mac-controller-');const CONTROLLER=1794832500.125;
 try{
  fs.writeFileSync(state+'.controller',`101|${CONTROLLER}`);
  for(const [kind,verify] of checks){
   // The controller's pid now holds a process that started later: reused, so gone.
   assert.equal(verify(dir,{probe:liveOnly([101]),startOf:()=>CONTROLLER+600}),true,kind+' reused controller pid');
   // The controller itself, alive at its recorded start: not gone.
   assert.equal(verify(dir,{probe:liveOnly([101]),startOf:()=>CONTROLLER+1}),false,kind+' live controller');
   assert.equal(verify(dir,{probe:liveOnly([101]),startOf:()=>null}),false,kind+' controller start unreadable');
  }
  // A marker naming another pid than the guard, or a malformed one, fails closed.
  fs.writeFileSync(state+'.controller',`102|${CONTROLLER}`);for(const [kind,verify] of checks)assert.equal(verify(dir,{probe:gone,startOf:noStart}),false,kind+' controller marker for another pid');
  fs.writeFileSync(state+'.controller','101');for(const [kind,verify] of checks)assert.equal(verify(dir,{probe:gone,startOf:noStart}),false,kind+' malformed controller marker');
  fs.rmSync(state+'.controller');
  // A child with a marker is identity-checked by that marker's start time.
  assert.equal(priorMacCleanupVerified(dir,dispatched,{platform:'darwin',probe:liveOnly([202]),startOf:()=>START.watchdog+600}),true,'reused child pid');
  assert.equal(priorMacCleanupVerified(dir,dispatched,{platform:'darwin',probe:liveOnly([202]),startOf:()=>START.watchdog}),false,'live child');
  // Two markers that disagree about one pid fail closed.
  fs.writeFileSync(state+'.worker-202','1794832000.5');assert.equal(priorMacCleanupVerified(dir,dispatched,{platform:'darwin',probe:gone,startOf:noStart}),false,'conflicting markers');
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});

test('mac stop proof: idle and stopped guards use the same proof, and only settle to stopped',()=>{
 const {dir,state}=fixture('mac-proof-states-');const record={guard,children:[],dispatched:false,watchdogs_complete:false};
 try{
  for(const ok of ['idle|t|9||9|0|','stopped||0||0|0','active|t|9||9|0|'])
  {fs.writeFileSync(state,ok);assert.equal(macStopSettles(dir,record,{probe:gone,startOf:noStart}),true,ok);}
  for(const bad of ['idle|t|9||9|1|','paused|t|9||9|0|','idle||0|','stopped|t|9||9|0||x|y'])
  {fs.writeFileSync(state,bad);assert.equal(macStopSettles(dir,record,{probe:gone,startOf:noStart}),false,bad);}
  // A guard the guardian never wrote (four fields) settles only for an undispatched task.
  fs.writeFileSync(state,'idle||0|');assert.equal(macStopSettles(dir,record,{undispatched:true,probe:gone,startOf:noStart}),true);
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});

test('mac controller marker records the pid with the ps start time, once',()=>{
 const dir=fs.mkdtempSync(path.join(testDirectory('tmp'),'mac-controller-marker-')),file=path.join(dir,guard);
 try{
  assert.equal(writeMacControllerMarker(file,{pid:101,startOf:()=>1794832500.125}),true);
  assert.equal(fs.readFileSync(file+'.controller','utf8'),'101|1794832500.125000');
  assert.throws(()=>writeMacControllerMarker(file,{pid:101,startOf:()=>1}));
  assert.equal(writeMacControllerMarker(path.join(dir,'other'),{pid:101,startOf:()=>null}),false);
  assert.equal(fs.existsSync(path.join(dir,'other.controller')),false);
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});

test('mac: only a Stop the service gave itself while idle is recorded as asked by nobody; a requested Stop erases it',async()=>{
 const {Runtime}=await import('../server/runtime.mjs');const {EventEmitter}=await import('node:events');
 for(const [name,extra,calls,recorded] of [
  ['ownership lost while idle',{},[{ownershipLost:true}],true],
  ['requested Stop',{},[{}],false],
  ['ownership lost, then a requested Stop',{},[{ownershipLost:true},{}],false],
  ['requested Stop, then ownership lost',{},[{},{ownershipLost:true}],false],
  ['ownership lost with a task open',{taskOpen:true},[{ownershipLost:true}],false],
  ['Windows',{platform:'win32'},[{ownershipLost:true}],false]]) for(const together of [false,true]){
  const {dir}=fixture('mac-unasked-'),file=path.join(dir,'emergency.stop');
  try{
   const guardian=new EventEmitter();guardian.requiresStopAcknowledgement=true;guardian.send=()=>false;guardian.stopAcknowledged=async()=>{throw Error('controls gone');};
   const r=new Runtime({guardian,driver:{inputMayBeHeld:false,async abort(){}},sessions:{register(){}},latchFile:file,taskFile:null,guardFile:path.join(dir,guard)});
   r.platform='darwin';Object.assign(r,extra);
   if(together)await Promise.allSettled(calls.map(c=>r.stop(c)));else for(const c of calls)await r.stop(c).catch(()=>{});
   assert.equal(readStopLatch(file)?.unconfirmed,true,name);assert.equal(fs.existsSync(file+'.unasked'),recorded,name+(together?' (together)':''));
  }finally{fs.rmSync(dir,{recursive:true,force:true});}
 }
});

test('mac: shutting down keeps the record of an unasked Stop, and never makes one',async()=>{
 const {Runtime}=await import('../server/runtime.mjs');const {EventEmitter}=await import('node:events');
 for(const [first,recorded] of [[{ownershipLost:true},true],[{},false]]){
  const {dir}=fixture('mac-unasked-close-'),file=path.join(dir,'emergency.stop');
  try{
   const guardian=new EventEmitter();guardian.requiresStopAcknowledgement=true;guardian.send=()=>false;guardian.stopAcknowledged=async()=>{throw Error('controls gone');};guardian.close=async()=>{};
   const r=new Runtime({guardian,driver:{inputMayBeHeld:false,async abort(){}},sessions:{register(){},close(){}},latchFile:file,taskFile:null,guardFile:path.join(dir,guard)});
   r.platform='darwin';await r.stop(first).catch(()=>{});await r.close().catch(()=>{});
   assert.equal(readStopLatch(file).unconfirmed,true);assert.equal(fs.existsSync(file+'.unasked'),recorded);
  }finally{fs.rmSync(dir,{recursive:true,force:true});}
 }
});

test('mac: a stop command that finds no service still erases the record of an unasked Stop',{skip:process.platform!=='darwin'},async()=>{
 const {spawnSync}=await import('node:child_process');const {fileURLToPath}=await import('node:url');
 const {dir}=fixture('mac-unasked-cold-'),file=path.join(dir,'emergency.stop');
 try{
  persistRecoveryStop(file,guard,{unconfirmed:true,nonce:'f'.repeat(32)});recordUnaskedStop(file,'f'.repeat(32));
  const run=command=>spawnSync(process.execPath,[fileURLToPath(new URL('../scripts/desktop.mjs',import.meta.url)),command],{encoding:'utf8',env:{...process.env,AGCU_DATA_DIR:dir}});
  run('status');assert.equal(fs.existsSync(file+'.unasked'),true);
  assert.match(run('stop').stdout,/no_session/);assert.equal(fs.existsSync(file+'.unasked'),false);assert.equal(readStopLatch(file).unconfirmed,true);
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});
