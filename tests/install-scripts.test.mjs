import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';import path from 'node:path';import {spawnSync,execFileSync} from 'node:child_process';import os from 'node:os';import {testDirectory} from './paths.mjs';
const read=name=>fs.readFileSync(new URL('../'+name,import.meta.url),'utf8');

test('install.sh and install.ps1 pin the same release',()=>{
 const sh=read('install.sh'),ps=read('install.ps1');
 const shVersion=/^VERSION=(\d+\.\d+\.\d+)$/m.exec(sh)?.[1];
 const psVersions=[...ps.matchAll(/releases\/download\/v(\d+\.\d+\.\d+)\//g)].map(m=>m[1]);
 assert.ok(shVersion,'install.sh sets VERSION');assert.ok(psVersions.length,'install.ps1 has release URLs');
 for(const v of psVersions)assert.equal(v,shVersion);
});

test('install.sh verifies the archive before it extracts or runs anything',()=>{
 const sh=read('install.sh');
 assert.match(sh,/^set -eu$/m);
 const verify=sh.indexOf('SHA-256 check failed'),extract=sh.indexOf('tar -xzf'),run=sh.indexOf('./macos-bundle/install.command');
 assert.ok(verify>0&&verify<extract&&extract<run,'checksum, then extract, then install');
 assert.match(sh,/--proto '=https'/);
});
// Use Git's native Windows shell for this Windows-filesystem fixture. WSL
// can leave its private mode-0700 staging folders inaccessible to Node.
const gitExec=process.platform==='win32'?spawnSync('git',['--exec-path'],{encoding:'utf8'}).stdout?.trim():null;
const bash=gitExec?path.resolve(gitExec,'../../../bin/bash.exe'):'bash';
test('each install.sh run stages in its own private folder (#140)',{skip:spawnSync(bash,['-c','command -v mktemp'],{encoding:'utf8'}).status!==0},()=>{
 const sh=read('install.sh');
 assert.doesNotMatch(sh,/rm -rf "\$STAGE"/,'a run never deletes a shared stage');
 const start=sh.indexOf('CACHE='),end=sh.indexOf('cd "$STAGE"');assert.ok(start>0&&end>start);
 const home=fs.mkdtempSync(path.join(testDirectory('tmp'),'install-sh-'));
 try{
  // Pass shell source on stdin, preserving its own quoting on both platforms.
  const snippet='set -eu\nexport HOME="$PWD"\nfail(){ echo "$1" >&2; exit 1; }\nVERSION=9.9.9\nARCH=macos-arm64\n'+sh.slice(start,end)+'basename "$STAGE"\n';
  const run=()=>{
   const r=spawnSync(bash,['-s'],{input:snippet,encoding:'utf8',cwd:home});
   assert.equal(r.status,0,r.stderr);
   const name=r.stdout.trim();assert.match(name,/^install-9\.9\.9-macos-arm64\.[a-zA-Z0-9]+$/);
   return path.join(home,'Library/Caches/AntigravityComputerUse',name);
  };
  const first=run(),second=run();
  assert.notEqual(first,second);assert.ok(fs.existsSync(first)&&fs.existsSync(second),'the first stage survives a second run');
 }finally{fs.rmSync(home,{recursive:true,force:true});}
});

test('install.sh closes only a stopped controller of its own install before installing',()=>{
 const sh=read('install.sh');
 const rescue=sh.indexOf('clear_halted_controller\n'),run=sh.indexOf('./macos-bundle/install.command');
 assert.ok(sh.indexOf('SHA-256 check failed')<rescue&&rescue>0&&rescue<run,'verify, then clear a halted controller, then install');
 const body=sh.slice(sh.indexOf('clear_halted_controller() {'),rescue);
 // Only a controller that already stopped is closed; a running task is refused.
 assert.ok(body.indexOf('"state": *"stopped"')>0&&body.indexOf('"state": *"stopped"')<body.indexOf('kill -TERM'));
 assert.match(body,/A task is still running/);
 // Records are moved aside, never deleted, and only this install's processes are matched.
 assert.doesNotMatch(body,/\brm\b/);assert.match(body,/mv -f "\$TARGET\/data\/\$name"/);
 assert.match(sh,/ENVIRON\["MATCH"\]/);assert.match(sh,/MATCH="\$TARGET\/releases\/"/);
 assert.doesNotMatch(sh,/pkill|killall/);
 // Each refusal names a step a person can take without the old task's token.
 assert.match(body,/next="Run \$run end\. If it answers task_owned \(even though it says to wait for the owner\), run \$run ready, then \$run end --task/);
 assert.match(body,/\$how and its native controls are still running\. \$next/);
 assert.match(body,/its task had sent input, so this installer leaves it to the controller\. \$next/);
 // A hung controller cannot run end: the step is a restart, then end.
 assert.match(body,/how="does not answer"; why="[^"]+"\n\s*next="Restart the Mac, then run \$run ready, then \$run end, then this installer again\."/);
 // An applying update is never closed midway.
 // Idle native controls do not block closing a controller with no task open.
 assert.match(body,/if \[ "\$open" != false \] && install_pids_matching 'AxonHost --guardian'/);
 assert.ok(body.indexOf("scripts/update.mjs")>0&&body.indexOf("scripts/update.mjs")<body.indexOf('kill -TERM'));
 assert.doesNotMatch(body,/with the task's token/);
 assert.doesNotMatch(body,/had sent input[^"]*diagnostics/,'a refusal after input names steps, not only diagnostics');
});
test('install.sh picks the install folder as install.mjs does: --target, then the skill pointer, then the default',()=>{
 const sh=read('install.sh'),mjs=read('scripts/install.mjs');
 assert.match(mjs,/\.gemini\/config\/skills\/computer-use\/deployment\.json'\);\s*if\(fs\.existsSync\(pointer\)\)target=/,'install.mjs reads the pointer when no --target is given');
 const pointer=sh.indexOf('POINTER="$HOME/.gemini/config/skills/computer-use/deployment.json"'),option=sh.indexOf('[ "$previous" = --target ] && [ -z "$chosen" ] && TARGET=$option'),rescue=sh.indexOf('clear_halted_controller\n');
 assert.ok(pointer>0&&pointer<option&&option<rescue,'pointer first, --target overrides it, both before the rescue');
 assert.match(sh,/plutil -extract target raw -o - "\$POINTER"/);
});
test('install.sh tells a stopped, a hung and a working controller apart from what status prints',()=>{
 const sh=read('install.sh');
 const stopped=new RegExp(sh.match(/printf '%s' "\$status" \| grep -Eq '([^']+)'; then/)[1]);
 const hung=new RegExp(sh.match(/elif \[ -z "\$status" \] \|\| printf '%s' "\$status" \| grep -Eq '([^']+)'; then/)[1]);
 const answered=new RegExp(sh.match(/elif ! printf '%s' "\$status" \| grep -Eq '([^']+)'; then/)[1]);
 // cu.mjs prints JSON.stringify(value) without spaces in 2.0.0 through 2.0.3.
 const kind=out=>stopped.test(out)?'stopped':(out===''||hung.test(out))?'hung':!answered.test(out)?'unchecked':'running';
 assert.equal(kind(JSON.stringify({ok:true,state:'stopped',task_open:true})),'stopped');
 assert.equal(kind(''),'hung','no answer within the limit');
 assert.equal(kind(JSON.stringify({ok:false,error:{code:'request_timeout'}})),'hung');
 assert.equal(kind(JSON.stringify({ok:true,state:'idle',task_open:true})),'running');
 // Other failures (a broken client, a bad deployment) are not taken for a hang.
 assert.equal(kind(JSON.stringify({ok:false,error:{code:'invalid_deployment_policy'}})),'unchecked');
 assert.match(sh,/could not be checked\. Run \$run status and \$run diagnostics/);
 // The update check runs before shutdown is sent.
 assert.ok(sh.indexOf("install_pids_matching 'scripts/update.mjs'")<sh.indexOf('bounded 15 "$lnode" "$launcher" shutdown'));
 // The task state is read again right before anything is closed.
 assert.ok(sh.indexOf('A task started in')<sh.indexOf('pids=$(install_pids)'));
 // --target is absolute and has no trailing slash, so the process match works.
 assert.match(sh,/Give --target as an absolute path/);assert.match(sh,/TARGET=\$\{TARGET%\/\}/);
});
test('install.sh bounds each controller call, so a hung controller cannot hold it for minutes',{skip:process.platform==='win32'},()=>{
 const sh=read('install.sh');
 const fn=sh.slice(sh.indexOf('bounded() {'),sh.indexOf('clear_halted_controller() {'));
 assert.match(sh,/bounded 15 "\$lnode" "\$launcher" shutdown/);
 assert.match(sh,/status=\$\(bounded 15 "\$lnode" "\$launcher" status/);
 const started=Date.now();
 const slow=spawnSync('/bin/sh',['-c','set -eu\n'+fn+'out=$(bounded 1 sleep 30 || echo stopped); echo "$out"'],{encoding:'utf8',timeout:20000});
 assert.equal(slow.stdout.trim(),'stopped');assert.ok(Date.now()-started<10000,'the limit ended the call');
 const fast=spawnSync('/bin/sh',['-c','set -eu\n'+fn+'bounded 5 echo answered'],{encoding:'utf8',timeout:20000});
 assert.equal(fast.stdout.trim(),'answered');assert.equal(fast.status,0);
});
test('install.sh skips the Mac permission setup only when the helper signing requirement is unchanged',()=>{
 const sh=read('install.sh');
 const setup=sh.indexOf('./macos-bundle/Setup.Mac.Permissions.command'),branch=sh.lastIndexOf('if [ -n "$SAME_SIGNER" ]',setup);
 assert.ok(branch>0&&sh.indexOf('else',branch)<setup,'the setup runs unless the signer matched');
 assert.match(sh,/codesign -d -r-/);assert.match(sh,/"\$previous_requirement" = "\$\(designated \.\/macos-bundle\/bin\/AxonHost\.app\)"/);
 assert.doesNotMatch(sh,/UPGRADE/);
 // The staging folder is removed after a day; name the installed setup.
 assert.doesNotMatch(sh,/run \$STAGE\/macos-bundle\/Setup/);
 assert.match(sh,/\$installed\/Setup\.Mac\.Permissions\.command/);
});

test('install.sh rescues an install that has only workspace-scoped launchers',{skip:process.platform==='win32'},()=>{
 const sh=fs.readFileSync(new URL('../install.sh',import.meta.url),'utf8');
 const block=sh.match(/  lnode=""; launcher=""\n[\s\S]*?\n  fi\n/)[0];
 const pick=files=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'agcu-launch-'));
  for(const [name,exec] of files){fs.writeFileSync(path.join(dir,name),'');if(exec)fs.chmodSync(path.join(dir,name),0o755);}
  const out=execFileSync('/bin/sh',['-c',`set -eu\nTARGET="$1"\n${block}echo "$launcher"`,'sh',dir],{encoding:'utf8'}).trim();
  return out?path.basename(out):'';
 };
 assert.equal(pick([['cu.mjs'],['cu-node',1],['cu-abc.mjs'],['cu-abc-node',1]]),'cu.mjs');
 assert.equal(pick([['cu-abc.mjs'],['cu-abc-node',1]]),'cu-abc.mjs','a scoped launcher is used when there is no global one');
 assert.equal(pick([['cu-abc.mjs']]),'','a launcher without its node is not used');
 assert.equal(pick([]),'');
});
