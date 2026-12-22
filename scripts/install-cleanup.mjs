// Removes what earlier installs and updates left behind: old release folders,
// the Node runtime copy in old backups, and applied or superseded update
// packages. It runs only after an install or update has been committed, never
// throws, and keeps everything it cannot positively identify as unused.
import fs from 'node:fs';import path from 'node:path';import {spawnSync} from 'node:child_process';
import {rollbackReferences,RUNTIME_COPY,BACKUP_NAME} from './rollback.mjs';
import {newerVersion} from '../server/update-core.mjs';

// The folder names install.mjs and update.mjs create. Installs before 2.0.0
// had no random suffix after the time stamp.
const STAMP=String.raw`\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z(?:-[0-9a-f]{8})?`;
const RELEASE_NAME=new RegExp(String.raw`^\d+\.\d+\.\d+(?:-[\w.-]+)?-${STAMP}$`);
// A release is renamed before it is deleted, so a deletion that a locked file
// interrupts can never leave a release that rollback would accept.
const REMOVING='.removing',LEFTOVER_NAME=new RegExp(String.raw`^\d+\.\d+\.\d+(?:-[\w.-]+)?-${STAMP}\.removing$`);
const UPDATE_NAME=/^\d+-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const LAUNCHER_NAME=/^cu(?:-[a-f0-9]{12})?\.mjs$/;
const KEEP_BACKUPS=2,TIME_LIMIT_MS=15000;

const key=name=>process.platform==='win32'?name.toLowerCase():name;
const samePath=(a,b)=>path.relative(a,b)==='';
export const emptyReport=skipped_reason=>({removed_releases:0,trimmed_backups:0,removed_updates:0,freed_bytes:0,...(skipped_reason?{skipped_reason}:{})});
const refuse=reason=>{throw Object.assign(Error(reason),{cleanupReason:reason});};
// The name of an entry directly inside folder, or a refusal.
function childOf(folder,value,record){
 if(typeof value!=='string'||!path.isAbsolute(value))refuse('record_invalid: '+record);
 const resolved=path.resolve(value);
 if(!samePath(path.dirname(resolved),folder)||samePath(resolved,folder))refuse('record_outside_installation: '+record);
 return path.basename(resolved);
}
function readRecord(file,name){
 let text;try{text=fs.readFileSync(file,'utf8');}catch(error){refuse((error.code==='ENOENT'?'record_missing: ':'record_unreadable: ')+name);}
 let value;try{value=JSON.parse(text.replace(/^\uFEFF/,''));}catch{refuse('record_unreadable: '+name);}
 if(!value||typeof value!=='object'||Array.isArray(value))refuse('record_invalid: '+name);
 return value;
}
const names=folder=>{try{return fs.readdirSync(folder);}catch(error){if(error.code==='ENOENT')return [];throw error;}};

// Another process's update.lock. One whose worker has exited is stale.
function updateRunning(file){
 let owner;try{owner=JSON.parse(fs.readFileSync(file,'utf8'));}catch(error){return error.code!=='ENOENT';}
 if(!Number.isSafeInteger(owner?.pid)||owner.pid<=0)return true;
 if(owner.pid===process.pid)return false;
 try{process.kill(owner.pid,0);return true;}catch(error){return error.code!=='ESRCH';}
}

// Backups that must stay complete: the one the current installation names, the
// most recent others up to two in all, and every backup the updater lists.
export function keptBackups({backups,current,updateRollback}){
 const newest=backups.filter(name=>BACKUP_NAME.test(name)).sort().reverse();
 const kept=new Set(current&&newest.includes(current)?[current]:[]);
 for(const name of newest)if(kept.size<KEEP_BACKUPS)kept.add(name);
 for(const name of updateRollback)kept.add(name);
 return [...kept];
}

// Reads every record that says what is in use. Throws a reason when one of
// them is missing, unreadable or points outside this installation.
export function readInstallation(target){
 target=path.resolve(target);
 const releases=path.join(target,'releases'),backups=path.join(target,'backups'),updates=path.join(target,'updates');
 // Order matters. An update check holds update.lock from before it creates a
 // download folder until after it has recorded it, so a folder listed here is
 // either still covered by the lock or named by the state read afterwards.
 const updateEntries=names(updates).filter(name=>UPDATE_NAME.test(name));
 if(updateRunning(path.join(target,'update.lock'))||fs.existsSync(path.join(target,'update-switching.json')))refuse('update_in_progress');
 const installation=readRecord(path.join(target,'installation.json'),'installation.json');
 const deployments=readRecord(path.join(target,'deployments.json'),'deployments.json');
 const active=childOf(releases,installation.release,'installation.json'),current=childOf(backups,installation.backup,'installation.json');
 const used=[active];
 if(!Object.keys(deployments).length)refuse('record_invalid: deployments.json');
 for(const scope of Object.values(deployments))used.push(childOf(releases,scope?.release,'deployments.json'));
 // Older installs could leave a project scope that only its launcher records.
 const launchers=names(target).filter(name=>LAUNCHER_NAME.test(name)).map(name=>{try{return fs.readFileSync(path.join(target,name),'utf8');}catch{return refuse('record_unreadable: '+name);}});
 // The release just installed must be complete before an older one may go.
 const manifest=readRecord(path.join(releases,active,'bundle-manifest.json'),'bundle-manifest.json');
 for(const name of Object.keys(manifest.files||{})){
  // Antivirus may have removed this one file; the runtime rebuilds it.
  if(name==='bin/AxonHost.exe')continue;
  if(!fs.existsSync(path.join(releases,active,name)))refuse('active_release_incomplete');
 }
 let state={};
 if(fs.existsSync(path.join(target,'update-state.json')))state=readRecord(path.join(target,'update-state.json'),'update-state.json');
 else if(updateEntries.length)refuse('record_missing: update-state.json');
 if(state.rollback!=null&&!Array.isArray(state.rollback))refuse('record_invalid: update-state.json');
 const updateRollback=(state.rollback||[]).map(file=>{
  if(typeof file!=='string'||path.basename(file)!=='rollback.json')refuse('record_invalid: update-state.json');
  return childOf(backups,path.dirname(file),'update-state.json');
 });
 let staged=null,stagedVersion=null;
 if(state.staged!=null){
  staged=childOf(updates,state.staged,'update-state.json');
  try{stagedVersion=JSON.parse(Buffer.from(state.envelope.manifest,'base64')).version;}catch{}
 }
 const backupEntries=names(backups).filter(name=>BACKUP_NAME.test(name));
 const kept=keptBackups({backups:backupEntries,current,updateRollback});
 for(const name of kept){
  const folder=path.join(backups,name),label='backups/'+name,journal=readRecord(path.join(folder,'rollback.json'),label);
  used.push(childOf(releases,journal.release,label));
  let references;try{references=rollbackReferences(journal);}catch{refuse('record_unreadable: '+label);}
  for(const record of journal.records)if(record.existed)childOf(folder,record.saved,label);
  for(const release of references)used.push(childOf(releases,release,label));
 }
 let session=null;const sessionFile=path.join(target,'data','desktop-session.json');
 if(fs.existsSync(sessionFile)){
  const pid=readRecord(sessionFile,'desktop-session.json').pid;if(!Number.isSafeInteger(pid)||pid<=0)refuse('record_invalid: desktop-session.json');
  let alive=true;try{process.kill(pid,0);}catch(error){if(error.code==='ESRCH')alive=false;}
  if(alive)session=pid;
 }
 return {used,launchers,keptBackups:kept,session,staged,stagedVersion,installedVersion:manifest.version,
  releases:names(releases),updates:updateEntries,
  backups:backupEntries.filter(name=>fs.lstatSync(path.join(backups,name,RUNTIME_COPY),{throwIfNoEntry:false})?.isFile())};
}

// Pure choice of what may go. processes is a list of {pid,text} that shows what
// runs from which release (pid is absent where only the release is known), or
// null when that could not be established; then no release is removed.
export function planCleanup({used,launchers=[],keptBackups=[],session=null,staged=null,stagedVersion=null,installedVersion,releases=[],updates=[],backups=[]},processes){
 const keep=new Set(used.map(key)),texts=launchers.map(key);let skipped_reason;
 const known=releases.filter(name=>RELEASE_NAME.test(name)),leftovers=releases.filter(name=>LEFTOVER_NAME.test(name));
 let old=known.filter(name=>!keep.has(key(name))&&!texts.some(text=>text.includes(key(name)))).sort();
 let finish=leftovers.sort();
 if(old.length||finish.length){
  const mentioned=(text,name)=>text.includes(key(name));
  if(!processes){old=[];finish=[];skipped_reason='process_list_unavailable';}
  else{
   const running=processes.map(process=>({pid:process.pid,text:key(process.text)}));
   const live=running.filter(process=>process.pid===undefined||process.pid===session);
   // A live controller whose release cannot be told could be running any.
   if(session&&!releases.some(name=>live.some(process=>mentioned(process.text,name)))){old=[];finish=[];skipped_reason='live_session_release_unknown';}
   const unused=name=>!running.some(process=>mentioned(process.text,name));
   old=old.filter(unused);finish=finish.filter(name=>unused(name.slice(0,-REMOVING.length)));
  }
 }
 let superseded=false;try{superseded=!newerVersion(stagedVersion,installedVersion);}catch{}
 const keepBackups=new Set(keptBackups.map(key));
 return {releases:[...finish,...old],
  backups:backups.filter(name=>BACKUP_NAME.test(name)&&!keepBackups.has(key(name))).sort(),
  updates:updates.filter(name=>UPDATE_NAME.test(name)&&(superseded||!staged||key(name)!==key(staged))).sort(),
  ...(skipped_reason?{skipped_reason}:{})};
}

// Which releases running programs use, or null when that is unknown.
//
// Windows never opens a running program for writing, whoever started it, so
// the programs themselves are asked. Everything installed runs a program of
// its own release: the controller, sidecar and updater its Node (cu-node is
// the same file), the helpers theirs. Listing command lines instead needs WMI,
// which took over 20 seconds on a busy computer.
export function releasesInUse(target,releases,{platform=process.platform,run=spawnSync,io=fs}={}){
 if(platform==='win32')return releases.filter(name=>programRunning(path.join(target,'releases',name),io)).map(name=>({text:name}));
 const result=run('/bin/ps',['-axww','-o','pid=,command='],{encoding:'utf8',timeout:10000,maxBuffer:32*1024*1024});
 if(result.status!==0||result.error)return null;
 const list=String(result.stdout||'').split('\n').map(line=>/^\s*(\d+)\s(.*)$/.exec(line)).filter(Boolean).map(match=>({pid:Number(match[1]),text:match[2]}));
 // A listing that omits this very process cannot be trusted.
 return list.some(item=>item.pid===process.pid)?list:null;
}
function programRunning(folder,io){
 for(const entry of io.readdirSync(folder,{withFileTypes:true})){
  const file=path.join(folder,entry.name);
  if(entry.isDirectory()&&!entry.isSymbolicLink()){if(programRunning(file,io))return true;}
  else if(entry.isFile()&&/\.exe$/i.test(entry.name))try{io.closeSync(io.openSync(file,'r+'));}catch{return true;}
 }
 return false;
}

// The real folder behind parent/name, or null for a link, a junction or
// anything that does not resolve to exactly that place inside the target.
function realFolder(target,parent,name){
 const base=fs.realpathSync.native(target),folder=path.join(target,parent,name);
 for(const candidate of [path.join(target,parent),folder]){const info=fs.lstatSync(candidate);if(!info.isDirectory()||info.isSymbolicLink())return null;}
 return samePath(fs.realpathSync.native(folder),path.join(base,parent,name))?folder:null;
}
// Links inside are removed as links; what they point to is never visited.
function removeTree(folder,io,freed){
 let complete=true;
 for(const entry of io.readdirSync(folder)){
  const file=path.join(folder,entry);
  try{
   const info=io.lstatSync(file);
   if(info.isDirectory()&&!info.isSymbolicLink()){if(!removeTree(file,io,freed))complete=false;}
   else{io.unlinkSync(file);if(info.isFile()&&info.nlink<=1)freed.bytes+=info.size;}
  }catch{complete=false;}
 }
 if(complete)try{io.rmdirSync(folder);}catch{complete=false;}
 return complete;
}
function applyPlan(target,plan,{io,now,deadline}){
 const report=emptyReport(plan.skipped_reason),freed={bytes:0};let locked=false,late=false;
 const each=(items,remove,count)=>{for(const name of items){
  if(now()>=deadline){late=true;return;}
  try{const done=remove(name);if(done===null)continue;if(done)report[count]++;else locked=true;}catch{locked=true;}
 }};
 each(plan.updates,name=>{const folder=realFolder(target,'updates',name);return folder&&removeTree(folder,io,freed);},'removed_updates');
 each(plan.backups,name=>{
  const folder=realFolder(target,'backups',name);if(!folder)return null;
  const file=path.join(folder,RUNTIME_COPY),info=io.lstatSync(file);if(!info.isFile()||info.isSymbolicLink())return null;
  io.unlinkSync(file);if(info.nlink<=1)freed.bytes+=info.size;return true;
 },'trimmed_backups');
 each(plan.releases,name=>{
  let folder=realFolder(target,'releases',name);if(!folder)return null;
  if(!name.endsWith(REMOVING)){io.renameSync(folder,folder+REMOVING);folder+=REMOVING;}
  return removeTree(folder,io,freed);
 },'removed_releases');
 report.freed_bytes=freed.bytes;
 if(!report.skipped_reason&&(locked||late))report.skipped_reason=locked?'files_in_use':'time_limit';
 return report;
}

const nothingIn=plan=>!plan.releases.length&&!plan.backups.length&&!plan.updates.length;
const failure=error=>emptyReport(error?.cleanupReason||'cleanup_failed');
// Cleans one installation. The caller owns it: the updater through its own
// lease, the installer through cleanAfterInstall below.
export function cleanInstallation(target,{processes=releasesInUse,io=fs,now=Date.now,timeLimit=TIME_LIMIT_MS}={}){
 try{
  target=path.resolve(target);const facts=readInstallation(target);let plan=planCleanup(facts,[]);
  // Ask about running programs only when a release could go.
  if(plan.releases.length||plan.skipped_reason){
   const folders=facts.releases.filter(name=>(RELEASE_NAME.test(name)||LEFTOVER_NAME.test(name))&&fs.lstatSync(path.join(target,'releases',name)).isDirectory());
   plan=planCleanup(facts,processes(target,folders));
  }
  return applyPlan(target,plan,{io,now,deadline:now()+timeLimit});
 }catch(error){return failure(error);}
}

// Holds the controller lease while cleaning after an install, so neither a
// rollback nor a starting controller can begin to use what is being removed.
export async function cleanAfterInstall(target,{dataHeld=false,acquireLease,clean=cleanInstallation}){
 let lease;
 try{
  const plan=planCleanup(readInstallation(target),[]);
  if(nothingIn(plan)&&!plan.skipped_reason)return emptyReport();
  // No data folder means no controller has ever run here.
  const data=path.join(target,'data');
  if(!dataHeld&&fs.existsSync(data))try{lease=await acquireLease(data);}catch{return emptyReport('installation_busy');}
  return await clean(target);
 }catch(error){return failure(error);}
 finally{try{await lease?.release();}catch{/* The helper ends with this process. */}}
}
