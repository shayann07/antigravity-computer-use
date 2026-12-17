import {testDirectory} from './paths.mjs';
import test from 'node:test';import assert from 'node:assert/strict';import path from 'node:path';import fs from 'node:fs';import {spawnSync} from 'node:child_process';
test('timed key bursts parse within limits and refuse Esc, Win, Alt and Ctrl',{skip:process.platform!=='win32'},()=>{
 const dir=testDirectory('key-burst-policy-tests');fs.mkdirSync(dir,{recursive:true});const exe=path.join(dir,'KeyBurstPolicyTests.exe');
 const csc=path.join(process.env.WINDIR||'C:/Windows','Microsoft.NET/Framework64/v4.0.30319/csc.exe');
 const built=spawnSync(csc,['-nologo','-out:'+exe,path.resolve('server/native/KeyBurstPolicy.cs'),path.resolve('tests/KeyBurstPolicyTests.cs')],{windowsHide:true,encoding:'utf8'});assert.equal(built.status,0,built.stdout+built.stderr);
 const run=spawnSync(exe,[],{windowsHide:true,encoding:'utf8'});assert.equal(run.status,0,run.stdout+run.stderr);
});
test('holds between calls end on deadline, Stop and focus loss, and only the same window adopts them',{skip:process.platform!=='win32'},()=>{
 const dir=testDirectory('hold-policy-tests');fs.mkdirSync(dir,{recursive:true});const exe=path.join(dir,'HoldPolicyTests.exe');
 const csc=path.join(process.env.WINDIR||'C:/Windows','Microsoft.NET/Framework64/v4.0.30319/csc.exe');
 const built=spawnSync(csc,['-nologo','-out:'+exe,path.resolve('server/native/KeyBurstPolicy.cs'),path.resolve('server/native/HoldPolicy.cs'),path.resolve('server/native/LookPolicy.cs'),path.resolve('tests/HoldPolicyTests.cs')],{windowsHide:true,encoding:'utf8'});assert.equal(built.status,0,built.stdout+built.stderr);
 const run=spawnSync(exe,[],{windowsHide:true,encoding:'utf8'});assert.equal(run.status,0,run.stdout+run.stderr);
});
