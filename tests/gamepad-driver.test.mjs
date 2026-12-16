import {testDirectory} from './paths.mjs';
import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';import path from 'node:path';
import {DRIVER_PIN,compareVersions,probe,decide,verifyInstaller,installDriver,readMarker,writeMarker,recordDeclined,uninstallPlan,describe,sha256File} from '../server/gamepad-driver.mjs';

const P=DRIVER_PIN;
function fakeSys({status=null,platform='win32',arch='x64',sig={status:'Valid',subject:'CN='+P.signer+', O=x'},run=()=>({code:0}),after=null}={}){
  let current=status;const calls=[];
  return {platform,arch,calls,
    driverStatus(){return current;},
    signature(){return sig;},
    runElevated(file,args,timeout){calls.push({file,args,timeout});const r=run(calls.length);if(after!==undefined&&r.code!==1602&&r.code!==1223&&!r.timedOut)current=typeof after==='function'?after(calls.length):after;return r;}
  };
}
const installed=(version=P.driver_version,service='running',extra={})=>({service,version,files_missing:false,reboot_pending:false,...extra});
function dir(name){const d=testDirectory('gamepad-driver',name);fs.rmSync(d,{recursive:true,force:true});fs.mkdirSync(d,{recursive:true});return d;}
// A stand-in installer with the pinned size and hash is impossible to forge,
// so install tests use a pin built from a local stand-in file.
function standIn(d,bytes=Buffer.from('stand-in installer')){const f=path.join(d,'installer.exe');fs.writeFileSync(f,bytes);return {file:f,pin:{...P,size:bytes.length,sha256:sha256File(f)}};}

test('versions compare numerically and unknown shapes are never older',()=>{
  assert.equal(compareVersions('1.21.442','1.21.442'),0);
  assert.equal(compareVersions('1.21.442','1.22.0'),-1);
  assert.equal(compareVersions('1.21.442.0','1.21.442'),0);
  assert.equal(compareVersions('1.9','1.10'),-1);
  assert.equal(compareVersions('2','1.99.99'),1);
  for(const bad of [null,undefined,'','v1.2','1.2-beta','1..2','1.2.3.4.5',' '])assert.equal(compareVersions(bad,'1.0'),null,String(bad));
});

test('the pin matches the reviewed upstream installer',()=>{
  assert.equal(P.version,'1.22.0');assert.equal(P.driver_version,'1.21.442');
  assert.equal(P.size,6278576);assert.match(P.sha256,/^[0-9a-f]{64}$/);
  assert.ok(P.url.startsWith('https://github.com/nefarius/ViGEmBus/releases/download/v1.22.0/'));
  assert.ok(Object.isFrozen(P));
});

test('probe reads the system, not the marker',()=>{
  const cases=[
    [null,'absent'],[{service:null},'absent'],
    [installed(),'current'],[installed(P.driver_version,'stopped'),'stopped'],
    [installed('1.17.333'),'older'],[installed('1.22.1'),'newer'],[installed('9.0'),'newer'],
    [installed('garbled'),'unknown_version'],[installed(null),'unknown_version'],
    [installed(P.driver_version,'disabled'),'disabled'],
    [installed(P.driver_version,'running',{files_missing:true}),'broken'],
  ];
  for(const [status,state] of cases)assert.equal(probe({sys:fakeSys({status})}).state,state,JSON.stringify(status));
  // A marker that claims a version the system does not have is not "ours".
  assert.equal(probe({sys:fakeSys({status:installed('1.17.333')}),marker:{installed_by_us:true,version:P.driver_version}}).ours,false);
  assert.equal(probe({sys:fakeSys({status:installed()}),marker:{installed_by_us:true,version:P.driver_version}}).ours,true);
  assert.equal(probe({sys:fakeSys({status:installed(),platform:'darwin'})}).state,'unsupported');
  assert.equal(probe({sys:fakeSys({status:installed(),arch:'riscv64'})}).reason,'architecture');
  assert.equal(probe({sys:fakeSys({status:{...installed(),reboot_pending:true}})}).reboot_pending,true);
  assert.equal(probe({sys:fakeSys({status:{service:null,reboot_pending:true}})}).reboot_pending,true);
});

test('decisions never downgrade, never replace silently and respect a no',()=>{
  const d=(state,opts={},extra={})=>decide({state,ours:false,...extra},opts);
  assert.deepEqual(d('absent'),{action:'offer_install'});
  assert.equal(d('absent',{marker:{declined_versions:[P.version]}}).reason,'declined');
  assert.equal(d('absent',{marker:{declined_versions:['1.0.0']}}).action,'offer_install','an old no does not cover a new version');
  assert.equal(d('current').action,'none');
  assert.equal(d('newer').reason,'newer_kept');
  assert.equal(d('unknown_version').reason,'unknown_version_kept');
  assert.equal(d('disabled').reason,'disabled_by_user');
  assert.equal(d('stopped').action,'none');
  assert.equal(d('unsupported',{}, {reason:'windows_only'}).action,'none');
  assert.deepEqual(d('older',{}, {ours:true}),{action:'offer_update',foreign:false});
  assert.deepEqual(d('older'),{action:'offer_update',foreign:true});
  assert.deepEqual(d('older',{padInUse:true}),{action:'defer',reason:'pad_in_use'});
  assert.deepEqual(d('broken',{padInUse:true}),{action:'defer',reason:'pad_in_use'});
  assert.equal(d('broken').action,'offer_repair');
  assert.equal(d('older',{marker:{declined_versions:[P.version]}}).reason,'declined');
  assert.equal(d('mystery').reason,'unknown_state');
});

test('people read one plain line per decision',()=>{
  assert.match(describe({},{action:'offer_install'}),/not installed/);
  assert.match(describe({installed_version:'1.17.333'},{action:'offer_update',foreign:true}),/1\.17\.333.*another app/);
  assert.match(describe({},{action:'offer_repair'}),/damaged/);
  assert.match(describe({},{action:'defer'}),/waits/);
  assert.equal(describe({},{action:'none'}),null);
});

test('the installer must match size, hash and signer before it runs',()=>{
  const d=dir('verify');const {file,pin}=standIn(d);
  assert.deepEqual(verifyInstaller(file,{sys:fakeSys(),pin}),{ok:true});
  assert.equal(verifyInstaller(path.join(d,'missing.exe'),{sys:fakeSys(),pin}).code,'installer_missing');
  assert.equal(verifyInstaller(null,{sys:fakeSys(),pin}).code,'installer_missing');
  assert.equal(verifyInstaller(file,{sys:fakeSys(),pin:{...pin,size:pin.size+5}}).code,'installer_truncated');
  assert.equal(verifyInstaller(file,{sys:fakeSys(),pin:{...pin,size:pin.size-1}}).code,'installer_size_mismatch');
  assert.equal(verifyInstaller(file,{sys:fakeSys(),pin:{...pin,sha256:'0'.repeat(64)}}).code,'installer_hash_mismatch');
  assert.equal(verifyInstaller(file,{sys:fakeSys({sig:{status:'NotSigned'}}),pin}).code,'installer_signature_invalid');
  assert.equal(verifyInstaller(file,{sys:fakeSys({sig:{status:'HashMismatch',subject:'CN='+P.signer}}),pin}).code,'installer_signature_invalid');
  assert.equal(verifyInstaller(file,{sys:fakeSys({sig:null}),pin}).code,'installer_signature_invalid');
  assert.equal(verifyInstaller(file,{sys:fakeSys({sig:{status:'Valid',subject:'CN=Someone Else'}}),pin}).code,'installer_signer_mismatch');
  // A tampered byte changes the hash even at the same size.
  const t=Buffer.from(fs.readFileSync(file));t[0]^=1;fs.writeFileSync(file,t);
  assert.equal(verifyInstaller(file,{sys:fakeSys(),pin}).code,'installer_hash_mismatch');
});

test('a rejected installer never runs',()=>{
  const d=dir('never-runs');const {file,pin}=standIn(d);const sys=fakeSys({sig:{status:'NotSigned'}});
  const r=installDriver({file,sys,markerPath:path.join(d,'m.json'),pin});
  assert.equal(r.code,'installer_signature_invalid');assert.equal(sys.calls.length,0);
  assert.equal(fs.existsSync(path.join(d,'m.json')),false);
});

test('a fresh install runs silently elevated, verifies and records that we installed it',()=>{
  const d=dir('fresh');const {file,pin}=standIn(d);const m=path.join(d,'m.json');
  const sys=fakeSys({status:null,after:installed()});
  const r=installDriver({file,sys,markerPath:m,pin,timeoutMs:1234});
  assert.equal(r.ok,true);assert.equal(r.state,'current');assert.equal(r.reboot_required,false);
  assert.deepEqual(sys.calls[0].args,['/exenoui','/exenoupdates','/qn','/norestart']);assert.equal(sys.calls[0].timeout,1234);
  const marker=readMarker(m);assert.equal(marker.installed_by_us,true);assert.equal(marker.version,P.driver_version);
  assert.equal(fs.existsSync(m+'.lock'),false,'lock released');
});

test('updating someone else\'s driver does not claim it as ours',()=>{
  const d=dir('foreign');const {file,pin}=standIn(d);const m=path.join(d,'m.json');
  const r=installDriver({file,sys:fakeSys({status:installed('1.17.333'),after:installed()}),markerPath:m,pin});
  assert.equal(r.ok,true);assert.equal(readMarker(m).installed_by_us,false);
});

test('our own earlier install stays ours across an update',()=>{
  const d=dir('ours-update');const {file,pin}=standIn(d);const m=path.join(d,'m.json');
  writeMarker(m,{installed_by_us:true,version:'1.17.333'});
  installDriver({file,sys:fakeSys({status:installed('1.17.333'),after:installed()}),markerPath:m,pin});
  assert.equal(readMarker(m).installed_by_us,true);
});

test('a declined UAC prompt is a clean no, not a failure that blocks anything',()=>{
  for(const code of [1223,1602]){
    const d=dir('cancel-'+code);const {file,pin}=standIn(d);const m=path.join(d,'m.json');
    const r=installDriver({file,sys:fakeSys({status:null,run:()=>({code}),after:installed()}),markerPath:m,pin});
    assert.equal(r.code,'install_cancelled');assert.equal(r.installed,false);assert.equal(fs.existsSync(m),false);
  }
});

test('reboot-required exits count as installed once the system shows the driver',()=>{
  for(const code of [3010,1641]){
    const d=dir('reboot-'+code);const {file,pin}=standIn(d);
    const r=installDriver({file,sys:fakeSys({status:null,run:()=>({code}),after:installed(P.driver_version,'stopped')}),markerPath:path.join(d,'m.json'),pin});
    assert.equal(r.ok,true);assert.equal(r.reboot_required,true);
  }
});

test('failures, hangs and unverified results are reported, never claimed as installed',()=>{
  const d=dir('fail');const {file,pin}=standIn(d);const m=path.join(d,'m.json');
  let r=installDriver({file,sys:fakeSys({status:null,run:()=>({code:1603}),after:null}),markerPath:m,pin});
  assert.equal(r.code,'install_failed');assert.equal(r.exit_code,1603);
  r=installDriver({file,sys:fakeSys({status:null,run:()=>({code:null,timedOut:true})}),markerPath:m,pin});
  assert.equal(r.code,'install_timeout');
  r=installDriver({file,sys:fakeSys({status:null,run:()=>({code:0}),after:null}),markerPath:m,pin});
  assert.equal(r.code,'install_unverified');
  r=installDriver({file,sys:fakeSys({status:installed('1.17.333'),run:()=>({code:0}),after:installed('1.17.333')}),markerPath:m,pin});
  assert.equal(r.code,'install_unverified','exit 0 but the old driver is still there');
  assert.equal(fs.existsSync(m),false,'no marker after any failure');
  // A failed update leaves the old driver as it was: the system is re-read, not assumed.
  assert.equal(r.after.state,'older');
});

test('two installs never run at once, and a crash leaves a lock that blocks only until removed',()=>{
  const d=dir('race');const {file,pin}=standIn(d);const m=path.join(d,'m.json');
  fs.writeFileSync(m+'.lock','999');
  const sys=fakeSys({status:null,after:installed()});
  assert.equal(installDriver({file,sys,markerPath:m,pin}).code,'install_in_progress');assert.equal(sys.calls.length,0);
  fs.unlinkSync(m+'.lock');
  assert.equal(installDriver({file,sys,markerPath:m,pin}).ok,true);
});

test('the lock is released even when the installer throws',()=>{
  const d=dir('throws');const {file,pin}=standIn(d);const m=path.join(d,'m.json');
  const sys=fakeSys({status:null,run:()=>{throw new Error('boom');}});
  assert.throws(()=>installDriver({file,sys,markerPath:m,pin}),/boom/);
  assert.equal(fs.existsSync(m+'.lock'),false);
});

test('a no is remembered per version and cleared by a later install',()=>{
  const d=dir('declined');const m=path.join(d,'m.json');
  recordDeclined(m);recordDeclined(m);
  assert.deepEqual(readMarker(m).declined_versions,[P.version]);
  assert.equal(decide({state:'absent'},{marker:readMarker(m)}).reason,'declined');
  const {file,pin}=standIn(d);
  installDriver({file,sys:fakeSys({status:null,after:installed()}),markerPath:m,pin});
  assert.deepEqual(readMarker(m).declined_versions,[]);
});

test('a damaged marker reads as no marker',()=>{
  const d=dir('marker');const m=path.join(d,'m.json');
  for(const body of ['','{','null','42','"x"']){fs.writeFileSync(m,body);const v=readMarker(m);assert.ok(v===null||typeof v==='object');}
  fs.writeFileSync(m,'{');assert.equal(readMarker(m),null);
  assert.equal(readMarker(path.join(d,'none.json')),null);
});

test('only a driver we installed is offered for removal',()=>{
  assert.equal(uninstallPlan({state:'current'},{installed_by_us:true}).action,'offer_uninstall');
  assert.equal(uninstallPlan({state:'current'},{installed_by_us:false}).reason,'not_ours');
  assert.equal(uninstallPlan({state:'current'},null).reason,'not_ours');
  assert.equal(uninstallPlan({state:'absent'},{installed_by_us:true}).reason,'not_installed');
});

test('the real driver state on this PC is readable',{skip:process.platform!=='win32'||!process.env.AGCU_GAMEPAD_LIVE},async()=>{
  const {windowsSystem}=await import('../server/gamepad-driver.mjs');
  const found=probe({sys:windowsSystem()});
  assert.ok(['current','absent','older','newer','stopped','disabled','broken','unknown_version'].includes(found.state),found.state);
});

test('a pin moved past our driver is announced once; foreign or declined drivers are not nagged',async()=>{
  const {gamepadNotice}=await import('../server/gamepad-driver.mjs');
  const d=dir('notice');const m=path.join(d,'m.json');
  assert.equal(gamepadNotice(m),undefined,'no marker');
  writeMarker(m,{installed_by_us:true,version:P.driver_version});assert.equal(gamepadNotice(m),undefined,'current');
  writeMarker(m,{installed_by_us:true,version:'1.99.0'});assert.equal(gamepadNotice(m),undefined,'newer than the pin');
  writeMarker(m,{installed_by_us:false,version:'1.17.333'});assert.equal(gamepadNotice(m),undefined,'not ours');
  writeMarker(m,{installed_by_us:true,version:'1.17.333',declined_versions:[P.version]});assert.equal(gamepadNotice(m),undefined,'declined');
  writeMarker(m,{installed_by_us:true,version:'1.17.333'});
  const n=gamepadNotice(m);assert.equal(n.kind,'gamepad_driver_update');assert.equal(n.from,'1.17.333');assert.equal(n.to,P.driver_version);assert.match(n.command,/gamepad\.mjs install/);
  assert.equal(gamepadNotice(m),undefined,'only once per pinned version');
  writeMarker(m,{installed_by_us:true,version:'garbled'});assert.equal(gamepadNotice(m),undefined,'unknown version');
  fs.writeFileSync(m,'{');assert.equal(gamepadNotice(m),undefined,'damaged marker');
});

test('the gamepad command never fails the install and honours an explicit install after a no',async()=>{
  const {run}=await import('../scripts/gamepad.mjs');
  const d=dir('command');const m=path.join(d,'m.json');const {file,pin}=standIn(d);
  assert.equal(run('decline',{sys:fakeSys(),marker:m}).ok,true);
  assert.deepEqual(readMarker(m).declined_versions,[P.version]);
  let r=run('status',{sys:fakeSys({status:null}),marker:m});assert.equal(r.next.reason,'declined');
  // The bundled installer is the real pinned file; a stand-in fails verification
  // and is reported without throwing.
  r=run('install',{sys:fakeSys({status:null,after:installed()}),marker:m,installer:file});
  assert.equal(r.ok,false);assert.equal(r.code,'installer_truncated','the stand-in is smaller than the pinned installer');assert.match(r.message,/works without it/);
  r=run('install',{sys:fakeSys({status:installed()}),marker:m,installer:file});assert.equal(r.reason,'current');
  r=run('install',{sys:fakeSys({status:installed('1.99.0')}),marker:m,installer:file});assert.equal(r.reason,'newer_kept');
  r=run('install',{sys:fakeSys({status:installed('1.17.333')}),marker:m,installer:file,padInUse:true});assert.equal(r.code,'gamepad_in_use');
  r=run('install',{sys:fakeSys({status:installed(),platform:'darwin'}),marker:m});assert.equal(r.code,'gamepad_unsupported');
  assert.equal(run('bogus',{sys:fakeSys(),marker:m}).code,'bad_arguments');
  void pin;
});

test('the real bundled installer verifies against the pin',{skip:process.platform!=='win32'||!fs.existsSync(path.resolve('.localdata/cache',P.file))},async()=>{
  const {windowsSystem}=await import('../server/gamepad-driver.mjs');
  assert.deepEqual(verifyInstaller(path.resolve('.localdata/cache',P.file),{sys:windowsSystem()}),{ok:true});
});
