// A guardian that fails before it is ready could not have sent input. Such a
// failure must say why and must not leave a Stop no command can clear (#2 of
// the 7 Dec other-PC report). Inert: a fake guardian process, no input.
import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';import path from 'node:path';import {EventEmitter} from 'node:events';import {PassThrough} from 'node:stream';
import {testDirectory} from './paths.mjs';
import {Guardian} from '../server/guardian.mjs';import {Runtime} from '../server/runtime.mjs';import {readStopLatch} from '../server/recovery.mjs';
function fakeChild(){const child=new EventEmitter();child.stdin=new PassThrough();child.stdout=new PassThrough();child.stderr=new PassThrough();child.killed=false;child.kill=()=>{child.killed=true;setImmediate(()=>child.emit('close',null,'SIGTERM'));return true;};return child;}
function setup(t,{line='{"ev":"error","message":"Ctrl+Alt+F12 is unavailable; refusing control"}',lines=null}={}){
 const dir=fs.mkdtempSync(path.join(testDirectory('tmp'),'guardian-boot-'));const prior=process.env.AGCU_DATA_DIR;process.env.AGCU_DATA_DIR=dir;
 t.after(()=>{if(prior===undefined)delete process.env.AGCU_DATA_DIR;else process.env.AGCU_DATA_DIR=prior;fs.rmSync(dir,{recursive:true,force:true});});
 let spawns=0;const children=[];
 const spawnProcess=()=>{const child=fakeChild();const next=lines?lines[Math.min(spawns,lines.length-1)]:line;spawns++;children.push(child);if(next)setImmediate(()=>child.stdout.write(next+'\n'));return child;};
 const guardian=new Guardian({},{spawnProcess,host:()=>({exe:'fixture'}),bootTimeout:2000});
 const driver={inputMayBeHeld:false,async abort(){},async call(){throw Object.assign(Error('no input in this test'),{code:'fixture'});}};
 const r=new Runtime({guardian,driver,sessions:{register(){},close(){},async withInput(_o,_t,run){return run();}},latchFile:path.join(dir,'emergency.stop'),taskFile:path.join(dir,'task-state.json')});
 return {dir,r,guardian,latch:path.join(dir,'emergency.stop'),spawns:()=>spawns,children};
}
test('a guardian that fails before ready reports its own reason and leaves no Stop',async t=>{
 const {r,latch}=setup(t);
 const reply=await r.ready();
 assert.equal(reply.ready,false);
 assert.equal(reply.error.code,'stop_hotkey_unavailable',JSON.stringify(reply.error));
 assert.match(reply.error.message,/Ctrl\+Alt\+F12/);
 await new Promise(resolve=>setTimeout(resolve,50));
 assert.notEqual(r.state,'stopped','a boot failure is not a Stop');
 assert.equal(readStopLatch(latch),null,'no Stop marker is written');
 assert.ok(!/persistence/.test(r.lastControlReason),r.lastControlReason);
});
test('end closes the task a failed guardian start opened, without a Stop it cannot confirm',async t=>{
 const {r,latch}=setup(t);
 await r.ready();await new Promise(resolve=>setTimeout(resolve,50));
 const ended=await r.finish();
 assert.equal(ended.ended,true,JSON.stringify(ended));
 assert.equal(r.taskOpen,false);
 assert.equal(readStopLatch(latch),null);
});

test('after end, the next ready starts the controls again instead of repeating the old failure',async t=>{
 const {r,spawns}=setup(t);
 await r.ready();await new Promise(resolve=>setTimeout(resolve,50));await r.finish();
 const again=await r.ready();await new Promise(resolve=>setTimeout(resolve,50));
 assert.equal(spawns(),2,'a second start was attempted');assert.equal(again.error.code,'stop_hotkey_unavailable');
});
test('an older native message without a code still names the hotkey; other failures keep the generic code with the native text',async t=>{
 const {r}=setup(t,{line:'{"ev":"error","message":"something new went wrong"}'});
 const reply=await r.ready();
 assert.equal(reply.error.code,'guardian_start_failed');assert.match(reply.error.message,/something new went wrong/);assert.match(reply.error.message,/Run end/);
});
test('controls that were ready and then exit still leave the runtime stopped (a real Stop is never downgraded)',async t=>{
 const {guardian,r,children}=setup(t,{line:null});
 const started=guardian.start();await new Promise(resolve=>setImmediate(resolve));children[0].stdout.write('{"ev":"ready","pid":4242}\n');await started;
 children[0].emit('close',1,null);await new Promise(resolve=>setTimeout(resolve,20));
 assert.equal(r.state,'stopped');assert.equal(guardian.everInitialized,true);
});
test('a task that dispatched input never takes the never-controlled End shortcut',async t=>{
 const {r}=setup(t);
 await r.ready();await new Promise(resolve=>setTimeout(resolve,50));
 r.dispatchStarted=true;
 await assert.rejects(r.finish(),e=>e.code==='guardian_end_unconfirmed');
});

test('a controls pipe that breaks during startup is a failed start, not an unconfirmed Stop',async t=>{
 const {r,children,latch}=setup(t,{line:null});
 const reply=r.ready();await new Promise(resolve=>setTimeout(resolve,20));children[0].stdin.emit('error',Object.assign(Error('EPIPE'),{code:'EPIPE'}));
 const result=await reply;await new Promise(resolve=>setTimeout(resolve,50));
 assert.equal(result.ready,false);assert.notEqual(r.state,'stopped');assert.equal(readStopLatch(latch),null);
 assert.equal((await r.finish()).ended,true);
});
