// What an install or update leaves on disk, using the real installer, updater
// and rollback on fake installations under .localdata/tests only.
import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';import path from 'node:path';
import {createHash} from 'node:crypto';import {spawn,spawnSync} from 'node:child_process';
import {install,installHoldingController} from '../scripts/install.mjs';
import {rollbackGuarded} from '../scripts/rollback.mjs';
import {nativePlatform} from '../server/platform.mjs';
import {testDirectory} from './paths.mjs';
// Loaded separately so the installer tests still run, and fail on their own
// assertions, where the module does not exist.
const module=await import('../scripts/install-cleanup.mjs').catch(()=>({}));
const {cleanAfterInstall,cleanInstallation,planCleanup,keptBackups,readInstallation,releasesInUse}=module;
const platform=nativePlatform(),windows=process.platform==='win32';
const idle=()=>[{pid:process.pid,text:'node --test'}];
const lease=()=>({release:async()=>{},assertHeld(){}});
const json=file=>JSON.parse(fs.readFileSync(file,'utf8'));
const list=folder=>fs.existsSync(folder)?fs.readdirSync(folder).sort():[];
const uuid='00000000-0000-4000-8000-00000000000';

function fixture(t){
 const dir=fs.mkdtempSync(path.join(testDirectory('tmp'),'install-cleanup-')),bundle=path.join(dir,'bundle'),target=path.join(dir,'installed'),home=path.join(dir,'home');
 t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 const seal=version=>{
  const data={[platform.node]:'runtime '+version,['bin/'+platform.host]:'host',['bin/'+platform.storage]:'storage','skills/computer-use/SKILL.md':'skill '+version,'scripts/desktop.mjs':'// '+version};
  const files={};for(const [name,text]of Object.entries(data)){const file=path.join(bundle,name);fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,text);files[name]=createHash('sha256').update(text).digest('hex');}
  fs.writeFileSync(path.join(bundle,'bundle-manifest.json'),JSON.stringify({version,build_id:createHash('sha256').update(JSON.stringify(files)).digest('hex'),files,platform:process.platform,arch:process.arch}));
 };
 const options=extra=>({bundle,target,home,prepareStorage:()=>({ok:true}),...extra});
 // An install by a version that never cleaned up.
 const older=(version,extra)=>{seal(version);return install(options(extra));};
 // The production entry point, with only leases and the process list faked.
 const latest=(version,{processes,extra,clean={},cleanup}={})=>{seal(version);return installHoldingController(options(extra),{hold:async()=>lease(),acquireLease:async()=>lease(),
  cleanup:cleanup||((root,o)=>cleanAfterInstall(root,{...o,clean:root=>cleanInstallation(root,{...(processes?{processes}:{}),...clean})}))});};
 const releases=()=>list(path.join(target,'releases')),runtimes=()=>list(path.join(target,'backups')).filter(name=>fs.existsSync(path.join(target,'backups',name,'prior-cu-node.exe')));
 const names=(...results)=>results.map(result=>path.basename(result.release)).sort(),backupNames=(...results)=>results.map(result=>path.basename(result.backup)).sort();
 const state=value=>fs.writeFileSync(path.join(target,'update-state.json'),JSON.stringify(value));
 return {dir,bundle,target,home,older,latest,releases,runtimes,names,backupNames,state,options};
}
const history=(f,count)=>Array.from({length:count},(_,i)=>f.older(`1.0.${i}`));
// Every file below a folder with its bytes, to prove nothing was changed.
function contents(folder){const all={};const walk=dir=>{for(const entry of fs.readdirSync(dir,{withFileTypes:true})){const file=path.join(dir,entry.name);if(entry.isDirectory())walk(file);else all[path.relative(folder,file)]=entry.isSymbolicLink()?'link':fs.readFileSync(file,'utf8');}};walk(folder);return all;}

test('an install reduces many versions to the active one and what the two newest backups restore',async t=>{
 const f=fixture(t),old=history(f,6);
 const last=await f.latest('2.0.0');
 assert.deepEqual(f.releases(),f.names(old[4],old[5],last));
 assert.deepEqual(f.runtimes(),f.backupNames(old[5],last));
 assert.equal(list(path.join(f.target,'backups')).length,7,'every backup keeps its folder');
 for(const backup of old.map(item=>item.backup)){assert(fs.existsSync(path.join(backup,'rollback.json')));}
 assert(fs.existsSync(path.join(old[2].backup,'prior-installation.json')),'the earlier settings stay');
 assert.equal(last.cleanup.removed_releases,4);assert.equal(last.cleanup.trimmed_backups,4);assert.equal(last.cleanup.removed_updates,0);
 assert(last.cleanup.freed_bytes>0);assert.equal(last.cleanup.skipped_reason,undefined);
 assert.deepEqual((await f.latest('2.0.1')).cleanup.removed_releases,1,'later installs keep the number constant');assert.equal(f.releases().length,3);
});

test('rollback to each of the two kept backups restores a complete installation',async t=>{
 const f=fixture(t),old=history(f,5),last=await f.latest('2.0.0');
 assert.equal(last.cleanup.removed_releases,3);
 for(const [backup,expected]of [[last.backup,old[4]],[old[4].backup,old[3]]]){
  await rollbackGuarded(path.join(backup,'rollback.json'),{acquire:async()=>lease()});
  assert.equal(json(path.join(f.target,'installation.json')).release,expected.release);assert.equal(json(path.join(f.target,'deployments.json')).global.release,expected.release);
  assert(fs.readFileSync(expected.launcher,'utf8').includes(path.basename(expected.release)));
  assert.equal(fs.readFileSync(expected.launcher_node,'utf8'),fs.readFileSync(path.join(expected.release,platform.node),'utf8'));
  for(const name of Object.keys(json(path.join(expected.release,'bundle-manifest.json')).files))assert(fs.existsSync(path.join(expected.release,name)),name);
 }
});

test('rollback to a trimmed backup refuses before changing anything and names the backups that work',async t=>{
 const f=fixture(t),old=history(f,5),last=await f.latest('2.0.0');
 const before=contents(f.dir);let acquired=0;
 await assert.rejects(rollbackGuarded(path.join(old[2].backup,'rollback.json'),{acquire:async()=>{acquired++;return lease();}}),error=>{
  assert.equal(error.code,'rollback_backup_trimmed');assert.match(error.message,/Nothing was changed/);
  assert.deepEqual(error.working_backups,[last.backup,old[4].backup].map(folder=>path.join(folder,'rollback.json')));
  for(const file of error.working_backups)assert(error.message.includes(file));return true;
 });
 assert.equal(acquired,0);assert.deepEqual(contents(f.dir),before);
 const cli=spawnSync(process.execPath,['scripts/rollback.mjs',path.join(old[2].backup,'rollback.json')],{encoding:'utf8',windowsHide:true});
 assert.equal(cli.status,1);assert.match(cli.stderr,/^rollback_backup_trimmed: /);assert.deepEqual(contents(f.dir),before);
});

test('rollback to a missing or partly deleted release refuses before changing anything',async t=>{
 const f=fixture(t),old=history(f,3);
 fs.renameSync(old[1].release,old[1].release+'.removing');const before=contents(f.dir);
 await assert.rejects(rollbackGuarded(path.join(old[2].backup,'rollback.json'),{acquire:async()=>lease()}),error=>error.code==='rollback_release_missing'&&error.working_backups.includes(path.join(old[1].backup,'rollback.json'))&&!error.working_backups.includes(path.join(old[2].backup,'rollback.json')));
 assert.deepEqual(contents(f.dir),before);
 // The installer undoing its own failed install must still put back the
 // earlier records, even when that release was already gone.
 const recovered=spawnSync(process.execPath,['scripts/rollback.mjs',path.join(old[2].backup,'rollback.json'),'--recovery'],{encoding:'utf8',windowsHide:true});assert.equal(recovered.status,0,recovered.stderr);
 assert.equal(json(path.join(f.target,'installation.json')).release,old[1].release);
});

test('the active release of every scope survives, however old it is',async t=>{
 const f=fixture(t),project=f.older('0.9.0',{workspace:path.join(f.dir,'project')}),old=history(f,5);
 const last=await f.latest('2.0.0');
 assert.deepEqual(f.releases(),f.names(project,old[3],old[4],last));assert(fs.readFileSync(project.launcher,'utf8').includes(path.basename(project.release)));
});

test('a project scope recorded only by its launcher keeps its release',async t=>{
 const f=fixture(t),project=f.older('0.9.0',{workspace:path.join(f.dir,'project')}),registryFile=path.join(f.target,'deployments.json');
 const registry=json(registryFile);for(const name of Object.keys(registry))delete registry[name];fs.writeFileSync(registryFile,JSON.stringify(registry));
 const old=history(f,4),last=await f.latest('2.0.0');assert.equal(json(registryFile).global.release,last.release);
 assert.deepEqual(f.releases(),f.names(project,old[2],old[3],last));
});

test('the backups and releases the updater would roll back to survive',async t=>{
 const f=fixture(t),old=history(f,6);f.state({sequence:1,rollback:[path.join(old[2].backup,'rollback.json')]});
 const last=await f.latest('2.0.0');
 assert.deepEqual(f.releases(),f.names(old[1],old[2],old[4],old[5],last));assert.deepEqual(f.runtimes(),f.backupNames(old[2],old[5],last));
 await rollbackGuarded(path.join(old[2].backup,'rollback.json'),{acquire:async()=>lease()});assert.equal(json(path.join(f.target,'installation.json')).release,old[1].release);
});

test('a missing, corrupt or foreign record deletes nothing and says why',async t=>{
 const f=fixture(t),old=history(f,5),last=await f.latest('2.0.0',{cleanup:async()=>({})});
 const outside=path.join(f.dir,'elsewhere','1.0.0');
 const registry=path.join(f.target,'deployments.json'),installation=path.join(f.target,'installation.json'),state=path.join(f.target,'update-state.json');
 const kept=path.join(old[4].backup,'rollback.json'),prior=path.join(old[4].backup,'prior-installation.json');
 const cases=[
  ...[registry,installation,kept,prior].flatMap(file=>[[file,null],[file,'{broken'],[file,'[]']]),
  [registry,JSON.stringify({global:{...json(registry).global,release:outside}})],[registry,JSON.stringify({global:{}})],
  [registry,JSON.stringify({global:{...json(registry).global,release:path.join(f.target,'releases','..','data')}})],
  [installation,JSON.stringify({...json(installation),release:outside})],
  [prior,JSON.stringify({...json(prior),release:outside})],
  [kept,JSON.stringify({...json(kept),release:outside})],
  [state,'{broken'],[state,'[]'],[state,JSON.stringify({rollback:'no'})],[state,JSON.stringify({rollback:[path.join(outside,'rollback.json')]})],
  [state,JSON.stringify({rollback:[path.join(f.target,'backups','2020-01-01T00-00-00-000Z-00000000','rollback.json')]})],
  [state,JSON.stringify({staged:outside})],[path.join(f.target,'update-switching.json'),'{}'],[path.join(f.target,'data','desktop-session.json'),'{broken']];
 for(const [file,text]of cases){
  const saved=fs.existsSync(file)?fs.readFileSync(file):null;
  if(text===null)fs.unlinkSync(file);else{fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,text);}
  const before=contents(f.target),report=cleanInstallation(f.target,{processes:idle});
  assert.deepEqual(contents(f.target),before,`${file}: ${text}`);assert.deepEqual({...report,skipped_reason:undefined},{removed_releases:0,trimmed_backups:0,removed_updates:0,freed_bytes:0,skipped_reason:undefined});
  assert.match(report.skipped_reason,/^[a-z_]+(: .+)?$/,`${file}: ${text}`);assert.notEqual(report.skipped_reason,'cleanup_failed',`${file}: ${text}`);
  if(saved)fs.writeFileSync(file,saved);else fs.unlinkSync(file);
 }
 assert.equal(cleanInstallation(f.target,{processes:idle}).removed_releases,3,'the same installation is cleaned once its records are sound');assert(fs.existsSync(last.release));
});

test('an incomplete new release keeps every older one',async t=>{
 const f=fixture(t);history(f,5);const last=await f.latest('2.0.0',{cleanup:async()=>({})});fs.unlinkSync(path.join(last.release,'scripts/desktop.mjs'));
 const before=contents(f.target);assert.equal(cleanInstallation(f.target,{processes:idle}).skipped_reason,'active_release_incomplete');assert.deepEqual(contents(f.target),before);
});

test('links, files and names the installer never creates are left alone, and links are never followed',async t=>{
 const f=fixture(t),old=history(f,5),releases=path.join(f.target,'releases'),outside=path.join(f.dir,'outside');
 fs.mkdirSync(outside);fs.writeFileSync(path.join(outside,'keep.txt'),'mine');
 const stamp='2026-01-01T00-00-00-000Z-0123abcd',linked=path.join(releases,'1.0.0-'+stamp);fs.symlinkSync(outside,linked,'junction');
 fs.writeFileSync(path.join(releases,'1.0.1-'+stamp),'a file');
 for(const name of ['my-build','1.0.0','1.0.0-'+stamp+'-copy','x1.0.0-'+stamp])fs.mkdirSync(path.join(releases,name));
 // A link inside a release that is removed goes as a link.
 fs.symlinkSync(outside,path.join(old[0].release,'inner'),'junction');
 // A linked backup and update package.
 const linkedBackup=path.join(f.target,'backups',stamp);fs.writeFileSync(path.join(outside,'prior-cu-node.exe'),'mine');
 fs.symlinkSync(outside,linkedBackup,'junction');fs.mkdirSync(path.join(f.target,'updates','notes'),{recursive:true});fs.symlinkSync(outside,path.join(f.target,'updates','4-'+uuid+'1'),'junction');
 f.state({sequence:4});fs.mkdirSync(path.join(f.target,'data'),{recursive:true});fs.writeFileSync(path.join(f.target,'data','mine.json'),'{}');
 const last=await f.latest('2.0.0');
 assert.deepEqual(f.releases(),[...f.names(old[3],old[4],last),'1.0.0','1.0.0-'+stamp,'1.0.0-'+stamp+'-copy','1.0.1-'+stamp,'my-build','x1.0.0-'+stamp].sort());
 assert(fs.lstatSync(linked).isSymbolicLink());assert.deepEqual(contents(outside),{'keep.txt':'mine','prior-cu-node.exe':'mine'});
 assert.deepEqual(list(path.join(f.target,'updates')),['4-'+uuid+'1','notes']);assert(fs.existsSync(path.join(f.target,'data','mine.json')));
 assert.equal(last.cleanup.removed_releases,3);
});

test('a releases folder that is itself a link is left alone',async t=>{
 const f=fixture(t);history(f,5);const releases=path.join(f.target,'releases'),moved=path.join(f.dir,'moved');fs.renameSync(releases,moved);fs.symlinkSync(moved,releases,'junction');
 const before=list(moved);const last=await f.latest('2.0.0');assert.deepEqual(list(moved),[...before,path.basename(last.release)].sort());assert.equal(last.cleanup.removed_releases,0);
});

test('a release a live process uses survives, and an unreadable process list keeps every release',async t=>{
 const f=fixture(t),old=history(f,5);
 const last=await f.latest('2.0.0',{processes:()=>[...idle(),{pid:4242,text:'"'+path.join(old[1].release,platform.node)+'" serve'}]});
 assert.deepEqual(f.releases(),f.names(old[1],old[3],old[4],last));
 const before=f.releases(),unknown=cleanInstallation(f.target,{processes:()=>null});assert.equal(unknown.skipped_reason,'process_list_unavailable');assert.deepEqual(f.releases(),before);
 // A live controller that does not show which release it runs could be any.
 const session=path.join(f.target,'data','desktop-session.json');fs.mkdirSync(path.dirname(session),{recursive:true});fs.writeFileSync(session,JSON.stringify({pid:process.pid}));
 assert.equal(cleanInstallation(f.target,{processes:idle}).skipped_reason,'live_session_release_unknown');assert.deepEqual(f.releases(),before);
 assert.equal(cleanInstallation(f.target,{processes:()=>[{pid:process.pid,text:last.release}]}).removed_releases,1);
});

test('a program really running from a release keeps it, and only it',async t=>{
 const f=fixture(t),old=history(f,4),node=path.join(old[0].release,platform.node);fs.copyFileSync(process.execPath,node);fs.chmodSync(node,0o755);
 const child=spawn(node,['-e','setInterval(()=>{},1000)'],{stdio:'ignore',windowsHide:true});await new Promise((resolve,reject)=>{child.once('spawn',resolve);child.once('error',reject);});
 let last,next;try{
  last=await f.latest('2.0.0',{processes:undefined});
  assert.equal(last.cleanup.removed_releases,1);assert.equal(last.cleanup.skipped_reason,undefined);assert.deepEqual(f.releases(),f.names(old[0],old[2],old[3],last));
  next=await f.latest('2.0.1',{processes:undefined});assert.equal(next.cleanup.removed_releases,1);assert(fs.existsSync(path.join(old[0].release,'scripts/desktop.mjs')));
 }finally{child.kill();await new Promise(resolve=>child.exitCode!==null||child.signalCode!==null?resolve():child.once('exit',resolve));}
 const final=await f.latest('2.0.2',{processes:undefined});
 // Windows can refuse to touch the file for a moment after its process ends;
 // the release is then left whole and a later cleanup takes it.
 for(const until=Date.now()+15000;fs.existsSync(old[0].release)&&Date.now()<until;){await new Promise(resolve=>setTimeout(resolve,100));cleanInstallation(f.target);}
 assert.deepEqual(f.releases(),f.names(last,next,final),'it goes once the program has ended');
});

test('the macOS process list is read by release, and not trusted when it is incomplete',()=>{
 const run=stdout=>(command,args)=>{assert.equal(command,'/bin/ps');assert(args.includes('-axww'));return {status:0,stdout};};
 const rows=`    1 /sbin/launchd\n${process.pid} node test\n 4242 /Users/a b/Library/Application Support/AntigravityComputerUse/releases/1.0.0-x/node /x/desktop.mjs serve\n`;
 assert.deepEqual(releasesInUse('/t',[],{platform:'darwin',run:run(rows)})[2],{pid:4242,text:'/Users/a b/Library/Application Support/AntigravityComputerUse/releases/1.0.0-x/node /x/desktop.mjs serve'});
 assert.equal(releasesInUse('/t',[],{platform:'darwin',run:run('1 /sbin/launchd\n')}),null);assert.equal(releasesInUse('/t',[],{platform:'darwin',run:()=>({status:1,stdout:rows})}),null);
});

test('a locked file never leaves a half release under its own name, and the next install finishes the job',async t=>{
 const f=fixture(t),old=history(f,4),blocked=path.join(old[0].release+'.removing','bin');
 const io={...fs,unlinkSync(file){if(file.startsWith(blocked))throw Object.assign(Error('in use'),{code:'EBUSY'});return fs.unlinkSync(file);}};
 const last=await f.latest('2.0.0',{clean:{io}});
 assert.equal(last.cleanup.skipped_reason,'files_in_use');assert.equal(last.cleanup.removed_releases,1);
 assert(!fs.existsSync(old[0].release));assert(fs.existsSync(blocked));assert(!fs.existsSync(path.join(old[0].release+'.removing','scripts')));
 const next=await f.latest('2.0.1');assert.equal(next.cleanup.skipped_reason,undefined);assert.equal(next.cleanup.removed_releases,2);assert.deepEqual(f.releases(),f.names(old[3],last,next));
});

test('a release with an open file is left whole on Windows',{skip:!windows},async t=>{
 const f=fixture(t),old=history(f,4),before=contents(old[0].release),open=fs.openSync(path.join(old[0].release,'scripts/desktop.mjs'),'r');
 try{const last=await f.latest('2.0.0');assert.equal(last.cleanup.skipped_reason,'files_in_use');assert.deepEqual(contents(old[0].release),before);}finally{fs.closeSync(open);}
 await f.latest('2.0.1');assert(!fs.existsSync(old[0].release));
});

test('applied and superseded update packages go; one still waiting to be applied stays',async t=>{
 const f=fixture(t);history(f,1);const updates=path.join(f.target,'updates'),package_=n=>{const folder=path.join(updates,n+'-'+uuid+n);fs.mkdirSync(path.join(folder,'bin'),{recursive:true});fs.writeFileSync(path.join(folder,'bin','payload'),'x'.repeat(100));return folder;};
 const note=version=>({manifest:Buffer.from(JSON.stringify({version})).toString('base64')});
 package_(1);const waiting=package_(2);f.state({staged:waiting,envelope:note('3.0.0'),available:true});
 const first=await f.latest('2.0.0');assert.deepEqual(list(updates),[path.basename(waiting)]);assert.equal(first.cleanup.removed_updates,1);assert(first.cleanup.freed_bytes>=100);
 // A person installed a newer version themselves; the updater would refuse it.
 const newer=await f.latest('3.0.0');assert.equal(newer.cleanup.removed_updates,1);assert.deepEqual(list(updates),[]);
 // Without a readable version the package stays.
 const unknown=package_(3);f.state({staged:unknown});await f.latest('3.0.1');assert(fs.existsSync(unknown));
 // Packages with no update record cannot be judged.
 fs.unlinkSync(path.join(f.target,'update-state.json'));assert.equal((await f.latest('3.0.2')).cleanup.skipped_reason,'record_missing: update-state.json');assert(fs.existsSync(unknown));
});

test('a running update check keeps the package it is downloading',async t=>{
 const f=fixture(t),old=history(f,4),lock=path.join(f.target,'update.lock'),download=path.join(f.target,'updates','7-'+uuid+'7');fs.mkdirSync(download,{recursive:true});f.state({sequence:1});
 const last=await f.latest('2.0.0',{cleanup:async()=>({})}),child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore',windowsHide:true});
 try{for(const text of [JSON.stringify({pid:child.pid}),'']){fs.writeFileSync(lock,text);assert.equal(cleanInstallation(f.target).skipped_reason,'update_in_progress');assert(fs.existsSync(download));assert(fs.existsSync(old[0].release));}}
 finally{const ended=new Promise(resolve=>child.once('exit',resolve));child.kill();await ended;}
 fs.writeFileSync(lock,JSON.stringify({pid:child.pid}));const report=cleanInstallation(f.target);assert.equal(report.removed_updates,1);assert.equal(report.removed_releases,2);assert(fs.existsSync(last.release));
});

test('cleanup that fails, or cannot own the installation, leaves the install successful',async t=>{
 const f=fixture(t);history(f,4);
 const thrown=await f.latest('2.0.0',{cleanup:async()=>{throw Error('cleanup fixture');}});
 assert.equal(thrown.cleanup.skipped_reason,'cleanup_failed');assert.equal(json(path.join(f.target,'installation.json')).release,thrown.release);
 const failing=await f.latest('2.0.1',{processes:()=>{throw Error('list fixture');}});assert.equal(failing.cleanup.skipped_reason,'cleanup_failed');assert(fs.existsSync(failing.release));
 const before=f.releases();fs.mkdirSync(path.join(f.target,'data'),{recursive:true});
 const busy=await cleanAfterInstall(f.target,{acquireLease:async folder=>{assert.equal(folder,path.join(f.target,'data'));throw Object.assign(Error('owned'),{code:'service_already_running'});}});
 assert.equal(busy.skipped_reason,'installation_busy');assert.deepEqual(f.releases(),before);
 // Out of time: whatever is left waits for the next install.
 let clock=0;const slow=cleanInstallation(f.target,{processes:idle,now:()=>clock++,timeLimit:2});assert.equal(slow.skipped_reason,'time_limit');
});

test('a fresh install has nothing to clean and takes no ownership for it',async t=>{
 const f=fixture(t);let leases=0;
 const first=await f.latest('1.0.0',{cleanup:(root,o)=>cleanAfterInstall(root,{...o,acquireLease:async()=>{leases++;return lease();}})});
 assert.deepEqual(first.cleanup,{removed_releases:0,trimmed_backups:0,removed_updates:0,freed_bytes:0});assert.equal(leases,0);
});

test('the choice is a pure function of the records',()=>{
 const stamp=n=>`2026-0${n}-01T00-00-00-000Z-0123abcd`,release=n=>'1.0.'+n+'-'+stamp(n),legacy='0.3.0-dev.7-2025-10-23T21-21-09-429Z';
 assert.deepEqual(keptBackups({backups:[1,2,3,4].map(stamp),current:stamp(4),updateRollback:[]}),[stamp(4),stamp(3)]);
 assert.deepEqual(keptBackups({backups:[1,2,3,4].map(stamp),current:stamp(1),updateRollback:[stamp(2)]}),[stamp(1),stamp(4),stamp(2)],'a clock set back does not lose the current backup');
 const facts=Object.freeze({used:[release(4),release(3)],launchers:[],keptBackups:[stamp(4),stamp(3)],installedVersion:'1.0.4',releases:[1,2,3,4].map(release).concat(legacy,release(5)+'.removing','other'),updates:[],backups:[1,2,3].map(stamp).concat('quick-enable-x')});
 assert.deepEqual(planCleanup(facts,[]),{releases:[release(5)+'.removing',legacy,release(1),release(2)],backups:[stamp(1),stamp(2)],updates:[]});
 assert.deepEqual(planCleanup(facts,null),{releases:[],backups:[stamp(1),stamp(2)],updates:[],skipped_reason:'process_list_unavailable'});
 assert.equal(typeof readInstallation,'function');
});
