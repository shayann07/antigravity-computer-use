import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';import path from 'node:path';
import {testDirectory} from './paths.mjs';
import {settleOrphanWindowsStop,persistRecoveryStop,readStopLatch} from '../server/recovery.mjs';
import {checkKeyBurst} from '../server/runtime.mjs';

// A Stop pressed after its controller had already released (idle exit) has no
// guardian left to acknowledge it. On Windows it settles to an ordinary
// "stopped" only when the named guard is idle or stopped, its ledger is exactly
// empty, and its process, watchdog and workers are gone.
const guard='guard-25316-22e46e0c-7eec-49d9-a294-c4e573bf94f9.state';
const current='guard-16868-f8aedf3e-f1ed-402a-a9f2-6263f1413f53.state';
const gone=()=>{throw Object.assign(Error('gone'),{code:'ESRCH'});};
const liveOnly=pids=>pid=>{if(pids.includes(pid))return true;gone();};

function fixture(){
 const dir=fs.mkdtempSync(path.join(testDirectory('tmp'),'win-orphan-')),state=path.join(dir,guard),file=path.join(dir,'emergency.stop');
 fs.writeFileSync(state,'stopped|f8508f75-a993-41d2-9a7c-87260917a431|639314915196000000||9374727|');
 fs.writeFileSync(state+'.inputs','');
 fs.writeFileSync(state+'.watchdog','25172|639314893564519174');
 fs.writeFileSync(state+'.workers','26172:639314909183676709\n');
 persistRecoveryStop(file,guard,{unconfirmed:true,nonce:'5'.repeat(32)});
 return {dir,state,file};
}
const options=(extra={})=>({currentGuard:current,platform:'win32',probe:gone,...extra});

test('windows orphan Stop: refuses on another platform, its own guard, or live actors',()=>{
 const {dir,file}=fixture();
 try{
  assert.throws(()=>settleOrphanWindowsStop(file,options({platform:'darwin'})));
  assert.throws(()=>settleOrphanWindowsStop(file,options({currentGuard:guard})),/context/);
  for(const pid of [25316,25172,26172])assert.throws(()=>settleOrphanWindowsStop(file,options({probe:liveOnly([pid])})),/actors/,'live '+pid);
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

test('key bursts are checked before dispatch so the observation survives a refusal',()=>{
 const refused=keys=>assert.throws(()=>checkKeyBurst(keys),e=>e.code==='bad_keys',keys);
 refused('w:3000,w+a:2100');
 refused(Array.from({length:33},()=>'w:10').join(','));
 refused('w:12x');refused('w+:100');refused('esc:50');refused('w+ctrl:50');refused('ALT:50');
 for(const ok of ['w:1200,w+a:800,none:200','w + a:4999,none:1','enter','ctrl+a',undefined])assert.doesNotThrow(()=>checkKeyBurst(ok),String(ok));
 assert.throws(()=>checkKeyBurst('w:3000,w+a:2100'),/5100 ms/);
});
