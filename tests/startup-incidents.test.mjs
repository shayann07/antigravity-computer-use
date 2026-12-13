import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';import path from 'node:path';
import {EventEmitter} from 'node:events';import {PassThrough} from 'node:stream';
import {testDirectory} from './paths.mjs';
import {Guardian} from '../server/guardian.mjs';
import {Incidents} from '../server/incidents.mjs';

// A helper that reports ready after `delay` ms, or never.
const helper=(delay)=>()=>{
 const child=new EventEmitter();child.stdout=new PassThrough();child.stderr=new PassThrough();child.stdin=new PassThrough();child.pid=4242;
 child.kill=()=>{clearTimeout(child.timer);child.emit('close',null,'SIGTERM');return true;};
 if(delay!=null)child.timer=setTimeout(()=>child.stdout.write('{"ev":"ready","pid":4242}\n'),delay);
 return child;
};

// #195: on a fresh install the first ready timed out at 10 s and the second
// worked, so the first start of a controller's controls gets longer.
test('the first start of the controls gets three times the normal limit; later starts keep it',async()=>{
 const g=new Guardian({},{spawnProcess:helper(60),host:()=>({exe:'fixture'}),bootTimeout:25});
 await g.start();assert.equal(g.initialized,true,'a 60 ms cold start fits the 75 ms first-start limit');
 assert.equal(new Guardian({}).firstBootTimeout,30000,'the default first start allows 30 s');
 g.proc.emit('close',0,null);
 g.spawnProcess=helper(60);
 await assert.rejects(g.start(),e=>e.code==='guardian_start_timeout','after one successful start the 25 ms limit applies again');
 const slow=new Guardian({},{spawnProcess:helper(null),host:()=>({exe:'fixture'}),bootTimeout:5,firstBootTimeout:5});
 await assert.rejects(slow.start(),e=>e.code==='guardian_start_timeout','a helper that never answers still times out');
});

// #195's diagnostics read code "unknown": startup and connection failures were
// missing from the incident allowlist, so they could not be told apart.
test('startup and connection failures keep their code in incident reports',async()=>{
 const dir=fs.mkdtempSync(path.join(testDirectory('tmp'),'startup-incidents-'));
 try{
  const incidents=new Incidents(dir);
  const codes=['guardian_start_timeout','guardian_start_failed','stop_hotkey_unavailable','input_monitoring_unavailable','input_lease_held','session_unavailable','session_unresponsive','caller_low_integrity','guardian_end_unconfirmed','task_requires_end'];
  for(const code of codes)incidents.record('computer_ready',{error:{code}});
  const recorded=new Set(incidents.read().map(entry=>entry.code));
  for(const code of codes)assert.ok(recorded.has(code),code+' is recorded as itself, not unknown');
  incidents.record('computer_ready',{error:{code:'Some free text from an app'}});
  assert.ok(incidents.read().some(entry=>entry.code==='unknown'),'anything not on the list is still reduced to unknown');
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});
