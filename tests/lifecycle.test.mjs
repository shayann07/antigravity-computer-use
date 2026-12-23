import {testDirectory} from './paths.mjs';
import test from 'node:test';import assert from 'node:assert/strict';import {EventEmitter} from 'node:events';
import {Runtime,appKey} from '../server/runtime.mjs';
import {Driver} from '../server/driver.mjs';
import fs from 'node:fs';import path from 'node:path';
import {spawn} from 'node:child_process';
import {storageOperation} from '../server/storage.mjs';
import {priorWindowsCleanupVerified,persistRecoveryStop,readStopLatch,windowsProcessStartTicks} from '../server/recovery.mjs';
function fixture(){
 const guardian=new EventEmitter();guardian.messages=[];guardian.send=m=>guardian.messages.push(m);guardian.request=async m=>{guardian.messages.push(m);return {state:'stopped',controls_visible:true};};guardian.close=()=>{};guardian.pid=998;
 const driver={abortCalls:0,async abort(){this.abortCalls++;},info:{pid:999}};
 const sessions={register(){},close(){}};
 return new Runtime({guardian,driver,sessions});
}
test('status is read-only after end and ready reports when it starts a new task',async()=>{
 const r=fixture();r.guardian.request=async()=>({state:'idle',controls_visible:true});
 const first=await r.ready();assert.equal(first.task_started,true);assert.equal(first.task_open,true);
 assert.equal((await r.ready()).task_started,false);
 await r.finish();for(let n=0;n<2;n++)assert.equal(r.status().task_open,false);
 const next=await r.ready();assert.equal(next.task_started,true);assert.equal(next.task_open,true);
});
test('task reservation survives controller replacement until confirmed End',async()=>{
 const dir=fs.mkdtempSync(path.join(testDirectory('tmp'),'agcu-task-state-')),file=path.join(dir,'task-state.json');
 const make=()=>{const guardian=new EventEmitter();guardian.send=()=>{};return new Runtime({guardian,driver:{async abort(){}},sessions:{register(){},close(){}},taskFile:file});};
 try{
  const first=make();first.beginTask();const marker=JSON.parse(fs.readFileSync(file));assert.equal(marker.open,true);assert.equal(marker.guard,path.basename(first.guardFile));
  const restarted=make();assert.equal(restarted.priorGuard,marker.guard);assert.notEqual(restarted.priorGuard,path.basename(restarted.guardFile));assert.equal(restarted.status().task_open,true);assert.equal(restarted.status().recovered_task,true);
  await assert.rejects(restarted.grant(1),e=>e.code==='recovered_task_requires_end');
  await assert.rejects(restarted.action('clipboard',{}),e=>e.code==='recovered_task_requires_end');
  await assert.rejects(restarted.launch({app:'example'}),e=>e.code==='recovered_task_requires_end');
  let observed=false;restarted.grant=async(_hwnd,_reason,options)=>{observed=options.observationOnly;throw Error('observation probe');};
  await assert.rejects(restarted.observe({hwnd:1}),/observation probe/);assert.equal(observed,true);
  await restarted.finish({preserveTask:true});assert.equal(JSON.parse(fs.readFileSync(file)).open,true);
  await assert.rejects(restarted.finish(),e=>e.code==='recovered_cleanup_unverified');assert.equal(restarted.status().recovered_task,true);assert.equal(JSON.parse(fs.readFileSync(file)).open,true);assert.equal(make().status().task_open,true);
  for(const invalid of ['{broken',JSON.stringify({schema:1,open:true,guard:'../../outside'})]){fs.writeFileSync(file,invalid);assert.throws(()=>make(),e=>e.code==='task_state_invalid');}
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});
test('task reservation write failure remains closed to actions and updates',()=>{
 const r=fixture();const dir=fs.mkdtempSync(path.join(testDirectory('tmp'),'agcu-task-fail-'));r.taskFile=path.join(dir,'missing','state.json');
 try{for(let i=0;i<2;i++)assert.throws(()=>r.beginTask(),e=>e.code==='task_state_write_failed');assert.equal(r.status().task_open,true);assert.equal(r.taskDurable,false);}
 finally{fs.rmSync(dir,{recursive:true,force:true});}
});
test('task startup creates an empty ledger and never overwrites held input evidence',async()=>{
 const dir=fs.mkdtempSync(path.join(testDirectory('tmp'),'agcu-empty-ledger-')),r=fixture();r.taskFile=path.join(dir,'task-state.json');r.guardFile=path.join(dir,path.basename(r.guardFile));const ledger=r.guardFile+'.inputs';
 try{
  r.beginTask();const expected=process.platform==='darwin'?'{"keys":[],"buttons":[]}':'';assert.equal(fs.readFileSync(ledger,'utf8'),expected);await r.finish();
  const held=process.platform==='darwin'?'{"keys":[42],"buttons":[]}':'k:65:0:0';fs.writeFileSync(ledger,held);
  assert.throws(()=>r.beginTask(),e=>e.code==='task_state_write_failed');assert.equal(fs.readFileSync(ledger,'utf8'),held);assert.equal(r.status().task_open,true);
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});
test('passive production runtime initializes its ledger without starting controls',async t=>{
 const dir=fs.mkdtempSync(path.join(testDirectory('tmp'),'agcu-passive-ledger-'));const previous={data:process.env.AGCU_DATA_DIR,plugin:process.env.CU_PLUGIN_DATA,claude:process.env.CLAUDE_PLUGIN_DATA};let runtime;
 try{
  try{storageOperation('data',dir);}catch(error){if(['storage_unsafe_ancestor','insecure_storage_ancestor','storage_permissions_conflict'].includes(error.code)){t.skip('native private storage qualification refused: '+error.code);return;}throw error;}
  process.env.AGCU_DATA_DIR=dir;delete process.env.CU_PLUGIN_DATA;delete process.env.CLAUDE_PLUGIN_DATA;
  runtime=new Runtime();assert.equal(runtime.state,'idle');assert.equal(runtime.guardian.proc,undefined);const data=fs.readFileSync(runtime.guardFile+'.inputs','utf8');
  if(process.platform==='darwin')assert.deepEqual(JSON.parse(data),{keys:[],buttons:[]});else assert.equal(data,'');
  await runtime.close();runtime=null;
 }finally{
  if(runtime)await runtime.close();for(const [name,value] of [['AGCU_DATA_DIR',previous.data],['CU_PLUGIN_DATA',previous.plugin],['CLAUDE_PLUGIN_DATA',previous.claude]]){if(value===undefined)delete process.env[name];else process.env[name]=value;}fs.rmSync(dir,{recursive:true,force:true});
 }
});
test('recovered End closes only after old Windows ledger and native processes verify',{skip:process.platform!=='win32'},async t=>{
 const dir=fs.mkdtempSync(path.join(testDirectory('tmp'),'verified-prior-')),file=path.join(dir,'task-state.json'),guard='guard-2147483647-12345678-1234-1234-1234-123456789abc.state';
 try{
  try{storageOperation('data',dir);}catch(error){if(['storage_unsafe_ancestor','insecure_storage_ancestor','storage_permissions_conflict'].includes(error.code)){t.skip('native private storage qualification refused: '+error.code);return;}throw error;}
  fs.writeFileSync(file,JSON.stringify({schema:1,open:true,guard,children:[2147483645,2147483646,2147483644],dispatched:true,watchdogs_complete:true}));fs.writeFileSync(path.join(dir,guard),'stopped||0|');fs.writeFileSync(path.join(dir,guard+'.watchdog'),'2147483644|12345');fs.writeFileSync(path.join(dir,guard+'.inputs'),'');
  const guardian=new EventEmitter();guardian.send=()=>{};const r=new Runtime({guardian,driver:{async abort(){}},sessions:{register(){},close(){},async clearVerifiedStale(pid){assert.equal(pid,2147483647);}},taskFile:file});
  assert.equal(r.status().recovered_task,true);assert.equal((await r.finish()).ended,true);assert.equal(r.status().task_open,false);assert.equal(JSON.parse(fs.readFileSync(file)).open,false);
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});
test('recovered End closes a prior task that never dispatched input only when its owner is gone and its ledger is empty',{skip:process.platform!=='win32'},async t=>{
 const dir=fs.mkdtempSync(path.join(testDirectory('tmp'),'undispatched-prior-')),file=path.join(dir,'task-state.json');
 const deadGuard='guard-2147483647-12345678-1234-1234-1234-123456789abc.state',liveGuard=`guard-${process.pid}-12345678-1234-1234-1234-123456789abd.state`;
 const restart=()=>{const guardian=new EventEmitter();guardian.send=()=>{};return new Runtime({guardian,driver:{async abort(){}},sessions:{register(){},close(){},async clearVerifiedStale(pid){assert.equal(pid,2147483647);}},taskFile:file});};
 const write=(record,inputs='')=>{fs.writeFileSync(file,JSON.stringify({schema:1,open:true,watchdogs_complete:true,...record}));fs.writeFileSync(path.join(dir,record.guard),'idle||0|');if(inputs!==null)fs.writeFileSync(path.join(dir,record.guard+'.inputs'),inputs);};
 try{
  try{storageOperation('data',dir);}catch(error){if(['storage_unsafe_ancestor','insecure_storage_ancestor','storage_permissions_conflict'].includes(error.code)){t.skip('native private storage qualification refused: '+error.code);return;}throw error;}
  // Missing dispatch evidence is not proof that no input was sent.
  write({guard:deadGuard,children:[]});await assert.rejects(restart().finish(),e=>e.code==='recovered_cleanup_unverified');assert.equal(JSON.parse(fs.readFileSync(file)).open,true);
  // Recorded native workers mean dispatch may have started.
  write({guard:deadGuard,children:[2147483645],dispatched:false});await assert.rejects(restart().finish(),e=>e.code==='recovered_cleanup_unverified');
  // A non-empty input ledger is held-input evidence.
  write({guard:deadGuard,children:[],dispatched:false},'k:65:0:0');await assert.rejects(restart().finish(),e=>e.code==='recovered_cleanup_unverified');
  // A live owner could still dispatch after this check.
  write({guard:liveGuard,children:[],dispatched:false});const live=restart();assert.equal((await live.ready()).next_action,'inspect_prior_input_cleanup');await assert.rejects(live.finish(),e=>e.code==='recovered_cleanup_unverified');assert.equal(JSON.parse(fs.readFileSync(file)).open,true);
  write({guard:deadGuard,children:[],dispatched:false});const r=restart();assert.equal(r.status().recovered_task,true);
  const advice=await r.ready();assert.equal(advice.ready,false);assert.equal(advice.next_action,'end_recovered_task');assert.equal(advice.replay_allowed,false);assert.equal(JSON.parse(fs.readFileSync(file)).open,true);
  assert.equal((await r.finish()).ended,true);assert.equal(r.status().task_open,false);assert.equal(JSON.parse(fs.readFileSync(file)).open,false);
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});
test('recovered End waits for actual prior process exits and preserves Stop',{skip:process.platform!=='win32',timeout:30000},async t=>{
 const dir=fs.mkdtempSync(path.join(testDirectory('tmp'),'prior-processes-')),file=path.join(dir,'task-state.json'),latch=path.join(dir,'emergency.stop');let children=[],controller;
 const previous={data:process.env.AGCU_DATA_DIR,plugin:process.env.CU_PLUGIN_DATA,claude:process.env.CLAUDE_PLUGIN_DATA};
 try{
  try{storageOperation('data',dir);}catch(error){if(['storage_unsafe_ancestor','insecure_storage_ancestor','storage_permissions_conflict'].includes(error.code)){t.skip('native private storage qualification refused: '+error.code);return;}throw error;}
  process.env.AGCU_DATA_DIR=dir;delete process.env.CU_PLUGIN_DATA;delete process.env.CLAUDE_PLUGIN_DATA;
  children=Array.from({length:3},()=>{const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore',windowsHide:true});child.done=new Promise(resolve=>child.once('close',resolve));return child;});
  assert(children.every(child=>Number.isSafeInteger(child.pid)&&child.pid>0));
  const script=`import fs from 'node:fs';import {EventEmitter} from 'node:events';import {Runtime} from ${JSON.stringify(new URL('../server/runtime.mjs',import.meta.url).href)};const guardian=new EventEmitter();guardian.pid=Number(process.argv[2]);guardian.send=()=>{};const driver={info:{pid:Number(process.argv[3])},async abort(){}};const r=new Runtime({guardian,driver,sessions:{register(){},close(){}},taskFile:process.argv[1]});r.beginTask();fs.writeFileSync(r.guardFile,'stopped||0|');fs.writeFileSync(r.guardFile+'.watchdog',process.argv[4]+'|'+process.argv[5]);fs.writeFileSync(r.guardFile+'.inputs','');r.recordDispatch();console.log('recorded');setInterval(()=>{},1000);`;
  controller=spawn(process.execPath,['--input-type=module','-e',script,file,...children.map(child=>String(child.pid)),String(windowsProcessStartTicks(children[2].pid))],{env:process.env,stdio:['ignore','pipe','pipe'],windowsHide:true});let output='',errors='';controller.stdout.on('data',x=>output+=x);controller.stderr.on('data',x=>errors+=x);controller.done=new Promise(resolve=>controller.once('close',resolve));
  const until=Date.now()+15000;while(!output.includes('recorded')&&controller.exitCode===null&&Date.now()<until)await new Promise(resolve=>setTimeout(resolve,20));assert(output.includes('recorded'),errors);controller.kill();await controller.done;
  fs.writeFileSync(latch,'stopped');const guardian=new EventEmitter();guardian.send=()=>{};const r=new Runtime({guardian,driver:{async abort(){}},sessions:{register(){},close(){},async clearVerifiedStale(pid){assert.equal(pid,controller.pid);}},taskFile:file,latchFile:latch});
  await assert.rejects(r.finish(),e=>e.code==='recovered_cleanup_unverified');assert.equal(JSON.parse(fs.readFileSync(file)).open,true);
  for(const child of children.slice(0,2)){child.kill();await child.done;}await assert.rejects(r.finish(),e=>e.code==='recovered_cleanup_unverified');
  children[2].kill();await children[2].done;const ledger=path.join(dir,JSON.parse(fs.readFileSync(file)).guard+'.inputs');fs.writeFileSync(ledger,'k:65:0:0');
  await assert.rejects(r.finish(),e=>e.code==='recovered_cleanup_unverified');assert.equal(JSON.parse(fs.readFileSync(file)).open,true);
  // Fixture evidence only: do not invoke a native input-release helper here.
  fs.writeFileSync(ledger,'');
  // A ChildProcess close event does not guarantee Windows has already removed
  // its process identity. Wait for the exact predicate used by the runtime;
  // do not retry input, weaken the predicate, or mark cleanup verified early.
  const record=JSON.parse(fs.readFileSync(file)),cleanupDeadline=performance.now()+5000;
  while(!priorWindowsCleanupVerified(dir,record)&&performance.now()<cleanupDeadline)await new Promise(resolve=>setTimeout(resolve,25));
  // End performs its own native storage probe. That probe can reuse a released
  // fixture PID; assert the authoritative End boundary, not a stale predicate
  // separated from it by spawning another helper.
  let ended,cleanupError;const endDeadline=performance.now()+5000;
  do {try{ended=await r.finish();break;}catch(error){cleanupError=error;if(error.code!=='recovered_cleanup_unverified')throw error;await new Promise(resolve=>setTimeout(resolve,25));}}while(performance.now()<endDeadline);
  assert.equal(ended?.ended,true,cleanupError?.message);assert.equal(r.state,'stopped');assert.equal(fs.readFileSync(latch,'utf8'),'stopped');assert.equal(JSON.parse(fs.readFileSync(file)).open,false);
 }finally{
  if(controller&&controller.exitCode===null&&controller.signalCode===null)controller.kill();if(controller)await controller.done;
  for(const child of children){if(child.exitCode===null&&child.signalCode===null)child.kill();await child.done;}
  for(const [name,value] of [['AGCU_DATA_DIR',previous.data],['CU_PLUGIN_DATA',previous.plugin],['CLAUDE_PLUGIN_DATA',previous.claude]]){if(value===undefined)delete process.env[name];else process.env[name]=value;}
  fs.rmSync(dir,{recursive:true,force:true});
 }
});
test('native process identities are persisted before dispatch and retained across restart',async()=>{
 const dir=fs.mkdtempSync(path.join(testDirectory('tmp'),'agcu-task-children-')),file=path.join(dir,'task-state.json');const r=fixture();r.taskFile=file;
 try{
  r.guardFile=path.join(dir,path.basename(r.guardFile));fs.writeFileSync(r.guardFile+'.watchdog','104|123');
  r.beginTask();r.guardian.pid=111;r.driver.info={pid:222};r.recordDispatch();let saved=JSON.parse(fs.readFileSync(file));assert.equal(saved.dispatched,true);assert.equal(saved.watchdogs_complete,true);assert.deepEqual(saved.children,[111,222,104]);assert.equal(saved.guard,path.basename(r.guardFile));
  r.driver.info.pid=333;fs.writeFileSync(r.guardFile+'.watchdog','105|124');r.recordDispatch();saved=JSON.parse(fs.readFileSync(file));assert.deepEqual(saved.children,[111,222,104,333,105]);
  const before=fs.readFileSync(file,'utf8');r.driver.info.pid=undefined;assert.throws(()=>r.recordDispatch(),e=>e.code==='task_process_identity_unavailable');assert.equal(fs.readFileSync(file,'utf8'),before);
  const guardian=new EventEmitter();guardian.send=()=>{};const restarted=new Runtime({guardian,driver:{async abort(){}},sessions:{register(){},close(){}},taskFile:file});assert.deepEqual(restarted.priorChildren,[111,222,104,333,105]);assert.equal(restarted.priorDispatched,true);await assert.rejects(restarted.finish(),e=>e.code==='recovered_cleanup_unverified');
  r.driver.info.pid=333;fs.unlinkSync(r.guardFile+'.watchdog');r.recordDispatch();assert.equal(JSON.parse(fs.readFileSync(file)).watchdogs_complete,false);
  fs.writeFileSync(r.guardFile+'.watchdog','106|125');r.recordDispatch();assert.equal(JSON.parse(fs.readFileSync(file)).watchdogs_complete,false);
  await r.finish();r.beginTask();const next=JSON.parse(fs.readFileSync(file));assert.equal(next.dispatched,false);assert.equal(next.watchdogs_complete,true);assert.deepEqual(next.children,[]);
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});
test('End keeps task open and Stop latched until held-input release succeeds',async()=>{
 const dir=fs.mkdtempSync(path.join(testDirectory('tmp'),'agcu-end-cleanup-')),taskFile=path.join(dir,'task-state.json'),latchFile=path.join(dir,'emergency.stop');
 const guardian=new EventEmitter();guardian.send=()=>{};guardian.close=async()=>{};
 const driver=new Driver();let releases=0,confirmed=false;driver.releaseHeldInputs=async()=>{releases++;return confirmed;};
 const r=new Runtime({guardian,driver,sessions:{register(){},close(){}},taskFile,latchFile});driver.onEvent=event=>{if(event.event==='input_cleanup_failed')r.stop().catch(()=>{});};
 try{
  r.beginTask();r.state='active';driver.inputMayBeHeld=true;
  for(let n=0;n<2;n++){await assert.rejects(r.finish(),e=>e.code==='input_cleanup_failed');assert.equal(r.state,'stopped');assert.equal(driver.inputMayBeHeld,true);assert.equal(JSON.parse(fs.readFileSync(taskFile)).open,true);}
  assert.equal(fs.readFileSync(latchFile,'utf8'),'stopped');assert.equal(releases,2);
  confirmed=true;const ended=await r.finish();assert.equal(ended.ended,true);assert.equal(r.state,'stopped');assert.equal(driver.inputMayBeHeld,false);assert.equal(JSON.parse(fs.readFileSync(taskFile)).open,false);assert.equal(fs.readFileSync(latchFile,'utf8'),'stopped');assert.equal(releases,3);
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});
test('ready prioritizes previous input cleanup over re-arm without starting controls',async()=>{
 const r=fixture();let requests=0;r.taskOpen=true;r.taskDurable=true;r.recoveredTask=true;r.guardian.request=async()=>{requests++;return {state:'idle',controls_visible:true};};
 for(const state of ['idle','paused','stopped']){r.state=state;const ready=await r.ready();assert.equal(ready.ready,false);assert.equal(ready.recovered_task,true);assert.equal(ready.next_action,'inspect_prior_input_cleanup');assert.equal(ready.error.code,'recovered_cleanup_unverified');assert.equal(ready.replay_allowed,false);assert.equal(r.taskOpen,true);assert.equal(requests,0);}
});
test('durable unconfirmed Stop remains distinct across controller restart',async()=>{
 const dir=fs.mkdtempSync(path.join(testDirectory('tmp'),'agcu-unconfirmed-restart-')),latch=path.join(dir,'emergency.stop');fs.writeFileSync(latch,'unconfirmed:fixture');let requests=0;
 const guardian=new EventEmitter();guardian.send=()=>{};guardian.request=async()=>{requests++;return {state:'stopped',controls_visible:true};};
 const r=new Runtime({guardian,driver:{async abort(){}},sessions:{register(){}},latchFile:latch});
 try{assert.equal(r.state,'stopped');assert.equal(r.lastControlReason,'guardian_stop_unconfirmed');const ready=await r.ready();assert.equal(ready.error.code,'guardian_stop_unconfirmed');assert.equal(ready.next_action,process.platform==='darwin'?'inspect_input_cleanup':'inspect_diagnostics');assert.equal(ready.replay_allowed,false);assert.equal(requests,0);guardian.emit('resume','idle','human_resume');assert.equal(r.state,'stopped');}
 finally{fs.rmSync(dir,{recursive:true,force:true});}
});
test('explicit controls lock resume after an unverified restart and refuse Stop failures before starting guardian',async()=>{
 const r=fixture();let requests=0;const ops=[];r.guardian.request=async m=>{requests++;ops.push(m);return {controls_visible:true};};
 r.recoveredTask=true;await assert.rejects(r.showControls(),e=>e.code==='recovered_cleanup_unverified');assert.deepEqual(ops.map(m=>[m.op,m.recovery_locked]),[['show_controls',true],['dismiss_controls',undefined]]);requests=0;
 r.recoveredTask=false;r.state='stopped';r.lastControlReason='guardian_stop_unconfirmed';await assert.rejects(r.showControls(),e=>e.code==='guardian_stop_unconfirmed');
 r.lastControlReason='stop_persistence_failed';await assert.rejects(r.showControls(),e=>e.code==='stop_persistence_failed');
 r.lastControlReason='guard_persistence_failed';await assert.rejects(r.showControls(),e=>e.code==='guard_persistence_failed');assert.equal(requests,0);
 r.lastControlReason='persisted_emergency_stop';assert.equal((await r.showControls()).controls_visible,true);assert.equal(requests,1);assert.equal(r.state,'stopped');
});
test('ready reports unconfirmed cleanup instead of asking for repeated re-arm',async()=>{
 const r=fixture();r.state='stopped';r.lastControlReason='input_cleanup_failed';const ready=await r.ready();assert.equal(ready.ready,false);assert.equal(ready.next_action,'inspect_input_cleanup');assert.equal(r.state,'stopped');
});
test('task reservation remains open after actual controller process termination',{timeout:30000},async()=>{
 const dir=fs.mkdtempSync(path.join(testDirectory('tmp'),'agcu-task-crash-')),file=path.join(dir,'task-state.json');
 const script=`import {Runtime} from ${JSON.stringify(new URL('../server/runtime.mjs',import.meta.url).href)};import {EventEmitter} from 'node:events';const guardian=new EventEmitter();guardian.send=()=>{};const r=new Runtime({guardian,driver:{async abort(){}},sessions:{register(){},close(){}},taskFile:process.argv[1]});r.beginTask();console.log('reserved');setInterval(()=>{},1000);`;
 const child=spawn(process.execPath,['--input-type=module','-e',script,file],{stdio:['ignore','pipe','pipe'],windowsHide:true});let output='',errors='';child.stdout.on('data',x=>output+=x);child.stderr.on('data',x=>errors+=x);
 const closed=new Promise(resolve=>child.once('close',resolve));
 try{
  const until=Date.now()+15000;while(!output.includes('reserved')&&child.exitCode===null&&Date.now()<until)await new Promise(resolve=>setTimeout(resolve,20));
  assert(output.includes('reserved'),errors);child.kill();await closed;
  const guardian=new EventEmitter();guardian.send=()=>{};const restarted=new Runtime({guardian,driver:{async abort(){}},sessions:{register(){},close(){}},taskFile:file});
  const saved=JSON.parse(fs.readFileSync(file));assert(saved.guard);assert.equal(restarted.priorGuard,saved.guard);assert.equal(restarted.status().task_open,true);await assert.rejects(restarted.finish(),e=>e.code==='recovered_cleanup_unverified');assert.equal(JSON.parse(fs.readFileSync(file)).open,true);
 }finally{if(child.exitCode===null&&child.signalCode===null)child.kill();await closed;fs.rmSync(dir,{recursive:true,force:true});}
});
test('emergency stop invalidates grants/frames before awaiting the native worker',async()=>{
 const r=fixture();r.state='active';r.frames.set('old',{});r.grants.set('app',{});const pending=r.stop();assert.equal(r.state,'stopped');assert.equal(r.frames.size,0);assert.equal(r.grants.size,0);await pending;
 await assert.rejects(r.grant(123,'cannot silently regain control'),e=>e.code==='control_stopped');
});
test('stale guardian events cannot undo Stop; the next ready clears a confirmed Stop and starts fresh',async()=>{
 const dir=fs.mkdtempSync(path.join(testDirectory('tmp'),'agcu-stop-event-')),latchFile=path.join(dir,'emergency.stop');const guardian=new EventEmitter();guardian.send=()=>{};guardian.request=async()=>({state:'idle',controls_visible:true});
 const r=new Runtime({guardian,driver:{async abort(){}},sessions:{register(){},close(){}},latchFile});
 try{
  r.state='active';await r.stop();guardian.emit('state','idle','normal_shutdown');guardian.emit('state','active');guardian.emit('resume','idle','human_resume');assert.equal(r.state,'stopped');
  assert(fs.existsSync(latchFile));const ready=await r.ready();assert.equal(ready.ready,true);assert.equal(ready.task_started,true);assert.equal(ready.next_action,'discover_or_launch');assert.equal(r.state,'idle');assert(!fs.existsSync(latchFile),'a confirmed Stop is cleared by the next ready');assert.equal(r.grants.size,0);
  fs.writeFileSync(latchFile,'unconfirmed:'+'a'.repeat(32));r.state='stopped';r.lastControlReason='guardian_stop_unconfirmed';const fenced=await r.ready();assert.equal(fenced.ready,false);assert.equal(fenced.error.code,'guardian_stop_unconfirmed');assert(fs.existsSync(latchFile),'an unconfirmed Stop is never cleared');fs.unlinkSync(latchFile);
  fs.writeFileSync(latchFile,'stopped');r.state='idle';r.stop=async()=>{r.state='stopped';r.lastControlReason='stop_persistence_failed';};const failedReady=await r.ready();assert.equal(failedReady.next_action,'inspect_stop_persistence_without_restart');assert.equal(failedReady.error.code,'stop_persistence_failed');
  r.state='active';assert.throws(()=>r.check(),e=>e.code==='control_stopped');assert.equal(r.state,'stopped');
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});
test('Stop wins over a delayed successful native activation reply',async()=>{
 const dir=fs.mkdtempSync(path.join(testDirectory('tmp'),'agcu-activation-stop-')),latchFile=path.join(dir,'emergency.stop');const guardian=new EventEmitter();guardian.send=()=>{};guardian.prompt=async()=>({allowed:true});
 const r=new Runtime({guardian,driver:{info:{pid:123},async abort(){}},sessions:{register(){},close(){}},latchFile});const app={pid:11,started:'birth',path:'C:/fixture.exe',hwnd:1};r.app=async()=>app;
 guardian.request=async()=>{await r.stop();return {allowed:true};};
 try{await assert.rejects(r.grant(1,'fixture'),e=>e.code==='control_inactive');assert.equal(r.state,'stopped');assert.equal(r.grants.size,0);assert.equal(fs.readFileSync(latchFile,'utf8'),'stopped');}
 finally{fs.rmSync(dir,{recursive:true,force:true});}
});
test('persisted Stop wins over cached grants',async()=>{
 const dir=fs.mkdtempSync(path.join(testDirectory('tmp'),'agcu-latch-race-')),latchFile=path.join(dir,'emergency.stop');const guardian=new EventEmitter();guardian.send=()=>{};
 const r=new Runtime({guardian,driver:{async abort(){}},sessions:{register(){},close(){}},latchFile,permissionMode:'host-managed'});const app={pid:11,started:'birth',path:'C:/fixture.exe',hwnd:1};r.app=async()=>app;
 try{
  r.state='active';r.grants.set(appKey(app),app);fs.writeFileSync(latchFile,'stopped');await assert.rejects(r.grant(1,'fixture'),e=>e.code==='control_stopped');assert.equal(r.state,'stopped');assert.equal(r.grants.size,0);
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});
test('failed Stop persistence keeps the service stopped and refuses shutdown until repaired',async()=>{
 const dir=fs.mkdtempSync(path.join(testDirectory('tmp'),'agcu-stop-write-'));try{
  const r=fixture();r.state='active';r.latchFile=path.join(dir,'missing','emergency.stop');r.frames.set('old',{});r.grants.set('app',{});
  await assert.rejects(r.stop(),e=>e.code==='stop_persistence_failed');assert.equal(r.state,'stopped');assert.equal(r.frames.size,0);assert.equal(r.grants.size,0);assert.equal(r.driver.abortCalls,1);assert.equal(r.lastControlReason,'stop_persistence_failed');
  await assert.rejects(r.close(),e=>e.code==='stop_persistence_failed');assert.equal(r.state,'stopped');
  fs.mkdirSync(path.dirname(r.latchFile));await r.stop();assert.equal(fs.readFileSync(r.latchFile,'utf8'),'stopped');
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});
test('a native Stop event reports a missing latch while keeping control stopped',async()=>{
 const dir=fs.mkdtempSync(path.join(testDirectory('tmp'),'agcu-native-stop-'));const guardian=new EventEmitter();guardian.send=()=>{};const driver={abort:async()=>{}};
 try{const r=new Runtime({guardian,driver,sessions:{register(){},close(){}},latchFile:path.join(dir,'emergency.stop')});r.state='active';guardian.emit('state','stopped','escape');
  assert.equal(r.state,'stopped');assert.equal(r.lastControlReason,'stop_persistence_failed');assert.equal(r.diagnosticError,'stop_persistence_failed');
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});
test('persistence failure does not invite re-arm or launch a guardian from ready',async()=>{
 for(const reason of ['stop_persistence_failed','guard_persistence_failed']){const r=fixture();r.state='stopped';r.lastControlReason=reason;
  const result=await r.ready();assert.equal(result.ready,false);assert.equal(result.next_action,'inspect_stop_persistence_without_restart');assert.equal(result.controls_visible,null);assert.equal(r.guardian.messages.length,0);
  await assert.rejects(r.grant(1),e=>e.code===reason);await assert.rejects(r.launch({app:'anything.exe'}),e=>e.code===reason);assert.equal(r.guardian.messages.length,0);
 }
});
test('normal finish returns idle without requiring host restart',async()=>{
 const r=fixture();r.state='active';r.token='old';r.grants.set('app',{});const result=await r.finish();assert.equal(r.state,'idle');assert.equal(r.token,'');assert.equal(r.grants.size,0);assert.equal(result.restart_required,false);assert.equal(r.guardian.messages[0].op,'end');assert.equal(r.status().control_reason,'completed');r.guardian.emit('state','idle');assert.equal(r.status().control_reason,'completed');
});
test('native human pause notification invalidates cached observations',async()=>{
 const r=fixture();r.state='active';r.frames.set('old',{});r.guardian.emit('state','paused');assert.equal(r.state,'paused');assert.equal(r.frames.size,0);assert.equal(r.driver.abortCalls,1);
});
test('normal end cannot bypass emergency stop or human takeover',async()=>{
 for(const state of ['stopped','paused']) {
  const r=fixture();r.state=state;r.lastControlReason='human_takeover';await r.finish();assert.equal(r.state,state);assert.equal(r.status().control_reason,'human_takeover');
  await assert.rejects(r.grant(123,'end does not restart work'),e=>e.code===(state==='stopped'?'control_stopped':'control_inactive'));
 }
});
test('launch cannot restart a stopped guardian before checking the stop latch',async()=>{
 const r=fixture();r.state='stopped';let starts=0;r.guardian.start=async()=>{starts++;r.state='idle';};
 await assert.rejects(r.launch({app:'nonexistent.exe',reason:'must not silently restart'}),e=>e.code==='control_stopped');assert.equal(starts,0);
});
test('permission authority is fixed at startup and surfaced in status',()=>{
 const r=fixture();assert.equal(r.status().permission_mode,'standalone');
 assert.throws(()=>new Runtime({permissionMode:'turbo-from-model'}),/Invalid startup/);
});



test('Stop survives service replacement until the next ready; ordinary idle shutdown does not create a marker',async()=>{
 const dir=fs.mkdtempSync(path.join(testDirectory('tmp'),'agcu-latch-'));const file=path.join(dir,'emergency.stop');
 const make=()=>{const r=fixture();r.latchFile=file;return r;};
 try {
  const ordinary=make();await ordinary.close();assert(!fs.existsSync(file));
  const stopped=make();await stopped.stop();assert(fs.existsSync(file));await stopped.finish();assert(fs.existsSync(file));
  const guardian=new EventEmitter();guardian.send=()=>{};guardian.request=async()=>({state:'stopped',controls_visible:true});
  const replacement=new Runtime({latchFile:file,guardian,driver:{abort:async()=>{}},sessions:{register(){}}});
  assert.equal(replacement.state,'stopped');await assert.rejects(replacement.grant(1),e=>e.code==='control_stopped');
  assert.equal(replacement.resume,undefined,'there is no Resume');
  assert(fs.existsSync(file),'grant never clears Stop; only ready does');
  // Native controls that still report stopped after the marker is cleared are an old build.
  const old=await replacement.ready();assert.equal(old.ready,false);assert.equal(old.error.code,'native_latch_still_enforced');assert.equal(old.next_action,'native_update_required');
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});
test('a guardian created for a recovered unverified task starts with resume locked',()=>{
 const dir=fs.mkdtempSync(path.join(testDirectory('tmp'),'agcu-recovery-lock-env-')),file=path.join(dir,'task-state.json');const previous=process.env.AGCU_DATA_DIR;process.env.AGCU_DATA_DIR=dir;
 const make=()=>new Runtime({driver:{async abort(){}},sessions:{register(){},close(){}},taskFile:file});
 try{
  fs.writeFileSync(file,JSON.stringify({schema:1,open:false}));assert.equal(make().guardian.env.AGCU_RECOVERY_LOCKED,'0');
  fs.writeFileSync(file,JSON.stringify({schema:1,open:true,guard:'guard-2147483647-12345678-1234-1234-1234-123456789abc.state',children:[],dispatched:false,watchdogs_complete:true}));
  const recovered=make();assert.equal(recovered.status().recovered_task,true);assert.equal(recovered.guardian.env.AGCU_RECOVERY_LOCKED,'1');
 }finally{if(previous===undefined)delete process.env.AGCU_DATA_DIR;else process.env.AGCU_DATA_DIR=previous;fs.rmSync(dir,{recursive:true,force:true});}
});
test('recovered End closes an undispatched task under an unconfirmed Stop, settles it to ordinary Stop and still refuses a live watchdog',{skip:process.platform!=='win32'},async t=>{
 const dir=fs.mkdtempSync(path.join(testDirectory('tmp'),'undispatched-unconfirmed-')),file=path.join(dir,'task-state.json'),latch=path.join(dir,'emergency.stop'),guard='guard-2147483647-12345678-1234-1234-1234-123456789abc.state';
 const restart=()=>{const guardian=new EventEmitter();guardian.send=()=>{};return new Runtime({guardian,driver:{async abort(){}},sessions:{register(){},close(){},async clearVerifiedStale(){}},taskFile:file,latchFile:latch});};
 try{
  try{storageOperation('data',dir);}catch(error){if(['storage_unsafe_ancestor','insecure_storage_ancestor','storage_permissions_conflict'].includes(error.code)){t.skip('native private storage qualification refused: '+error.code);return;}throw error;}
  fs.writeFileSync(file,JSON.stringify({schema:1,open:true,guard,children:[],dispatched:false,watchdogs_complete:true}));fs.writeFileSync(path.join(dir,guard),'idle||0|');fs.writeFileSync(path.join(dir,guard+'.inputs'),'');
  persistRecoveryStop(latch,guard,{unconfirmed:true,nonce:'b'.repeat(32)});
  // A watchdog recorded before dispatch that is still alive keeps Stop unconfirmed.
  fs.writeFileSync(path.join(dir,guard+'.watchdog'),`${process.pid}|${windowsProcessStartTicks(process.pid)}`);
  assert.equal((await restart().ready()).next_action,'inspect_diagnostics');
  await assert.rejects(restart().finish(),e=>e.code==='guardian_stop_unconfirmed');assert(readStopLatch(latch).unconfirmed);assert.equal(JSON.parse(fs.readFileSync(file)).open,true);
  fs.rmSync(path.join(dir,guard+'.watchdog'));
  const r=restart();assert.equal((await r.ready()).next_action,'end_recovered_task');assert(readStopLatch(latch).unconfirmed);
  assert.equal((await r.finish()).ended,true);assert.equal(JSON.parse(fs.readFileSync(file)).open,false);
  assert.equal(readStopLatch(latch).value,'stopped');assert(!readStopLatch(latch).unconfirmed);
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});

// Seen live: a controller opened a task under an earlier controller's orphan
// Stop and was then restarted, so the recovered task and the Stop name
// different guards. Each must prove itself: the task that it sent nothing,
// the orphan Stop that its own actors are gone (a pid reused after a reboot
// counts as gone only when its recorded start predates this boot).
test('recovered End under an earlier controller\'s orphan Stop settles both only on their own evidence',{skip:process.platform!=='win32'},async t=>{
 const dir=fs.mkdtempSync(path.join(testDirectory('tmp'),'recovered-orphan-')),file=path.join(dir,'task-state.json'),latch=path.join(dir,'emergency.stop');
 const task='guard-2147483647-12345678-1234-1234-1234-123456789abc.state',orphan='guard-2147483643-87654321-4321-4321-4321-cba987654321.state';
 const restart=()=>{const guardian=new EventEmitter();guardian.send=()=>{};return new Runtime({guardian,driver:{async abort(){}},sessions:{register(){},close(){},async clearVerifiedStale(){}},taskFile:file,latchFile:latch});};
 const ticks=ms=>(BigInt(ms)*10000n+621355968000000000n).toString();
 try{
  try{storageOperation('data',dir);}catch(error){if(['storage_unsafe_ancestor','insecure_storage_ancestor','storage_permissions_conflict'].includes(error.code)){t.skip('native private storage qualification refused: '+error.code);return;}throw error;}
  fs.writeFileSync(file,JSON.stringify({schema:1,open:true,guard:task,children:[],dispatched:false,watchdogs_complete:true}));fs.writeFileSync(path.join(dir,task),'idle||0|');fs.writeFileSync(path.join(dir,task+'.inputs'),'');
  fs.writeFileSync(path.join(dir,orphan),'idle||0|');fs.writeFileSync(path.join(dir,orphan+'.inputs'),'');
  persistRecoveryStop(latch,orphan,{unconfirmed:true,nonce:'c'.repeat(32)});
  // The orphan's watchdog id is alive and started after this boot: a live actor.
  fs.writeFileSync(path.join(dir,orphan+'.watchdog'),`${process.pid}|${ticks(Date.now())}`);
  const live=restart();assert.equal((await live.ready()).next_action,'end_recovered_task');
  await assert.rejects(live.finish(),e=>e.code==='guardian_stop_unconfirmed');assert(readStopLatch(latch).unconfirmed);assert.equal(JSON.parse(fs.readFileSync(file)).open,true);
  // The same id, recorded with a start years before this boot: reused, so gone.
  fs.writeFileSync(path.join(dir,orphan+'.watchdog'),`${process.pid}|${ticks(Date.parse('2020-01-01T00:00:00Z'))}`);
  const r=restart();assert.equal((await r.ready()).next_action,'end_recovered_task');
  assert.equal((await r.finish()).ended,true);assert.equal(JSON.parse(fs.readFileSync(file)).open,false);
  assert.equal(readStopLatch(latch).value,'stopped');assert(!readStopLatch(latch).unconfirmed);
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});
test('shutdown after a human Esc closes the controls without a second Stop; an unconfirmed Stop is still retried',async()=>{
 const make=()=>{
  const guardian=new EventEmitter();guardian.messages=[];guardian.send=m=>{guardian.messages.push(m);return true;};
  guardian.request=async()=>({state:'active',controls_visible:true});guardian.closes=[];guardian.close=async o=>{guardian.closes.push(o);};
  Object.defineProperty(guardian,'requiresStopAcknowledgement',{get:()=>true});
  guardian.acks=0;guardian.stopAcknowledged=async()=>{guardian.acks++;throw Object.assign(Error('No original native controls can acknowledge Stop.'),{code:'guardian_stop_unconfirmed'});};
  const driver={aborts:0,async abort(){this.aborts++;},info:{pid:999},inputMayBeHeld:false};
  return new Runtime({guardian,driver,sessions:{register(){},close(){}}});
 };
 const r=make();await r.ready();r.state='active';r.guardian.emit('state','stopped','escape');
 assert.equal(r.status().task_open,true);
 await r.close();
 assert.equal(r.guardian.acks,0,'a confirmed human Stop is not repeated');
 assert.deepEqual(r.guardian.closes,[{normal:false}]);assert.ok(r.driver.aborts>=1);
 const u=make();await u.ready();u.state='stopped';u.lastControlReason='guardian_stop_unconfirmed';
 await assert.rejects(u.close());assert.equal(u.guardian.acks,1,'an unconfirmed Stop is attempted again');assert.deepEqual(u.guardian.closes,[]);
});
test('shutdown during a Stop waits for its confirmation and retries a Stop that failed',async()=>{
 const guardian=new EventEmitter();guardian.messages=[];guardian.send=m=>{guardian.messages.push(m);return true;};
 guardian.request=async()=>({state:'active',controls_visible:true});guardian.closes=[];guardian.close=async o=>{guardian.closes.push(o);};
 Object.defineProperty(guardian,'requiresStopAcknowledgement',{get:()=>true});
 let release;const gate=new Promise(r=>release=r);guardian.acks=0;
 guardian.stopAcknowledged=async()=>{guardian.acks++;await gate;throw Object.assign(Error('No original native controls can acknowledge Stop.'),{code:'guardian_stop_unconfirmed'});};
 const dir=fs.mkdtempSync(path.join(testDirectory('tmp'),'agcu-mid-stop-close-'));
 try{
 const r=new Runtime({guardian,driver:{async abort(){},info:{pid:999},inputMayBeHeld:false},sessions:{register(){},close(){}},latchFile:path.join(dir,'emergency.stop')});
 await r.ready();r.state='active';
 const stopping=r.stop().catch(e=>e);await new Promise(res=>setImmediate(res));
 assert.equal(r.state,'stopped');assert.equal(r.lastControlReason,'requested_stop','reason is set before the acknowledgement');
 const closing=r.close().then(()=>'closed',e=>e);await new Promise(res=>setImmediate(res));
 assert.deepEqual(guardian.closes,[],'controls are not closed while the Stop is unconfirmed');
 release();await stopping;const result=await closing;
 assert.ok(guardian.acks>=2,'the failed Stop is attempted again');assert.notEqual(result,'closed');assert.deepEqual(guardian.closes,[]);
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});
