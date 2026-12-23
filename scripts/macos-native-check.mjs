// Headless native checks only. Never request TCC, screenshots or desktop input.
import fs from 'node:fs';import path from 'node:path';import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {ensureHost,dataDir} from '../server/build.mjs';
import {storageOperation,ensureStorageGuard} from '../server/storage.mjs';
if(process.platform!=='darwin')throw Error('Run this native check on macOS.');
const root=fileURLToPath(new URL('../',import.meta.url));
const storage=ensureStorageGuard();storageOperation('data',dataDir(),{helper:storage});
const {exe}=ensureHost({log:message=>console.log(message)});
const fence=path.join(dataDir(),'tests','mac-fence-contract');fs.mkdirSync(path.dirname(fence),{recursive:true,mode:0o700});storageOperation('data',fence,{helper:storage});
const result=spawnSync(exe,['--contract-test'],{encoding:'utf8',timeout:15000,env:{...process.env,AGCU_CONTRACT_FILE:path.join(root,'server/control-contract.json'),AGCU_PARENT_PID:String(process.pid),AGCU_GUARD_FILE:path.join(fence,'guard-state'),AGCU_STOP_LATCH:path.join(fence,'emergency.stop')}});
process.stdout.write(result.stdout||'');process.stderr.write(result.stderr||'');
if(result.status!==0)throw Error('Native Mac contract checks failed. No desktop qualification is implied.');
// Finder and Save panels show translated folder names; the helper must know
// them too, or saving is refused on every Mac that is not in English. The copy
// without the key shows what the names are when it is missing.
const app=path.resolve(path.dirname(exe),'..','..'),plain=path.join(fence,'plain.app');
const names=host=>{const run=spawnSync(host,['--contract-folder-names','-AppleLanguages','(de)','-AppleLocale','de_DE'],{encoding:'utf8',timeout:15000});try{return JSON.parse(run.stdout.trim()).names;}catch{throw Error('No folder names: '+run.stdout+run.stderr);}};
fs.rmSync(plain,{recursive:true,force:true});fs.cpSync(app,plain,{recursive:true,verbatimSymlinks:true});
try{
 for(const [tool,args] of [['/usr/bin/plutil',['-remove','CFBundleAllowMixedLocalizations',path.join(plain,'Contents/Info.plist')]],['/usr/bin/codesign',['--force','--sign','-',plain]]]){const run=spawnSync(tool,args,{encoding:'utf8',timeout:30000});if(run.status!==0)throw Error(tool+': '+run.stderr);}
 const german=names(exe),without=names(path.join(plain,'Contents/MacOS',path.basename(exe)));
 console.log(JSON.stringify({german_folder_names:german,without_the_key:without}));
 if(german[0]!=='Programme')throw Error('The helper does not see translated folder names.');
}finally{fs.rmSync(plain,{recursive:true,force:true});}
const dir=path.join(dataDir(),'tests','mac-storage-contract');fs.mkdirSync(path.dirname(dir),{recursive:true,mode:0o700});
storageOperation('data',dir,{helper:storage});storageOperation('verify-tree',dir,{helper:storage});
console.log(JSON.stringify({ok:true,checks:['native compilation','native control contract','POSIX private storage'],interactive_desktop_qualified:false}));
