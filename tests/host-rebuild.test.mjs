import {testDirectory} from './paths.mjs';
import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';import path from 'node:path';
import {createHash} from 'node:crypto';import {pathToFileURL} from 'node:url';
import {install as productionInstall} from '../scripts/install.mjs';
import {nativePlatform} from '../server/platform.mjs';
import {compileWindowsHost,hostReadable,HOST_SOURCE_FOLDER,WINDOWS_HOST_SOURCE_NAMES,SOURCES} from '../server/build.mjs';

// Antivirus can remove the prebuilt Windows host from a download. The bundle
// seals the host's C# source, and the installer rebuilds the host from it.
const windowsOnly={skip:process.platform!=='win32'&&'the host rebuild applies to the Windows bundle only'};
const platform=nativePlatform();
const root=testDirectory('test-host-rebuild');fs.mkdirSync(root,{recursive:true});
const sha=file=>createHash('sha256').update(fs.readFileSync(file)).digest('hex');

function bundleFixture({withSource=true}={}){
 const dir=fs.mkdtempSync(path.join(root,'case-')),bundle=path.join(dir,'bundle'),target=path.join(dir,'installed');
 fs.mkdirSync(path.join(bundle,'bin'),{recursive:true});fs.mkdirSync(path.join(bundle,'skills/computer-use'),{recursive:true});
 fs.writeFileSync(path.join(bundle,platform.node),'node fixture');
 fs.writeFileSync(path.join(bundle,'bin',platform.host),'host fixture');
 fs.writeFileSync(path.join(bundle,'bin',platform.storage),'inert ACL fixture; never executed');
 fs.writeFileSync(path.join(bundle,'skills/computer-use/SKILL.md'),'Use {{DESKTOP_COMMAND}} start');
 if(withSource){fs.mkdirSync(path.join(bundle,HOST_SOURCE_FOLDER));for(const name of WINDOWS_HOST_SOURCE_NAMES)fs.writeFileSync(path.join(bundle,HOST_SOURCE_FOLDER,name),'// '+name);}
 const files={};const walk=folder=>{for(const entry of fs.readdirSync(folder,{withFileTypes:true})){const file=path.join(folder,entry.name);if(entry.isDirectory())walk(file);else files[path.relative(bundle,file).replaceAll('\\','/')]=sha(file);}};walk(bundle);
 fs.writeFileSync(path.join(bundle,'bundle-manifest.json'),JSON.stringify({version:'9.1.2-test',files,platform:process.platform,arch:process.arch}));
 return {bundle,target,home:path.join(target,'inert-home')};
}
function run(fixture){
 const builds=[];
 const result=productionInstall({...fixture,prepareStorage(){return {private_storage:true,test_fixture:true};},buildHost:options=>{builds.push(options);return {exe:path.join(options.dir,'AxonHost-test.exe'),rebuilt:true};}});
 return {result,builds};
}

test('a removed prebuilt host is rebuilt from the sealed source during install',windowsOnly,()=>{
 const fixture=bundleFixture();fs.unlinkSync(path.join(fixture.bundle,'bin',platform.host));
 const {result,builds}=run(fixture);
 assert.equal(builds.length,1);
 assert.deepEqual(builds[0].sources,WINDOWS_HOST_SOURCE_NAMES.map(name=>path.join(result.release,HOST_SOURCE_FOLDER,name)));
 assert.equal(builds[0].dir,path.join(fixture.target,'data','bin'),'built where the runtime looks for it');
 assert(!fs.existsSync(path.join(result.release,'bin',platform.host)));
 for(const name of WINDOWS_HOST_SOURCE_NAMES)assert(fs.existsSync(path.join(result.release,HOST_SOURCE_FOLDER,name)));
});

test('a present, readable prebuilt host is installed as shipped and nothing is compiled',windowsOnly,()=>{
 const fixture=bundleFixture();const {result,builds}=run(fixture);
 assert.equal(builds.length,0);
 assert.equal(fs.readFileSync(path.join(result.release,'bin',platform.host),'utf8'),'host fixture');
});

test('a removed host with changed source is refused before anything is installed',windowsOnly,()=>{
 const fixture=bundleFixture();fs.unlinkSync(path.join(fixture.bundle,'bin',platform.host));
 fs.appendFileSync(path.join(fixture.bundle,HOST_SOURCE_FOLDER,WINDOWS_HOST_SOURCE_NAMES[0]),'\n// changed');
 assert.throws(()=>run(fixture),/Bundle integrity check failed: native-src\//);
 assert(!fs.existsSync(path.join(fixture.target,'releases')));
});

test('a removed host without sealed source is refused as an incomplete bundle',windowsOnly,()=>{
 const fixture=bundleFixture({withSource:false});fs.unlinkSync(path.join(fixture.bundle,'bin',platform.host));
 assert.throws(()=>run(fixture),/every payload file must be sealed/);
});

test('only the host may be missing: any other missing file is still refused',windowsOnly,()=>{
 const fixture=bundleFixture();fs.unlinkSync(path.join(fixture.bundle,'bin',platform.host));fs.unlinkSync(path.join(fixture.bundle,'skills/computer-use/SKILL.md'));
 assert.throws(()=>run(fixture),/every payload file must be sealed/);
});

test('hostReadable is false for a missing file and a folder, true for a real file',()=>{
 const dir=fs.mkdtempSync(path.join(root,'readable-'));const file=path.join(dir,'x.exe');fs.writeFileSync(file,'MZ..');
 assert.equal(hostReadable(file),true);
 assert.equal(hostReadable(path.join(dir,'missing.exe')),false);
 assert.equal(hostReadable(dir),false);
});

test('the bundle ships every Windows host source file under native-src',()=>{
 const bundle=fs.readFileSync(new URL('../scripts/bundle.mjs',import.meta.url),'utf8');
 assert.match(bundle,/if\(process\.platform==='win32'\)\{fs\.mkdirSync\(path\.join\(out,HOST_SOURCE_FOLDER\)/);
 if(process.platform==='win32')assert.deepEqual(SOURCES.map(file=>path.basename(file)),WINDOWS_HOST_SOURCE_NAMES);
});

test('the shipped source compiles to a working host with the system compiler',{...windowsOnly,timeout:180000},()=>{
 const dir=fs.mkdtempSync(path.join(root,'compile-'));
 const {exe,rebuilt}=compileWindowsHost({sources:SOURCES,dir});
 assert.equal(rebuilt,true);assert.equal(path.dirname(exe),dir);assert(hostReadable(exe));
 assert.equal(compileWindowsHost({sources:SOURCES,dir}).rebuilt,false,'a readable build for the same source is reused');
});

test('an installed copy whose host was removed later rebuilds it from native-src at start',{...windowsOnly,timeout:180000},async()=>{
 const {spawnSync}=await import('node:child_process');
 const release=fs.mkdtempSync(path.join(root,'installed-copy-')),data=path.join(release,'..',path.basename(release)+'-data');
 fs.mkdirSync(path.join(release,'server'));fs.mkdirSync(path.join(release,'bin'));fs.mkdirSync(path.join(release,HOST_SOURCE_FOLDER));
 for(const name of ['build.mjs','macos-build.mjs'])fs.copyFileSync(new URL('../server/'+name,import.meta.url),path.join(release,'server',name));
 for(const file of SOURCES)fs.copyFileSync(file,path.join(release,HOST_SOURCE_FOLDER,path.basename(file)));
 const run=()=>spawnSync(process.execPath,['--input-type=module','-e',"const m=await import(process.argv[1]);const r=m.ensureHost();console.log(JSON.stringify({...r,liquidglass:process.env.AGCU_LIQUIDGLASS_DIR??null}))",pathToFileURL(path.join(release,'server','build.mjs')).href],{encoding:'utf8',windowsHide:true,env:{...process.env,CU_PLUGIN_DATA:data,CLAUDE_PLUGIN_DATA:''}});
 const first=run();assert.equal(first.status,0,first.stderr);
 const built=JSON.parse(first.stdout.trim().split('\n').at(-1));
 assert.equal(path.dirname(built.exe),path.join(data,'bin'));assert(hostReadable(built.exe));
 assert.equal(built.liquidglass,path.join(release,'liquidglass'),'the rebuilt host is told where the release helper is');
 // A readable prebuilt host wins again once it is back.
 fs.copyFileSync(built.exe,path.join(release,'bin',platform.host));
 const second=JSON.parse(run().stdout.trim().split('\n').at(-1));
 assert.equal(second.exe,path.join(release,'bin',platform.host));assert.equal(second.rebuilt,false);
 // Within one process, a prebuilt host that comes back after a rebuild is not
 // picked up: guardian and worker keep running the same build.
 fs.rmSync(path.join(release,'bin',platform.host));
 const sticky=spawnSync(process.execPath,['--input-type=module','-e',"const fs=await import('node:fs');const m=await import(process.argv[1]);const a=m.ensureHost();fs.copyFileSync(a.exe,process.argv[2]);const b=m.ensureHost();console.log(JSON.stringify({a:a.exe,b:b.exe}))",pathToFileURL(path.join(release,'server','build.mjs')).href,path.join(release,'bin',platform.host)],{encoding:'utf8',windowsHide:true,env:{...process.env,CU_PLUGIN_DATA:data,CLAUDE_PLUGIN_DATA:''}});
 assert.equal(sticky.status,0,sticky.stderr);
 const picks=JSON.parse(sticky.stdout.trim().split('\n').at(-1));
 assert.equal(path.dirname(picks.a),path.join(data,'bin'));assert.equal(picks.b,picks.a);
});

test('quick-install accepts a payload whose host alone was removed, and still refuses changed source',windowsOnly,async()=>{
 const {verifyPayload}=await import('../scripts/quick-install.mjs');
 const fixture=bundleFixture();const manifest=JSON.parse(fs.readFileSync(path.join(fixture.bundle,'bundle-manifest.json')));manifest.build_id='x'.repeat(64);
 fs.unlinkSync(path.join(fixture.bundle,'bin',platform.host));
 assert.equal(verifyPayload(fixture.bundle,manifest),Object.keys(manifest.files).length);
 fs.appendFileSync(path.join(fixture.bundle,HOST_SOURCE_FOLDER,WINDOWS_HOST_SOURCE_NAMES[1]),'\n// changed');
 assert.throws(()=>verifyPayload(fixture.bundle,manifest),/Release integrity check failed: native-src\//);
});

test('quick-install still refuses a missing host when no source is sealed',windowsOnly,async()=>{
 const {verifyPayload}=await import('../scripts/quick-install.mjs');
 const fixture=bundleFixture({withSource:false});const manifest=JSON.parse(fs.readFileSync(path.join(fixture.bundle,'bundle-manifest.json')));manifest.build_id='x'.repeat(64);
 fs.unlinkSync(path.join(fixture.bundle,'bin',platform.host));
 assert.throws(()=>verifyPayload(fixture.bundle,manifest),/Release inventory does not match/);
});

test('quick-install loads on its own, as the bootstrap scripts download it, with no repository imports',async()=>{
 const source=fs.readFileSync(new URL('../scripts/quick-install.mjs',import.meta.url),'utf8');
 assert.doesNotMatch(source,/^import[^\n]*from\s*['"]\.{1,2}\//m,'no static relative import');
 const alone=fs.mkdtempSync(path.join(root,'standalone-')),copy=path.join(alone,'quick-install.mjs');fs.copyFileSync(new URL('../scripts/quick-install.mjs',import.meta.url),copy);
 const loaded=await import(pathToFileURL(copy).href);assert.equal(typeof loaded.quickInstall,'function');assert.equal(typeof loaded.verifyPayload,'function');
});

test('a rebuilt host finds the release LiquidGlass helper, and the install checker accepts a rebuilt host',()=>{
 const client=fs.readFileSync(new URL('../server/native/LiquidGlassPackageClient.cs',import.meta.url),'utf8');
 assert.match(client,/GetEnvironmentVariable\("AGCU_LIQUIDGLASS_DIR"\)/);
 assert.match(client,/!File\.Exists\(helper\) && !String\.IsNullOrEmpty\(named\) && Path\.IsPathRooted\(named\)/,'only a fallback, only an absolute folder');
 const checker=fs.readFileSync(new URL('../scripts/verify-install.mjs',import.meta.url),'utf8');
 assert.match(checker,/const hostGone=hostRebuildable\(install\.release,manifest\.files\);/);
});
