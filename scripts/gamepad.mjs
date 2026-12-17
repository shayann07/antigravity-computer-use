// Gamepad driver command: status, install (or update) and decline.
// Run by the double-click installer after asking, and by people later:
//   node scripts/gamepad.mjs status | install | decline
// A declined prompt or failed driver install never fails the skill's install,
// so this exits 0 unless --strict is given.
import path from 'node:path';import fs from 'node:fs';import {fileURLToPath} from 'node:url';
import {DRIVER_PIN,DRIVER_FOLDER,markerPath,probe,decide,describe,installDriver,readMarker,recordDeclined,uninstallPlan,windowsSystem} from '../server/gamepad-driver.mjs';

const here=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
export function bundledInstaller(root=here){return path.join(root,DRIVER_FOLDER,DRIVER_PIN.file);}

export function run(command,{sys=windowsSystem(),marker=markerPath(),installer=bundledInstaller(),padInUse=false}={}){
  const m=readMarker(marker);
  const found=probe({sys,marker:m});
  if(command==='status'){const d=decide(found,{marker:m,padInUse});return {ok:true,driver:found,next:d,message:describe(found,d),uninstall:uninstallPlan(found,m)};}
  if(command==='decline'){recordDeclined(marker);return {ok:true,declined:DRIVER_PIN.version,message:'Skipped. Install the gamepad driver later with: scripts\\gamepad.mjs install'};}
  if(command==='install'){
    if(found.state==='unsupported')return {ok:false,code:'gamepad_unsupported',reason:found.reason};
    // Installing is a person's explicit request, so a past no does not block it.
    const d=decide(found,{marker:{...m,declined_versions:[]},padInUse});
    if(d.action==='none')return {ok:true,installed:false,driver:found,reason:d.reason};
    if(d.action==='defer')return {ok:false,code:'gamepad_in_use',message:describe(found,d)};
    const r=installDriver({file:installer,sys,markerPath:marker});
    return {...r,driver_before:found.state,message:r.ok?(r.reboot_required?'Gamepad driver installed; restart Windows to finish.':'Gamepad driver installed.'):'Gamepad driver not installed ('+r.code+'). Computer Use itself is installed and works without it.'};
  }
  return {ok:false,code:'bad_arguments',message:'Use status, install or decline.'};
}

if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  const [command='status',...rest]=process.argv.slice(2);
  let result;
  try{result=run(command);}catch(error){result={ok:false,code:'gamepad_error',message:String(error?.message||error)};}
  console.log(JSON.stringify(result,null,2));
  if(result.message)console.log(result.message);
  process.exitCode=rest.includes('--strict')&&!result.ok?1:0;
}
