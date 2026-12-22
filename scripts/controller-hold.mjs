// The App sidecar restarts the controller after every exit (restart_policy
// "always"), so asking the person to run `shutdown` no longer frees an
// installation: the sidecar is back within seconds and the installer refused
// again. An idle controller with no open task is shut down here, and its
// ownership lease is held for the whole install so the sidecar waits (the
// updater holds the same lease for the same reason). A controller with a
// task, approved apps or an unknown state is left alone; the installer's own
// refusal then explains what to do.
import fs from 'node:fs';import path from 'node:path';import {spawnSync} from 'node:child_process';
import {recordedProcessAlive} from '../server/recovery.mjs';

const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));

// Runs one lifecycle command through the installation's own launcher and
// returns its JSON reply, or null when it gives none.
export function launcherCommand(root,command,{run=spawnSync,timeout=30000}={}){
 const node=path.join(root,process.platform==='win32'?'cu-node.exe':'cu-node'),launcher=path.join(root,'cu.mjs');
 if(!fs.existsSync(node)||!fs.existsSync(launcher))return null;
 const result=run(node,[launcher,command],{encoding:'utf8',windowsHide:true,timeout});
 const line=String(result.stdout||'').trim().split(/\r?\n/).filter(Boolean).pop();
 try{return line?JSON.parse(line):null;}catch{return null;}
}

export async function holdIdleController(root,{acquireLease,command=(name)=>launcherCommand(root,name),alive=recordedProcessAlive,sleep=pause,attempts=3,startupWaits=40}={}){
 const data=path.join(root,'data');
 if(!fs.existsSync(data))return null;
 const session=path.join(data,'desktop-session.json');
 for(let attempt=0,waits=0;attempt<attempts;){
  let pid=null;try{pid=JSON.parse(fs.readFileSync(session,'utf8')).pid;}catch{}
  if(alive(pid,session)){attempt++;
   const status=command('status');
   if(status?.ok!==true||status.task_open!==false||status.approved_apps?.length||!['idle','stopped'].includes(status.state))return null;
   const closed=command('shutdown');
   if(closed?.ok!==true)return null;
   for(let i=0;i<50&&alive(pid);i++)await sleep(100);
   if(alive(pid))return null;
  }
  // Any other lease failure leaves the plain install to decide: it still
  // refuses a live service, so holding is never a new way for it to fail.
  try{return await acquireLease(data);}
  catch(error){if(error?.code!=='service_already_running')return null;}
  // The sidecar started a fresh controller between the shutdown and the
  // lease; that one is idle too, so close it the same way once it has written
  // its record. A lease that stays held with no matching record still belongs
  // to a live controller, so the install must not go ahead.
  if(++waits>startupWaits)throw Object.assign(Error('A controller still holds this installation; no installation files were changed. Run ready, then end and shutdown, and install again.'),{code:'controller_lease_held'});
  await sleep(300);
 }
 return null;
}
