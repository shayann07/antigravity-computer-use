import {testDirectory} from './paths.mjs';
import test from 'node:test';import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import fs from 'node:fs';import path from 'node:path';
import {Driver,HostError} from '../server/driver.mjs';
import {Runtime} from '../server/runtime.mjs';

// Keys held between calls on macOS (#203 port): every way the worker can go
// away while a hold is live runs the independent release helper, and a new
// grant or launch lets the hold go before control is activated again. Since
// #219 the driver runs the helper on every platform, so Windows is pinned too.
function asPlatform(value,fn){
 const real=Object.getOwnPropertyDescriptor(process,'platform');
 Object.defineProperty(process,'platform',{value});
 return Promise.resolve().then(fn).finally(()=>Object.defineProperty(process,'platform',real));
}
function exitedProc(){
 const p=new EventEmitter();p.pid=4242;p.exitCode=0;p.signalCode=null;p.killed=false;
 p.stdin={write(){},destroy(){}};p.kill=()=>{};return p;
}
function liveProc(){
 const p=new EventEmitter();p.pid=4243;p.exitCode=null;p.signalCode=null;p.killed=false;p.written=[];
 p.stdin={write(line){p.written.push(line);},destroy(){}};
 p.kill=()=>{p.exitCode=0;queueMicrotask(()=>p.emit('exit',0,null));return true;};
 return p;
}
function driverWith(proc){
 const d=new Driver();d.exitTimeoutMs=200;let helper=0;
 d.releaseHeldInputs=async()=>{helper++;return true;};
 d.proc=proc;d.info={pid:proc.pid};d.start=async()=>d.info;
 return {d,helper:()=>helper};
}
const exitError=()=>new HostError('host_exited','Host process exited (code=null signal=SIGKILL).',null);

for(const platform of ['darwin','win32']){
 test(`${platform}: a worker that dies while keys are held runs the release helper`,()=>asPlatform(platform,async()=>{
  const proc=exitedProc(),{d,helper}=driverWith(proc);
  d.holding={keys:['w'],hwnd:7};assert.equal(d.inputMayBeHeld,false);
  d.workerFailed(proc,exitError());
  await d.aborting?.catch(()=>{});
  assert.equal(helper(),1);
  assert.equal(d.holding,null);
 }));
 test(`${platform}: abort with keys held runs the release helper`,()=>asPlatform(platform,async()=>{
  const proc=exitedProc(),{d,helper}=driverWith(proc);
  d.holding={keys:['w'],hwnd:7};
  await d.abort();
  assert.equal(helper(),1);
  assert.equal(d.holding,null);assert.equal(d.inputMayBeHeld,false,'a confirmed release leaves later calls allowed');
 }));
}

test('darwin: a worker killed while the hold call is in flight runs the release helper',()=>asPlatform('darwin',async()=>{
 const proc=liveProc(),{d,helper}=driverWith(proc);
 const pending=d.call('hold',{keys:'w'}).catch(e=>e);
 await new Promise(setImmediate);
 assert.equal(proc.written.length,1,'hold was written to the worker');
 proc.exitCode=null;proc.signalCode='SIGKILL';
 d.workerFailed(proc,exitError());
 await d.aborting?.catch(()=>{});
 await pending;
 assert.equal(helper(),1);
}));

test('darwin: a worker killed right after a hold answers still has its keys released',()=>asPlatform('darwin',async()=>{
 const proc=liveProc(),{d,helper}=driverWith(proc);
 const pending=d.call('hold',{keys:'w'});
 await new Promise(setImmediate);
 const id=JSON.parse(proc.written[0]).id;
 d._onLine(JSON.stringify({id,ok:true,ms:3,result:{holding:{keys:['w'],hwnd:7,held_ms:0,ms_left:5000}}}));
 await pending;
 proc.exitCode=0;d.workerFailed(proc,exitError());
 await d.aborting?.catch(()=>{});
 assert.equal(helper(),1,'a kill right after the reply still lifts the keys');
}));

test('win32: a worker that dies with a hold call in flight runs the release helper',()=>asPlatform('win32',async()=>{
 const proc=liveProc(),{d,helper}=driverWith(proc);
 const pending=d.call('hold',{keys:'w'}).catch(e=>e);
 await new Promise(setImmediate);
 proc.exitCode=0;
 d.workerFailed(proc,exitError());
 await d.aborting?.catch(()=>{});
 await pending;
 assert.equal(helper(),1);assert.equal(d.holding??null,null);
}));

// grant: a newly approved app activates control again, which lifts every
// ledger key natively. On macOS the hold is released first, so it is reported.
function grantHarness(){
 const ops=[];
 const w={hwnd:5,pid:50,started:'s',path:'/Applications/Other.app/Contents/MacOS/Other',title:'Other',rect:[0,0,10,10]};
 const r=Object.create(Runtime.prototype);
 Object.assign(r,{state:'active',generation:1,token:'t',deadline:Date.now()+60000,remaining:10,grants:new Map(),
  check(){},async app(){return w;},showControls(){},
  guardian:{send(){},async prompt(){ops.push('prompt');return {allowed:true};},async request(m){ops.push(m.op);return {allowed:true};}},
  driver:{epoch:1,proc:{},info:{pid:99},holding:{keys:['w']},async abort(){ops.push('abort');},
   async call(op){ops.push(op);if(op==='release')return {result:{released:{keys:['w'],released:'release',held_ms:10}}};throw Error('unexpected '+op);}}});
 return {r,ops};
}
test('darwin: grant releases a live hold before activating control',()=>asPlatform('darwin',async()=>{
 const {r,ops}=grantHarness();
 await Runtime.prototype.grant.call(r,5,'test');
 assert(ops.includes('activate'),JSON.stringify(ops));
 assert(ops.indexOf('release')>=0&&ops.indexOf('release')<ops.indexOf('activate'),'release before activate: '+JSON.stringify(ops));
 assert.equal(r.driver.holding,null);
}));
test('win32: grant does not send release before activating control',()=>asPlatform('win32',async()=>{
 const {r,ops}=grantHarness();
 await Runtime.prototype.grant.call(r,5,'test');
 assert(ops.includes('activate'));assert(!ops.includes('release'),JSON.stringify(ops));
}));

test('darwin: launch releases a live hold before activating control',{skip:process.platform!=='darwin'},async()=>{
 const dir=fs.mkdtempSync(path.join(testDirectory('tmp'),'agcu-hold-launch-'));
 try{
  const app=path.join(dir,'OwnedTest.app'),exe=path.join(app,'Contents/MacOS/OwnedTest');
  fs.mkdirSync(path.dirname(exe),{recursive:true});
  fs.writeFileSync(path.join(app,'Contents/Info.plist'),'<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleExecutable</key><string>OwnedTest</string></dict></plist>');
  fs.writeFileSync(exe,'not executed: mock tests only');
  const ops=[];
  const r={state:'active',generation:1,token:'t',deadline:Date.now()+60000,remaining:10,check(){},stamp(){return {};},
   sessions:{async withInput(_op,_t,run){return run();}},
   guardian:{send(){},async start(){},async request(m){ops.push(m.op);return {allowed:true};},async prompt(){return {allowed:true,permit:'p'};}},
   driver:{epoch:1,info:{pid:99},proc:{},holding:{keys:['w']},async start(){},async abort(){ops.push('abort');},
    async call(op){ops.push(op);if(op==='release')return {result:{released:{keys:['w'],released:'release',held_ms:10}}};if(op==='launch')return {result:{pid:123,path:app}};return {result:{windows:[]}};}}};
  await Runtime.prototype.launch.call(r,{app,reason:'test'}).catch(()=>{});
  assert(ops.includes('activate'),JSON.stringify(ops));
  assert(ops.indexOf('release')>=0&&ops.indexOf('release')<ops.indexOf('activate'),'release before activate: '+JSON.stringify(ops));
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});
