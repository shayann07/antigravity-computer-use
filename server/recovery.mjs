// Recovery guidance, bounded evidence inspection and monotonic Stop persistence.
// These helpers never replay input or clear Stop.
import fs from 'node:fs';import os from 'node:os';import path from 'node:path';import {randomUUID} from 'node:crypto';import {spawnSync} from 'node:child_process';
import {writeAtomicText} from './atomic-json.mjs';import {ensureStorageGuard} from './storage.mjs';

// Stop is monotonic until trusted local recovery: an ordinary Stop never
// replaces existing evidence of uncertain delivery. This does not acknowledge
// native delivery or clear a latch.
// Exclusive publication links the temporary file into place, then unlinks the
// temporary, so a concurrent reader can briefly see two links. Wait out that
// window (bounded); an entry that stays hard-linked is still refused.
const LINK_WINDOW_MS=250;
function stopRecord(file,io){
 const deadline=performance.now()+LINK_WINDOW_MS;
 for(;;){
  try{return stopRecordOnce(file,io);}
  catch(error){if(error.code!=='stop_entry_linking'||performance.now()>=deadline)throw error;Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,5);}
 }
}
const linking=()=>Object.assign(Error('Stop entry is being published'),{code:'stop_entry_linking'});
function stopRecordOnce(file,io){
 let fd;
 try{
  const info=io.lstatSync(file,{bigint:true});
  if(info.isFile()&&!info.isSymbolicLink()&&info.nlink===2n)throw linking();
  if(!info.isFile()||info.isSymbolicLink()||info.nlink!==1n||info.size>4096n)throw Error('invalid Stop entry');
  fd=io.openSync(file,io.constants.O_RDONLY|(io.constants.O_NOFOLLOW||0));
  const opened=io.fstatSync(fd,{bigint:true});if(opened.nlink===2n&&opened.dev===info.dev&&opened.ino===info.ino)throw linking();if(!opened.isFile()||opened.nlink!==1n||opened.size>4096n||opened.dev!==info.dev||opened.ino!==info.ino)throw Error('Stop entry changed');
  const bytes=Buffer.alloc(4097);let used=0;
  while(used<bytes.length){const n=io.readSync(fd,bytes,used,bytes.length-used,null);if(!n)break;used+=n;}
  const after=io.fstatSync(fd,{bigint:true}),current=io.lstatSync(file,{bigint:true});
  if(used>4096||after.size!==opened.size||after.mtimeNs!==opened.mtimeNs||after.ctimeNs!==opened.ctimeNs||!current.isFile()||current.isSymbolicLink()||current.nlink!==1n||current.dev!==opened.dev||current.ino!==opened.ino)throw Error('Stop entry changed');
  const value=bytes.subarray(0,used).toString('utf8');return {value,unconfirmed:value.startsWith('unconfirmed:')};
 }catch(error){if(error.code==='ENOENT'&&fd===undefined)return null;throw error;}
 finally{if(fd!==undefined)io.closeSync(fd);}
}
// Names the commands that free an installation folder, so an install or
// rollback refusal tells the person how to get past it.
export function serviceStopHint(root,platform=process.platform){
  const node=path.join(root,'cu-node'+(platform==='win32'?'.exe':'')),launcher=path.join(root,'cu.mjs');
  // Quitting Antigravity does not end a macOS controller (see below).
  if(!fs.existsSync(node)||!fs.existsSync(launcher))return platform==='darwin'?'With no task running, quit the installation\'s cu-node process in Activity Monitor, then try again.':'Quit Antigravity, then try again.';
  const run=`"${node}" "${launcher}"`;
  // On macOS a controller outlives Antigravity: quitting it leaves the
  // controller running as an orphan, so that advice never freed the folder.
  // With the App sidecar on, a shut-down controller is back within seconds;
  // the installer closes an idle one itself and holds it while it installs.
  if(platform==='darwin')return `Run ${run} end, then try again: the installer closes an idle service itself. Otherwise run ${run} shutdown too (with the App sidecar on, Antigravity starts the service again within seconds). If control has stopped and end and shutdown are refused, run the one-line installer (install.sh) again: it closes a stopped controller of this install itself.`;
  return `Run ${run} end, then ${run} shutdown (or quit Antigravity), and try again.`;
}
export function readStopLatch(file,{io=fs}={}){
 try{
  const pending=stopRecord(file+'.unconfirmed',io),primary=stopRecord(file,io);
  if(pending){if(!pending.unconfirmed)throw Error('Invalid uncertainty marker');return pending;}
  if(primary&&primary.value!=='stopped'&&!primary.unconfirmed)throw Error('Invalid Stop marker');
  return primary;
 }catch{return {value:null,unconfirmed:false,invalid:true};}
}
export function persistStopLatch(file,{unconfirmed=false,nonce,io=fs}={}){
 if(typeof file!=='string'||!path.isAbsolute(file)||typeof unconfirmed!=='boolean')throw Error('Invalid Stop persistence request');
 if(nonce!==undefined&&(typeof nonce!=='string'||nonce.length!==32||!/^[a-f0-9]{32}$/.test(nonce)))throw Error('Invalid internal Stop nonce');
 const initial=readStopLatch(file,{io});unconfirmed=unconfirmed||initial?.unconfirmed===true;
 if(unconfirmed){
  const prior=readStopLatch(file,{io});
  // A separate create-only marker survives Windows sharing violations and
  // older handles still writing the primary file. Ordinary writers never
  // modify it. Publication is atomic and flushed before it becomes visible.
  try{writeAtomicText(file+'.unconfirmed',prior?.unconfirmed?prior.value:'unconfirmed:'+(nonce||randomUUID()),{exclusive:true,io});}
  catch(error){if(error.code!=='EEXIST')throw error;}
  // Retain the primary marker for older readers when possible. Failure here
  // cannot erase the already-published uncertainty marker.
  const pending=stopRecord(file+'.unconfirmed',io);
  if(!pending?.unconfirmed)throw Error('Uncertainty publication could not be verified');
  try{const primary=stopRecord(file,io);if(!primary?.unconfirmed)writeAtomicText(file,pending.value,{io});}catch{}
 }else{
  try{writeAtomicText(file,'stopped',{exclusive:true,io});}
  catch(error){if(error.code!=='EEXIST')throw error;}
 }
 const saved=readStopLatch(file,{io});
 if(!unconfirmed&&saved?.unconfirmed)return persistStopLatch(file,{unconfirmed:true,io});
 if(!saved||saved.value!=='stopped'&&!saved.unconfirmed||unconfirmed&&!saved.unconfirmed)throw Error('Stop persistence could not be verified');
 return saved;
}
// Internal settlement after a validated current-process receipt and independent
// driver cleanup. The primary Stop remains; this never restores control.
export function settleFreshStopLatch(file,nonce,rootIdentity,{io=fs}={}){
 if(!path.isAbsolute(file)||typeof nonce!=='string'||nonce.length!==32||!/^[a-f0-9]{32}$/.test(nonce))throw Error('Invalid Stop settlement');
 const directory=path.dirname(file),pendingFile=file+'.unconfirmed',value='unconfirmed:'+nonce;
 const rootMatches=()=>{const root=io.lstatSync(directory,{bigint:true});return root.isDirectory()&&!root.isSymbolicLink()&&root.dev===rootIdentity?.dev&&root.ino===rootIdentity?.ino;};
 if(!rootMatches())throw Error('Stop storage ownership changed');
 const identity=io.lstatSync(pendingFile,{bigint:true}),pending=stopRecord(pendingFile,io),primary=stopRecord(file,io);
 if(pending?.value!==value||primary?.unconfirmed&&primary.value!==value)throw Error('Stop episode changed');
 writeAtomicText(file,'stopped',{io});
 const current=io.lstatSync(pendingFile,{bigint:true});
 if(!rootMatches()||current.dev!==identity.dev||current.ino!==identity.ino||stopRecord(pendingFile,io)?.value!==value)throw Error('Stop episode changed');
 io.unlinkSync(pendingFile);
 const saved=readStopLatch(file,{io});if(saved?.value!=='stopped'||saved.unconfirmed||saved.invalid)throw Error('Stop settlement was not preserved');
 return {stopped:true,task_ended:true,next_action:'report_and_wait_for_human'};
}
// Removes a confirmed Stop marker so the next task starts fresh. The caller
// has already proven input cleanup. An uncertain, invalid or changed marker is
// never removed: unknown delivery stays fenced for inspection.
export function clearConfirmedStop(file,{io=fs}={}){
 if(typeof file!=='string'||!path.isAbsolute(file))throw Error('Invalid Stop path');
 const saved=readStopLatch(file,{io});
 if(!saved)return false;
 if(saved.invalid||saved.unconfirmed||saved.value!=='stopped')throw Object.assign(Error('Stop marker is not a confirmed Stop'),{code:saved.unconfirmed?'guardian_stop_unconfirmed':'stop_persistence_failed'});
 io.unlinkSync(file);
 if(readStopLatch(file,{io}))throw Object.assign(Error('Stop marker changed while clearing'),{code:'guardian_stop_unconfirmed'});
 return true;
}
export function preserveStopLatch(source,destination,{io=fs}={}){
 const prior=readStopLatch(source,{io});if(!prior)return false;
 if(prior.value!=='stopped'&&!prior.unconfirmed)throw Error('Previous Stop evidence is invalid; inspect it before migration');
 persistStopLatch(destination,{unconfirmed:prior.unconfirmed,io});return true;
}
const guardName=/^guard-[1-9][0-9]{0,9}-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.state$/;
export function bindStopRecovery(file,nonce,guard){
 if(!path.isAbsolute(file)||typeof nonce!=='string'||nonce.length!==32||!/^[a-f0-9]{32}$/.test(nonce)||!guardName.test(guard))throw Error('Invalid internal Stop recovery context');
 const prior=readStopLatch(file);
 if(prior?.unconfirmed||prior?.invalid)throw Error('Cannot replace an unresolved Stop context');
 writeAtomicText(file+'.context.json',JSON.stringify({schema:1,nonce,guard})+'\n');
}
export function persistRecoveryStop(file,guard,{unconfirmed=false,nonce=randomUUID().replaceAll('-','')}={}){
 const old=readStopLatch(file);let contextError;
 if(unconfirmed&&!old?.unconfirmed&&!old?.invalid)try{bindStopRecovery(file,nonce,guard);}catch(error){contextError=error;}
 const result=persistStopLatch(file,{unconfirmed,nonce});
 // Missing context prevents later settlement, but must never prevent Stop.
 if(contextError)throw contextError;
 return result;
}
export function currentStopNonce(file,guard){
 try{const context=JSON.parse(readRecoveryFile(file+'.context.json',1024));const stop=readStopLatch(file);
  if(context?.schema===1&&context.guard===guard&&guardName.test(guard)&&typeof context.nonce==='string'&&context.nonce.length===32&&/^[a-f0-9]{32}$/.test(context.nonce)&&stop?.unconfirmed&&stop.value==='unconfirmed:'+context.nonce)return context.nonce;
 }catch{}
 return null;
}
// Requires native old-actor/ledger verification again at this boundary. It
// settles only uncertainty, retaining an ordinary Stop that the next ready clears after cleanup proof.
export function verifiedPriorStopNonce(file,record,{platform=process.platform,probe=process.kill,startOf=macProcessStartSeconds,ticksOf=windowsProcessStartTicks,allowActive=false}={}){
 const directory=path.dirname(file);
 const context=JSON.parse(readRecoveryFile(file+'.context.json',1024,fs));
 if(!context||context.schema!==1||context.guard!==record?.guard||!guardName.test(context.guard)||Object.keys(context).sort().join(',')!=='guard,nonce,schema')throw Error('Prior Stop context is missing or differs');
 if(typeof context.nonce!=='string'||!/^[a-f0-9]{32}$/.test(context.nonce))throw Error('Invalid prior Stop nonce');
 const pending=stopRecord(file+'.unconfirmed',fs),primary=stopRecord(file,fs);
 if(pending?.value!=='unconfirmed:'+context.nonce||primary&&primary.value!=='stopped'&&primary.value!==pending.value)throw Error('Stop episode changed');
 const verify=()=>priorWindowsCleanupVerified(directory,record,{platform,probe,ticksOf,allowActive})||priorMacCleanupVerified(directory,record,{platform,probe,startOf})||priorUndispatchedCleanupVerified(directory,record,{platform,probe,startOf,ticksOf})&&(platform==='darwin'||priorUndispatchedActorsGone(directory,record,{probe,ticksOf}));
 if(!verify())throw Error('Prior actors or ledger remain unverified');
 return context.nonce;
}
// The guard an unconfirmed Stop names, when it is a well-formed context for a
// guard other than the given one (an earlier controller's orphan Stop), else null.
export function otherStopGuard(file,guard,{io=fs}={}){
 try{const context=JSON.parse(readRecoveryFile(file+'.context.json',1024,io));
  if(context?.schema===1&&guardName.test(context.guard??'')&&context.guard!==guard&&Object.keys(context).sort().join(',')==='guard,nonce,schema')return context.guard;}catch{}
 return null;
}
export function settlePriorStop(file,record,options){
 const root=fs.lstatSync(path.dirname(file),{bigint:true});
 const nonce=verifiedPriorStopNonce(file,record,options);
 const result=settleFreshStopLatch(file,nonce,root);
 return {...result,prior_cleanup_verified:true};
}
export function safeWaitMetrics(value){
 if(!value||typeof value!=='object')return undefined;
 const {elapsed_ms,observations,polling_budget_ms}=value;
 if(!Number.isSafeInteger(elapsed_ms)||elapsed_ms<0||!Number.isSafeInteger(observations)||observations<0||!Number.isSafeInteger(polling_budget_ms)||polling_budget_ms<100||polling_budget_ms>30000)return undefined;
 return {elapsed_ms,observations,polling_budget_ms};
}
// Inspect only a recorded prior Windows guard. Never inject input, kill a PID
// or clear Stop. A live PID counts as gone only when it provably was reused.
export function readRecoveryFile(file,limit,io=fs){
  const info=io.lstatSync(file,{bigint:true});if(!info.isFile()||info.isSymbolicLink()||info.nlink!==1n||info.size>BigInt(limit))throw Error('untrusted recovery record');
  const fd=io.openSync(file,io.constants.O_RDONLY|(io.constants.O_NOFOLLOW||0));try{
   const opened=io.fstatSync(fd,{bigint:true});if(!opened.isFile()||opened.nlink!==1n||opened.size>BigInt(limit)||opened.dev!==info.dev||opened.ino!==info.ino)throw Error('recovery record replaced');
   const bytes=Buffer.alloc(limit+1);let used=0;while(used<bytes.length){const n=io.readSync(fd,bytes,used,bytes.length-used,null);if(!n)break;used+=n;}
   const after=io.fstatSync(fd,{bigint:true}),current=io.lstatSync(file,{bigint:true});
   if(used>limit||BigInt(used)!==opened.size||after.size!==opened.size||after.mtimeNs!==opened.mtimeNs||after.ctimeNs!==opened.ctimeNs||!current.isFile()||current.isSymbolicLink()||current.nlink!==1n||current.dev!==opened.dev||current.ino!==opened.ino||current.size!==opened.size||current.mtimeNs!==opened.mtimeNs||current.ctimeNs!==opened.ctimeNs)throw Error('recovery record changed');
   return bytes.subarray(0,used).toString('utf8');
  }finally{io.closeSync(fd);}
}
// macOS only. A guardian killed mid-task leaves its state file reading
// "active". That alone is not evidence of held input: the input worker records
// each press in the ledger before posting it and clears it after the release
// (AxonHost.swift, MacInputLedger.record). "active"
// is accepted only when every actor the old task recorded is gone and the
// ledger is a plain, single-link, readable file holding the empty ledger, which
// is the evidence the Windows guardian relies on (no held input, all workers
// exited). Settling still only writes an ordinary "stopped", which the next ready clears after cleanup proof;
// it never resumes the old task or lets a queued action run.
//
// "Gone" for an actor with a recorded start time: no process at that pid, or a
// live process at that pid that provably started at another time (pid reuse).
// An actor with no recorded start time (the controller, record children) must
// have no process at that pid at all. Anything unreadable fails closed.
export function macProcessStartSeconds(pid){
 // etime is relative, so time zone and daylight-saving changes cannot skew it.
 try{
  const result=spawnSync('/bin/ps',['-o','etime=','-p',String(pid)],{encoding:'utf8',timeout:2000,env:{LC_ALL:'C',PATH:'/usr/bin:/bin'}});
  const m=/^\s*(?:(?:(\d+)-)?(\d{1,2}):)?(\d{1,2}):(\d{2})\s*$/.exec(result.stdout||'');
  if(result.status!==0||!m)return null;
  const elapsed=((Number(m[1]||0)*24+Number(m[2]||0))*60+Number(m[3]))*60+Number(m[4]);
  return Date.now()/1000-elapsed;
 }catch{return null;}
}
const START_TOLERANCE_S=2;
function macActorGone(pid,recordedStart,{probe,startOf}){
 if(!Number.isSafeInteger(pid)||pid<=0||pid>4294967295)return false;
 try{probe(pid,0);}catch(error){if(error.code==='ESRCH')return true;if(error.code!=='EPERM')return false;}
 if(typeof recordedStart!=='number'||!Number.isFinite(recordedStart))return false;
 const live=startOf(pid);if(typeof live!=='number'||!Number.isFinite(live))return false;
 return Math.abs(live-recordedStart)>START_TOLERANCE_S;
}
const startText=/^([1-9][0-9]{0,19}(?:\.[0-9]{1,9})?)$/,markerText=/^([1-9][0-9]{0,9})\|([1-9][0-9]{0,19}(?:\.[0-9]{1,9})?)$/;
// Every actor the old guard recorded, each with the start time a marker
// recorded for it: the controller (.controller), the guardian (.guardian), the
// watchdog (.watchdog) and the input workers (.worker-<pid>, or a .workers list). A task-record
// child is matched to its marker by pid. A marker that exists but cannot be
// read, or two markers that disagree about one pid, fail closed.
function macRecordedActors(directory,record,{io,requireGuardian,requireWatchdog}){
 const guard=path.join(directory,record.guard),parent=Number(/^guard-(\d+)-/.exec(record.guard)[1]);
 const missing=file=>{try{io.lstatSync(file);return false;}catch(error){if(error.code==='ENOENT')return true;throw error;}};
 const starts=new Map();
 const note=(pid,start)=>{if(starts.has(pid)&&starts.get(pid)!==start)throw Error('conflicting start times');starts.set(pid,start);};
 const marker=(suffix,required)=>{
  const file=guard+suffix;if(missing(file)){if(required)throw Error('required marker missing');return null;}
  const m=markerText.exec(readRecoveryFile(file,128,io));if(!m)throw Error('invalid marker');
  note(Number(m[1]),Number(m[2]));return Number(m[1]);
 };
 const controller=marker('.controller',false);if(controller!==null&&controller!==parent)throw Error('controller marker differs');
 marker('.guardian',requireGuardian);
 marker('.watchdog',requireWatchdog);
 if(!missing(guard+'.workers'))for(const line of readRecoveryFile(guard+'.workers',4096,io).split(/\r?\n/).filter(Boolean)){const m=/^([1-9][0-9]{0,9}):([1-9][0-9]{0,19}(?:\.[0-9]{1,9})?)$/.exec(line);if(!m)throw Error('invalid workers list');note(Number(m[1]),Number(m[2]));}
 const prefix=record.guard+'.worker-';
 for(const name of io.readdirSync(directory)){
  if(!name.startsWith(prefix))continue;
  const m=/^([1-9][0-9]{0,9})$/.exec(name.slice(prefix.length)),start=startText.exec(readRecoveryFile(path.join(directory,name),128,io).trim());
  if(!m||!start)throw Error('invalid worker marker');note(Number(m[1]),Number(start[1]));
 }
 const pids=[...new Set([parent,...record.children,...starts.keys()])];
 return pids.map(pid=>[pid,starts.has(pid)?starts.get(pid):null]);
}
// The one macOS proof that an old guard's Stop can settle. It is used for a
// recovered task (dispatched or not), for an orphan Stop when the controller
// and guardian ended together, and by install.mjs. It requires:
// - the guard state reads idle or stopped, or "active" (a guardian killed mid
//   task) with seven or six fields and no cleanup pending;
// - every recorded actor is gone. An actor is gone when no process holds its
//   pid, or when the live process at that pid provably started at another time
//   (pid reuse). An actor with no recorded start time (an old guard without
//   .controller, or a child without a marker) counts as gone only when no
//   process holds its pid: anything unknown fails closed;
// - the input ledger is a plain, single-link, readable file holding the empty
//   ledger. Missing, damaged, linked or unreadable fails closed.
// Settling writes an ordinary confirmed "stopped". It never writes idle, never
// resumes the old task and never lets a queued action run.
export function macStopSettles(directory,record,{undispatched=false,probe=process.kill,startOf=macProcessStartSeconds,io=fs,self=null}={}){
 try{
  // self: the live controller that owns this guard asks about its own Stop.
  // Only that one pid is skipped, and only when the guard names it as parent.
  if(self!==null&&(typeof record?.guard!=='string'||Number(/^guard-(\d+)-/.exec(record.guard)?.[1])!==self))return false;
  if(typeof record?.guard!=='string'||!guardName.test(record.guard)||!Array.isArray(record.children))return false;
  const guard=path.join(directory,record.guard),fields=readRecoveryFile(guard,4096,io).split('|');
  const full=[6,7].includes(fields.length)&&fields[5]==='0';
  const settled=fields[0]==='active'?full:['idle','stopped'].includes(fields[0])&&(undispatched?fields.length>=4:full);
  if(!settled)return false;
  const actors=macRecordedActors(directory,record,{io,requireGuardian:fields[0]==='active',requireWatchdog:fields[0]==='active'&&record.dispatched===true&&record.watchdogs_complete===true}).filter(([pid])=>pid!==self);
  const allGone=()=>actors.every(([pid,start])=>macActorGone(pid,start,{probe,startOf}));
  if(!allGone())return false;
  const ledger=JSON.parse(readRecoveryFile(guard+'.inputs',65536,io));
  if(!ledger||typeof ledger!=='object'||Array.isArray(ledger)||Object.keys(ledger).sort().join(',')!=='buttons,keys'||!Array.isArray(ledger.keys)||ledger.keys.length!==0||!Array.isArray(ledger.buttons)||ledger.buttons.length!==0)return false;
  return allGone();
 }catch{return false;}
}
// Kept for callers and tests that ask only about the actors of an "active" guard.
export function priorMacActiveActorsGone(directory,record,{probe=process.kill,startOf=macProcessStartSeconds,io=fs}={}){
 try{
  if(typeof record?.guard!=='string'||!guardName.test(record.guard)||!Array.isArray(record.children))return false;
  const actors=macRecordedActors(directory,record,{io,requireGuardian:true,requireWatchdog:record.dispatched===true&&record.watchdogs_complete===true});
  return actors.every(([pid,start])=>macActorGone(pid,start,{probe,startOf}));
 }catch{return false;}
}
// The controller writes its own start time beside the guard file, from the same
// source the proof compares with, so a reused controller pid is told apart.
export function writeMacControllerMarker(guardFile,{pid=process.pid,startOf=macProcessStartSeconds}={}){
 const start=startOf(pid);if(typeof start!=='number'||!Number.isFinite(start)||start<=0)return false;
 writeAtomicText(guardFile+'.controller',`${pid}|${start.toFixed(6)}`,{exclusive:true});return true;
}
// The nonce of an unconfirmed Stop that no human or agent asked for: the service
// stopped itself because its ownership was lost while no task was open.
export function recordUnaskedStop(file,nonce){writeAtomicText(file+'.unasked',nonce);}
export function clearUnaskedStop(file,{io=fs}={}){io.rmSync(file+'.unasked',{force:true});}
function unaskedStopNonce(file,{io=fs}={}){try{return readRecoveryFile(file+'.unasked',64,io).trim();}catch{return null;}}
// macOS only. Settles an unconfirmed Stop whose guard no open task names (the
// controller and its guardian ended together, for example when the host app
// quit). ready calls it while no task is open; install.mjs calls it so a newer
// build can install over such a Stop. Never the current controller's own guard.
export function settleOrphanMacStop(file,{currentGuard=null,platform=process.platform,probe=process.kill,startOf=macProcessStartSeconds,io=fs}={}){
 if(platform!=='darwin')throw Error('Orphan Stop settlement is macOS only');
 const directory=path.dirname(file),root=io.lstatSync(directory,{bigint:true});
 const context=JSON.parse(readRecoveryFile(file+'.context.json',1024,io));
 if(!context||context.schema!==1||!guardName.test(context.guard??'')||context.guard===currentGuard||Object.keys(context).sort().join(',')!=='guard,nonce,schema')throw Error('Prior Stop context is missing or differs');
 const record={guard:context.guard,open:false,children:[],dispatched:false,watchdogs_complete:false};
 if(!macStopSettles(directory,record,{probe,startOf,io}))throw Error('Prior actors or ledger remain unverified');
 // Nobody asked for this Stop only when both agree: the guard is still "idle"
 // (Esc and the bar's Stop write "stopped"), and the service recorded that it
 // stopped itself. A requested Stop erases that record. Without proof, wait.
 const nobody=readRecoveryFile(path.join(directory,context.guard),4096,io).split('|')[0]==='idle'&&unaskedStopNonce(file,{io})===context.nonce;
 const settled=settleFreshStopLatch(file,context.nonce,root,{io});try{clearUnaskedStop(file,{io});}catch{}
 return {...settled,prior_cleanup_verified:true,...(nobody?{host_quit_idle:true}:{})};
}
// Windows: a Stop that arrived after its controller had already ended (for
// example an Esc after an idle release) stays unconfirmed because no guardian
// was left to acknowledge it. It settles only when the guard it names is
// stopped or idle, its ledger is exactly empty, and its process, watchdog and
// workers are all gone. Nothing is injected.
// Windows reuses process ids, so after a restart a recorded id can belong to an
// unrelated process. An actor whose recorded start (UTC .NET ticks) or whose
// record file predates this boot by more than a minute cannot still be running.
// Fast Startup keeps the old boot time, which only makes this check stricter.
// It trusts the wall clock: a large clock correction after boot could make a
// live actor look older than this boot.
const TICKS_AT_UNIX_EPOCH=621355968000000000n,BOOT_MARGIN_MS=60000;
export function bootTimeMs(){return Date.now()-os.uptime()*1000;}
function startedBeforeBoot(ticks,boot){try{const ms=Number((BigInt(ticks)-TICKS_AT_UNIX_EPOCH)/10000n);return Number.isFinite(boot)&&ms>0&&ms<boot-BOOT_MARGIN_MS;}catch{return false;}}
function writtenBeforeBoot(file,boot,io){try{const m=io.lstatSync(file).mtimeMs;return Number.isFinite(boot)&&Number.isFinite(m)&&m>0&&m<boot-BOOT_MARGIN_MS;}catch{return false;}}
export function settleOrphanWindowsStop(file,{currentGuard=null,platform=process.platform,probe=process.kill,ticksOf=windowsProcessStartTicks,io=fs,boot=bootTimeMs()}={}){
 if(platform!=='win32')throw Error('Orphan Stop settlement here is Windows only');
 const directory=path.dirname(file),root=io.lstatSync(directory,{bigint:true});
 const context=JSON.parse(readRecoveryFile(file+'.context.json',1024,io));
 if(!context||context.schema!==1||!guardName.test(context.guard??'')||context.guard===currentGuard||Object.keys(context).sort().join(',')!=='guard,nonce,schema')throw Error('Prior Stop context is missing or differs');
 const guard=path.join(directory,context.guard),parent=Number(/^guard-(\d+)-/.exec(context.guard)[1]);
 const record={guard:context.guard,open:false,children:[],dispatched:false,watchdogs_complete:false};
 const actorsGone=()=>(writtenBeforeBoot(guard,boot,io)||windowsActorGone(parent,{namedIn:guard},{probe,ticksOf,io}))&&priorUndispatchedActorsGone(directory,record,{probe,ticksOf,io,boot});
 if(!actorsGone())throw Error('Prior actors remain');
 const fields=readRecoveryFile(guard,4096,io).split('|');
 if(fields.length<4||!['idle','stopped'].includes(fields[0]))throw Error('Prior guard was not idle or stopped');
 // Windows InputLedger.Save writes exactly zero bytes for an empty ledger.
 if(readRecoveryFile(guard+'.inputs',65536,io)!=='')throw Error('Prior ledger is not empty');
 if(!actorsGone())throw Error('Prior actors remain');
 return {...settleFreshStopLatch(file,context.nonce,root,{io}),prior_cleanup_verified:true};
}
// Windows hands a finished process's id to a new one, often within the hour. An
// id that is in use belongs to someone else only when the process holding it
// started after the recorded actor did: after its recorded start (UTC .NET
// ticks), or, for an actor with no recorded start, after the last write of a
// file that already named it. A start that cannot be read proves nothing.
// Like the boot check, this trusts the wall clock.
export function windowsProcessStartTicks(pid){
 if(process.platform!=='win32'||!Number.isSafeInteger(pid)||pid<=0||pid>4294967295)return null;
 try{
  const result=spawnSync(ensureStorageGuard(),['process-start',String(pid)],{windowsHide:true,encoding:'utf8',timeout:5000});
  const m=result.status===0&&/^([1-9][0-9]{0,18})\s*$/.exec(result.stdout||'');return m?BigInt(m[1]):null;
 }catch{return null;}
}
const REUSE_MARGIN_TICKS=20000000n;
function windowsActorGone(pid,{started=null,namedIn=null},{probe,ticksOf,io}){
 if(!Number.isSafeInteger(pid)||pid<=0||pid>4294967295)return false;
 try{probe(pid,0);}catch(error){if(error.code==='ESRCH')return true;if(error.code!=='EPERM')return false;}
 try{
  const known=started!==null?BigInt(started):BigInt(Math.ceil(io.lstatSync(namedIn).mtimeMs))*10000n+TICKS_AT_UNIX_EPOCH;
  const live=ticksOf(pid);return typeof live==='bigint'&&live>known+REUSE_MARGIN_TICKS;
 }catch{return false;}
}
// Whether the process a saved record names may still be running. An id in use
// is not enough: after a crash the record stays behind and the system can give
// its id to an unrelated program, which used to block every start, install and
// sidecar for as long as that program ran. The owner wrote the record, so a
// holder that started after the record's last write is someone else. Without a
// readable start or record the answer stays yes.
export function recordedProcessAlive(pid,file,{platform=process.platform,probe=process.kill,ticksOf=windowsProcessStartTicks,startOf=macProcessStartSeconds,io=fs}={}){
 if(!Number.isSafeInteger(pid)||pid<=0||pid>4294967295)return false;
 try{probe(pid,0);}catch(error){if(error.code==='ESRCH')return false;}
 if(file===undefined)return true;
 if(platform==='win32')return !windowsActorGone(pid,{namedIn:file},{probe,ticksOf,io});
 try{const start=startOf(pid);return !(typeof start==='number'&&Number.isFinite(start)&&start>io.lstatSync(file).mtimeMs/1000+START_TOLERANCE_S);}catch{return true;}
}
// The stricter question asked before ending a process: is it provably the one
// that wrote this record? Its start must be readable and not after the write.
export function recordedProcessConfirmed(pid,file,{platform=process.platform,probe=process.kill,ticksOf=windowsProcessStartTicks,startOf=macProcessStartSeconds,io=fs}={}){
 if(!recordedProcessAlive(pid,file,{platform,probe,ticksOf,startOf,io}))return false;
 try{
  const written=io.lstatSync(file).mtimeMs;
  if(platform==='win32'){const live=ticksOf(pid);return typeof live==='bigint'&&live<=BigInt(Math.ceil(written))*10000n+TICKS_AT_UNIX_EPOCH;}
  const start=startOf(pid);return typeof start==='number'&&Number.isFinite(start)&&start<=written/1000+START_TOLERANCE_S;
 }catch{return false;}
}
// Start times the old guard recorded, by pid (its watchdog and workers).
function windowsRecordedStarts(guard,io){
 const starts=new Map(),read=(suffix,limit)=>{try{io.lstatSync(guard+suffix);}catch(error){if(error.code==='ENOENT')return '';throw error;}return readRecoveryFile(guard+suffix,limit,io);};
 for(const line of [read('.watchdog',128).replace('|',':'),...read('.workers',4096).split(/\r?\n/)]){const m=/^([1-9][0-9]{0,9}):([1-9][0-9]{0,19})$/.exec(line);if(m)starts.set(Number(m[1]),m[2]);}
 return starts;
}
// The controller, named by its own guard file, and the task's children, dated
// by a recorded start or else by the task record that lists them.
function windowsTaskActorsGone(directory,record,{probe,ticksOf,io}){
 const guard=path.join(directory,record.guard),parent=Number(/^guard-(\d+)-/.exec(record.guard)[1]),starts=windowsRecordedStarts(guard,io),context={probe,ticksOf,io};
 return windowsActorGone(parent,{namedIn:guard},context)&&record.children.every(pid=>windowsActorGone(pid,starts.has(pid)?{started:starts.get(pid)}:{namedIn:path.join(directory,'task-state.json')},context));
}
export function priorWindowsCleanupVerified(directory,record,{platform=process.platform,probe=process.kill,ticksOf=windowsProcessStartTicks,io=fs,allowActive=false}={}){
 if(platform!=='win32'||record?.dispatched!==true||record.watchdogs_complete!==true||!Array.isArray(record.children)||record.children.length<3||typeof record.guard!=='string'||!/^guard-[1-9][0-9]{0,9}-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.state$/.test(record.guard))return false;
 const read=(file,limit)=>readRecoveryFile(file,limit,io);
 try{
  const guard=path.join(directory,record.guard),actorsGone=()=>windowsTaskActorsGone(directory,record,{probe,ticksOf,io});
  const watchdog=/^([1-9][0-9]{0,9})\|([1-9][0-9]{0,19})$/.exec(read(guard+'.watchdog',128));if(!watchdog||!record.children.includes(Number(watchdog[1])))return false;
  if(!actorsGone())return false;
  const fields=read(guard,4096).split('|');if(fields.length<4||!(['idle','stopped'].includes(fields[0])||allowActive&&fields[0]==='active'))return false;
  // Windows InputLedger.Save writes exactly zero bytes for an empty ledger.
  if(read(guard+'.inputs',65536)!=='')return false;
  return actorsGone();
 }catch{return false;}
}
// A guardian that died mid-action leaves its state 'active'. Read-only: every
// actor it recorded (service, children, watchdog, listed workers) must be gone.
// Settlement additionally needs settlePriorWindowsCrash to replay the ledger.
export function priorWindowsCrashActorsGone(directory,record,{platform=process.platform,probe=process.kill,ticksOf=windowsProcessStartTicks,io=fs}={}){
 if(platform!=='win32'||record?.dispatched!==true||record.watchdogs_complete!==true||!Array.isArray(record.children)||record.children.length<3||typeof record.guard!=='string'||!/^guard-[1-9][0-9]{0,9}-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.state$/.test(record.guard))return false;
 try{
  const guard=path.join(directory,record.guard),actorsGone=()=>windowsTaskActorsGone(directory,record,{probe,ticksOf,io});
  const watchdog=/^([1-9][0-9]{0,9})\|([1-9][0-9]{0,19})$/.exec(readRecoveryFile(guard+'.watchdog',128,io));if(!watchdog||!record.children.includes(Number(watchdog[1])))return false;
  if(!actorsGone())return false;
  const fields=readRecoveryFile(guard,4096,io).split('|');if(fields.length<4||!['idle','stopped','active'].includes(fields[0]))return false;
  readRecoveryFile(guard+'.inputs',65536,io);
  return priorUndispatchedActorsGone(directory,record,{probe,ticksOf,io});
 }catch{return false;}
}
// Settles a crashed Windows guardian without injecting input: every actor is
// gone, the old ledger is already exactly empty, and the cursor restore
// (release) succeeds; then the full proof runs again.
export function settlePriorWindowsCrash(directory,record,{release,platform=process.platform,probe=process.kill,ticksOf=windowsProcessStartTicks,io=fs}={}){
 if(!priorWindowsCrashActorsGone(directory,record,{platform,probe,ticksOf,io}))return false;
 try{if(readRecoveryFile(path.join(directory,record.guard)+'.inputs',65536,io)!=='')return false;}catch{return false;}
 if(typeof release!=='function'||release(path.join(directory,record.guard))!==true)return false;
 return priorWindowsCleanupVerified(directory,record,{platform,probe,ticksOf,io,allowActive:true});
}
export function priorMacCleanupVerified(directory,record,{platform=process.platform,probe=process.kill,startOf=macProcessStartSeconds,io=fs}={}){
 if(platform!=='darwin'||record?.dispatched!==true||record.watchdogs_complete!==true||!Array.isArray(record.children)||record.children.length<3||typeof record.guard!=='string'||!guardName.test(record.guard))return false;
 try{
  const watchdog=markerText.exec(readRecoveryFile(path.join(directory,record.guard)+'.watchdog',128,io));if(!watchdog||!record.children.includes(Number(watchdog[1])))return false;
  return macStopSettles(directory,record,{probe,startOf,io});
 }catch{return false;}
}
// A task that was opened but never reached recordDispatch() started no native
// input worker: recordDispatch() persists dispatched:true before every driver
// input call. That is positive evidence only when the record says so
// explicitly, no worker identity was recorded, the controller that owned the
// record is gone, and its input ledger is the platform's empty ledger.
export function priorUndispatchedCleanupVerified(directory,record,{platform=process.platform,probe=process.kill,startOf=macProcessStartSeconds,ticksOf=windowsProcessStartTicks,io=fs}={}){
 if(!['win32','darwin'].includes(platform)||record?.open!==true||record.dispatched!==false||!Array.isArray(record.children)||record.children.length!==0||typeof record.guard!=='string'||!/^guard-[1-9][0-9]{0,9}-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.state$/.test(record.guard))return false;
 if(platform==='darwin')return macStopSettles(directory,record,{undispatched:true,probe,startOf,io});
 try{
  const guard=path.join(directory,record.guard),parent=Number(/^guard-(\d+)-/.exec(record.guard)[1]);
  const parentGone=()=>windowsActorGone(parent,{namedIn:guard},{probe,ticksOf,io});
  if(!parentGone())return false;
  const fields=readRecoveryFile(guard,4096,io).split('|');if(fields.length<4)return false;
  if(!['idle','stopped'].includes(fields[0]))return false;
  const ledger=readRecoveryFile(guard+'.inputs',65536,io);
  if(ledger!=='')return false;
  return parentGone();
 }catch{return false;}
}
// Pre-dispatch calls (ready, apps, grant) can start a cursor watchdog or input
// workers before recordDispatch() records any identity. Settling Stop for an
// undispatched task additionally requires every actor named by the old guard's
// markers to be gone. A marker that exists but cannot be read fails closed.
// boot is opt-in (0 = unknown): only orphan Stop settlement passes it.
export function priorUndispatchedActorsGone(directory,record,{probe=process.kill,ticksOf=windowsProcessStartTicks,io=fs,boot=0}={}){
 const gone=(pid,started)=>windowsActorGone(pid,{started},{probe,ticksOf,io});
 try{
  const guard=path.join(directory,record.guard),missing=file=>{try{io.lstatSync(file);return false;}catch(error){if(error.code==='ENOENT')return true;throw error;}};
  if(!missing(guard+'.watchdog')){const m=/^([1-9][0-9]{0,9})\|([1-9][0-9]{0,19})(\.[0-9]{1,9})?$/.exec(readRecoveryFile(guard+'.watchdog',128,io));if(!m||!(!m[3]&&startedBeforeBoot(m[2],boot)||gone(Number(m[1]),m[2])))return false;}
  if(!missing(guard+'.workers'))for(const line of readRecoveryFile(guard+'.workers',4096,io).split(/\r?\n/).filter(Boolean)){const m=/^([1-9][0-9]{0,9}):([1-9][0-9]{0,19})$/.exec(line);if(!m||!(startedBeforeBoot(m[2],boot)||gone(Number(m[1]),m[2])))return false;}
  return true;
 }catch{return false;}
}
// operation is the tool name (for example computer_file_dialog) when known; it
// only refines advice for refusals that sent no input.
export function recoveryAdvice(result,operation){
 const code=result.error?.code||result.verification_error?.code;
 const extra={
  ...(result.repeated_failure===true?{repeated_failure:true}:{}),
  ...(Number.isSafeInteger(result.recovery_attempts_remaining)?{recovery_attempts_remaining:result.recovery_attempts_remaining}:{})
 };
 // A human stop outranks every other reading of the failure it caused.
 if(code==='caller_low_integrity')return {...extra,next_action:'run_agent_unsandboxed',replay_allowed:false};
 if(result.stopped_by_human===true)return {...extra,next_action:'report_and_wait_for_human',replay_allowed:false};
 if(['input_cleanup_failed','guardian_end_unconfirmed','guardian_stop_unconfirmed','stop_cleanup_unverified'].includes(code))return {...extra,next_action:'inspect_input_cleanup',replay_allowed:false};
 if(result.delivery_unknown===true||result.input_completed===true&&code||code==='input_outcome_unknown')return {...extra,next_action:'inspect_effect_without_replay',replay_allowed:false};
 if(['wait_failure_observed','wait_observation_incomplete','wait_observation_timeout','wait_condition_timeout','wait_change_timeout','op_timeout','capture_preparation_timeout'].includes(code))return {...extra,next_action:'inspect_effect_without_replay',replay_allowed:false};
 if(code==='wait_label_not_observed'&&typeof result.metadata?.observation_id==='string')return {...extra,next_action:'use_returned_frame',replay_allowed:false};
 if(['stale_observation','element_stale','window_moved','no_image','control_changed','focus_changed','wait_label_not_observed','window_not_responding','accessibility_busy'].includes(code))return {...extra,next_action:'observe_again',replay_allowed:false};
 if(['window_minimized','window_hidden','window_capture_unavailable'].includes(code))return {...extra,next_action:result.repeated_failure===true&&result.recovery_attempts_remaining!==1?'await_human_window_recovery':'focus_target_then_observe',replay_allowed:false};
 if(code==='other_desktop')return {...extra,next_action:'await_human_space_switch',replay_allowed:false};
 if(code==='window_fullscreen')return {...extra,next_action:'await_human_fullscreen_exit',replay_allowed:false};
 if(['identity_changed','window_not_found','ambiguous_selector'].includes(code))return {...extra,next_action:'discover_apps_then_observe',replay_allowed:false};
 if(['mac_permissions_required','accessibility_denied'].includes(code))return {...extra,next_action:'await_human_permission_grant',replay_allowed:false};
 if(code==='desktop_context_unavailable'||code==='input_monitoring_unavailable')return {...extra,next_action:'start_on_visible_desktop',replay_allowed:false};
 if(code==='stop_hotkey_unavailable')return {...extra,next_action:'human_free_stop_hotkey',replay_allowed:false};
 if(code==='input_lease_held')return {...extra,next_action:'human_close_other_copy',replay_allowed:false};
 if(code==='version_mismatch')return {...extra,next_action:'resolve_version_mismatch',replay_allowed:false};
 if(code==='recovered_task_requires_end')return {...extra,next_action:'inspect_recovered_task',replay_allowed:false};
 if(code==='global_stop_latched')return {...extra,next_action:'inspect_owner_stop',replay_allowed:false};
 // Neither names a task that this controller can close, so end is not the step.
 if(process.platform==='darwin'&&['global_owner_unverified','input_lease_stale'].includes(code))return {...extra,next_action:'inspect_unverified_owner',replay_allowed:false};
 if(code==='global_owner_unverified')return {...extra,next_action:'inspect_prior_input_cleanup',replay_allowed:false};
 if(code==='legacy_controller_running')return {...extra,next_action:'await_legacy_owner_shutdown',replay_allowed:false};
 if(code==='task_required')return {...extra,next_action:'ready_then_use_task_token',replay_allowed:false};
 if(code==='task_requires_end')return {...extra,next_action:'end_owned_task_then_shutdown',replay_allowed:false};
 if(['another_session_busy','cleanup_in_progress','task_owned'].includes(code))return {...extra,next_action:'wait_for_controller_then_observe',replay_allowed:false};
 if(code==='session_limit')return {...extra,next_action:'renew_task_and_continue',replay_allowed:false};
 if(code==='native_latch_still_enforced')return {...extra,next_action:'native_update_required',replay_allowed:false};
 if(['recovered_cleanup_unverified','input_lease_stale'].includes(code))return {...extra,next_action:'inspect_prior_input_cleanup',replay_allowed:false};
 if(['stop_persistence_failed','guard_persistence_failed'].includes(code))return {...extra,next_action:'inspect_stop_persistence_without_restart',replay_allowed:false};
 if(['permission_denied','approval_timeout','confirmation_required'].includes(code))return {...extra,next_action:'await_user_decision',replay_allowed:false};
 if(code==='control_stopped')return {...extra,next_action:'report_and_wait_for_human',replay_allowed:false};
 if(code==='control_inactive')return {...extra,next_action:'inspect_status_then_human_controls',replay_allowed:false};
 // Ordinary refusals raised before the input they guard. Any reply where input
 // already ran returned inspect_effect_without_replay above.
 if(['window_not_maximizable','window_not_resizable'].includes(code))return {...extra,next_action:'keep_window_size',replay_allowed:false};
 if(code==='obscured')return {...extra,next_action:'observe_and_retarget',replay_allowed:false};
 // record_human refuses while a password box has the focus: nothing was recorded,
 // and only the person can move the focus. Not a fault to diagnose.
 if(code==='password_field')return {...extra,next_action:'human_leaves_password_box',replay_allowed:false};
 if(['bad_points','points_unsupported'].includes(code))return {...extra,next_action:'fix_drag_points',replay_allowed:false};
 if(code==='frame_options_unsupported')return {...extra,next_action:'fix_arguments_and_retry',replay_allowed:true};
 if(code==='pointer_outside_window')return {...extra,next_action:'observe_again',replay_allowed:true};
 if(code==='invalid_application')return {...extra,next_action:'fix_app_path',replay_allowed:false};
 if(code==='capture_changed')return {...extra,next_action:'observe_again',replay_allowed:false};
 if(code==='window_capture_unavailable')return {...extra,next_action:'focus_target_then_observe',replay_allowed:false};
 // macOS picker refusals: nothing was confirmed, or the reply names the file that was written.
 if(process.platform==='darwin'&&['no_click_point','focus_failed','file_dialog_not_found','file_dialog_question','file_dialog_other_name','file_dialog_path_mismatch','file_dialog_field_not_found','file_dialog_confirmation_required'].includes(code))return {...extra,next_action:'observe_again',replay_allowed:false};
 // The hint says end, then shutdown; the action must not say otherwise.
 if(process.platform==='darwin'&&code==='service_ownership_lost')return {...extra,next_action:'end_then_shutdown_lost_controller',replay_allowed:false};
 if(code==='no_file_dialog')return {...extra,next_action:'observe_app_no_picker',replay_allowed:false};
 if(code==='clipboard_unsafe')return {...extra,next_action:operation==='computer_file_dialog'?'retry_file_dialog_with_keyboard':'enter_without_clipboard',replay_allowed:false};
 // Refused before anything was sent: a flag, selector or path the agent can fix.
 // replay_allowed stays true only here, because nothing reached the desktop.
 // A batch that already sent earlier steps must not be replayed whole; resume after failed_index.
 if(FIXABLE_CODES.has(code))return Array.isArray(result.completed)&&result.completed.length?{...extra,next_action:'fix_arguments_and_resume_after_completed',replay_allowed:false}:{...extra,next_action:'fix_arguments_and_retry',replay_allowed:true};
 if(POLICY_BLOCK_CODES.has(code))return {...extra,next_action:'choose_permitted_target',replay_allowed:false};
 if(['needs_confirmation','hand_off_required','model_approval_forbidden'].includes(code))return {...extra,next_action:'await_user_decision',replay_allowed:false};
 if(code==='desktop_locked')return {...extra,next_action:'await_human_unlock',replay_allowed:false};
 if(code==='update_in_progress')return {...extra,next_action:'wait_for_update',replay_allowed:false};
 if(code==='operation_pending')return {...extra,next_action:'wait_for_pending_operation',replay_allowed:false};
 if(code==='session_unavailable')return {...extra,next_action:'ready_to_restart_controller',replay_allowed:false};
 if(code==='session_unresponsive')return {...extra,next_action:'ask_then_restart_controller',replay_allowed:false};
 if(code==='launch_failed')return {...extra,next_action:'fix_app_path',replay_allowed:false};
 if(['launch_timeout','no_foreground'].includes(code))return {...extra,next_action:'discover_apps_then_observe',replay_allowed:false};
 if(['index_out_of_range','bad_observed_target','invalid_observation'].includes(code))return {...extra,next_action:'observe_again',replay_allowed:false};
 return {...extra,next_action:'inspect_diagnostics',replay_allowed:false};
}
const FIXABLE_CODES=new Set('bad_arguments bad_keys bad_point bad_selector bad_text bad_wait bad_files bad_path invalid_steps no_steps too_many_steps text_limit not_text file_too_large is_directory no_app no_target no_window unsupported_action unknown_command invalid_feedback'.split(' '));
const POLICY_BLOCK_CODES=new Set('protected_app app_blocked open_blocked key_blocked self_window blocked_on_screen app_tier_read app_tier_click'.split(' '));
