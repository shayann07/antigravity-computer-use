import test from 'node:test';import assert from 'node:assert/strict';
import {Runtime} from '../server/runtime.mjs';
const windows=process.platform==='win32'?test:test.skip;

// A finishing runtime with a guardian that records what End asked for.
function stub({state='active',taskWindows=[7],recoveredTask=false,fence='free',returned=true}={}){
 const ends=[];
 const r={state,recoveredTask,taskWindows:new Set(taskWindows),generation:1,frames:new Map(),grants:new Map(),token:'t',latchFile:null,taskFile:null,lastControlReason:'',
  driver:{async abort(){},inputMayBeHeld:false},
  guardian:{requiresStopAcknowledgement:true,async endAcknowledged(nonce,options={}){ends.push(options.restore_windows??null);return {state:'idle',focus_returned:options.restore_windows?returned:undefined};},send(){}},
  sessions:{async withInput(op,_target,fn){if(fence==='busy')throw Object.assign(Error('busy'),{code:'another_session_busy'});assert.equal(op,'return_focus');return fn();}}};
 return {r,ends};
}
const end=r=>Runtime.prototype.finish.call(r,{});

windows('a clean End asks the guardian to return focus for the windows the task drove',async()=>{
 const {r,ends}=stub({taskWindows:[7,9]});const result=await end(r);
 assert.deepEqual(ends,[[7,9]]);assert.equal(result.focus_returned,true);assert.equal(r.taskWindows,null,'the list is per task');
});

windows('Stop, pause, a recovered task or a task that drove nothing never moves focus',async()=>{
 for(const options of [{state:'stopped'},{state:'paused'},{recoveredTask:true},{taskWindows:[]}]){
  const {r,ends}=stub(options);let result;try{result=await end(r);}catch{}
  assert.deepEqual(ends.filter(Boolean),[],JSON.stringify(options));assert.equal(result?.focus_returned,undefined);
 }
});

windows('a busy input fence ends the task normally and leaves focus where it is',async()=>{
 const {r,ends}=stub({fence:'busy'});const result=await end(r);
 assert.deepEqual(ends,[null]);assert.equal(result.ended,true);assert.equal(result.focus_returned,false);
});

windows('the guardian declining (the human switched windows) is reported, not retried',async()=>{
 const {r,ends}=stub({returned:false});const result=await end(r);
 assert.deepEqual(ends,[[7]]);assert.equal(result.focus_returned,false);
});
