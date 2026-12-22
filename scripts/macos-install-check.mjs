// Exercise the actual shared installer in a fake project-local home. No real
// Antigravity settings, desktop input, TCC prompts or live installation changes.
import fs from 'node:fs';import path from 'node:path';import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';import {fileURLToPath} from 'node:url';
import {install} from './install.mjs';
import {qualifySignedUpdate} from './qualify-signed-update.mjs';
if(process.platform!=='darwin')throw Error('Run this qualification on macOS.');
const root=fileURLToPath(new URL('../',import.meta.url));
const base=path.join(root,'.localdata/tests/mac-install');fs.mkdirSync(base,{recursive:true,mode:0o700});
const directory=fs.mkdtempSync(path.join(base,'run-'));
const home=path.join(directory,'home');fs.mkdirSync(home,{recursive:true,mode:0o700});
const target=path.join(directory,'installed');const bundle=process.argv[2]?path.resolve(process.argv[2]):path.join(root,'.localdata/macos-bundle');
const config=path.join(home,'.gemini/config/config.json');fs.mkdirSync(path.dirname(config),{recursive:true});
fs.writeFileSync(config,JSON.stringify({permissions:{preset:'preserve'},sidecars:{unrelated:{enabled:true}}}));
// Explicit update calls below own qualification; prevent scheduled production
// network checks from racing the isolated signing fixture.
const customRoot=path.join(home,'Other Agent','skills');
const setup=spawnSync(path.join(bundle,'install.command'),['--target',target,'--also-claude-code','--also-codex','--skill-root',customRoot,'--skill-root',path.join(home,'.agents','skills'),'--updates','manual'],{env:{...process.env,HOME:home},encoding:'utf8',timeout:60000});
assert.equal(setup.status,0,setup.stderr||setup.stdout);
const first=JSON.parse(setup.stdout);
function checkAdditionalSkills(deployment){
 for(const skill of ['.claude/skills/computer-use','.agents/skills/antigravity-computer-use','Other Agent/skills/antigravity-computer-use']){
  const directory=path.join(home,skill);
  assert(deployment.skills.includes(directory));
  const text=fs.readFileSync(path.join(directory,'SKILL.md'),'utf8');
  assert(text.includes('```sh\n')&&text.includes(deployment.launcher));
  assert(text.split('\n').includes('name: '+path.basename(directory)));
  assert.equal(JSON.parse(fs.readFileSync(path.join(directory,'deployment.json'))).release,deployment.release);
 }
}
checkAdditionalSkills(first);
const node=first.launcher_node;
function command(args){const p=spawnSync(node,args,{encoding:'utf8',timeout:20000});assert.equal(p.status,0,p.stderr||p.stdout);return p.stdout;}
function desktop(name){return JSON.parse(command([first.launcher,name]));}
try {
 command([path.join(first.release,'scripts/verify-install.mjs'),target]);
 const started=desktop('start');assert.equal(started.state,'idle');assert.equal(started.runtime,'native-macos');
 assert.deepEqual(started.approved_apps,[]);assert.equal(started.custom_cursor,null);
 const reinstall=spawnSync(node,[path.join(first.release,'scripts/install.mjs'),'--bundle',bundle,'--target',target],{env:{...process.env,HOME:home},encoding:'utf8',timeout:20000});
 // The App sidecar now restarts the controller after every exit, so the
 // installer closes an idle controller with no task itself and holds it off
 // while installing, instead of refusing until a person runs shutdown.
 assert.equal(reinstall.status,0,reinstall.stderr||reinstall.stdout);
 const reinstalled=JSON.parse(reinstall.stdout);assert.notEqual(reinstalled.release,first.release);
 const after=spawnSync(node,[first.launcher,'status'],{encoding:'utf8',timeout:20000});const afterReply=JSON.parse(String(after.stdout).trim().split('\n').pop());
 assert.ok(afterReply.ok===false||afterReply.state!=='idle','the idle controller was closed for the install: '+after.stdout);
 command([path.join(reinstalled.release,'scripts/rollback.mjs'),path.join(reinstalled.backup,'rollback.json')]);
 assert.equal(JSON.parse(fs.readFileSync(path.join(target,'installation.json'))).release,first.release);
 assert.equal(desktop('start').state,'idle');
 assert.equal(desktop('end').state,'idle');assert.equal(desktop('stop').task_ended,true);
 desktop('shutdown');
 const stopped=desktop('start');assert.equal(stopped.state,'stopped');assert.equal(stopped.custom_cursor,null);
 assert.equal(desktop('end').state,'stopped');desktop('shutdown');
 const next=install({bundle,target,home,sidecar:true});assert.notEqual(next.release,first.release);checkAdditionalSkills(next);
 assert(fs.existsSync(path.join(target,'data/emergency.stop')));
 const changed=JSON.parse(fs.readFileSync(config));changed.sidecars.later={enabled:true};changed.unrelated_after=true;fs.writeFileSync(config,JSON.stringify(changed));
 command([path.join(next.release,'scripts/rollback.mjs'),path.join(next.backup,'rollback.json')]);
 assert.equal(JSON.parse(fs.readFileSync(path.join(target,'installation.json'))).release,first.release);
 checkAdditionalSkills(first);
 const preserved=JSON.parse(fs.readFileSync(config));assert(preserved.sidecars.later.enabled);assert(preserved.sidecars.unrelated.enabled);assert(preserved.unrelated_after);assert.equal(preserved.permissions.preset,'preserve');
 command([path.join(first.release,'scripts/verify-install.mjs'),target]);
 const signedUpdate=await qualifySignedUpdate({target,bundle,directory});
 command([path.join(first.release,'scripts/verify-install.mjs'),target]);
 // Every install above kept its release. The production installer now removes
 // the unused ones and keeps what the two newest backups need.
 const releases=()=>fs.readdirSync(path.join(target,'releases')).sort(),before=releases().length;
 const clean=()=>{const p=spawnSync(node,[path.join(first.release,'scripts/install.mjs'),'--bundle',bundle,'--target',target],{env:{...process.env,HOME:home},encoding:'utf8',timeout:60000});assert.equal(p.status,0,p.stderr||p.stdout);return JSON.parse(p.stdout);};
 const older=clean(),newest=clean();
 for(const result of [older,newest])assert.equal(result.cleanup?.skipped_reason,undefined,JSON.stringify(result.cleanup));
 assert(older.cleanup.removed_releases+newest.cleanup.removed_releases>0,'unused releases were removed: '+JSON.stringify([before,older.cleanup,newest.cleanup]));
 assert(releases().length<before+2);
 for(const kept of [first,older,newest])assert(releases().includes(path.basename(kept.release)),'a needed release was removed: '+kept.release);
 command([path.join(newest.release,'scripts/verify-install.mjs'),target]);
 // Both kept backups must still restore a working installation.
 command([path.join(newest.release,'scripts/rollback.mjs'),path.join(newest.backup,'rollback.json')]);
 assert.equal(JSON.parse(fs.readFileSync(path.join(target,'installation.json'))).release,older.release);
 command([path.join(older.release,'scripts/verify-install.mjs'),target]);
 command([path.join(older.release,'scripts/rollback.mjs'),path.join(older.backup,'rollback.json')]);
 assert.equal(JSON.parse(fs.readFileSync(path.join(target,'installation.json'))).release,first.release);
 command([path.join(first.release,'scripts/verify-install.mjs'),target]);
 console.log(JSON.stringify(signedUpdate));
 console.log(JSON.stringify({ok:true,checks:['sealed prebuilt installation','Codex, Claude Code and custom skill install, update and rollback','passive native-macos listener','End cleanup','Stop persisted across restart','no guardian during passive Stop','update','rollback','unused releases removed, both kept backups restore','unrelated host settings preserved'],interactive_desktop_qualified:false}));
} finally {try{desktop('shutdown');}catch{} }
