import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';import path from 'node:path';import {spawn} from 'node:child_process';import {randomUUID} from 'node:crypto';
import {acquireServiceLease,createStandbyLease} from '../server/service-lease.mjs';
import {ensureStorageGuard,storageOperation} from '../server/storage.mjs';
import {Sessions} from '../server/sessions.mjs';
import {testDirectory} from './paths.mjs';
const windows=process.platform==='win32'?test:test.skip;
const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));
function fenceDir(){const base=testDirectory('standby-lease',randomUUID());storageOperation('data',base);const dir=path.join(base,'input-fence');fs.mkdirSync(dir);return {base,dir};}

windows('the standby fence excludes one-shot leases both ways and refuses a second hold',async()=>{
 const {base,dir}=fenceDir();const standby=createStandbyLease(dir);
 try{
  const held=await standby.acquire();held.assertHeld();
  await assert.rejects(acquireServiceLease(dir),e=>e.code==='service_already_running');
  await assert.rejects(standby.acquire(),e=>e.code==='input_lease_unavailable');
  await held.release();assert.throws(()=>held.assertHeld(),e=>e.code==='service_ownership_lost');
  const outside=await acquireServiceLease(dir);
  await assert.rejects(standby.acquire(),e=>e.code==='service_already_running');
  await outside.release();
  const again=await standby.acquire();await again.release();
 }finally{await standby.close();}
 fs.rmSync(base,{recursive:true});
});

windows('the native standby refuses a second acquire on the thread that owns the mutex',async()=>{
 const {base,dir}=fenceDir();
 const raw=spawn(ensureStorageGuard(),['lease-standby',dir],{windowsHide:true,stdio:['pipe','pipe','ignore']});let out='';raw.stdout.setEncoding('utf8');raw.stdout.on('data',chunk=>out+=chunk);
 raw.stdin.write('{"op":"acquire"}\n{"op":"acquire"}\n');
 for(let i=0;i<100&&out.split('\n').length<4;i++)await pause(50);
 raw.stdin.end();await new Promise(resolve=>raw.once('close',resolve));
 const lines=out.trim().split('\n').map(line=>JSON.parse(line));
 assert.equal(lines[0].standby_ready,true);assert.equal(lines[1].lease_acquired,true);assert.equal(lines[2].error.code,'lease_already_held');
 // End of input released the fence.
 const after=await acquireServiceLease(dir);await after.release();fs.rmSync(base,{recursive:true});
});

windows('a helper killed while holding reports loss; one killed while idle is replaced',async()=>{
 const {base,dir}=fenceDir();const standby=createStandbyLease(dir);
 try{
  const held=await standby.acquire();let lost=false;held.once('lost',()=>lost=true);
  process.kill(held.pid);for(let i=0;i<40&&!lost;i++)await pause(25);
  assert(lost);assert.throws(()=>held.assertHeld(),e=>e.code==='service_ownership_lost');await held.release();
  const idle=await standby.acquire();await idle.release();const pid=standby.pid;
  process.kill(pid);await pause(300);
  const next=await standby.acquire();assert.notEqual(next.pid,pid);await next.release();
 }finally{await standby.close();}
 fs.rmSync(base,{recursive:true});
});

windows('input through Sessions uses the standby and an outside lease is refused mid-action',async()=>{
 const {base}=fenceDir();const dir=path.join(base,'sessions');fs.mkdirSync(dir);
 const sessions=new Sessions({dir,sessionId:'a'});sessions.register();
 try{
  let inside;await sessions.withInput('key',{hwnd:1},async()=>{inside=sessions.standby?.pid;await assert.rejects(acquireServiceLease(sessions.inputFence),e=>e.code==='service_already_running');return {};});
  assert(Number.isInteger(inside),'the standby helper held the fence');
  const second=await sessions.withInput('key',{hwnd:1},async()=>sessions.standby.pid);assert.equal(second,inside,'one resident helper serves every action');
 }finally{sessions.close();await sessions.standbyClosed;}
 fs.rmSync(base,{recursive:true});
});

windows('a standby killed during input makes the outcome unknown and reports the loss',async()=>{
 const {base}=fenceDir();const dir=path.join(base,'sessions');fs.mkdirSync(dir);let reported=0;
 const sessions=new Sessions({dir,sessionId:'a',onInputLeaseLost:()=>reported++});sessions.register();
 try{
  await assert.rejects(sessions.withInput('key',{hwnd:1},async()=>{process.kill(sessions.standby.pid);await pause(400);return {};}),e=>e.code==='input_outcome_unknown');
  assert(reported>=1);
  await sessions.withInput('key',{hwnd:1},async()=>({}));
 }finally{sessions.close();await sessions.standbyClosed;}
 fs.rmSync(base,{recursive:true});
});

test('an unavailable standby falls back to the one-shot lease, and turns off after two failures',async()=>{
 let oneShot=0,starts=0;const fence={assertHeld(){},async release(){},once(){}};
 const sessions=new Sessions({dir:testDirectory('standby-lease','fallback-'+randomUUID()),sessionId:'a',standbyInputLease:true,
  acquireInputLease:async()=>{oneShot++;return fence;},
  createStandby:()=>({async acquire(){starts++;throw Object.assign(Error('no helper'),{code:'standby_unavailable',standbyUnavailable:true});},async close(){}})});
 for(let i=0;i<3;i++)await sessions.withInput('key',{hwnd:1},async()=>({}));
 assert.equal(oneShot,3);assert.equal(starts,2);
 sessions.close();
});

test('a standby refusal that is not proven harmless is not retried on the one-shot path',async()=>{
 let oneShot=0;
 const sessions=new Sessions({dir:testDirectory('standby-lease','refusal-'+randomUUID()),sessionId:'a',standbyInputLease:true,
  acquireInputLease:async()=>{oneShot++;return {assertHeld(){},async release(){},once(){}};},
  createStandby:()=>({async acquire(){throw Object.assign(Error('unconfirmed'),{code:'service_lease_cleanup_unconfirmed'});},async close(){}})});
 await assert.rejects(sessions.withInput('key',{hwnd:1},async()=>({})),e=>e.code==='input_lease_unavailable');
 assert.equal(oneShot,0);sessions.close();
});
