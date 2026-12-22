import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';import path from 'node:path';
import {testDirectory} from './paths.mjs';
import {superviseSidecar,sidecarWaitReason,sidecarEnabled,releaseSuperseded,waitForSidecarController} from '../scripts/sidecar-supervision.mjs';
import {holdIdleController} from '../scripts/controller-hold.mjs';
import {SIDECAR_ID} from '../scripts/sidecar.mjs';
import * as SUPERVISION from '../scripts/sidecar-supervision.mjs';
import {acquireServiceLease} from '../server/service-lease.mjs';

const root=name=>{const dir=fs.mkdtempSync(path.join(testDirectory('tmp'),name+'-'));fs.mkdirSync(path.join(dir,'data'));return dir;};
const session=(dir,pid=424242)=>fs.writeFileSync(path.join(dir,'data','desktop-session.json'),JSON.stringify({pid,pipe:'x',secret:'s'}));
const noSleep=async()=>{};

// Seen live: the sidecar started while a controller launched from an agent's
// terminal was running, printed its status and exited 0; under on-failure the
// App never started it again, and when that controller died nothing served.
test('the sidecar waits while another controller answers, then serves once it is gone',async()=>{
 const dir=root('sidecar-wait');try{
  session(dir);let answers=3,served=0;const waits=[];
  const result=await superviseSidecar({installRoot:dir,releaseRoot:dir,alive:()=>false,sleep:noSleep,
   probe:async()=>{if(answers-->0)return {ok:true};throw Object.assign(Error('gone'),{code:'session_unavailable'});},
   serve:async()=>{served++;return {served:true};},onWait:reason=>waits.push(reason)});
  assert.deepEqual(result,{served:true});assert.equal(served,1,'serves exactly once, after the other controller is gone');
  assert.deepEqual(waits,['controller_running'],'one standby note per reason, not one per poll');
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});

test('an unresponsive live controller is waited out, never replaced',async()=>{
 const dir=root('sidecar-unresponsive');try{
  session(dir);let alive=2,served=false;
  await superviseSidecar({installRoot:dir,releaseRoot:dir,sleep:noSleep,probe:async()=>{throw Error('no answer');},alive:()=>alive-->0,serve:async()=>{served=true;return {};}});
  assert.equal(served,true);assert.equal(alive,-1,'served only after the process was gone');
  assert.equal(await sidecarWaitReason(dir,{probe:async()=>{throw Error('x');},alive:()=>true}),'controller_unresponsive');
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});

test('the sidecar waits while an update switches releases or an install holds the controller lease',async()=>{
 const dir=root('sidecar-update');try{
  fs.writeFileSync(path.join(dir,'update-switching.json'),'{}');
  assert.equal(await sidecarWaitReason(dir,{probe:async()=>({ok:false}),alive:()=>false}),'update_switching');
  fs.unlinkSync(path.join(dir,'update-switching.json'));
  let refusals=2;const waits=[];
  const result=await superviseSidecar({installRoot:dir,releaseRoot:dir,sleep:noSleep,probe:async()=>null,alive:()=>false,onWait:r=>waits.push(r),
   serve:async()=>{if(refusals-->0)throw Object.assign(Error('owned'),{code:'service_already_running'});return {ok:true};}});
  assert.deepEqual(result,{ok:true});assert.deepEqual(waits,['controller_lease_held']);
  await assert.rejects(superviseSidecar({installRoot:dir,releaseRoot:dir,sleep:noSleep,probe:async()=>null,alive:()=>false,serve:async()=>{throw Object.assign(Error('storage'),{code:'insecure_storage_ancestor'});}}),{code:'insecure_storage_ancestor'},'other failures still end the sidecar');
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});

test('a sidecar on a release the installation no longer pins hands over instead of serving it',async()=>{
 const dir=root('sidecar-superseded');try{
  const old=path.join(dir,'releases','2.0.3'),current=path.join(dir,'releases','2.0.4');
  fs.writeFileSync(path.join(dir,'deployments.json'),JSON.stringify({global:{release:current}}));
  assert.equal(releaseSuperseded(dir,old),true);assert.equal(releaseSuperseded(dir,current),false);
  let served=false;
  assert.deepEqual(await superviseSidecar({installRoot:dir,releaseRoot:old,sleep:noSleep,probe:async()=>null,alive:()=>false,serve:async()=>{served=true;}}),{superseded:true});
  assert.equal(served,false);
  fs.rmSync(path.join(dir,'deployments.json'));assert.equal(releaseSuperseded(dir,old),false,'no registry (a checkout) is never superseded');
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});

test('start and ready count on the sidecar only when the App has it registered and enabled',()=>{
 const home=fs.mkdtempSync(path.join(testDirectory('tmp'),'sidecar-home-'));try{
  const profile=path.join(home,'.gemini','config'),definition=path.join(profile,'sidecars',SIDECAR_ID,'sidecar.json');
  const policy={installed:true,idle_policy:'release'};
  assert.equal(sidecarEnabled(policy,{home}),false,'no definition');
  fs.mkdirSync(path.dirname(definition),{recursive:true});fs.writeFileSync(definition,'{}');
  fs.writeFileSync(path.join(profile,'config.json'),JSON.stringify({sidecars:{[SIDECAR_ID]:{enabled:false}}}));
  assert.equal(sidecarEnabled(policy,{home}),false,'disabled in the App');
  fs.writeFileSync(path.join(profile,'config.json'),JSON.stringify({sidecars:{[SIDECAR_ID]:{enabled:true}}}));
  assert.equal(sidecarEnabled(policy,{home}),true);
  assert.equal(sidecarEnabled({...policy,idle_policy:'shutdown'},{home}),false,'a manual install without the sidecar');
  assert.equal(sidecarEnabled({...policy,installed:false},{home}),false);
 }finally{fs.rmSync(home,{recursive:true,force:true});}
});

test('ready waits only for a sidecar that ran here, briefly, and never during an update switch',()=>{
 const dir=root('sidecar-wait-ms');try{
  const {markSupervisor,sidecarWaitMs}=SUPERVISION;
  assert.equal(sidecarWaitMs(dir,{alive:()=>true}),0,'Antigravity never ran the sidecar here (another host, or App closed since install)');
  markSupervisor(dir,{pid:777777});
  assert.equal(sidecarWaitMs(dir,{alive:()=>true}),10000,'a live supervisor serves within seconds');
  assert.equal(sidecarWaitMs(dir,{alive:()=>false}),5000,'the App restarts an exited sidecar within about two seconds');
  fs.writeFileSync(path.join(dir,'update-switching.json'),'{}');
  assert.equal(sidecarWaitMs(dir,{alive:()=>true}),0,'the updater start has a 20 s limit and the sidecar holds off during the switch');
  assert.ok(Math.max(10000,5000)<20000,'every wait stays inside the updater start limit');
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});

test('ready waits for the sidecar controller and gives up after its limit',async()=>{
 let calls=0,clock=0;
 assert.deepEqual(await waitForSidecarController({found:async()=>++calls>=3?{ok:1}:null,sleep:async ms=>{clock+=ms;},now:()=>clock}),{ok:1});
 calls=0;clock=0;
 assert.equal(await waitForSidecarController({found:async()=>{calls++;throw Error('nothing yet');},sleep:async ms=>{clock+=ms;},now:()=>clock,timeoutMs:1000,intervalMs:250}),null);
 assert.equal(calls,5,'checks until the deadline, then falls back');
});

test('the launcher routes serve through the supervisor and makes start and ready wait for the sidecar',()=>{
 const source=fs.readFileSync(new URL('../scripts/desktop.mjs',import.meta.url),'utf8');
 const serve=source.indexOf("if(command==='serve'&&policy.idle_policy==='release'){"),existing=source.indexOf('let existing,saved;'),spawnAt=source.indexOf("'--serve'],{detached:true");
 assert.ok(serve>0&&serve<existing,'the sidecar serve is decided before the reconnect path, which used to make it exit');
 assert.match(source.slice(serve,existing),/markSupervisor\(/);assert.match(source.slice(serve,existing),/superviseSidecar\(/);
 assert.ok(source.indexOf("if(command==='serve'){",existing)>existing,'a manual serve without the sidecar keeps its old behaviour');
 const wait=source.indexOf('if(sidecarWait>0){');assert.ok(wait>0&&wait<spawnAt,'start and ready wait for the sidecar before starting a controller here');
 assert.match(source,/sidecarEnabled\(policy\)\?sidecarWaitMs\(/);
});

test('an installer shuts down an idle controller and holds its lease; a task or unknown state is left alone',async()=>{
 const dir=root('hold');try{
  session(dir,515151);let running=true;const commands=[];
  const command=name=>{commands.push(name);if(name==='status')return {ok:true,state:'idle',task_open:false,approved_apps:[]};running=false;return {ok:true,closed:true};};
  const lease={release:async()=>{}};
  assert.equal(await holdIdleController(dir,{command,alive:()=>running,sleep:noSleep,acquireLease:async data=>{assert.equal(data,path.join(dir,'data'));return lease;}}),lease);
  assert.deepEqual(commands,['status','shutdown']);
  for(const status of [{ok:true,state:'idle',task_open:true,approved_apps:[]},{ok:true,state:'active',task_open:false,approved_apps:[]},{ok:true,state:'idle',task_open:false,approved_apps:[{pid:1}]},{ok:false},null]){
   commands.length=0;let acquired=false;
   assert.equal(await holdIdleController(dir,{command:name=>{commands.push(name);return status;},alive:()=>true,sleep:noSleep,acquireLease:async()=>{acquired=true;return lease;}}),null);
   assert.deepEqual(commands,['status'],'never shut down: '+JSON.stringify(status));assert.equal(acquired,false);
  }
  // The sidecar restarted a fresh idle controller before the lease was taken.
  running=true;commands.length=0;let tries=0;
  const held=await holdIdleController(dir,{command:name=>{commands.push(name);if(name==='status')return {ok:true,state:'idle',task_open:false,approved_apps:[]};running=false;return {ok:true};},alive:()=>running,sleep:noSleep,
   acquireLease:async()=>{if(tries++===0){running=true;throw Object.assign(Error('owned'),{code:'service_already_running'});}return lease;}});
  assert.equal(held,lease);assert.deepEqual(commands,['status','shutdown','status','shutdown']);
  commands.length=0;
  assert.equal(await holdIdleController(dir,{command:name=>{commands.push(name);return null;},alive:()=>false,sleep:noSleep,acquireLease:async()=>{throw Object.assign(Error('storage'),{code:'insecure_storage_ancestor'});}}),null,'any other lease failure falls back to the plain install');
  assert.equal(await holdIdleController(path.join(dir,'missing'),{command:()=>{throw Error('not called');},acquireLease:async()=>{throw Error('not called');}}),null,'a fresh install has nothing to hold');
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});

test('the installer releases the held controller even when the install fails',async()=>{
 const {installHoldingController}=await import('../scripts/install.mjs');
 const dir=root('hold-release');try{
  let released=0;
  await assert.rejects(installHoldingController({target:dir,bundle:path.join(dir,'no-bundle')},{hold:async target=>{assert.equal(target,path.resolve(dir));return {release:async()=>{released++;}};}}));
  assert.equal(released,1);
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});

test('an unreachable controller tells the agent to run ready again with or without the sidecar',async()=>{
 const {failureReply}=await import('../scripts/desktop.mjs');const {withRecovery}=await import('../server/recovery-guide.mjs');
 const lost=()=>Object.assign(Error('unreachable'),{code:'session_unavailable'});
 const withSidecar=withRecovery(failureReply(lost(),{sidecar:()=>true}));
 assert.equal(withSidecar.next_action,'ready_after_sidecar_restart');assert.equal(withSidecar.replay_allowed,false);
 assert.equal(withSidecar.recovery.actor,'agent');assert.equal(withSidecar.recovery.command,'ready');
 const manual=withRecovery(failureReply(lost(),{sidecar:()=>false}));
 assert.equal(manual.next_action,'ready_to_restart_controller');assert.equal(manual.recovery.actor,'agent');assert.equal(manual.recovery.command,'ready');
});

// The lease codes the supervisor waits on come from the real ownership helper.
test('a real second controller lease makes the sidecar wait, then it serves once the first is released',async t=>{
 const dir=root('sidecar-real-lease');let first;
 try{
  try{first=await acquireServiceLease(path.join(dir,'data'));}
  catch(error){if(['storage_unsafe_ancestor','insecure_storage_ancestor','storage_permissions_conflict'].includes(error.code)){t.skip('native private storage qualification refused: '+error.code);return;}throw error;}
  const waits=[];let second;
  const result=await superviseSidecar({installRoot:dir,releaseRoot:dir,probe:async()=>null,alive:()=>false,intervalMs:50,onWait:r=>waits.push(r),
   sleep:async ms=>{if(first){await first.release();first=null;}await new Promise(resolve=>setTimeout(resolve,ms));},
   serve:async()=>{second=await acquireServiceLease(path.join(dir,'data'));return {served:true};}});
  assert.deepEqual(result,{served:true});assert.deepEqual(waits,['controller_lease_held'],'the real refusal is a reason to wait');
  await second.release();
 }finally{await first?.release();fs.rmSync(dir,{recursive:true,force:true});}
});
