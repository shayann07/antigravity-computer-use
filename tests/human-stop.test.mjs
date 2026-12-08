import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {Runtime,HUMAN_STOP_HOLD_MS} from '../server/runtime.mjs';
import {Driver} from '../server/driver.mjs';
import {recoveryAdvice} from '../server/recovery.mjs';
import {landedCount} from '../server/plan-runner.mjs';

const stopped=(reason,at=Date.now())=>{
  const runtime=Object.create(Runtime.prototype);
  runtime.state='stopped';runtime.lastControlReason=reason;runtime.humanStop={reason,at};
  return runtime;
};

// Esc ends the native worker, so the call it interrupts used to come back as
// host_exited ("the next call will start a fresh host"), and an agent took
// that as a crash and called ready again 30 s after the human pressed Esc.
test('a call cut short by Esc reports the human stop, not a crash',()=>{
  const human=stopped('escape').humanStopError({code:'host_exited'});
  assert.equal(human.stopped_by_human,true);
  assert.equal(human.error.code,'control_stopped');
  assert.equal(human.error.interrupted,'host_exited');
  assert.match(human.error.message,/pressed Esc/);
  assert.match(human.error.message,/Do not call ready or retry/);
  assert.match(stopped('button').humanStopError({code:'host_exited'}).error.message,/pressed Stop/);
  assert.equal(stopped('hotkey').humanStopError({code:'input_outcome_unknown'}).error.code,'control_stopped');
});

// Esc during a timed burst used to come back with no held time or segment
// counts, unlike a burst that finishes or loses focus. The host now attaches
// them once every key is released, and the stop reply carries them.
test('a burst cut short by Esc reports held_ms and segment counts like a finished burst',()=>{
  const details={sent:'j:5000,j:5000',segments:2,segments_completed:0,held_ms:2210,interrupted:'stopped',keys_released:true};
  const human=stopped('escape').humanStopError({code:'control_stopped',details});
  assert.equal(human.error.code,'control_stopped');
  assert.deepEqual(human.result,{sent:'j:5000,j:5000',segments:2,segments_completed:0,held_ms:2210,interrupted:'stopped',keys_released:true});
  assert.equal(human.error.interrupted,undefined,'a known partial burst is not an unknown outcome');
  // Without host details nothing is invented.
  assert.equal(stopped('escape').humanStopError({code:'host_exited'}).result,undefined);
  assert.equal(Runtime.stoppedBurstResult({details:{segments_completed:'1',held_ms:5}}),null);
});

// On Windows a Stop kills the input worker before it can answer, so a burst
// cut short came back with no counts. The worker now streams burst_progress;
// the controller attaches the last report to the cancelled call.
test('a Windows burst killed by Stop carries its last progress report',()=>{
  const driver=new Driver({onLog(){}});
  let rejected=null;const entry={resolve(){},reject:e=>rejected=e,timer:null,input:true,effectful:true,burst:'j:5000,j:5000'};
  driver.pending.set(1,entry);
  driver._onLine(JSON.stringify({event:'burst_progress',segments:2,segments_completed:0,held_ms:1900}));
  driver._onLine(JSON.stringify({event:'burst_progress',segments:2,segments_completed:0,held_ms:2210}));
  driver._onLine(JSON.stringify({event:'burst_progress',segments:'2',segments_completed:0,held_ms:9999}));
  driver._failAll(new Error('cancelled'));
  assert.equal(rejected.code,'input_outcome_unknown');
  assert.deepEqual(rejected.details,{sent:'j:5000,j:5000',segments:2,segments_completed:0,held_ms:2210},'a malformed report is ignored');
  const human=stopped('escape').humanStopError(rejected);
  assert.deepEqual(human.result,{sent:'j:5000,j:5000',segments:2,segments_completed:0,held_ms:2210,interrupted:'stopped'},'release is not claimed before it is confirmed');
  assert.equal(driver.burstProgress,null);
  // A call that is not a burst never borrows a stale report.
  let plain=null;driver.burstProgress={segments:1,segments_completed:1,held_ms:5};
  driver.pending.set(2,{resolve(){},reject:e=>plain=e,timer:null,input:true,effectful:true,burst:null});
  driver._failAll(new Error('cancelled'));
  assert.equal(plain.details,undefined);
});

// Live on Windows, Esc usually ends the burst through the worker's own fence
// check (control_stopped) before any kill, so the reply had no counts at all.
// The worker now answers that case itself once every key is released.
test('a Windows burst stopped by its own fence check answers with its counts',()=>{
  const host=fs.readFileSync(fileURLToPath(new URL('../server/native/AxonHost.cs',import.meta.url)),'utf8');
  const burst=host.slice(host.indexOf('static object OpKeyBurst('),host.indexOf('res["sent"] = spec;',host.indexOf('static object OpKeyBurst(')));
  assert.match(burst,/catch \(AxonError ax\)\s*\{[^}]*?if \(ax\.Code != "control_stopped"\) throw;\s*stopped = ax;\s*\}/);
  assert.match(burst,/foreach \(ushort vk in down\) \{ try \{ Native\.KeyUp\(vk\); \} catch \{ released = false; \} \}/);
  assert.match(burst,/if \(stopped != null\)[\s\S]*?if \(!released\) throw stopped;[\s\S]*?Details = details/);
  for(const field of ['"sent"','"segments"','"segments_completed"','"held_ms"','"interrupted"','"keys_released"'])assert.match(burst,new RegExp(`details\\[${field}\\]`),field);
  assert.match(host,/public Dictionary<string, object> Details;/);
  assert.match(host,/RespondError\(reqId, ax\.Code, ax\.Message, ax\.Hint, ax\.Details\);/);
  assert.match(host,/if \(details != null\) err\["details"\] = details;/);
  // The controller carries host details to the stop reply.
  const driver=new Driver({onLog(){}});let rejected=null;
  driver.pending.set(1,{resolve(){},reject:e=>rejected=e,timer:null,input:false,effectful:true,burst:'a:150,none:2300'});
  const details={sent:'a:150,none:2300',segments:2,segments_completed:1,held_ms:2210,interrupted:'stopped',keys_released:true};
  driver._onLine(JSON.stringify({id:1,ok:false,error:{code:'control_stopped',message:'stopped',details}}));
  assert.deepEqual(stopped('escape').humanStopError(rejected).result,details);
});

test('only a stop a person caused is reported as a human stop',()=>{
  assert.equal(stopped('requested_stop').humanStopError({code:'host_exited'}),null,'an agent-sent stop is not the human');
  assert.equal(stopped('guardian_stop_unconfirmed').humanStopError({code:'host_exited'}),null);
  const active=stopped('escape');active.state='active';
  assert.equal(active.humanStopError({code:'host_exited'}),null);
});

test('the failure waits briefly for a stop that lands just after it',async()=>{
  const runtime=stopped('escape');runtime.state='active';runtime.lastControlReason='active';
  setTimeout(()=>{runtime.state='stopped';runtime.lastControlReason='escape';},60);
  const human=await runtime.awaitHumanStopError({code:'host_exited'},{waitMs:1000,stepMs:10});
  assert.equal(human?.error.code,'control_stopped');
  const started=Date.now();
  const plain=Object.create(Runtime.prototype);plain.state='active';plain.lastControlReason='active';
  assert.equal(await plain.awaitHumanStopError({code:'bad_points'},{waitMs:1000}),null);
  assert.ok(Date.now()-started<500,'an ordinary refusal never waits');
});

test('ready is held back for a while after a human stop',()=>{
  const now=Date.now();
  const hold=stopped('escape',now).humanStopHold(now+1000);
  assert.equal(hold.reason,'escape');
  assert.equal(hold.remaining,HUMAN_STOP_HOLD_MS-1000);
  assert.equal(stopped('escape',now).humanStopHold(now+HUMAN_STOP_HOLD_MS),null,'the hold ends');
  assert.equal(stopped('requested_stop',now).humanStopHold(now),null,'an agent-sent stop does not hold ready');
});

test('a human stop always means report and wait, even when delivery is unknown',()=>{
  const advice=recoveryAdvice({stopped_by_human:true,delivery_unknown:true,error:{code:'control_stopped'}});
  assert.equal(advice.next_action,'report_and_wait_for_human');
  assert.equal(advice.replay_allowed,false);
});

test('a plan step interrupted by a human stop is never replayed',()=>{
  assert.equal(landedCount({ok:false,failed_index:3,stopped_by_human:true,error:{code:'control_stopped'}},8),4);
  assert.equal(landedCount({ok:false,stopped_by_human:true,error:{code:'control_stopped'}},8),8);
});

// NSWorkspace.frontmostApplication is cached and the helper does not reliably
// receive the notifications that refresh it. It kept reading "TextEdit" while
// Claude was in front, so typing meant for TextEdit went into Claude.
test('no Mac input gate reads the cached front-most application',()=>{
  const root=path.join(path.dirname(fileURLToPath(import.meta.url)),'..','server','native');
  const files=[path.join(root,'AxonHost.swift'),...fs.readdirSync(path.join(root,'macos')).filter(f=>f.endsWith('.swift')).map(f=>path.join(root,'macos',f))];
  for(const file of files){
    const code=fs.readFileSync(file,'utf8').split('\n').map(line=>line.replace(/\/\/.*$/,''));
    const hits=code.map((line,i)=>line.includes('frontmostApplication')?`${path.basename(file)}:${i+1}`:null).filter(Boolean);
    assert.deepEqual(hits,[],'use macFrontmostPid() or macWindowServerFrontPid()');
  }
});
