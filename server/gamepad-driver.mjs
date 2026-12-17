// The ViGEmBus gamepad driver shipped with the skill: what is pinned, what is
// on this PC, and what to do about it.
//
// Rules: the driver is only installed or updated while a person is present
// and agrees (the installer's UAC prompt is never raised in the background),
// a newer or foreign driver is never replaced without asking, nothing is ever
// downgraded, and a declined or failed driver install never fails the skill's
// own install. Every system effect goes through `sys`, so the decisions are
// tested without touching the PC.
import fs from 'node:fs';import os from 'node:os';import path from 'node:path';import {createHash} from 'node:crypto';import {spawnSync} from 'node:child_process';

// ViGEmBus 1.22.0 is the final upstream release (the project is archived).
// A driver update is a release of ours that moves this pin.
export const DRIVER_PIN=Object.freeze({
  // version is the release; driver_version is the ViGEmBus.sys file version
  // that release installs (1.22.0 installs 1.21.442), which is what a PC reports.
  name:'ViGEmBus',version:'1.22.0',driver_version:'1.21.442',
  file:'ViGEmBus_1.22.0_x64_x86_arm64.exe',
  url:'https://github.com/nefarius/ViGEmBus/releases/download/v1.22.0/ViGEmBus_1.22.0_x64_x86_arm64.exe',
  size:6278576,
  sha256:'89220a7865076b342892f98865f3499fb7c4cfd673159e89d352c360fd014c6a',
  signer:'Nefarius Software Solutions e.U.'
});
export const DRIVER_FOLDER='drivers';
export const MARKER='gamepad-driver.json';
// Exit codes of the installer (an MSI wrapped by Advanced Installer).
const REBOOT=new Set([3010,1641]),CANCELLED=new Set([1602,1223]);

// Compares dotted versions; missing parts count as 0. Non-numeric parts make
// the version unknown (null), which is never treated as older.
export function compareVersions(a,b){
  const parse=v=>{if(typeof v!=='string'||!/^\d+(\.\d+){0,3}$/.test(v.trim()))return null;return v.trim().split('.').map(Number);};
  const x=parse(a),y=parse(b);if(!x||!y)return null;
  for(let i=0;i<4;i++){const d=(x[i]||0)-(y[i]||0);if(d)return d<0?-1:1;}
  return 0;
}

// What is on this PC, read from the system each time; the marker only says
// whether we installed it.
export function probe({sys,pin=DRIVER_PIN,marker=null}={}){
  if(sys.platform!=='win32')return {state:'unsupported',reason:'windows_only'};
  if(!['x64','arm64','ia32'].includes(sys.arch))return {state:'unsupported',reason:'architecture'};
  const s=sys.driverStatus();
  if(!s||!s.service)return {state:'absent',ours:false,reboot_pending:Boolean(s?.reboot_pending)};
  const installed=s.version||null;
  const cmp=compareVersions(installed,pin.driver_version);
  const ours=Boolean(marker&&marker.installed_by_us&&marker.version===installed);
  const out={installed_version:installed,pinned_version:pin.driver_version,release:pin.version,ours,service:s.service,reboot_pending:Boolean(s.reboot_pending)};
  if(s.service==='disabled')return {...out,state:'disabled'};
  if(s.files_missing)return {...out,state:'broken'};
  if(cmp===null)return {...out,state:'unknown_version'};
  if(cmp<0)return {...out,state:'older'};
  if(cmp>0)return {...out,state:'newer'};
  return {...out,state:s.service==='running'?'current':'stopped'};
}

// What to offer. `declined` holds versions the person said no to; they are
// not asked again for the same version.
export function decide(found,{marker=null,padInUse=false}={}){
  const declined=new Set(marker?.declined_versions||[]);
  switch(found.state){
    case 'unsupported':return {action:'none',reason:found.reason};
    case 'absent':return declined.has(DRIVER_PIN.version)?{action:'none',reason:'declined'}:{action:'offer_install'};
    case 'current':return {action:'none',reason:'current'};
    case 'stopped':return {action:'none',reason:'stopped_reboot_or_start'};
    case 'newer':return {action:'none',reason:'newer_kept'};
    case 'unknown_version':return {action:'none',reason:'unknown_version_kept'};
    case 'disabled':return {action:'none',reason:'disabled_by_user'};
    case 'broken':case 'older':{
      if(padInUse)return {action:'defer',reason:'pad_in_use'};
      if(declined.has(DRIVER_PIN.version))return {action:'none',reason:'declined'};
      // Someone else's older driver is offered too, but only with a question.
      return {action:found.state==='broken'?'offer_repair':'offer_update',foreign:!found.ours};
    }
    default:return {action:'none',reason:'unknown_state'};
  }
}

export function sha256File(file){return createHash('sha256').update(fs.readFileSync(file)).digest('hex');}

// Checks the bundled installer before it may run: exact size, hash and signer.
export function verifyInstaller(file,{sys,pin=DRIVER_PIN}={}){
  if(!file||!fs.existsSync(file))return {ok:false,code:'installer_missing'};
  const size=fs.statSync(file).size;
  if(size!==pin.size)return {ok:false,code:size<pin.size?'installer_truncated':'installer_size_mismatch'};
  if(sha256File(file)!==pin.sha256)return {ok:false,code:'installer_hash_mismatch'};
  const sig=sys.signature(file);
  if(!sig||sig.status!=='Valid')return {ok:false,code:'installer_signature_invalid'};
  if(!String(sig.subject||'').includes('CN='+pin.signer))return {ok:false,code:'installer_signer_mismatch'};
  return {ok:true};
}

// Installs or updates the pinned driver. Runs only on a person's request; the
// installer raises its own UAC prompt. Two installs never run at once.
export function installDriver({file,sys,markerPath,pin=DRIVER_PIN,timeoutMs=180000,lockPath}={}){
  const check=verifyInstaller(file,{sys,pin});
  if(!check.ok)return {ok:false,code:check.code,installed:false};
  const lock=lockPath||markerPath+'.lock';
  let held=false;
  try{fs.writeFileSync(lock,String(process.pid),{flag:'wx'});held=true;}
  catch{return {ok:false,code:'install_in_progress',installed:false};}
  try{
    const before=probe({sys,pin});
    const run=sys.runElevated(file,['/exenoui','/exenoupdates','/qn','/norestart'],timeoutMs);
    if(run.timedOut)return {ok:false,code:'install_timeout',installed:false,after:probe({sys,pin})};
    if(CANCELLED.has(run.code))return {ok:false,code:'install_cancelled',installed:false};
    const after=probe({sys,pin});
    const reboot=REBOOT.has(run.code);
    if(run.code!==0&&!reboot)return {ok:false,code:'install_failed',exit_code:run.code,installed:false,after};
    const good=after.state==='current'||(reboot&&['current','stopped','older','absent'].includes(after.state));
    if(!good)return {ok:false,code:'install_unverified',exit_code:run.code,installed:false,after};
    const prior=readMarker(markerPath)||{};
    writeMarker(markerPath,{...prior,installed_by_us:before.state==='absent'||prior.installed_by_us===true,version:pin.driver_version,release:pin.version,installed_at:new Date().toISOString(),declined_versions:[]});
    return {ok:true,installed:true,reboot_required:reboot,state:after.state};
  }finally{if(held)try{fs.unlinkSync(lock);}catch{}}
}

// The marker lives per Windows user, because the driver is per PC, not per install.
export function markerPath(env=process.env,home=os.homedir()){return path.join(env.LOCALAPPDATA||home,'AntigravityComputerUse',MARKER);}

// Automatic update notice, read by ready without touching the system: when a
// release of ours moves the pin past the driver we installed, say so once per
// pinned version, with the command a person runs to update (it shows UAC).
// Someone else's driver is never nagged about.
export function gamepadNotice(file=markerPath()){
  try{
    const m=readMarker(file);
    if(!m||m.installed_by_us!==true||!m.version)return;
    if(compareVersions(m.version,DRIVER_PIN.driver_version)!==-1)return;
    if(m.notified_for===DRIVER_PIN.driver_version||(m.declined_versions||[]).includes(DRIVER_PIN.version))return;
    writeMarker(file,{...m,notified_for:DRIVER_PIN.driver_version});
    return {kind:'gamepad_driver_update',from:m.version,to:DRIVER_PIN.driver_version,message:`A gamepad driver update (${m.version} to ${DRIVER_PIN.driver_version}) is ready. Ask the person to run the gamepad install command; Windows will ask them for permission.`,command:'scripts\\gamepad.mjs install'};
  }catch{return;}
}

export function readMarker(file){try{const m=JSON.parse(fs.readFileSync(file,'utf8'));return m&&typeof m==='object'?m:null;}catch{return null;}}
export function writeMarker(file,value){fs.mkdirSync(path.dirname(file),{recursive:true});const tmp=file+'.'+process.pid+'.tmp';fs.writeFileSync(tmp,JSON.stringify(value,null,2));fs.renameSync(tmp,file);}
export function recordDeclined(file,version=DRIVER_PIN.version){const m=readMarker(file)||{};const list=new Set(m.declined_versions||[]);list.add(version);writeMarker(file,{...m,declined_versions:[...list]});}

// Only a driver we installed is offered for removal.
export function uninstallPlan(found,marker){
  if(found.state==='absent'||found.state==='unsupported')return {action:'none',reason:'not_installed'};
  if(!marker?.installed_by_us)return {action:'none',reason:'not_ours'};
  return {action:'offer_uninstall',hint:'Remove "Nefarius Virtual Gamepad Emulation Bus Driver" in Settings > Apps > Installed apps.'};
}

// One line for a person, from a decision.
export function describe(found,decision){
  const v=DRIVER_PIN.version;
  switch(decision.action){
    case 'offer_install':return `The gamepad driver (ViGEmBus ${v}) is not installed. Controller games need it; install it with the gamepad option.`;
    case 'offer_update':return `The gamepad driver is ${found.installed_version}; ${DRIVER_PIN.driver_version} (ViGEmBus ${v}) is shipped with this version.${decision.foreign?' It was installed by another app.':''} Update it with the gamepad option.`;
    case 'offer_repair':return 'The gamepad driver is damaged. Reinstall it with the gamepad option.';
    case 'defer':return 'A gamepad update is ready; it waits until no virtual pad is in use.';
    default:return null;
  }
}

// The real Windows effects.
export function windowsSystem(){
  const ps=(script,timeout=20000)=>spawnSync('powershell.exe',['-NoProfile','-NonInteractive','-Command',script],{encoding:'utf8',windowsHide:true,timeout});
  return {
    platform:process.platform,arch:process.arch,
    driverStatus(){
      const r=ps(`$s=Get-CimInstance Win32_SystemDriver -Filter "Name='ViGEmBus'" -ErrorAction SilentlyContinue;$p=Join-Path $env:SystemRoot 'System32\\drivers\\ViGEmBus.sys';$v=$null;if(Test-Path $p){$f=(Get-Item $p).VersionInfo;$v='{0}.{1}.{2}' -f $f.FileMajorPart,$f.FileMinorPart,$f.FileBuildPart};$rb=(Test-Path 'HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Component Based Servicing\\RebootPending') -or (Test-Path 'HKLM:\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\PendingFileRenameOperations');[pscustomobject]@{service=if(!$s){$null}elseif($s.StartMode -eq 'Disabled'){'disabled'}elseif($s.State -eq 'Running'){'running'}else{'stopped'};version=$v;files_missing=[bool]($s -and -not (Test-Path $p));reboot_pending=$rb}|ConvertTo-Json -Compress`);
      if(r.status!==0)return null;
      try{return JSON.parse(r.stdout.trim());}catch{return null;}
    },
    signature(file){
      const r=ps(`$g=Get-AuthenticodeSignature -LiteralPath '${file.replaceAll("'","''")}';[pscustomobject]@{status=[string]$g.Status;subject=$g.SignerCertificate.Subject}|ConvertTo-Json -Compress`);
      try{return JSON.parse(r.stdout.trim());}catch{return null;}
    },
    runElevated(file,args,timeoutMs){
      const quoted=args.map(a=>"'"+a.replaceAll("'","''")+"'").join(',');
      const r=ps(`try{$p=Start-Process -FilePath '${file.replaceAll("'","''")}' -ArgumentList ${quoted} -Verb RunAs -Wait -PassThru -ErrorAction Stop;exit $p.ExitCode}catch{if($_.Exception.NativeErrorCode -eq 1223){exit 1223};exit 1}`,timeoutMs);
      return {code:r.status,timedOut:Boolean(r.error&&r.error.code==='ETIMEDOUT')};
    }
  };
}
