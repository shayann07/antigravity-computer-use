// One protocol and lifecycle; only native implementation details vary by OS.
import contract from './control-contract.json' with {type:'json'};
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
export {contract};
// Windows executable paths are case-insensitive; macOS volumes may be case-sensitive.
export function executableKey(value,platform=process.platform){const name=String(value);return platform==='win32'?name.toLowerCase():name;}
export function ipcEndpoint(directory,nonce,platform=process.platform){
  if(platform==='win32')return `\\\\.\\pipe\\agcu-${nonce}`;
  // Darwin AF_UNIX paths are limited to roughly 104 bytes. Per-user installs
  // and checkout-local tests routinely exceed that, so use an ephemeral IPv4
  // loopback endpoint with the same private 256-bit capability authentication.
  if(platform==='darwin')return {host:'127.0.0.1',port:0};
  throw Object.assign(Error('No native IPC adapter for this platform.'),{code:'unsupported_platform'});
}
export function nativePlatform(platform=process.platform){
  if(platform==='win32')return {platform,runtime:'native-windows',node:'node.exe',host:'AxonHost.exe',storage:'StorageGuard.exe',shortcut:'ctrl'};
  if(platform==='darwin')return {platform,runtime:'native-macos',node:'node',host:'AxonHost.app/Contents/MacOS/AxonHost',storage:'StorageGuard',shortcut:'cmd'};
  throw Object.assign(Error('Native desktop control is available only on Windows and macOS.'),{code:'unsupported_platform'});
}
export function verifyNativeContract(info,platform=process.platform){
  // The existing Windows helper already enforces this lifecycle. A Mac adapter
  // must explicitly attest integration; the old unguarded upstream port cannot run.
  if(platform==='darwin'&&(info?.control_contract!==contract.version||info?.native_fence!==true||info?.held_input_cleanup!==true))
    throw Object.assign(Error('This Mac helper lacks the shared native control contract. Update the complete installation.'),{code:'native_contract_mismatch'});
}
// On macOS a bare app name ("TextEdit" or "TextEdit.app") is looked up only in
// the standard application folders, in this order. Anything with a slash is a
// path and is used exactly as given.
export const macAppDirs=home=>['/Applications','/System/Applications','/System/Applications/Utilities','/Applications/Utilities',path.posix.join(home,'Applications')];
export function resolveMacApp(raw,{home=os.homedir(),isDir=p=>fs.statSync(p,{throwIfNoEntry:false})?.isDirectory()===true,realpath=fs.realpathSync.native}={}){
  if(typeof raw!=='string'||!raw||raw.includes('/')||raw.startsWith('.'))return null;
  const name=raw.endsWith('.app')?raw:raw+'.app';
  for(const dir of macAppDirs(home)){const candidate=path.posix.join(dir,name);if(isDir(candidate))return realpath(candidate);}
  return null;
}
// On Windows a bare name ("notepad", "notepad.exe", "chrome.exe") is looked
// up as a person would expect it to open. Windows 11's Notepad, Paint and
// Calculator are Store apps, whose System32 copies are stubs that hand off and
// exit, so their package is tried first. Then the App Paths registrations
// (Chrome, Edge, Office) and the Windows folders. Anything with a slash,
// backslash or drive letter is a path and is used exactly as given.
const STORE_APPS={notepad:['Microsoft.WindowsNotepad','Notepad\\Notepad.exe'],mspaint:['Microsoft.Paint','PaintApp\\mspaint.exe'],paint:['Microsoft.Paint','PaintApp\\mspaint.exe'],calc:['Microsoft.WindowsCalculator','CalculatorApp.exe'],calculator:['Microsoft.WindowsCalculator','CalculatorApp.exe']};
const PACKAGES='HKCU\\Software\\Classes\\Local Settings\\Software\\Microsoft\\Windows\\CurrentVersion\\AppModel\\Repository\\Packages';
export function regQuery(args){const r=spawnSync('reg',['query',...args],{encoding:'utf8',windowsHide:true,timeout:5000});return r.status===0?r.stdout:'';}
const regValue=(text,name)=>{for(const line of String(text).split(/\r?\n/)){const m=line.match(/^\s+(\S.*?)\s+REG_(?:EXPAND_)?SZ\s+(.*)$/);if(m&&(name===null?m[1]==='(Default)':m[1]===name))return m[2].trim();}return null;};
export function resolveWindowsApp(raw,{query=regQuery,exists=p=>fs.statSync(p,{throwIfNoEntry:false})?.isFile()===true,systemRoot=process.env.SystemRoot||'C:\\Windows'}={}){
  if(typeof raw!=='string'||!raw||/[\\/:]/.test(raw)||raw.startsWith('.'))return null;
  const base=raw.toLowerCase().replace(/\.exe$/,'');if(!/^[a-z0-9._-]+$/.test(base))return null;
  const store=STORE_APPS[base];
  if(store){
    const versions=part=>part.split('_')[1]?.split('.').map(Number)||[];
    const newer=(a,b)=>{const x=versions(a),y=versions(b);for(let i=0;i<Math.max(x.length,y.length);i++){if((x[i]||0)!==(y[i]||0))return (y[i]||0)-(x[i]||0);}return 0;};
    // reg prints each subkey with the long hive name (HKEY_CURRENT_USER\...).
    const name=key=>key.slice(key.lastIndexOf('\\')+1);
    const keys=String(query([PACKAGES])).split(/\r?\n/).map(l=>l.trim()).filter(l=>/\\AppModel\\Repository\\Packages\\[^\\]+$/i.test(l)&&name(l).startsWith(store[0]+'_'));
    for(const key of keys.sort((a,b)=>newer(name(a),name(b)))){
      const root=regValue(query([key,'/v','PackageRootFolder']),'PackageRootFolder');
      if(root){const exe=path.win32.join(root,store[1]);if(exists(exe))return exe;}
    }
  }
  for(const hive of ['HKCU','HKLM']){const exe=regValue(query([hive+'\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\'+base+'.exe','/ve']),null)?.replace(/^"|"$/g,'');if(exe&&exists(exe))return exe;}
  for(const dir of [path.win32.join(systemRoot,'System32'),systemRoot]){const exe=path.win32.join(dir,base+'.exe');if(exists(exe))return exe;}
  return null;
}
export function launchTarget(raw,platform=process.platform){
  const app=platform==='darwin'?resolveMacApp(raw)??path.resolve(raw):platform==='win32'?resolveWindowsApp(raw)??path.resolve(raw):path.resolve(raw);
  if(platform==='win32'){
    if(!fs.existsSync(app)||path.extname(app).toLowerCase()!=='.exe')throw Object.assign(Error('Supply an existing .exe path, or a name Windows registers (notepad, mspaint, calc, chrome.exe, msedge.exe, winword.exe). For another Store app, pass the real executable inside its package, found with (Get-AppxPackage <name>).InstallLocation.'),{code:'invalid_application'});
    return {app,executable:app};
  }
  if(platform!=='darwin'||path.extname(app)!=='.app'||!fs.statSync(app,{throwIfNoEntry:false})?.isDirectory())
    throw Object.assign(Error('Supply an existing GUI .app bundle path, or the name of an app in /Applications, /System/Applications or ~/Applications (for example TextEdit).'),{code:'invalid_application'});
  const plist=spawnSync('/usr/bin/plutil',['-extract','CFBundleExecutable','raw','-o','-',path.join(app,'Contents/Info.plist')],{encoding:'utf8',timeout:5000,maxBuffer:65536});
  const name=plist.stdout?.trim();
  if(plist.status!==0||!name||name.includes('/')||name==='.'||name==='..')throw Object.assign(Error('The application has no valid executable entry.'),{code:'invalid_application'});
  const executable=fs.realpathSync(path.join(app,'Contents/MacOS',name));
  if(!fs.statSync(executable).isFile())throw Object.assign(Error('The app executable is unavailable.'),{code:'invalid_application'});
  return {app,executable};
}
