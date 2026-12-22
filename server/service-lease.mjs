// Lifetime ownership for one controller per private data directory. The small
// existing Windows storage helper holds a kernel mutex until this pipe closes.
import {spawn,spawnSync} from 'node:child_process';import path from 'node:path';import {EventEmitter} from 'node:events';
import {ensureStorageGuard,storageOperationAsync} from './storage.mjs';
const psState=pid=>spawnSync('/bin/ps',['-o','stat=','-p',String(pid)],{encoding:'utf8',timeout:1000});
export async function acquireServiceLease(directory,{spawnProcess=spawn,helper=ensureStorageGuard(),prepareStorage=storageOperationAsync,startupTimeout=5000,cleanupTimeout=2000,releaseTimeout=2000,processState=psState}={}){
 const child=spawnProcess(helper,['lease',path.resolve(directory)],{windowsHide:true,stdio:['pipe','pipe','pipe']});
 child.stdout.setEncoding('utf8');
 const lease=new EventEmitter();let ready=false,releasing=false,settled=false,buffer='',releasePending,publishPending,nativePrepared=false;
 let resolveExit;const exited=new Promise(resolve=>resolveExit=resolve);
 child.once('close',resolveExit);
 lease.pid=child.pid;lease.lost=false;
 const ownershipError=()=>Object.assign(Error('Controller ownership helper is unavailable. Control must stop.'),{code:'service_ownership_lost'});
 const markLost=()=>{if(!lease.lost){lease.lost=true;lease.emit('lost',ownershipError());}if(publishPending){const pending=publishPending;publishPending=null;clearTimeout(pending.timer);pending.reject(Object.assign(Error('Incident publication outcome is unknown.'),{code:'incident_publish_outcome_unknown'}));}};
 lease.assertHeld=()=>{if(releasing||lease.lost||child.exitCode!==null||child.signalCode!=null){markLost();throw ownershipError();}try{
  process.kill(child.pid,0);
  // A terminated POSIX child may remain a zombie until Node's event loop
  // reaps it. Synchronous rollback can block that loop between guard checks.
  // A ps that failed or timed out (a sleep can outlast its wall-clock
  // timeout) proves nothing; ask again, and fail closed only if it never answers.
  // This blocks every caller, Stop included, so three tries stay within 3 s.
  if(process.platform==='darwin'){let state;for(let i=0;i<3;i++){state=processState(child.pid);if(!state.error&&state.signal==null&&state.status!==null)break;}if(state.status!==0||!/^\s*[A-Z]/.test(state.stdout||'')||/^\s*Z/.test(state.stdout||''))throw Error('helper not live');}
 }catch{markLost();throw ownershipError();}};
 const startup=new Promise((resolve,reject)=>{
  const fail=error=>{if(settled)return;settled=true;clearTimeout(timer);releasing=true;try{child.kill();}catch{}
   // A killed helper may still hold the directory until Windows reaps it.
   // Wait for termination before the caller attempts recovery or cleanup.
   let wait;Promise.race([exited.then(()=>true),new Promise(resolve=>{wait=setTimeout(()=>resolve(false),cleanupTimeout);})]).then(closed=>{clearTimeout(wait);reject(closed?error:Object.assign(Error('Ownership helper termination could not be confirmed. Do not start another controller.'),{code:'service_lease_cleanup_unconfirmed',cause:error}));});};
  const timer=setTimeout(()=>fail(Object.assign(Error('Controller ownership helper did not answer; no controller was started.'),{code:'service_lease_timeout'})),startupTimeout);
  child.on('error',error=>fail(error));child.stderr.on('data',()=>{});
  child.stdin.on('error',()=>{if(ready&&!releasing)markLost();});
  child.stdout.on('data',chunk=>{
   buffer+=chunk;if(buffer.length>8192){if(!ready)fail(Error('Invalid ownership-helper reply.'));else {markLost();try{child.kill();}catch{}}return;}
   while(buffer.includes('\n')){const index=buffer.indexOf('\n'),line=buffer.slice(0,index);buffer=buffer.slice(index+1);
    try{const result=JSON.parse(line);if(!ready){if(!result.ok)throw Object.assign(Error(result.error?.message||'Controller ownership refused.'),{code:result.error?.code||'service_lease_refused'});if(!result.lease_acquired)throw Error('Missing controller ownership acknowledgement.');nativePrepared=result.private_storage_verified===true;clearTimeout(timer);settled=true;ready=true;resolve(lease);}
     else if(publishPending){const pending=publishPending;publishPending=null;clearTimeout(pending.timer);if(result.ok&&result.published)pending.resolve();else pending.reject(Object.assign(Error('Incident publication was not confirmed.'),{code:'incident_publish_outcome_unknown'}));}
    }catch(error){if(!ready)fail(error);else {markLost();try{child.kill();}catch{}}}
   }
  });
  child.once('exit',code=>{
   resolveExit(code);
   // stdout can still contain the structured refusal after exit. Node's
   // close event fires only after the streams drain; preserve that response.
   if(!ready)return;
   if(publishPending){const pending=publishPending;publishPending=null;clearTimeout(pending.timer);pending.reject(Object.assign(Error('Incident publication outcome is unknown.'),{code:'incident_publish_outcome_unknown'}));}
   if(!releasing)markLost();
  });
  child.once('close',()=>{if(!ready)fail(Object.assign(Error('Controller ownership helper exited before readiness.'),{code:'service_lease_exited'}));});
 });
 const publish=(bytes,op='publish_incidents')=>{
  lease.assertHeld();if(publishPending)throw Error('Incident publication already pending.');
  if(!Buffer.isBuffer(bytes)||bytes.length>256*1024)throw Error('Incident journal exceeds limit.');
  return new Promise((resolve,reject)=>{const timer=setTimeout(()=>{publishPending=null;markLost();try{child.kill();}catch{}reject(Object.assign(Error('Incident publication outcome is unknown.'),{code:'incident_publish_outcome_unknown'}));},10000);
   publishPending={resolve,reject,timer};child.stdin.write(JSON.stringify({op,data:bytes.toString('base64')})+'\n',error=>{if(error)markLost();});
  });
 };
 lease.publishIncidents=bytes=>publish(bytes);
 lease.publishTaskOwner=bytes=>{if(!Buffer.isBuffer(bytes)||bytes.length>4096)throw Error('Task owner record exceeds limit');return publish(bytes,'publish_task_owner');};
 lease.release=()=>releasePending??=(async()=>{
  releasing=true;
  // A broken pipe can throw before signalling the helper. Still attempt
  // termination and confirm its exit; never turn that error into an assumed
  // release while an updater might be relying on the fence.
  let pipeClosed=true;try{child.stdin.end();}catch{pipeClosed=false;}
  const waitForExit=async ms=>{let timer;try{return await Promise.race([exited.then(()=>true),new Promise(resolve=>{timer=setTimeout(()=>resolve(false),ms);})]);}finally{clearTimeout(timer);}};
  if(pipeClosed&&await waitForExit(releaseTimeout))return;
  try{child.kill();}catch{}
  if(!await waitForExit(cleanupTimeout))throw Object.assign(Error('Ownership helper termination could not be confirmed. Do not start another controller.'),{code:'service_lease_cleanup_unconfirmed'});
 })();
 const held=await startup;
 try{if(!nativePrepared||prepareStorage!==storageOperationAsync)await prepareStorage('data',directory,{helper});held.assertHeld();return held;}
 catch(error){await held.release();throw error;}
}

// One resident Windows helper for the per-action input fence, so an action
// does not pay a helper start. Each acquire returns a lease for that hold only.
// An idle helper that dies just means the next acquire starts another. Errors
// marked standbyUnavailable prove the fence is not held by this helper (it never
// acknowledged, or it exited), so the caller may use the one-shot lease instead.
// A release that cannot be confirmed leaves the standby refusing every acquire.
export function createStandbyLease(directory,{spawnProcess=spawn,helper=ensureStorageGuard(),startupTimeout=5000,requestTimeout=5000,releaseTimeout=2000,cleanupTimeout=2000}={}){
 let child=null,starting=null,pending=null,current=null,closed=false;
 const failure=(message,code,extra={})=>Object.assign(Error(message),{code,...extra});
 const unavailable=(message,cause)=>failure(message,'standby_unavailable',{standbyUnavailable:true,cause});
 const cleanupUnconfirmed=()=>failure('Ownership helper termination could not be confirmed. Do not start another controller.','service_lease_cleanup_unconfirmed');
 const ownershipError=()=>failure('Controller ownership helper is unavailable. Control must stop.','service_ownership_lost');
 const waitFor=async(rec,ms)=>{if(rec.gone)return true;let timer;try{return await Promise.race([rec.exited.then(()=>true),new Promise(resolve=>{timer=setTimeout(()=>resolve(false),ms);})]);}finally{clearTimeout(timer);}};
 const stopHelper=async rec=>{try{rec.proc.kill();}catch{}if(!await waitFor(rec,cleanupTimeout))throw cleanupUnconfirmed();};
 const unrefAll=proc=>{proc.unref?.();for(const stream of [proc.stdin,proc.stdout,proc.stderr])stream?.unref?.();};
 const gone=rec=>{
  if(child===rec)child=null;
  // Process exit releases the kernel mutex, so an exit answers a pending
  // release and refutes a pending acquire.
  if(pending?.rec===rec){const p=pending;pending=null;clearTimeout(p.timer);p.resolve({exited:true});}
  if(current?.rec===rec&&!current.released)current.markLost();
 };
 const request=(rec,op,ms)=>new Promise(resolve=>{
  if(pending)return resolve({busy:true});
  const timer=setTimeout(()=>{if(pending?.timer===timer){pending=null;resolve({timedOut:true});}},ms);
  pending={rec,op,timer,resolve};
  try{rec.proc.stdin.write(JSON.stringify({op})+'\n',()=>{});}catch{}
 });
 const start=()=>starting??=new Promise((resolve,reject)=>{
  const proc=spawnProcess(helper,['lease-standby',path.resolve(directory)],{windowsHide:true,stdio:['pipe','pipe','pipe']});
  const rec={proc,gone:false,buffer:''};let ready=false,settled=false;
  rec.exited=new Promise(done=>proc.once('close',()=>{rec.gone=true;done();}));
  proc.stdout.setEncoding('utf8');proc.stderr.on('data',()=>{});proc.stdin.on('error',()=>{});
  const fail=async error=>{if(settled)return;settled=true;clearTimeout(timer);starting=null;try{proc.kill();}catch{}reject(await waitFor(rec,cleanupTimeout)?error:Object.assign(cleanupUnconfirmed(),{cause:error}));};
  const timer=setTimeout(()=>fail(unavailable('Standby input fence did not answer.')),startupTimeout);
  proc.on('error',error=>fail(unavailable('Standby input fence could not start.',error)));
  proc.stdout.on('data',chunk=>{
   rec.buffer+=chunk;if(rec.buffer.length>8192){rec.buffer='';if(!ready)fail(unavailable('Invalid standby helper reply.'));else try{proc.kill();}catch{}return;}
   let index;while((index=rec.buffer.indexOf('\n'))>=0){
    const line=rec.buffer.slice(0,index);rec.buffer=rec.buffer.slice(index+1);let message=null;try{message=JSON.parse(line);}catch{}
    if(!ready){if(message?.ok===true&&message.standby_ready===true){ready=settled=true;clearTimeout(timer);starting=null;child=rec;unrefAll(proc);resolve(rec);}else fail(unavailable(message?.error?.message||'Standby input fence refused to start.'));continue;}
    // A reply nobody asked for means the helper and this process disagree
    // about the fence; end the helper so its exit settles the state.
    if(pending?.rec!==rec||!message){try{proc.kill();}catch{}continue;}
    const p=pending;pending=null;clearTimeout(p.timer);p.resolve({message});
   }
  });
  rec.exited.then(()=>{if(!ready)fail(unavailable('Standby input fence exited before readiness.'));gone(rec);});
 });
 const hold=rec=>{
  const lease=new EventEmitter();let releasing;
  Object.assign(lease,{pid:rec.proc.pid,rec,lost:false,released:false});
  lease.markLost=()=>{if(!lease.lost){lease.lost=true;lease.emit('lost',ownershipError());}};
  lease.assertHeld=()=>{if(lease.released||lease.lost||rec.gone||rec.proc.exitCode!==null||rec.proc.signalCode!=null){lease.markLost();throw ownershipError();}try{process.kill(rec.proc.pid,0);}catch{lease.markLost();throw ownershipError();}};
  lease.release=()=>releasing??=(async()=>{
   lease.released=true;
   if(!rec.gone){const reply=await request(rec,'release',releaseTimeout);
    if(!reply.exited&&!(reply.message?.ok===true&&reply.message.released===true))await stopHelper(rec);}
   if(current===lease)current=null;
  })();
  return lease;
 };
 return {
  async acquire(){
   if(closed)throw unavailable('Standby input fence is closed.');
   if(current)throw failure('The input fence is still held or its release is unconfirmed.','input_lease_unavailable');
   const rec=child&&!child.gone?child:await start();
   const reply=await request(rec,'acquire',requestTimeout);
   if(reply.busy)throw failure('Another fence request is pending.','input_lease_unavailable');
   if(reply.exited)throw unavailable('Standby input fence exited before acquiring.');
   if(reply.timedOut){await stopHelper(rec);throw unavailable('Standby input fence did not answer.');}
   const message=reply.message;
   if(message.ok!==true){
    if(message.error?.code==='service_already_running')throw failure(message.error.message||'Another controller holds the input fence.','service_already_running');
    await stopHelper(rec);throw failure(message.error?.message||'Controller ownership refused.',message.error?.code||'service_lease_refused');
   }
   if(message.lease_acquired!==true||message.private_storage_verified!==true){await stopHelper(rec);throw failure('Missing controller ownership acknowledgement.','service_lease_refused');}
   return current=hold(rec);
  },
  async close(){
   closed=true;const rec=child||await starting?.catch(()=>null);if(!rec||rec.gone)return;
   try{rec.proc.stdin.end();}catch{}
   if(!await waitFor(rec,releaseTimeout))await stopHelper(rec);
  },
  get pid(){return child?.proc.pid??null;}
 };
}
