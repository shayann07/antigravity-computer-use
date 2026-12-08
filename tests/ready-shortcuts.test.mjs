import test from 'node:test';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {EventEmitter} from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import {promisify} from 'node:util';
import {serveDesktop} from '../server/desktop-service.mjs';
import {Runtime} from '../server/runtime.mjs';
import {BUILD_ID,VERSION} from '../server/version.mjs';
import {projectRoot,testDirectory} from './paths.mjs';

const execute=promisify(execFile);
const app='Fixture Reader';
const window={hwnd:37,pid:123456,title:app,process:app};

test('ready shortcuts through the CLI preserve ownership, frames and recovery',async t=>{
  const dir=fs.mkdtempSync(path.join(testDirectory('tmp'),'ready-shortcuts-'));
  let open=false,gate='discover_or_launch',launchFailure=false,launchRefusal=null,stopHotkey=null;
  const calls=[];
  const runtime={
    status:()=>({state:'idle',task_open:open,build_id:BUILD_ID,build_version:VERSION,permission_mode:'standalone'}),
    ready(args){
      calls.push('ready');
      assert.deepEqual(args,{session_handle:'conversation'});
      open=true;
      return {ready:gate!=='ask_human_before_resume',next_action:gate,session_handle:'conversation',...(stopHotkey?{stop_hotkey:stopHotkey}:{})};
    },
    launch(input){
      calls.push('launch');
      assert.deepEqual(input,{app,reason:'Read the sample',observe:true});
      if(launchFailure)throw Object.assign(Error('Launch acknowledgement unavailable'),{code:'input_outcome_unknown'});
      if(launchRefusal)throw Object.assign(Error(launchRefusal.message),{code:launchRefusal.code});
      return {input_completed:true,metadata:{hwnd:window.hwnd,observation_id:'reader-frame',tree:['Sample document']}};
    },
    guardian:{},driver:{async call(op){assert.equal(op,'list_apps');calls.push('apps');return {result:{windows:[window]}};}},
    finish(){open=false;return {ended:true};},async close(){}
  };
  const service=await serveDesktop({directory:dir,runtime,requireTaskOwnership:true});
  t.after(async()=>{await service.shutdown();fs.rmSync(dir,{recursive:true,force:true});});
  const env={...process.env,AGCU_DATA_DIR:dir,AGCU_PERMISSION_MODE:'standalone'};
  delete env.CU_PLUGIN_DATA;
  delete env.CLAUDE_PLUGIN_DATA;
  let invocations=0;
  async function cli(words){
    invocations++;
    const args=[path.join(projectRoot,'scripts','desktop.mjs'),...words];
    try{return JSON.parse((await execute(process.execPath,args,{env,windowsHide:true,timeout:30000})).stdout);}
    catch(error){if(error.stdout)return JSON.parse(error.stdout);throw error;}
  }
  const start=['ready','--session-handle','conversation'];
  const launch=['--launch',app,'--reason','Read the sample'];
  const end=async token=>assert.equal((await cli(['--task',token,'end'])).ended,true);
  const conflict=await cli([...start,'--apps',...launch]);
  assert.equal(conflict.error.code,'bad_arguments');
  assert.deepEqual(calls,[]);

  for(const action of ['apps','launch']){
    const samples={separate:[],combined:[]};
    const measure=process.env.AGCU_BENCH_READY==='1';
    for(let trial=0;trial<(measure?6:1);trial++){
      for(const mode of trial%2?['combined','separate']:['separate','combined']){
        calls.length=0;
        const beforeCalls=invocations,before=performance.now();
        let ready,result;
        if(mode==='combined'){
          ready=result=await cli([...start,...(action==='apps'?['--apps']:launch)]);
        }else{
          ready=await cli(start);
          result=await cli(['--task',ready.task_token,...(action==='apps'?['apps']:['launch','--app',app,'--reason','Read the sample','--observe'])]);
        }
        samples[mode].push(Math.round(performance.now()-before));
        assert.equal(invocations-beforeCalls,mode==='combined'?1:2);
        assert.deepEqual(calls,['ready',action]);
        assert.equal(result.ok,true);
        assert.equal(ready.session_handle,'conversation');
        assert.ok(ready.task_command_prefix.endsWith('--task '+ready.task_token));
        assert.equal(ready.stop_hotkey,undefined);
        if(action==='apps')assert.equal(result.windows[0].hwnd,window.hwnd);
        else{
          assert.equal(result.observation_id,'reader-frame');
          assert.equal(result.hwnd,window.hwnd);
          assert.deepEqual(result.tree,['Sample document']);
        }
        await end(ready.task_token);
      }
    }
    if(measure)t.diagnostic(action+' CLI wall milliseconds '+JSON.stringify(samples));
  }

  // A fallback Stop hotkey (Ctrl+Alt+F12 held by another program) must reach
  // the agent through the combined shortcuts too, so it names the right keys.
  stopHotkey='Ctrl+Alt+Shift+F12';
  for(const flags of [['--apps'],launch]){
    const combined=await cli([...start,...flags]);
    assert.equal(combined.ok,true);
    assert.equal(combined.stop_hotkey,'Ctrl+Alt+Shift+F12');
    await end(combined.task_token);
  }
  stopHotkey=null;

  for(const next of ['ask_human_before_resume','inspect_diagnostics']){
    gate=next;
    for(const flags of [['--apps'],launch]){
      calls.length=0;
      const blocked=await cli([...start,...flags]);
      assert.equal(blocked.next_action,next);
      assert.deepEqual(calls,['ready']);
      await end(blocked.task_token);
    }
  }
  gate='discover_or_launch';
  launchFailure=true;
  calls.length=0;
  const unknown=await cli([...start,...launch]);
  assert.equal(unknown.ok,false);
  assert.equal(unknown.delivery_unknown,true);
  assert.equal(unknown.observe_before_continuing,true);
  assert.deepEqual(calls,['ready','launch']);
  assert.equal(unknown.session_handle,'conversation');
  await end(unknown.task_token);

  // #164: a refused ready --launch keeps its wording and next step, keeps the
  // task for a clean end, and never reads as an unknown delivery.
  launchFailure=false;
  for(const refusal of [
    {code:'protected_app',message:'Cannot launch a protected application.',next:'choose_permitted_target'},
    {code:'permission_denied',message:'Human denied application launch.',next:'await_user_decision'},
  ]){
    launchRefusal=refusal;calls.length=0;
    const refused=await cli([...start,...launch]);
    assert.equal(refused.ok,false);
    assert.equal(refused.ready,true,'the task opened before the launch was refused');
    assert.equal(refused.error.code,refusal.code);
    assert.equal(refused.error.message,refusal.message);
    assert.equal(refused.next_action,refusal.next);
    assert.equal(refused.replay_allowed,false);
    assert.equal(refused.delivery_unknown,undefined,'a refusal sent no input');
    assert.deepEqual(calls,['ready','launch']);
    assert.match(refused.task_token,/^[a-f0-9]{64}$/,'the reply carries the task so it can be ended');
    await end(refused.task_token);
  }
  launchRefusal=null;
});

function createAppFixture(baseDir,name){
  if(process.platform==='darwin'){
    const bundle=path.join(baseDir,`${name}.app`);
    const executable=path.join(bundle,'Contents','MacOS',name);
    fs.mkdirSync(path.dirname(executable),{recursive:true});
    fs.writeFileSync(path.join(bundle,'Contents','Info.plist'),`<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleExecutable</key><string>${name}</string></dict></plist>`);
    fs.writeFileSync(executable,'not executed: mock tests only');
    return bundle;
  }
  const executable=path.join(baseDir,`${name}.exe`);
  fs.writeFileSync(executable,'not executed: mock tests only');
  return executable;
}

test('CLI ready --launch refusals preserve exact wording, next_action and recovery (#164)',async t=>{
  const dir=fs.mkdtempSync(path.join(testDirectory('tmp'),'ready-launch-refusal-'));
  let prompts=0,launches=0;
  const guardian=Object.assign(new EventEmitter(),{
    pid:998,
    send(){},
    async start(){},
    async request(message){
      return message.op==='activate'?{allowed:true}:{state:'idle',controls_visible:true};
    },
    async prompt(){
      prompts++;
      return {allowed:false,decision:'denied'};
    },
    async close(){}
  });
  const driver={
    epoch:1,
    info:{pid:999},
    async start(){},
    async abort(){},
    async call(op){
      if(op==='caller_gate_open')return {result:{}};
      if(op==='launch')launches++;
      throw new Error('Unexpected driver call: '+op);
    }
  };
  const sessions={register(){},close(){},async withInput(_op,_target,run){return run();}};
  const runtime=new Runtime({guardian,driver,sessions,latchFile:null,taskFile:null,permissionMode:'standalone'});
  const service=await serveDesktop({directory:dir,runtime,requireTaskOwnership:true});
  t.after(async()=>{
    await service.shutdown();
    fs.rmSync(runtime.guardFile,{force:true});
    fs.rmSync(dir,{recursive:true,force:true});
  });

  const env={...process.env,AGCU_DATA_DIR:dir,AGCU_PERMISSION_MODE:'standalone'};
  delete env.CU_PLUGIN_DATA;
  delete env.CLAUDE_PLUGIN_DATA;
  async function runCli(words){
    const args=[path.join(projectRoot,'scripts','desktop.mjs'),...words];
    try{
      const {stdout}=await execute(process.execPath,args,{env,windowsHide:true,timeout:30000});
      return {status:0,reply:JSON.parse(stdout)};
    }catch(error){
      assert.equal(typeof error.stdout,'string',error.message);
      return {status:error.code,reply:JSON.parse(error.stdout)};
    }
  }

  const missingExtensionMessage=process.platform==='darwin'
    ?'Supply an existing GUI .app bundle path, or the name of an app in /Applications, /System/Applications or ~/Applications (for example TextEdit).'
    :'Supply an existing .exe path, or a name Windows registers (notepad, mspaint, calc, chrome.exe, msedge.exe, winword.exe). For another Store app, pass the real executable inside its package, found with (Get-AppxPackage <name>).InstallLocation.';

  const cases=[
    {
      name:'policy-blocked app',
      target:createAppFixture(dir,'keepass'),
      code:'protected_app',
      message:'Cannot launch a protected application.',
      nextAction:'choose_permitted_target',
      actor:'agent',
      command:'apps',
      expectedPrompts:0
    },
    {
      name:'internal runtime helper',
      target:createAppFixture(dir,'AxonHost'),
      code:'protected_app',
      message:'Cannot launch internal runtime helpers as target applications.',
      nextAction:'choose_permitted_target',
      actor:'agent',
      command:'apps',
      expectedPrompts:0
    },
    {
      name:'human launch denial',
      target:createAppFixture(dir,'FixtureApp'),
      code:'permission_denied',
      message:'Human denied application launch.',
      nextAction:'await_user_decision',
      actor:'human',
      command:null,
      expectedPrompts:1
    },
    {
      name:'missing application path',
      target:path.join(dir,process.platform==='darwin'?'MissingApp.app':'MissingApp.exe'),
      code:'invalid_application',
      message:missingExtensionMessage,
      nextAction:'fix_app_path',
      actor:'agent',
      command:'launch',
      expectedPrompts:0
    }
  ];

  for(const entry of cases){
    prompts=0;
    launches=0;
    const {status,reply}=await runCli(['ready','--launch',entry.target,'--reason','Open fixture app']);
    assert.equal(status,1,entry.name);
    assert.equal(reply.ready,true,entry.name);
    assert.equal(reply.ok,false,entry.name);
    assert.equal(reply.error.code,entry.code,entry.name);
    assert.equal(reply.error.message,entry.message,entry.name);
    assert.equal(reply.next_action,entry.nextAction,entry.name);
    assert.equal(reply.replay_allowed,false,entry.name);
    assert.equal(reply.recovery.actor,entry.actor,entry.name);
    assert.equal(reply.recovery.command,entry.command,entry.name);
    assert.equal(prompts,entry.expectedPrompts,entry.name);
    assert.equal(launches,0,entry.name);
    assert.match(reply.task_token,/^[a-f0-9]{64}$/,entry.name);
    assert.ok(reply.task_command_prefix.endsWith('--task '+reply.task_token),entry.name);
    const ended=await runCli(['--task',reply.task_token,'end']);
    assert.equal(ended.status,0,entry.name);
    assert.equal(ended.reply.ended,true,entry.name);
  }
});
