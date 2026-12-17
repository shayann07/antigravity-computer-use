import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';import path from 'node:path';import {spawnSync} from 'node:child_process';
import {testDirectory} from './paths.mjs';import {ensureHost,windowsOcrReferences} from '../server/build.mjs';
test('hearing: figures from tones, spectrogram and WAV shapes, and optional live capture',{skip:process.platform!=="win32"},()=>{
 const dir=testDirectory('audio-tests');fs.mkdirSync(dir,{recursive:true});const exe=path.join(dir,'AudioTests.exe');
 const csc=path.join(process.env.WINDIR||'C:/Windows','Microsoft.NET/Framework64/v4.0.30319/csc.exe');
 const built=spawnSync(csc,['-nologo','-r:System.Drawing.dll','-r:System.Windows.Forms.dll','-out:'+exe,path.resolve('tests/AudioTests.cs')],{windowsHide:true,encoding:'utf8'});assert.equal(built.status,0,built.stdout+built.stderr);
 const run=spawnSync(exe,[ensureHost().exe],{windowsHide:true,encoding:'utf8',timeout:60000});assert.equal(run.status,0,run.stdout+run.stderr);
});
