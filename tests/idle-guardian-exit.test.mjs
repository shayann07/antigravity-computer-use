import test,{after} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';import path from 'node:path';
import {EventEmitter} from 'node:events';
import {testDirectory} from './paths.mjs';
import {Runtime} from '../server/runtime.mjs';
import {readStopLatch} from '../server/recovery.mjs';

// An idle controller whose native controls exited (Mac sleep, host crash)
// went to state=stopped without a Stop marker; the next ready then reported
// stop_persistence_failed and end/shutdown/update all refused forever.
const made=[];
after(()=>{for(const dir of made)fs.rmSync(dir,{recursive:true,force:true});});
const make=()=>{
  const dir=fs.mkdtempSync(path.join(testDirectory('tmp'),'agcu-idle-'));made.push(dir);
  const guardian=new EventEmitter();guardian.request=async()=>({});guardian.close=async()=>{};
  const runtime=new Runtime({driver:{abort:async()=>{}},guardian,sessions:{register(){},release(){}},latchFile:path.join(dir,'emergency.stop'),taskFile:null});
  return {runtime,guardian,latch:path.join(dir,'emergency.stop')};
};
test('native controls exiting while idle record a confirmed Stop, not stop_persistence_failed',async()=>{
  const {runtime,guardian,latch}=make();
  guardian.emit('state','stopped','guardian_exited');
  assert.equal(runtime.state,'stopped');
  assert.notEqual(runtime.lastControlReason,'stop_persistence_failed');
  assert.equal(runtime.diagnosticError,undefined);
  const saved=readStopLatch(latch);assert.equal(saved.value,'stopped');assert.equal(saved.unconfirmed,false);
  // The next ready can clear it: no guardian process, no task.
  assert.equal(await runtime.clearStop(),null);
  assert.equal(runtime.state,'idle');assert.equal(readStopLatch(latch),null);
});
test('native controls exiting during an open task still fence as stopped',()=>{
  const {runtime,guardian}=make();
  runtime.taskOpen=true;runtime.state='active';
  guardian.emit('state','stopped','guardian_exited');
  assert.equal(runtime.state,'stopped');
});
