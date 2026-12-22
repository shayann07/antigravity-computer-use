// #222: on macOS a host app (Antigravity) that quits or restarts signals its
// sidecar's whole process group. The ownership lease helper dies at once; the
// service used to trap SIGTERM, refuse to stop while a Stop was unconfirmed,
// and stay up without its lease, failing every later ready with
// service_ownership_lost. Real processes, a real lease and a real group signal.
import {testDirectory} from './paths.mjs';
import test from 'node:test';import assert from 'node:assert/strict';
import fs from 'node:fs';import path from 'node:path';
import {spawn} from 'node:child_process';import {fileURLToPath} from 'node:url';
import {acquireServiceLease} from '../server/service-lease.mjs';

const root=path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const alive=pid=>{try{process.kill(pid,0);return true;}catch{return false;}};

test('a group SIGTERM from the host app ends a service whose Stop is unconfirmed, and frees its lease',{skip:process.platform!=='darwin'},async()=>{
 const base=fs.mkdtempSync(path.join(testDirectory('tmp'),'agcu-host-restart-'));const dir=path.join(base,'data');
 // The service under test: a runtime whose Stop can never be confirmed, as
 // after the native controls were lost.
 const service=`import {serveDesktop} from ${JSON.stringify(path.join(root,'server/desktop-service.mjs'))};
const runtime={status:()=>({state:'stopped',task_open:true}),async stop(){},async close(){throw Object.assign(Error('Native Stop is unconfirmed.'),{code:'guardian_stop_unconfirmed'});}};
await serveDesktop({directory:${JSON.stringify(dir)},runtime,requireTaskOwnership:false,requireGlobalCoordination:false});
process.stdout.write('serving\\n');`;
 // detached: its own process group, as a sidecar started by the host app.
 const child=spawn(process.execPath,['--input-type=module','-e',service],{detached:true,stdio:['ignore','pipe','pipe']});
 const closed=new Promise(resolve=>child.once('close',(code,signal)=>resolve({code,signal})));
 let lease;
 try{
  await new Promise((resolve,reject)=>{let out='',err='';const timer=setTimeout(()=>reject(Error('service did not start: '+err)),20000);
   child.stdout.on('data',d=>{out+=d;if(out.includes('serving')){clearTimeout(timer);resolve();}});child.stderr.on('data',d=>{err+=d;});
   child.once('close',()=>{clearTimeout(timer);reject(Error('service exited early: '+err));});});
  process.kill(-child.pid,'SIGTERM');
  const ended=await Promise.race([closed,new Promise(resolve=>setTimeout(()=>resolve(null),8000))]);
  assert.notEqual(ended,null,'the service must not stay up after the host app signals its group');
  assert.equal(alive(child.pid),false);
  // The next controller can own the data directory again.
  lease=await acquireServiceLease(dir);lease.assertHeld();
 }finally{
  await lease?.release().catch(()=>{});
  if(alive(child.pid)){try{process.kill(-child.pid,'SIGKILL');}catch{}await closed;}
  fs.rmSync(base,{recursive:true,force:true});
 }
});
