// The App sidecar is the one long-lived home for the controller. Antigravity
// restarts it after every exit (restart_policy "always"), so `serve` must
// never exit just because another controller of this installation is alive:
// that exit used to leave the sidecar down for the rest of the App session,
// and the agent then started controllers from its own terminal, which the App
// ends with the command (seen as repeated session_unavailable).
import fs from 'node:fs';import path from 'node:path';import os from 'node:os';
import {SIDECAR_ID} from './sidecar.mjs';
import {recordedProcessAlive} from '../server/recovery.mjs';

const sameFile=(a,b)=>{const x=path.resolve(a),y=path.resolve(b);return process.platform==='win32'?x.toLowerCase()===y.toLowerCase():x===y;};
const readJson=(file,io)=>JSON.parse(io.readFileSync(file,'utf8').replace(/^﻿/,''));

// The App sidecar runs this installation's controller only when the global
// direct install registered it (idle policy "release") and the App config
// still has it enabled. A disabled or missing entry means nothing restarts it.
export function sidecarEnabled(policy,{home=os.homedir(),io=fs}={}){
 if(!policy?.installed||policy.idle_policy!=='release')return false;
 try{
  const profile=path.join(home,'.gemini','config');
  if(!io.existsSync(path.join(profile,'sidecars',SIDECAR_ID,'sidecar.json')))return false;
  return readJson(path.join(profile,'config.json'),io)?.sidecars?.[SIDECAR_ID]?.enabled===true;
 }catch{return false;}
}

// After an update the installation pins a newer release; a sidecar still
// running the old one must hand over (the App reads the rewritten sidecar.json
// when it starts the sidecar again) rather than serve an old build.
export function releaseSuperseded(installRoot,releaseRoot,{io=fs}={}){
 try{const pinned=readJson(path.join(installRoot,'deployments.json'),io)?.global?.release;return typeof pinned==='string'&&!sameFile(pinned,releaseRoot);}
 catch{return false;}
}

// Why the sidecar must wait before serving, or null when it may serve now.
// probe() asks the saved controller for status (resolves a reply, or throws
// when nothing answers); alive(pid,file) tests the process a record names. An unresponsive live
// controller may still hold input, so it is waited out, never replaced.
export async function sidecarWaitReason(installRoot,{probe,alive=recordedProcessAlive,io=fs}){
 if(io.existsSync(path.join(installRoot,'update-switching.json')))return 'update_switching';
 const file=path.join(installRoot,'data','desktop-session.json');let saved;try{saved=readJson(file,io);}catch{return null;}
 try{const reply=await probe(saved);if(reply?.ok)return 'controller_running';}catch{}
 if(Number.isSafeInteger(saved?.pid)&&saved.pid>0&&saved.pid!==process.pid&&alive(saved.pid,file))return 'controller_unresponsive';
 return null;
}

// A controller lease held by an installer or updater (or a controller that
// is just starting) refuses serveDesktop; that is a reason to wait, not to exit.
export const LEASE_HELD_CODES=new Set(['service_already_running','service_lease_timeout']);

// Waits until the sidecar may serve, then serves. Returns the service, or
// {superseded:true} when a newer release owns the installation.
export async function superviseSidecar({installRoot,releaseRoot,probe,alive,serve,sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms)),onWait=()=>{},intervalMs=2000,io=fs}){
 let last=null;
 for(;;){
  if(releaseSuperseded(installRoot,releaseRoot,{io}))return {superseded:true};
  let reason=await sidecarWaitReason(installRoot,{probe,alive,io});
  if(!reason){
   try{return await serve();}
   catch(error){if(!LEASE_HELD_CODES.has(error?.code))throw error;reason='controller_lease_held';}
  }
  if(reason!==last){onWait(reason);last=reason;}
  await sleep(intervalMs);
 }
}

// The sidecar records its own pid when it starts, so start/ready can tell a
// sidecar that is running (or about to serve) from one that never ran here.
export const SUPERVISOR_FILE='sidecar-supervisor.json';
export function markSupervisor(installRoot,{pid=process.pid,io=fs}={}){
 try{io.writeFileSync(path.join(installRoot,'data',SUPERVISOR_FILE),JSON.stringify({pid,started_at:new Date().toISOString()}));}catch{}
}
// How long start/ready may wait for the sidecar's controller, in ms. Never
// during an update switch: the updater's own start has a 20 s limit and the
// sidecar waits for the switch to end. A live supervisor serves within
// seconds; one that ran here before is restarted by the App within about two.
// No record (Antigravity never ran it, or another host) means no wait.
export function sidecarWaitMs(installRoot,{alive=recordedProcessAlive,io=fs}={}){
 if(io.existsSync(path.join(installRoot,'update-switching.json')))return 0;
 const file=path.join(installRoot,'data',SUPERVISOR_FILE);let pid;try{pid=readJson(file,io)?.pid;}catch{return 0;}
 return Number.isSafeInteger(pid)&&pid>0&&pid!==process.pid&&alive(pid,file)?10000:5000;
}

// With the sidecar enabled, start/ready wait for the sidecar's controller
// instead of starting one from the agent's terminal. found() resolves a reply
// when a matching controller answers, otherwise null.
export async function waitForSidecarController({found,sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms)),timeoutMs=5000,intervalMs=250,now=()=>Date.now()}){
 const deadline=now()+timeoutMs;
 for(;;){
  const reply=await found().catch(()=>null);if(reply)return reply;
  if(now()>=deadline)return null;
  await sleep(intervalMs);
 }
}
