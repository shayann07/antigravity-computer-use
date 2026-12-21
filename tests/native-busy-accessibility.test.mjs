import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';import path from 'node:path';import {spawnSync} from 'node:child_process';import {fileURLToPath} from 'node:url';
import {testDirectory} from './paths.mjs';import {ensureHost} from '../server/build.mjs';import {renderSnapshot} from '../server/render.mjs';
// #212: a window that answers while its accessibility is stuck is seen as an image, not refused.
test('a window whose accessibility is stuck but whose app answers gives an image-only snapshot and a capture',{skip:process.platform!=='win32',timeout:120000},t=>{
 const dir=fs.mkdtempSync(path.join(testDirectory('tmp'),'busy-accessibility-')),target=path.join(dir,'BusyTarget.exe'),harness=path.join(dir,'test.exe');
 try{
  const framework=path.join(process.env.WINDIR||'C:/Windows','Microsoft.NET/Framework64/v4.0.30319'),compiler=path.join(framework,'csc.exe');
  const wpf=['PresentationFramework','PresentationCore','WindowsBase','UIAutomationProvider','UIAutomationTypes'].map(name=>'-r:'+path.join(framework,'WPF',name+'.dll'));
  const builtTarget=spawnSync(compiler,['-nologo','-target:winexe','-out:'+target,'-r:System.Xaml.dll',...wpf,fileURLToPath(new URL('./BusyAccessibilityTarget.cs',import.meta.url))],{windowsHide:true,encoding:'utf8',timeout:30000});assert.equal(builtTarget.status,0,builtTarget.stdout+builtTarget.stderr);
  const builtHarness=spawnSync(compiler,['-nologo','-out:'+harness,fileURLToPath(new URL('./BusyAccessibilityTests.cs',import.meta.url))],{windowsHide:true,encoding:'utf8',timeout:30000});assert.equal(builtHarness.status,0,builtHarness.stdout+builtHarness.stderr);
  const run=spawnSync(harness,[ensureHost().exe,path.join(dir,'stuck.flag'),target],{windowsHide:true,encoding:'utf8',timeout:90000});
  assert.equal(run.status,0,run.stdout+run.stderr);assert.match(run.stdout,/no input sent/);t.diagnostic(run.stdout.trim());
 }finally{fs.rmSync(dir,{recursive:true,force:true,maxRetries:10,retryDelay:200});}
});
test('an image-only snapshot of a busy window says why it has no tree',()=>{
 const text=renderSnapshot({hwnd:1,title:'CAD',rect:[0,0,800,600],node_count:0,truncated:true,fetch_timeout:true,accessibility_busy:true,nodes:[]},{maxRows:80});
 assert.match(text,/NO TREE - the app answers, but its accessibility is still busy/);assert.match(text,/act by pixels from the image/);
});
test('focus and close_window find the window by its handle, without accessibility (#224)',()=>{
 const src=fs.readFileSync(fileURLToPath(new URL('../server/native/AxonHost.cs',import.meta.url)),'utf8');
 for(const op of ['OpFocus','OpCloseWindow']){const body=src.slice(src.indexOf('static object '+op+'('),src.indexOf('static object '+op+'(')+900);
  assert.match(body,/WindowAndTitle\(a, out title\)/,op);assert.doesNotMatch(body,/RequireWindow\(a\)/,op);}
});
