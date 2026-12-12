import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';import os from 'node:os';import path from 'node:path';
import {EventEmitter} from 'node:events';
import {Runtime} from '../server/runtime.mjs';
import {readStopLatch} from '../server/recovery.mjs';

// A task was open (ready, no input yet) when the native controls exited
// (pkill AxonHost). End could not get the exited controls to acknowledge,
// Stop could not verify a cleanup of input that was never sent, and shutdown
// demanded End first: end, stop, shutdown and updates all refused forever.
const make=()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'agcu-open-exit-'));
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
// Known gap, not fixed here: an unconfirmed Stop marker stays sticky.
test('an unconfirmed Stop from controls that then exited is settled by end of an unsent task',{todo:'unconfirmed Stop is not settled yet'},async()=>{
  const {runtime,guardian,dir}=make();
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
