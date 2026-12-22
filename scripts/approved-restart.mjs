// `restart --approved`: ends this installation's own controller after the
// person agreed in chat, when it runs but no longer answers. It used to be left
// to the person at the desk. Nothing here clears a Stop or replays input: the
// guardian releases held input when its controller goes, and the next ready
// settles the interrupted task from its records.
import fs from 'node:fs';
import {recordedProcessAlive,recordedProcessConfirmed} from '../server/recovery.mjs';
import {acquireServiceLease} from '../server/service-lease.mjs';

const refuse=message=>{throw Object.assign(Error(message),{code:'restart_unverified'});};

// Resolves {ended:false} when nothing needs ending (no live controller, or it
// answers after all), {ended:true} once the recorded controller has exited.
export async function endUnresponsiveController({file,directory,probe,attempts=3,alive=recordedProcessAlive,confirmed=recordedProcessConfirmed,acquireLease=acquireServiceLease,kill=pid=>process.kill(pid,'SIGKILL'),sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms)),waits=100}){
 const read=()=>{try{return JSON.parse(fs.readFileSync(file,'utf8'));}catch{return null;}},saved=read();
 if(!alive(saved?.pid,file))return {ended:false};
 // A busy controller can miss one short deadline; only silence throughout counts.
 // Any reply, a refusal included, is an answer.
 for(let i=0;i<attempts;i++){if(i)await sleep(1000);try{await probe(saved);return {ended:false,answered:true};}catch{}}
 // Two independent proofs before ending a process: it is the one that wrote the
 // record, and a controller still holds this installation's kernel lease.
 if(saved.pid===process.pid||!confirmed(saved.pid,file))refuse('The recorded process could not be identified as this installation\'s controller, so it was not ended. Report this; signing out or restarting the computer clears it.');
 let held=false;try{const lease=await acquireLease(directory);await lease.release();}catch(error){held=error?.code==='service_already_running';}
 if(!held)refuse('No controller holds this installation\'s lease, so the recorded process was not ended. Report this; signing out or restarting the computer clears it.');
 // The probes take seconds. A controller that replaced this one meanwhile wrote
 // a new record, and the old id may be anyone's by now.
 const current=read();if(current?.pid!==saved.pid||current.secret!==saved.secret||!confirmed(saved.pid,file))return {ended:false};
 try{kill(saved.pid);}catch(error){if(error.code!=='ESRCH')throw error;}
 for(let i=0;i<waits&&alive(saved.pid,file);i++)await sleep(100);
 if(alive(saved.pid,file))refuse('The controller did not exit.');
 return {ended:true};
}
