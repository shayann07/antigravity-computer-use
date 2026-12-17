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
 assert.match(body,/how="does not answer"; why="[^"]+"\n\s*next="Restart the Mac, open Antigravity \(its App sidecar starts the service\) or run \$run ready, then run \$run end, then this installer again\."/);
 // The App sidecar starts the service after a restart; the old text said nothing did.
 assert.doesNotMatch(sh,/Nothing starts the service after a restart/);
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
 const hung=new RegExp(sh.match(/no_answer\(\) \{ \[ -z "\$1" \] \|\| printf '%s' "\$1" \| grep -Eq '([^']+)'; \}/)[1]);
 assert.match(sh,/elif no_answer "\$status"; then/);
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

// The App sidecar restarts the controller after every exit (restart_policy
// "always"), and a newer installer closes an idle controller itself. These
// run the real rescue loop with the controller calls stubbed and real
// processes standing in for the controller and a standby sidecar `serve`.
const rescueHarness=({holdsIdle,statuses,task=null,named=true,scoped=false})=>{
 const sh=read('install.sh');
 const fns=sh.slice(sh.indexOf('controller_pid() {'),sh.indexOf('clear_halted_controller\n'));
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'agcu-rescue-'));
 const target=path.join(root,'install dir'),stage=path.join(root,'stage'),home=path.join(root,'home');
 fs.mkdirSync(path.join(target,'data'),{recursive:true});fs.mkdirSync(path.join(stage,'macos-bundle','scripts'),{recursive:true});fs.mkdirSync(home);
 fs.writeFileSync(path.join(stage,'macos-bundle','scripts','install.mjs'),holdsIdle?'export async function installHoldingController(){}\n':'export function install(){}\n');
 const launcher=scoped?'cu-abc':'cu';
 fs.writeFileSync(path.join(target,launcher+'.mjs'),'');
 fs.writeFileSync(path.join(target,launcher+'-node'),`#!/bin/sh\nexec "${process.execPath}" "$@"\n`,{mode:0o755});
 if(task)fs.writeFileSync(path.join(target,'data','task-state.json'),JSON.stringify(task));
 // statuses: one entry per controller generation; each is a list of replies
 // (the last repeats). Generation n is the n-th sleep process started.
 const script=`set -eu
fail() { echo "FAIL: $1"; exit 1; }
TARGET="$1"; HOME="$2"; LOG="$3"; cd "$4"; NAMED=${named?1:"''"}
${fns}
sleep 300 >/dev/null 2>&1 & P1=$!; sleep 300 >/dev/null 2>&1 & S1=$!; sleep 300 >/dev/null 2>&1 & P2=$!
trap 'kill "$P1" "$S1" "$P2" 2>/dev/null || true' EXIT
echo "$P1 $S1 $P2" > "$LOG.pids"
controller_pid() { if kill -0 "$P1" 2>/dev/null; then echo "$P1"; elif kill -0 "$P2" 2>/dev/null; then echo "$P2"; else return 1; fi; }
install_pids() { kill -0 "$P1" 2>/dev/null && echo "$P1"; echo "$S1"; }
install_pids_matching() { :; }
# Calls run in $(...) subshells, so each generation's reply count is a file.
bounded() {
  shift; cmd=$3; p=$(controller_pid || echo none)
  echo "$cmd $p" >> "$LOG"
  [ "$cmd" = status ] || return 0
  if [ "$p" = "$P1" ]; then g=1; replies=$G1; else g=2; replies=$G2; fi
  echo x >> "$LOG.n$g"; reply "$replies" "$(($(wc -l < "$LOG.n$g")))"
}
reply() { printf '%s\\n' "$1" | awk -v n="$2" '{a[NR]=$0} END{n+=0; print (n>NR?a[NR]:a[n])}'; }
G1=$(cat "$LOG.g1"); G2=$(cat "$LOG.g2")
clear_halted_controller
echo DONE
`;
 const log=path.join(root,'log');
 fs.writeFileSync(log+'.g1',statuses[0].join('\n'));fs.writeFileSync(log+'.g2',(statuses[1]||['']).join('\n'));fs.writeFileSync(log,'');
 const run=spawnSync('/bin/sh',['-c',script,'sh',target,home,log,stage],{encoding:'utf8',timeout:90000});
 const calls=fs.readFileSync(log,'utf8').trim().split('\n').filter(Boolean);
 const [p1,s1,p2]=fs.readFileSync(log+'.pids','utf8').trim().split(' ');
 for(const pid of [p1,s1,p2])try{process.kill(Number(pid),'SIGKILL');}catch{}
 return {run,calls,p1,p2,target,cleanup:()=>fs.rmSync(root,{recursive:true,force:true})};
};
const idle=JSON.stringify({ok:true,state:'idle',task_open:false,approved_apps:[]});

test('install.sh leaves an idle controller to an installer that holds it, without shutting it down',{skip:process.platform!=='darwin'},()=>{
 const h=rescueHarness({holdsIdle:true,statuses:[[idle]]});
 try{
  assert.match(h.run.stdout,/DONE/,h.run.stdout+h.run.stderr);
  assert.deepEqual(h.calls,[`status ${h.p1}`],'one status, no shutdown');
 }finally{h.cleanup();}
});

test('install.sh shuts an idle controller down once when the installer cannot hold it: scoped launchers only, or a folder it is not told',{skip:process.platform!=='darwin'},()=>{
 for(const options of [{scoped:true},{named:false}]){
  const h=rescueHarness({holdsIdle:true,statuses:[[idle]],...options});
  try{assert.ok(h.calls.includes(`shutdown ${h.p1}`),JSON.stringify(options)+'\n'+h.calls.join('\n'));}finally{h.cleanup();}
 }
});

test('install.sh still shuts an idle controller down once for an installer that would refuse it',{skip:process.platform!=='darwin'},()=>{
 const h=rescueHarness({holdsIdle:false,statuses:[[idle]]});
 try{
  // The stub does not end the process, so the shutdown is followed by the
  // normal checks; a refusal with a running task is the old behaviour.
  assert.ok(h.calls.includes(`shutdown ${h.p1}`),h.calls.join('\n'));
 }finally{h.cleanup();}
});

test('install.sh: the App restarting its sidecar after a halted controller is closed does not count as "keeps restarting"',{skip:process.platform!=='darwin'},()=>{
 const stopped=JSON.stringify({ok:true,state:'stopped',task_open:true,approved_apps:[],control_reason:'guardian_stop_unconfirmed'});
 // The fresh controller does not answer for its first two checks (starting).
 const h=rescueHarness({holdsIdle:true,task:{open:true,dispatched:false},statuses:[[stopped],['',JSON.stringify({ok:false,error:{code:'session_unavailable'}}),idle]]});
 try{
  assert.match(h.run.stdout,/closing it/,h.run.stdout+h.run.stderr);
  assert.match(h.run.stdout,/DONE/,h.run.stdout+h.run.stderr);
  assert.doesNotMatch(h.run.stdout,/keeps restarting|FAIL/);
  // The new controller was waited for, not killed or shut down.
  assert.ok(!h.calls.includes(`shutdown ${h.p2}`),h.calls.join('\n'));
  assert.equal(h.calls.filter(c=>c===`status ${h.p2}`).length,3,h.calls.join("\n")+" p1="+h.p1+" p2="+h.p2);
  assert.ok(fs.readdirSync(path.join(h.target,'data')).some(n=>n.startsWith('task-state.json.halted-')),'the task record was moved aside');
 }finally{h.cleanup();}
});

test('install.sh tells an idle, closable controller from a halted or busy one as install.command does',{skip:process.platform!=='darwin'},()=>{
 const sh=read('install.sh');
 const fn=sh.slice(sh.indexOf('idle_closable() {'),sh.indexOf('clear_halted_controller() {'));
 const closable=value=>spawnSync('/bin/sh',['-c',`lnode="$1"\n${fn}idle_closable "$2"`,'sh',process.execPath,typeof value==='string'?value:JSON.stringify(value)],{encoding:'utf8'}).status===0;
 assert.equal(closable({ok:true,state:'idle',task_open:false,approved_apps:[]}),true);
 assert.equal(closable('{"ok": true, "state": "stopped", "task_open": false}'),true,'a reply with spaces');
 assert.equal(closable({ok:true,state:'idle',task_open:true}),false,'a task is open');
 assert.equal(closable({ok:true,state:'active',task_open:false}),false);
 assert.equal(closable({ok:true,state:'idle',task_open:false,approved_apps:[{pid:1}]}),false);
 assert.equal(closable({ok:true,state:'stopped',task_open:false,control_reason:'guardian_stop_unconfirmed'}),false,'a halted Stop is the rescue\'s');
 assert.equal(closable({ok:false,error:{code:'session_unavailable'}}),false);
 assert.equal(closable(''),false);
 // The installer's own test, for comparison.
 assert.match(read('scripts/controller-hold.mjs'),/status\.task_open!==false\|\|status\.approved_apps\?\.length\|\|!\['idle','stopped'\]\.includes\(status\.state\)/);
});
