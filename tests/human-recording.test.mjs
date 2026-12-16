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
test('a recording\'s keys never reach the activity journal',async()=>{
 const fs=await import('node:fs');const src=fs.readFileSync(path.resolve('server/upstream-index.mjs'),'utf8');
 const quiet=src.match(/const quiet = (.*);/);assert(quiet,'journal privacy line not found');
 assert.match(quiet[1],/kind === 'record_human'/,'record_human results must stay out of the journal summary');
});
test('a password-box refusal asks the person to move the focus, not for diagnostics',async()=>{
 const {recoveryAdvice}=await import('../server/recovery.mjs');const {RECOVERY_GUIDE}=await import('../server/recovery-guide.mjs');
 const advice=recoveryAdvice({ok:false,error:{code:'password_field',message:'A password box has the focus; nothing was recorded.'}},'computer_record_human');
 assert.equal(advice.next_action,'human_leaves_password_box');assert.equal(advice.replay_allowed,false);
 assert.ok(RECOVERY_GUIDE.human_leaves_password_box,'the new next step has a guide entry');
});
