import {TaskCoordinator} from './task-coordinator.mjs';
import {TaskOwnership} from './task-ownership.mjs';
// Local, capability-authenticated IPC for skill scripts. No MCP or model SDK.
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import {randomBytes,randomUUID,timingSafeEqual} from 'node:crypto';
import {Runtime} from './runtime.mjs';
import {call} from './desktop-tools.mjs';
import {dataDir} from './build.mjs';
import {BUILD_ID} from './version.mjs';
import {Receipts} from './receipts.mjs';
import {loadDeployment,applyDeployment} from './deployment.mjs';
import {acquireServiceLease} from './service-lease.mjs';
import {fileURLToPath} from 'node:url';
import {ipcEndpoint} from './platform.mjs';
import {Incidents} from './incidents.mjs';
import {scheduleUpdates} from './auto-update.mjs';
import {recoveryAdvice,safeWaitMetrics} from './recovery.mjs';

const IMAGE_LIMIT=50;
const IMAGE_RETENTION=`newest ${IMAGE_LIMIT} images; copy one elsewhere to keep it`;
export function compact(result,dir){
  const value={...result};
  if(value.metadata){value.metadata={...value.metadata};delete value.metadata.elements;delete value.metadata.image;}
  const stepHolders=[value.batch,value].filter(h=>h&&Array.isArray(h.completed)&&h.completed.some(step=>step?.image?.data));
  const burst=Array.isArray(result.images)&&result.images.some(image=>image?.data);
  if(result.image?.data||result.sheet?.data||result.audio_spectrogram?.data||result.audio_wav?.data||result.record?.path||stepHolders.length||burst){
   try {
    const folder=path.join(dir,'observations');fs.mkdirSync(folder,{recursive:true});
    const save=(name,image)=>{
     const file=path.join(folder,name+'.jpg');fs.writeFileSync(file,Buffer.from(image.data,'base64'),{mode:0o600});
     return {path:file,width:image.width,height:image.height,source:image.source,scale:image.scale,client:image.client,capture:image.capture,kept:IMAGE_RETENTION};
    };
    const stem=result.metadata?.observation_id||randomUUID();
    if(result.image?.data)value.image=save(stem,result.image);
    if(result.sheet?.data)value.sheet={...save(stem+'-sheet',result.sheet),cells:result.sheet.cells,view_only:true};
    // Burst audio: a spectrogram picture and a WAV, kept like any picture.
    if(result.audio_spectrogram?.data)value.audio_spectrogram={...save(stem+'-audio',result.audio_spectrogram),view_only:true};
    if(result.audio_wav?.data){const file=path.join(folder,stem+'-audio.wav');fs.writeFileSync(file,Buffer.from(result.audio_wav.data,'base64'),{mode:0o600});value.audio_wav={path:file,kept:IMAGE_RETENTION};}
    // A burst video is already on disk; it is kept and pruned like a picture.
    if(result.record?.path)value.record={...result.record,kept:IMAGE_RETENTION};
    if(burst){const id=randomUUID();value.images=result.images.map((image,i)=>image?.data?{...save(`burst-${id}-${i}`,image),at_ms:image.at_ms}:image);}
    // images:"all" step pictures get their own files next to the final one (#53).
    for(const holder of stepHolders){
     const steps=holder.completed.map(step=>step?.image?.data?{...step,image:save(`${stem}-step${step.index}`,step.image)}:step);
     if(holder===value)value.completed=steps;else value.batch={...value.batch,completed:steps};
    }
    // Observations are short-lived local data, not an unbounded screen archive:
    // the newest IMAGE_LIMIT pictures are kept and older ones are deleted (#52).
    const files=fs.readdirSync(folder).map(name=>({name,at:fs.statSync(path.join(folder,name)).mtimeMs})).sort((a,b)=>b.at-a.at);
    for(const old of files.slice(IMAGE_LIMIT))fs.unlinkSync(path.join(folder,old.name));
   }catch{
    delete value.image;value.image_error={code:'image_delivery_failed',message:'The image could not be stored. Observe again; completed input must not be repeated.'};
    value.observation_valid=false;value.observe_before_continuing=true;
    if(value.input_completed&&!value.verification_error)value.verification_error=value.image_error;
   }
  }
  return value;
}

export async function serveDesktop({directory=dataDir(),runtime,idlePolicy='shutdown',idleTimeoutMs=15*60000,idleCheckMs=10000,requireTaskOwnership=runtime===undefined,requireGlobalCoordination=runtime===undefined,taskCoordinator,signalExit=code=>process.exit(code)}={}){
  if(!['release','shutdown'].includes(idlePolicy))throw Error('Invalid listener idle policy.');
  fs.mkdirSync(directory,{recursive:true});
  const ownership=await acquireServiceLease(directory);let ownershipLost=false,initialized=false;
  ownership.on('lost',()=>{ownershipLost=true;Promise.resolve().then(()=>runtime?.stop?.()).catch(()=>{});});
  const file=path.join(directory,'desktop-session.json');
  try{
    ownership.assertHeld();
    // Also respect an older controller that predates kernel ownership leases.
    if(fs.existsSync(file)){
      const previous=JSON.parse(fs.readFileSync(file,'utf8'));
      if(!Number.isSafeInteger(previous.pid)||previous.pid<=0)throw Object.assign(Error('Invalid saved controller metadata; inspect it before recovery.'),{code:'invalid_session_metadata'});
      let alive=true;try{process.kill(previous.pid,0);}catch(error){if(error.code==='ESRCH')alive=false;}
      if(alive)throw Object.assign(Error('A live controller already owns the saved session. No replacement was created.'),{code:'service_already_running'});
    }
    runtime??=new Runtime();initialized=true;await runtime.prepare?.();
    if(ownership.lost)throw Object.assign(Error('Controller ownership was lost during startup.'),{code:'service_ownership_lost'});
  }catch(error){if(initialized)await Promise.resolve().then(()=>runtime.close?.()).catch(()=>{});await ownership.release();throw error;}
  const taskOwnership=requireTaskOwnership?new TaskOwnership():null;
  const coordinator=taskCoordinator||(requireGlobalCoordination?new TaskCoordinator(directory,{onLost:()=>runtime.stop().catch(()=>{})}):null);
  const secret=randomBytes(32).toString('hex');
  let pipe=ipcEndpoint(directory,randomBytes(18).toString('hex'));
  let busy=false,closing=false,lastCall=Date.now(),expiry,shutdownPending,idleReleased=false;
  let maintenanceUntil=0,humanEnding=null,humanEndError=null;
  const sockets=new Set();
  const receipts=new Receipts(directory);
  const incidents=new Incidents(directory);
  const pendingIncidents=new Set();
  const queueIncident=(name,reply)=>{const id=incidents.identify(name,reply);if(!id)return;reply.incident_id=id;reply.diagnostic_pending=true;
   const pending=new Promise(resolve=>setImmediate(resolve)).then(()=>incidents.recordSerialized(name,reply)).catch(()=>{runtime.diagnosticError='private_diagnostic_storage_unavailable';});
   pendingIncidents.add(pending);pending.finally(()=>pendingIncidents.delete(pending));};
  const shutdown=()=>{
    if(shutdownPending)return shutdownPending;
    shutdownPending=(async()=>{closing=true;
    try{await runtime.close();
    // A signal can arrive with a stopped task still open (the shutdown command
    // refuses that case). Releasing shared ownership must then refuse, which
    // left the service running after SIGTERM; keep the crash-equivalent
    // recovery evidence instead and let the process exit.
    if(coordinator?.held){let open=true;try{open=runtime.status().task_open!==false;}catch{}if(open)await coordinator.abandon();else await coordinator.release();}
    while(pendingIncidents.size)await Promise.allSettled([...pendingIncidents]);}catch(error){closing=false;throw error;}
    clearInterval(expiry);
    for(const socket of sockets)socket.end();server.close();
    try{const saved=JSON.parse(fs.readFileSync(file));if(saved.pid===process.pid&&saved.secret===secret)fs.unlinkSync(file);}catch{}
    await ownership.release();
    })().catch(error=>{shutdownPending=null;throw error;});
    return shutdownPending;
  };
  runtime.guardian?.on?.('human_end',()=>{
    if(humanEnding||closing)return;
    humanEndError=null;
    humanEnding=Promise.resolve().then(async()=>{
      await runtime.stop();await runtime.finish();await coordinator?.release();taskOwnership?.ended();
    }).catch(error=>{humanEndError=error.code||'human_end_cleanup_unconfirmed';}).finally(()=>{humanEnding=null;});
  });
  const server=net.createServer(socket=>{
    socket.setEncoding('utf8');
    sockets.add(socket);let buffer='',received=false,executing=false,finished=false,stopOnDisconnect=true,ticket;
    socket.setTimeout(105000,()=>socket.destroy());
    socket.on('error',()=>{});
    socket.on('close',()=>{sockets.delete(socket);if(executing&&!finished&&stopOnDisconnect)runtime.stop().catch(()=>{});});
    socket.on('data',chunk=>{
      if(received)return;buffer+=chunk;
      if(Buffer.byteLength(buffer)>1024*1024){received=true;socket.destroy();return;}
      if(!buffer.includes('\n'))return;received=true;
      (async()=>{
        let request;try{request=JSON.parse(buffer.slice(0,buffer.indexOf('\n')));}catch{throw Error('Invalid request');}
        const given=Buffer.from(String(request.secret||''));const expected=Buffer.from(secret);
        if(given.length!==expected.length||!timingSafeEqual(given,expected))throw Error('Unauthorized local client');
        lastCall=Date.now();idleReleased=false;
        const name=request.command?.startsWith('computer_')?request.command:'computer_'+request.command;
        // Discovery sends no desktop input and changes no grants. Losing its
        // client must not latch emergency Stop on an otherwise active task.
        // Observations can open permission dialogs, so they still cancel.
        stopOnDisconnect=name!=='computer_apps';
        // A replacement starts passively under the updater's installation lock.
        // No task may acquire control until health verification and unlock.
        if(fs.existsSync(path.join(path.dirname(directory),'update-switching.json'))&&!['computer_status','computer_stop','computer_shutdown','computer_prepare_update'].includes(name))throw Object.assign(Error('Installation update is in progress; no desktop input was accepted.'),{code:'update_in_progress'});
        ticket=receipts.begin(name,request.args);
        if(!closing)try{ownership.assertHeld();}catch{ownershipLost=true;}
        if(ownershipLost&&!['computer_status','computer_stop','computer_end','computer_shutdown'].includes(name))throw Object.assign(Error('Controller ownership was lost. Control is stopped; do not send or replay input.'),{code:'service_ownership_lost',hint:process.platform==='darwin'?'Run end, then shutdown; the next ready starts a fresh controller. Do not repeat the interrupted action.':'End/shutdown for cleanup, then restart the App sidecar. Do not repeat the interrupted action.'});
        if(closing&&!['computer_status','computer_stop','computer_shutdown'].includes(name))throw Error('Desktop service is shutting down; no more actions are accepted.');
        if(humanEnding&&!['computer_status','computer_stop'].includes(name))throw Object.assign(Error('Local End is confirming cleanup. Wait for its result.'),{code:'cleanup_in_progress'});
        const versionMismatch=request.expected_build_id!==BUILD_ID;
        const policyMismatch=['standalone','host-managed'].includes(runtime.permissionMode)&&request.expected_permission_mode!==runtime.permissionMode;
        let foreignShutdown=false;
        if(name==='computer_shutdown'&&(versionMismatch||policyMismatch)){
          let state;try{state=runtime.status();}catch{}
          foreignShutdown=busy||state?.task_open!==false||!['idle','stopped'].includes(state?.state);
        }
        if(versionMismatch&&(!['computer_status','computer_stop','computer_shutdown'].includes(name)||foreignShutdown))
          throw Object.assign(Error('This command belongs to a different build. Use the running release; do not silently mix runtime versions.'),{code:'version_mismatch'});
        if(policyMismatch&&(!['computer_status','computer_stop','computer_shutdown'].includes(name)||foreignShutdown))
          throw Object.assign(Error('This client and live service use different permission policies. Finish the owning task and shutdown before starting the intended policy.'),{code:'deployment_policy_mismatch'});
        if(name==='computer_prepare_update'){
          const state=runtime.status();
          // The first condition that blocks the update is named, so a scheduled
          // update that defers can say why.
          const declined=busy?'request_in_progress':closing?'shutting_down':taskOwnership?.owner?.used?'task_owner_in_use':state.task_open!==false?'task_open':!['idle','stopped'].includes(state.state)?'controller_not_idle':['guardian_stop_unconfirmed','stop_persistence_failed','guard_persistence_failed'].includes(state.control_reason)?'stop_unconfirmed':state.approved_apps?.length?'apps_approved':null;
          const allowed=declined===null;
          if(allowed)maintenanceUntil=Date.now()+30000;
          finished=true;socket.end(JSON.stringify({ok:allowed,prepared:allowed,next_action:allowed?'shutdown_for_update':'wait_for_task_end',...(allowed?{}:{declined_because:declined})})+'\n');return;
        }
        if(maintenanceUntil>Date.now()&&!['computer_status','computer_stop','computer_shutdown'].includes(name))throw Object.assign(Error('An installation update is preparing. No new input was accepted.'),{code:'update_in_progress'});
        // #60 caller gate: a one-shot native pipe whose kernel-verified client
        // chain names the calling host. Only the pipe name goes back; the host
        // is resolved natively and redeemed with ready's nonce, never taken
        // from the request.
        if(name==='computer_caller_gate'){
          if(busy)throw Object.assign(Error('A desktop operation is pending.'),{code:'operation_pending'});
          const gate=await runtime.openCallerGate?.()??{gate:null};finished=true;socket.end(JSON.stringify({ok:true,gate:gate.gate??null})+'\n');return;
        }
        if(taskOwnership){
          let state=runtime.status();
          if(name==='computer_claim'){
            if(busy)throw Object.assign(Error('A desktop operation is pending.'),{code:'task_owned'});
            // A task stopped by the human, or long orphaned with nothing held,
            // is ended through the ordinary End path before a new claim (#114).
            if(taskOwnership.releasable(state)){
              busy=true;
              try{
                const ended=await call(runtime,'computer_end',{});
                if(coordinator&&ended?.ended===true)await coordinator.release();
                if(ended?.ended===true&&runtime.status().task_open===false)taskOwnership.ended();
              }finally{busy=false;}
              state=runtime.status();
            }
            // A recovered task is never adopted. Return the runtime's read-only
            // advice (end once, or inspect cleanup) without issuing a token.
            if(state.recovered_task===true&&!taskOwnership.owner){const advice=await runtime.ready();finished=true;socket.end(JSON.stringify({...advice,ok:false,owner:taskOwnership.relation(request.task_token,state)})+'\n');return;}
            const task_token=taskOwnership.claim(state);finished=true;socket.end(JSON.stringify({ok:true,task_token})+'\n');return;
          }
          // macOS (#222): once ownership is lost the task cannot continue and
          // control is stopped. Its token holder is usually gone with the host
          // app that restarted, and the reply tells every caller to run end,
          // then shutdown; accept those two from any caller. The runtime's own
          // cleanup checks still decide whether they succeed.
          if(!(ownershipLost&&process.platform==='darwin'&&(name==='computer_end'||name==='computer_shutdown')))taskOwnership.authorize(name,request.task_token,state);
          if(name==='computer_shutdown'&&(busy||state.task_open!==false))throw Object.assign(Error('End the owned task and await cleanup before shutdown.'),{code:'task_requires_end'});
        }
        const control=['computer_status','computer_stop','computer_shutdown'].includes(name);
        if(busy&&!control)throw Object.assign(Error('Desktop operation pending; send one action at a time.'),{code:'operation_pending'});
        if(name==='computer_shutdown'){
          // Do not acknowledge a closed service before native cleanup succeeds.
          // Keep this reply socket alive while retiring all other clients.
          sockets.delete(socket);await shutdown();finished=true;
          const result={ok:true,closed:true};result.receipt=receipts.finish(ticket,result);socket.end(JSON.stringify(result)+'\n');return;
        }
        if(!control){busy=true;executing=true;}
        try{
          if(coordinator&&!['computer_status','computer_apps','computer_stop','computer_controls','computer_end'].includes(name))await coordinator.ensure();
          if(!['computer_status','computer_apps','computer_controls','computer_stop'].includes(name))runtime.markActivity?.();
          if(name==='computer_ready')await runtime.redeemCaller?.(request.caller_nonce);
          const raw=await call(runtime,name,request.args||{});
          if(coordinator&&name==='computer_end'&&raw.ended===true)await coordinator.release();
          const ownerHint=taskOwnership&&['computer_status','computer_ready'].includes(name)?{owner:taskOwnership.relation(request.task_token,runtime.status())}:{};
          const result=compact(name==='computer_status'?{...raw,...ownerHint,listener_idle_policy:idlePolicy,controller_ownership_lost:ownershipLost,cleanup_in_progress:!!humanEnding,...(humanEndError?{human_end_error:humanEndError}:{}),...(request.expected_build_id!==BUILD_ID?{client_build_mismatch:true,next_action:'resolve_version_mismatch'}:{}),...(pendingIncidents.size?{diagnostic_pending:pendingIncidents.size}:{}),...(runtime.diagnosticError?{diagnostic_error:runtime.diagnosticError}:{})}:{...raw,...ownerHint},directory);
          if(result.observation_valid===false)runtime.frames?.delete(result.metadata?.observation_id);
          if(taskOwnership&&name==='computer_end'&&result.ended===true&&runtime.status().task_open===false)taskOwnership.ended();
          const reply={ok:true,...result};
          if(reply.error&&!control&&name!=='computer_ready'){const human=await runtime.awaitHumanStopError?.(reply.error);if(human)Object.assign(reply,human);}
          reply.receipt=receipts.finish(ticket,reply);
          if(reply.error||reply.verification_error)Object.assign(reply,recoveryAdvice(reply,name));
          queueIncident(name,reply);
          finished=true;socket.end(JSON.stringify(reply)+'\n');
        }finally{if(!control)busy=false;if(taskOwnership&&name==='computer_ready')try{taskOwnership.settleReady(runtime.status());}catch{}}
      })().catch(async error=>{const human=['computer_status','computer_stop','computer_shutdown','computer_ready'].includes(ticket?.command)?null:await runtime.awaitHumanStopError?.(error).catch(()=>null);finished=true;const result={ok:false,...(safeWaitMetrics(error.wait_metrics)?{wait_metrics:safeWaitMetrics(error.wait_metrics)}:{}),...(error.delivery_unknown===true||error.code==='input_outcome_unknown'?{delivery_unknown:true,observe_before_continuing:true}:{}),...(error.repeated_failure===true?{repeated_failure:true}:{}),...(Number.isSafeInteger(error.recovery_attempts_remaining)?{recovery_attempts_remaining:error.recovery_attempts_remaining}:{}),error:{code:error.code||'refused',message:error.message,...(error.hint?{hint:error.hint}:{})}};const burst=runtime.constructor?.stoppedBurstResult?.(error);if(burst)result.result=burst;if(human)Object.assign(result,human);Object.assign(result,recoveryAdvice(result,ticket?.command));queueIncident(ticket?.command,result);if(ticket)result.receipt=receipts.finish(ticket,result);socket.end(JSON.stringify(result)+'\n');});
    });
  });
  server.on('error',()=>shutdown().catch(()=>{}));
  const temporary=path.join(directory,`desktop-session-${process.pid}-${randomBytes(6).toString('hex')}.tmp`);
  try{
    await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(pipe,resolve);});
    if(process.platform==='darwin')pipe={host:'127.0.0.1',port:server.address().port};
    ownership.assertHeld();fs.writeFileSync(temporary,JSON.stringify({pid:process.pid,pipe,secret,...(taskOwnership?{task_protocol:1}:{}),...(coordinator?{global_task_protocol:1}:{}),...(process.platform==='win32'||process.platform==='darwin'?{caller_gate_protocol:1}:{})}),{mode:0o600});fs.renameSync(temporary,file);
  }catch(error){try{if(fs.existsSync(temporary))fs.unlinkSync(temporary);}catch{}await shutdown();throw error;}
  expiry=setInterval(()=>{
    if(busy||closing||humanEnding||Date.now()-lastCall<=idleTimeoutMs)return;
    // A long host/model decision gap is not task completion. In particular,
    // never clear grants, close the service, or disturb a human pause while an
    // explicitly open task awaits its next call.
    let state;try{state=runtime.status();}catch{return;}
    if(!state||typeof state!=='object'||state.task_open!==false||!['idle','active','paused','stopped'].includes(state.state))return;
    if(state.state==='paused')return;
    if(idlePolicy==='shutdown'){shutdown().catch(()=>{});return;}
    // A local sidecar may keep its private listener, never its control grants.
    // Preserve a human Pause/Stop; this is not an automatic Resume.
    if(idleReleased||state.state==='stopped')return;
    idleReleased=true;busy=true;
    Promise.resolve().then(()=>runtime.finish({preserveTask:true})).catch(()=>runtime.stop()).catch(()=>{}).finally(()=>{busy=false;});
  },idleCheckMs);expiry.unref();
  // A failed shutdown is reported, never swallowed: the once-listener is spent,
  // so a silent failure made the first SIGTERM look ignored.
  // A signal still ends the process when shutdown fails. With the native
  // controls gone, an unconfirmed Stop can never be confirmed, so the service
  // used to stay up after SIGTERM, refusing every command, until kill -9. The
  // persisted Stop and task records stay as a crash would leave them, for the
  // next controller to recover; this only skips the waiting.
  const onSignal=()=>shutdown().catch(async error=>{try{process.stderr.write(`Desktop service shutdown failed: ${error?.code||'error'}: ${error?.message||error}; exiting with recovery evidence kept.\n`);}catch{}
    clearInterval(expiry);for(const socket of sockets)socket.destroy();try{server.close();}catch{}
    await ownership.release().catch(()=>{});signalExit(1);});
  process.once('SIGTERM',onSignal);process.once('SIGINT',onSignal);
  server.once('close',()=>{process.removeListener('SIGTERM',onSignal);process.removeListener('SIGINT',onSignal);});
  return {shutdown,server,file,ownership,status:()=>({...runtime.status(),listener_idle_policy:idlePolicy,controller_ownership_lost:ownershipLost})};
}

if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)&&process.argv[2]==='--serve'){const policy=applyDeployment(loadDeployment());const service=await serveDesktop({idlePolicy:policy.idle_policy||'shutdown'});const cancel=scheduleUpdates(policy);service.server.once('close',cancel);}
