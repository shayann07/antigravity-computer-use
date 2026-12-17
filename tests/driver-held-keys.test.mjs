import test from 'node:test';import assert from 'node:assert/strict';import {EventEmitter} from 'node:events';
import {Driver,HostError} from '../server/driver.mjs';

// A worker that holds keys between calls (hold) or during a call (reflex)
// presses them through the input ledger. If that worker dies, only the
// independent release helper can lift them, so the driver must run it.
function fakeWorker(){
 const proc=new EventEmitter();proc.pid=4242;proc.exitCode=null;proc.signalCode=null;proc.killed=false;proc.written=[];
 proc.stdin={write:line=>{proc.written.push(JSON.parse(line));return true;},destroy(){}};
 proc.kill=()=>{proc.killed=true;if(proc.exitCode==null){proc.exitCode=1;setImmediate(()=>proc.emit('exit',1,null));}};
 return proc;
}
function attached(){
 const driver=new Driver();const proc=fakeWorker();driver.proc=proc;driver.info={pid:proc.pid};let releases=0,confirmed=true;
 driver.releaseHeldInputs=async()=>{releases++;return confirmed;};
 return {driver,proc,releases:()=>releases,refuse(){confirmed=false;}};
}
const died=(driver,proc)=>{proc.exitCode=1;driver.workerFailed(proc,new HostError('host_exited','Host process exited (code=1 signal=null).'));};
const settle=()=>new Promise(resolve=>setTimeout(resolve,20));

test('a worker that dies while a hold is live has its keys released',async()=>{
 const {driver,proc,releases}=attached();driver.holding={keys:['w'],hwnd:7,until:Date.now()+20000};
 died(driver,proc);await settle();
 assert.equal(releases(),1,'the release helper ran');assert.equal(driver.holding,null);assert.equal(driver.inputMayBeHeld,false);
});
test('abort with a live hold releases the keys although no input op was in flight',async()=>{
 const {driver,releases}=attached();driver.holding={keys:['w'],hwnd:7};assert.equal(driver.inputMayBeHeld,false);
 await driver.abort();
 assert.equal(releases(),1);assert.equal(driver.holding,null);
});
test('a worker that dies during a reflex run has its keys released',async()=>{
 const {driver,proc,releases}=attached();
 const pending=driver.call('reflex',{hwnd:7,rules:['region 0,0,10,10 changed > 0.99 -> tap x 50'],hold:'w',ms:15000});
 await settle();assert.equal(proc.written[0]?.op,'reflex');
 died(driver,proc);await assert.rejects(pending,e=>e.code==='host_exited');await settle();
 assert.equal(releases(),1);
});
test('a reflex that timed out still has its keys released when the worker is replaced',async()=>{
 const {driver,proc,releases}=attached();
 const pending=driver.call('reflex',{hwnd:7,rules:['region 0,0,10,10 changed > 0.99 -> tap x 50'],hold:'w',ms:1000},{timeoutMs:30});
 await assert.rejects(pending,e=>e.code==='op_timeout');await settle();
 assert.equal(proc.killed,true);assert.equal(releases(),1);
});
test('a reflex that answered leaves nothing to release',async()=>{
 const {driver,proc,releases}=attached();
 const pending=driver.call('reflex',{hwnd:7,rules:['region 0,0,10,10 changed > 0.99 -> tap x 50'],hold:'w',ms:1000});
 await settle();driver._onLine(JSON.stringify({id:proc.written[0].id,ok:true,result:{ended:'deadline'}}));await pending;
 died(driver,proc);await settle();assert.equal(releases(),0);
});
test('an unconfirmed release keeps native calls refused',async()=>{
 const {driver,proc,releases,refuse}=attached();driver.holding={keys:['w'],hwnd:7};refuse();
 const events=[];driver.onEvent=event=>events.push(event.event);
 died(driver,proc);await settle();
 assert.equal(releases(),1);assert.equal(driver.inputMayBeHeld,true);assert.ok(events.includes('input_cleanup_failed'));
 await assert.rejects(driver.start(),e=>e.code==='input_cleanup_failed');
});
test('a worker that dies holding nothing runs no release',async()=>{
 const {driver,proc,releases}=attached();died(driver,proc);await settle();assert.equal(releases(),0);
});
test('a worker that dies while the hold call is still in flight has its keys released',async()=>{
 // driver.holding is only set once the whole action has returned, so the
 // window between the native hold and that point must be covered too.
 const {driver,proc,releases}=attached();
 const pending=driver.call('hold',{hwnd:7,keys:'w',ms:20000});
 await settle();assert.equal(proc.written[0]?.op,'hold');assert.ok(driver.holding==null);
 died(driver,proc);await assert.rejects(pending,e=>e.code==='host_exited');await settle();
 assert.equal(releases(),1);
});
test('a hold that ended on its own leaves nothing to release',async()=>{
 const {driver,proc,releases}=attached();
 const pending=driver.call('hold',{hwnd:7,keys:'w',ms:500});
 await settle();driver._onLine(JSON.stringify({id:proc.written[0].id,ok:true,result:{holding:{keys:['w'],hwnd:7,held_ms:0,ms_left:500}}}));await pending;
 driver.holding={keys:['w'],hwnd:7};driver._onLine(JSON.stringify({event:'hold_released',released:'deadline',keys:['w'],held_ms:500}));
 died(driver,proc);await settle();assert.equal(releases(),0);
});
for(const [op,args] of [['reflex',{hwnd:8,rules:['region 0,0,10,10 changed > 0.99 -> tap x 50'],hold:'w',ms:15000}],['hold',{hwnd:8,keys:'a',ms:20000}]]){
 test(`an old hold reported ended during a ${op} call does not hide that call's keys`,async()=>{
  // The worker ends the previous hold when the next call starts and reports
  // it while that call is still running with its own keys down.
  const {driver,proc,releases}=attached();driver.holding={keys:['w'],hwnd:7};driver.keysOwed=true;
  const pending=driver.call(op,args);await settle();assert.equal(proc.written[0]?.op,op);
  driver._onLine(JSON.stringify({event:'hold_released',released:'next_action',keys:['w'],held_ms:900}));
  died(driver,proc);await assert.rejects(pending,e=>e.code==='host_exited');await settle();
  assert.equal(releases(),1);
 });
}
