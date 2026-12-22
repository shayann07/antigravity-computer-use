import test,{after} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';import path from 'node:path';
import {EventEmitter} from 'node:events';
import {testDirectory} from './paths.mjs';
import {Runtime} from '../server/runtime.mjs';
import {readStopLatch,macProcessStartSeconds} from '../server/recovery.mjs';

// A task was open (ready, no input yet) when the native controls exited
// (pkill AxonHost). End could not get the exited controls to acknowledge,
// Stop could not verify a cleanup of input that was never sent, and shutdown
// demanded End first: end, stop, shutdown and updates all refused forever.
const made=[];
after(()=>{for(const dir of made)fs.rmSync(dir,{recursive:true,force:true});});
const make=()=>{
  const dir=fs.mkdtempSync(path.join(testDirectory('tmp'),'agcu-open-exit-'));made.push(dir);
  const guardian=new EventEmitter();
  guardian.everStarted=true;guardian.everInitialized=true;guardian.requiresStopAcknowledgement=true;
  guardian.request=async()=>({});guardian.close=async()=>{};guardian.send=()=>{};
  guardian.lastExit={code:0,signal:'SIGTERM'};
  guardian.endAcknowledged=async()=>{throw Object.assign(Error('Native controls exited'),{code:'guardian_exited'});};
  const runtime=new Runtime({driver:{abort:async()=>{},inputMayBeHeld:false},guardian,sessions:{register(){},release(){}},latchFile:path.join(dir,'emergency.stop'),taskFile:path.join(dir,'task-state.json'),guardFile:path.join(dir,`guard-${process.pid}-test.state`)});
  return {runtime,guardian,dir};
};
test('end closes an unsent task whose native controls exited',async()=>{
  const {runtime,guardian,dir}=make();
  runtime.taskOpen=true;fs.writeFileSync(path.join(dir,'task-state.json'),JSON.stringify({schema:1,open:true,guard:`guard-${process.pid}-test.state`,children:[],dispatched:false,watchdogs_complete:true}));
  runtime.state='active';runtime.token='t';
  guardian.emit('state','stopped','guardian_exited');
  assert.equal(runtime.state,'stopped');
  const result=await runtime.finish();
  assert.equal(result.ended,true);
  assert.equal(runtime.taskOpen,false);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir,'task-state.json'),'utf8')).open,false);
  const latch=readStopLatch(path.join(dir,'emergency.stop'));
  assert.ok(!latch?.unconfirmed,'Stop must not stay unconfirmed');
  // The next ready can clear the Stop: no controls process, no task.
  assert.equal(await runtime.clearStop(),null);
  assert.equal(runtime.state,'idle');
});
test('a task that sent input still refuses end when its controls exited',async()=>{
  const {runtime,guardian,dir}=make();
  runtime.taskOpen=true;runtime.dispatchStarted=true;runtime.state='active';
  fs.writeFileSync(path.join(dir,'task-state.json'),JSON.stringify({schema:1,open:true,guard:`guard-${process.pid}-test.state`,children:[],dispatched:true,watchdogs_complete:true}));
  guardian.emit('state','stopped','guardian_exited');
  await assert.rejects(runtime.finish(),{code:'guardian_end_unconfirmed'});
  assert.equal(runtime.taskOpen,true);
});
test('end still closes the unsent task after the user ran stop',async()=>{
  const {runtime,guardian,dir}=make();
  runtime.taskOpen=true;fs.writeFileSync(path.join(dir,'task-state.json'),JSON.stringify({schema:1,open:true,guard:`guard-${process.pid}-test.state`,children:[],dispatched:false,watchdogs_complete:true}));
  runtime.state='active';runtime.token='t';
  guardian.emit('state','stopped','guardian_exited');
  try{await runtime.stop();}catch{}
  const result=await runtime.finish();
  assert.equal(result.ended,true);
  assert.equal(runtime.taskOpen,false);
  assert.ok(!readStopLatch(path.join(dir,'emergency.stop'))?.unconfirmed);
});
// The controls stopped answering (an unconfirmed Stop), then exited, and the
// task never sent input. Proof from this controller's own guard settles it.
// The runtime names its own guard; place it in the fixture folder so the
// Stop context and the evidence below describe the same guard.
const ownGuardEvidence=(runtime,dir,{state='stopped',ledger='{"buttons":[],"keys":[]}',guardian=null}={})=>{
  const guard=runtime.guardFile=path.join(dir,`guard-${process.pid}-0b8a4a3e-3f6e-4c1e-9d55-2f3a1b7c9e01.state`);
  fs.writeFileSync(guard,`${state}||0|`);fs.writeFileSync(guard+'.inputs',ledger);
  if(guardian)fs.writeFileSync(guard+'.guardian',guardian);
};
const mac=process.platform==='darwin'?test:test.skip;
mac('an unconfirmed Stop from controls that then exited is settled by end of an unsent task',async()=>{
  const {runtime,guardian,dir}=make();ownGuardEvidence(runtime,dir);
  runtime.taskOpen=true;fs.writeFileSync(path.join(dir,'task-state.json'),JSON.stringify({schema:1,open:true,guard:`guard-${process.pid}-test.state`,children:[],dispatched:false,watchdogs_complete:true}));
  runtime.state='active';runtime.token='t';
  guardian.emit('state','stopped','guardian_unresponsive');
  assert.equal(readStopLatch(path.join(dir,'emergency.stop'))?.unconfirmed,true);
  const result=await runtime.finish().catch(e=>e);
  assert.equal(result.ended,true,result.message);
  assert.equal(runtime.taskOpen,false);
});
test('controls exiting after ready (task open, idle, no input) leave a Stop that end and ready clear',async()=>{
  const {runtime,guardian,dir}=make();
  runtime.taskOpen=true;fs.writeFileSync(path.join(dir,'task-state.json'),JSON.stringify({schema:1,open:true,guard:`guard-${process.pid}-test.state`,children:[],dispatched:false,watchdogs_complete:true}));
  runtime.state='idle';runtime.token='t';
  guardian.emit('state','stopped','guardian_exited');
  assert.notEqual(runtime.lastControlReason,'stop_persistence_failed');
  const result=await runtime.finish();
  assert.equal(result.ended,true);
  assert.equal(runtime.taskOpen,false);
  assert.equal(await runtime.clearStop(),null);
  assert.equal(runtime.state,'idle');
});
mac('an unconfirmed Stop stays unconfirmed without proof that input is released',async()=>{
  for(const evidence of [{ledger:'{"buttons":[],"keys":["a"]}'},{ledger:'not json'},null,...(process.platform==='darwin'?[{guardian:`${process.ppid}|${macProcessStartSeconds(process.ppid)}`}]:[])]){
    const {runtime,guardian,dir}=make();if(evidence)ownGuardEvidence(runtime,dir,evidence);else runtime.guardFile=path.join(dir,`guard-${process.pid}-0b8a4a3e-3f6e-4c1e-9d55-2f3a1b7c9e01.state`);
    runtime.taskOpen=true;fs.writeFileSync(path.join(dir,'task-state.json'),JSON.stringify({schema:1,open:true,guard:`guard-${process.pid}-test.state`,children:[],dispatched:false,watchdogs_complete:true}));
    runtime.state='active';runtime.token='t';
    guardian.emit('state','stopped','guardian_unresponsive');
    const result=await runtime.finish().catch(e=>e);
    assert.equal(result.code,'guardian_stop_unconfirmed',JSON.stringify(evidence));
    assert.equal(readStopLatch(path.join(dir,'emergency.stop'))?.unconfirmed,true);
    assert.equal(runtime.taskOpen,true);
  }
});
mac('an unconfirmed Stop after input was sent is never settled by end',async()=>{
  const {runtime,guardian,dir}=make();ownGuardEvidence(runtime,dir);
  runtime.taskOpen=true;runtime.dispatchStarted=true;fs.writeFileSync(path.join(dir,'task-state.json'),JSON.stringify({schema:1,open:true,guard:`guard-${process.pid}-test.state`,children:[],dispatched:true,watchdogs_complete:true}));
  runtime.state='active';runtime.token='t';
  guardian.emit('state','stopped','guardian_unresponsive');
  const result=await runtime.finish().catch(e=>e);
  assert.notEqual(result.ended,true);
  assert.equal(readStopLatch(path.join(dir,'emergency.stop'))?.unconfirmed,true);
});

test('shutdown after end does not ask exited controls for another Stop',async()=>{
  const {runtime,guardian,dir}=make();runtime.platform='darwin';
  let stops=0;guardian.stopAcknowledged=async()=>{stops++;throw Object.assign(Error('No original native controls'),{code:'guardian_stop_unconfirmed'});};
  runtime.taskOpen=true;fs.writeFileSync(path.join(dir,'task-state.json'),JSON.stringify({schema:1,open:true,guard:`guard-${process.pid}-test.state`,children:[],dispatched:false,watchdogs_complete:true}));
  runtime.state='active';runtime.token='t';
  guardian.emit('state','stopped','guardian_exited');
  const ended=await runtime.finish();
  assert.equal(ended.ended,true);assert.equal(runtime.taskOpen,false);
  runtime.sessions.close=()=>{};
  await runtime.close().catch(()=>{});
  assert.equal(stops,0,'no Stop is requested from controls that are gone');
  const latch=readStopLatch(path.join(dir,'emergency.stop'));
  assert.ok(!latch?.unconfirmed,'no unconfirmed Stop is written by shutdown');
});

// Every case where shutdown must still ask for Stop as before.
const settled=async({platform='darwin',taskOpen=false,proc=null,latch='stopped',held=false}={})=>{
  const {runtime,guardian,dir}=make();runtime.platform=platform;runtime.sessions.close=()=>{};runtime.driver.inputMayBeHeld=held;
  let stops=0;guardian.stopAcknowledged=async()=>{stops++;throw Object.assign(Error('No original native controls'),{code:'guardian_stop_unconfirmed'});};
  runtime.state='stopped';runtime.taskOpen=taskOpen;guardian.proc=proc;
  const file=path.join(dir,'emergency.stop');
  if(latch==='unconfirmed')fs.writeFileSync(file+'.unconfirmed','unconfirmed:test');else if(latch)fs.writeFileSync(file,'stopped');
  runtime.lastControlReason='guardian_exited';
  await runtime.close().catch(()=>{});
  return stops;
};
test('shutdown still asks for Stop when it may be needed',async()=>{
  assert.equal(await settled(),0,'the settled case skips it');
  assert.ok(await settled({latch:'unconfirmed'})>0,'an unconfirmed Stop is attempted again');
  assert.ok(await settled({latch:null})>0,'no Stop on record');
  assert.ok(await settled({taskOpen:true})>0,'a task still open');
  assert.ok(await settled({proc:{pid:1}})>0,'controls process still present');
  assert.ok(await settled({platform:'win32'})>0,'Windows is unchanged');
  assert.ok(await settled({held:true})>0,'input may still be held');
});

test('controls exiting after the session went idle, for a task that sent input, record a Stop instead of a storage fault',async()=>{
  const {runtime,guardian,dir}=make();
  runtime.taskOpen=true;runtime.dispatchStarted=true;runtime.token='t';
  // The native deadline ended the session: control reads idle, the task is still open.
  runtime.state='idle';
  guardian.emit('state','stopped','guardian_exited');
  assert.equal(runtime.state,'stopped');
  assert.notEqual(runtime.lastControlReason,'stop_persistence_failed');
  assert.ok(readStopLatch(path.join(dir,'emergency.stop')),'a Stop is on record');
});
