import {testDirectory} from './paths.mjs';
import test from 'node:test';import assert from 'node:assert/strict';import path from 'node:path';import {spawnSync} from 'node:child_process';
test('a person\'s recorded keys and controller become a burst the agent can replay',{skip:process.platform!=='win32'},()=>{
 const dir=testDirectory('human-recording-tests');const exe=path.join(dir,'HumanRecordingTests.exe');
 const csc=path.join(process.env.WINDIR||'C:/Windows','Microsoft.NET/Framework64/v4.0.30319/csc.exe');
 const built=spawnSync(csc,['-nologo','-nowarn:649','-out:'+exe,path.resolve('server/native/HumanRecording.cs'),path.resolve('server/native/KeyBurstPolicy.cs'),path.resolve('tests/HumanRecordingTests.cs')],{windowsHide:true,encoding:'utf8'});assert.equal(built.status,0,built.stdout+built.stderr);
 const run=spawnSync(exe,[],{windowsHide:true,encoding:'utf8'});assert.equal(run.status,0,run.stdout+run.stderr);
});
test('a recording\'s keys never reach the receipts file',async()=>{
 const {Receipts}=await import('../server/receipts.mjs');const fs=await import('node:fs');
 const dir=testDirectory('human-recording-receipts');fs.rmSync(dir,{recursive:true,force:true});fs.mkdirSync(dir,{recursive:true});
 const r=new Receipts(dir);const t=r.begin('computer_record_human',{hwnd:42,reason:'record a jump'});
 r.finish(t,{ok:true,result:{keys:'h+u+n+t+e+r+2:300,space:100',segments:2,total_ms:400,ended:'idle'}});
 const text=fs.readFileSync(path.join(dir,'desktop-receipts.jsonl'),'utf8');
 assert.ok(text.includes('computer_record_human'));
 for(const leak of ['hunter','h+u','space:100','record a jump'])assert.ok(!text.includes(leak),'receipt leaked '+leak);
});
test('record_human is refused on macOS before anything is recorded',async()=>{
 const real=Object.getOwnPropertyDescriptor(process,'platform');Object.defineProperty(process,'platform',{value:'darwin'});
 try{const {Runtime}=await import('../server/runtime.mjs');let granted=false;
  await assert.rejects(Runtime.prototype.recordHuman.call({grant:async()=>{granted=true;}},{hwnd:1,reason:'x'}),e=>e.code==='frame_options_unsupported');
  assert.equal(granted,false);
 }finally{Object.defineProperty(process,'platform',real);}
});
