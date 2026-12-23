// One command per observed desktop step. Persistent native session via local IPC.
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawn,spawnSync} from 'node:child_process';
import {dataDir} from '../server/build.mjs';
import {VERSION,BUILD_ID} from '../server/version.mjs';
import {TOOLS,validate} from '../server/desktop-tools.mjs';
import {parseArguments,parseRunArguments} from './arguments.mjs';
import {storageOperation} from '../server/storage.mjs';
import {loadDeployment,applyDeployment} from '../server/deployment.mjs';
import {diagnostics} from './diagnostics.mjs';
import {reportDraft,reportSubmit,reportNever,CATEGORIES} from './agent-report.mjs';
import {scheduleUpdates} from '../server/auto-update.mjs';
import {Incidents} from '../server/incidents.mjs';
import {desktopCommand} from './install.mjs';
import {clearUnaskedStop,recoveryAdvice,recordedProcessAlive,persistStopLatch,readStopLatch} from '../server/recovery.mjs';
import {withRecovery} from '../server/recovery-guide.mjs';
import {runPlan,loadPlan} from '../server/plan-runner.mjs';
import {superviseSidecar,sidecarEnabled,waitForSidecarController,markSupervisor,sidecarWaitMs} from './sidecar-supervision.mjs';
const EMPTY_INPUT={type:'object',properties:{},required:[],additionalProperties:false};
// The bare help line is the first list an agent reads; build it from both
// registries so no command (plan, report_*) is left out.
// The usage text names the platform's own starter and paths; on macOS it
// used to describe the Windows desktop, exebox terminals and a D: drive.
export const helpText=(platform=process.platform)=>{
  const text='\nAntigravity: reuse the installed App sidecar; isolated exebox terminals cannot start visible-desktop control. The human starter runs on the normal Windows desktop. Interactive external terminals may use start or foreground serve. Start with ready --apps for an open window, or ready --launch APP for the first observed frame of a new app. Fast path: snapshot --hwnd 123; click --hwnd 123 --observation-id FRAME --index 7 --reason "Open settings". Named action flags return a compact tree without a new image unless --image is requested. Read the tree first; open the actual image.path only for pixel targets or visual checks. Use --text-file for generated bulk text. Fast batches: run --hwnd 123 --observation-id FRAME --reason "Import sample" --step click --index 7 --risk routine --step file_dialog --path "D:/sample.png" --action open --entry-method clipboard. Owner/frame/reason precede all --step groups. No JSON/plan file is needed; the final step returns an image by default. No per-action request/result files or JPEG copies are needed. One describe call can fetch multiple schemas; do not interrogate every command at startup. JSON inline and --request FILE remain supported; --json retains full output. Esc stops and ends the task; report and wait for the human, then ready starts fresh.';
  return platform==='darwin'?text.replace('; isolated exebox terminals cannot start visible-desktop control. The human starter runs on the normal Windows desktop.',', or start it with "Start Computer Use.command" in the install folder; macOS Accessibility and Screen Recording grants are required.').replaceAll('D:/sample.png','~/Desktop/sample.png'):text;
};
// `ready` starts a controller itself in most terminals, so these texts send the
// agent there first and name a person only for what `ready` cannot do.
const readyFirst='Run `ready` yourself first: when it can, it starts a controller or waits for the App sidecar\'s. Then discover apps and observe again; never replay the interrupted action. If a person stopped the last task, do not resume until they ask. `ready` can clear a confirmed Stop; one it cannot clear comes back as ready:false. If `ready` returns ready:false or an error, follow that reply; only when it needs a person, ask them to ';
const personSteps=platform=>platform==='darwin'
  ?'restart the installed Computer Use App sidecar from Antigravity, or start it with "Start Computer Use.command" in the install folder. Do not bypass macOS privacy controls.'
  :'restart the installed Computer Use App sidecar or use its human starter from the normal Windows desktop. Isolated exebox terminals cannot start visible-desktop control. Do not use WMI or bypass host security.';
export const sessionUnavailableMessage=(platform=process.platform)=>'The saved desktop service is unreachable. '+readyFirst+personSteps(platform);
export const noSessionMessage=(platform=process.platform)=>'No desktop session is running (it may have expired after 15 idle minutes). '+readyFirst+personSteps(platform)+' Antigravity does not need to restart.';
export const commandList=()=>[...LIFECYCLE.map(entry=>entry.command==='describe'?'describe [COMMAND...] | describe --all':entry.command),...TOOLS.map(tool=>tool.name.replace(/^computer_/,''))].join(' | ');
const LIFECYCLE=[
  {command:'start',description:'Start or reconnect to this exact installed build. No arguments. Never clears emergency Stop or changes the installed permission policy.',inputSchema:EMPTY_INPUT},
  {command:'serve',description:'Run the exact installed service in the foreground. For an interactive host terminal use run_command IsDaemon:true and WaitMsBeforeAsync:1000. Windows exebox terminals need the installed App sidecar or local starter. No permission/data overrides. Reuses only a matching live build/policy.',inputSchema:EMPTY_INPUT},
  {command:'restart',description:'Only after the person agreed in chat: end this installation\'s controller when it runs but no longer answers, then start a fresh one. Sends no input, keeps any Stop and leaves a controller that answers alone. Run ready afterwards.',usage:'restart --approved',inputSchema:{type:'object',properties:{approved:{type:'boolean'}},required:['approved'],additionalProperties:false}},
  {command:'shutdown',description:'Shut down the native service after input cleanup. No arguments. Preserves an uncertain Stop for inspection.',inputSchema:EMPTY_INPUT},
  {command:'plan',description:'Run a long pre-computed list of steps (drawing, form filling, data entry) as consecutive run batches of at most 8, with a progress ledger. Resumes without replaying input, re-observes after a spoiled frame, halts on any other refusal, and returns a frame every --checkpoint-every batches (default 6) for you to check before running the same command again. --renew-budget N (default 1) lets it end and restart the task at most N times when the 200-action budget runs out; the reply then carries the new task token. If a batch was sent but its outcome was never recorded, it halts with plan_batch_unconfirmed instead of sending it again; look, then pass --resolve-pending landed or none.',usage:'plan --hwnd H --observation-id F --plan-file STEPS.json --ledger LEDGER.json --reason TEXT [--checkpoint-every N] [--renew-budget N] [--resolve-pending landed|none]',inputSchema:{type:'object',properties:{hwnd:{type:'integer'},observation_id:{type:'string'},plan_file:{type:'string'},ledger:{type:'string'},reason:{type:'string'},checkpoint_every:{type:'integer',minimum:1,maximum:50},renew_budget:{type:'integer',minimum:0,maximum:10},resolve_pending:{type:'string',enum:['landed','none']}},required:['hwnd','observation_id','plan_file','ledger','reason'],additionalProperties:false}},
  {command:'report_draft',description:'After end, and only if you noticed a problem in the skill or runtime: build the exact GitHub issue text from 1 to 3 findings. Read-only; scrubs paths, emails, URLs, window titles and long numbers; checks open agent-report issues for a duplicate. Show the returned title and body to the user and ask once: Yes / Not now / Never ask. status disabled or daily_limit means do not ask.',usage:'report_draft --finding "CATEGORY: one line of at most 200 characters" [--finding ...]',inputSchema:{type:'object',properties:{finding:{type:'array',maxItems:3,items:{type:'string',maxLength:210,description:'CATEGORY: line; CATEGORY is one of '+CATEGORIES.join(', ')}}},required:['finding'],additionalProperties:false}},
  {command:'report_submit',description:'Only after the user answered Yes to a report_draft: post that exact draft. Uses the signed-in GitHub CLI to create the issue (or comment on the duplicate); otherwise returns a prefilled link for the user to click. Never open the link yourself.',usage:'report_submit --draft DRAFT_ID [--dry-run]',inputSchema:{type:'object',properties:{draft:{type:'string'},'dry-run':{type:'boolean'}},required:['draft'],additionalProperties:false}},
  {command:'report_never',description:'Only after the user answered Never ask: stop offering reports on this install. No arguments.',inputSchema:EMPTY_INPUT},
  {command:'describe',description:'Read command descriptions or the exact argument schema for one command, without desktop access.',usage:'describe [COMMAND]',inputSchema:{type:'object',properties:{command:{type:'string'}},required:[],additionalProperties:false}}
];

export function describeCommand(name){
  const normalized=String(name).replace(/^computer_/,'');
  const intrinsic=LIFECYCLE.find(tool=>tool.command===normalized);if(intrinsic)return intrinsic;
  const tool=TOOLS.find(tool=>tool.name==='computer_'+normalized);
  if(!tool)throw Object.assign(Error('Unknown desktop command. Run --help for the command list.'),{code:'unknown_command'});
  const properties=tool.inputSchema.properties||{};
  if(normalized==='ready')return {
    command:'ready',description:tool.description+' Use --apps to list open windows, or --launch APP to launch and observe a known app in this call.',
    usage:'ready [--session-handle HANDLE] [--apps | --launch APP [--reason TEXT]]',
    inputSchema:{...tool.inputSchema,properties:{...properties,apps:{type:'boolean'},launch:{type:'string',minLength:1},reason:{type:'string'}}}
  };
  const cliAliases=[];
  if(properties.text)cliAliases.push({flag:'--text-file',replaces:'--text',description:'Read UTF-8 text from a local file; do not combine with --text. The same text limit and permissions apply.'});
  if(properties.steps)cliAliases.push({flag:'--steps-file',replaces:'--steps',description:'Read the steps JSON array from a local file; do not combine with --steps.'});
  return {command:tool.name.replace(/^computer_/,''),description:tool.description,inputSchema:tool.inputSchema,...(cliAliases.length?{cliAliases}:{})};
}

// Windows PowerShell can decode native stdout using its legacy OEM code page
// before piping it to UTF-8. ASCII JSON preserves every Unicode code unit even
// through that boundary; JSON.parse restores the original text exactly.
export function encodeReply(value){return JSON.stringify(withRecovery(value)).replace(/[^\x00-\x7f]/g,char=>'\\u'+char.charCodeAt(0).toString(16).padStart(4,'0'));}
export function briefReply(value){
 const out={...value};
 if(out.metadata){const m=out.metadata;delete out.metadata;out.observation_id=m.observation_id;out.hwnd=m.hwnd;out.tree=m.tree;
  if(typeof m.tree_incomplete==='boolean')out.tree_incomplete=m.tree_incomplete||out.tree_incomplete===true;
 }
 if(out.image){const {path,width,height,scale,client,kept}=out.image;out.image={path,width,height,...(scale!=null?{scale}:{}),...(client?{client}:{}),...(kept?{kept}:{})};}
 if(out.windows)out.windows=out.windows.map(({hwnd,title,process,minimized,hidden,fullscreen,other_desktop,foreground})=>({hwnd,title,process,minimized,...(hidden?{hidden:true}:{}),...(fullscreen?{fullscreen:true}:{}),...(other_desktop?{other_desktop:true}:{}),foreground}));
 return out;
}
let replyMode='json';
function validatePlanArguments(args){
 for(const key of ['hwnd','observation_id','plan_file','ledger','reason'])if(args[key]===undefined||args[key]==='')throw Object.assign(Error('plan needs --hwnd, --observation-id, --plan-file, --ledger and --reason.'),{code:'bad_arguments'});
 if(path.resolve(args.plan_file)===path.resolve(args.ledger))throw Object.assign(Error('The ledger must be a different file from the plan.'),{code:'bad_arguments'});
}
const printReply=value=>{
  value=withCallerIntegrity(value);
  if(typeof value.task_token==='string'&&value.task_token.length===64&&/^[a-f0-9]{64}$/.test(value.task_token))value={...value,task_command_prefix:desktopCommand(process.execPath,process.argv[1])+' --task '+value.task_token};
  console.log(encodeReply(replyMode==='brief'?briefReply(value):value));
};
export function failureReply(error,{sidecar=sidecarOn}={}){
 const result={ok:false,error:{code:error.code||'refused',message:error.message},next_action:'inspect_diagnostics'};
  if(typeof error.task_token==='string'&&error.task_token.length===64&&/^[a-f0-9]{64}$/.test(error.task_token))result.task_token=error.task_token;
 for(const field of ['delivery_unknown','observe_before_continuing','cancellation_requested','repeated_failure'])if(error[field]===true)result[field]=true;
 if(Number.isSafeInteger(error.recovery_attempts_remaining))result.recovery_attempts_remaining=error.recovery_attempts_remaining;
 Object.assign(result,recoveryAdvice(result));
 // With the App sidecar on, an unreachable controller comes back by itself;
 // asking the human to start one only stopped the agent.
 if(result.error.code==='session_unavailable'&&sidecar())result.next_action='ready_after_sidecar_restart';
 return result;
}
const sidecarOn=()=>{try{return sidecarEnabled(loadDeployment());}catch{return false;}};
// #156: an agent that runs commands at Low integrity (a sandboxed terminal,
// such as the Antigravity CLI's) cannot reach the controller's pipe or private
// folder; Windows keeps them apart on purpose. Say so instead of reporting an
// unreachable or unresponsive service. Checked only on these failures.
const CONNECTION_FAILURES=new Set(['session_unavailable','session_unresponsive','session_disconnected','private_storage_unavailable']);
const LOW_INTEGRITY=['S-1-16-0','S-1-16-4096'];
export function callerIntegrityLow({platform=process.platform,run=spawnSync}={}){
 if(platform!=='win32')return false;
 try{const r=run('whoami',['/groups','/fo','csv','/nh'],{encoding:'utf8',windowsHide:true,timeout:5000});return r.status===0&&LOW_INTEGRITY.some(sid=>String(r.stdout).includes('"'+sid+'"'));}catch{return false;}
}
export function withCallerIntegrity(result,isLow=callerIntegrityLow){
 if(!result||result.ok!==false)return result;
 const code=result.error?.code;
 if(!CONNECTION_FAILURES.has(code)&&result.diagnostic_error!=='private_diagnostic_storage_unavailable')return result;
 if(!isLow())return result;
 const {recovery,...rest}=result;
 return {...rest,error:{code:'caller_low_integrity',message:'This command runs at Low integrity, so Windows keeps it away from the desktop controller (this is the agent sandbox, not a broken install). Run the agent so its terminal commands are not sandboxed, then ask again. Nothing was sent to the desktop.',cause:code},next_action:'run_agent_unsandboxed',replay_allowed:false};
}
export async function recordedFailureReply(error){
 const result=failureReply(error);
 try{applyDeployment(loadDeployment());const folder=dataDir();storageOperation('verify',folder);result.incident_id=await new Incidents(folder).recordSerialized('computer_startup',result);}
 catch{result.diagnostic_error='private_diagnostic_storage_unavailable';}
 return result;
}

// Windows: a named pipe. macOS: a Unix socket in a fresh private directory
// under the user's temporary folder, kept short for the 104-byte socket path limit (mode 0700/0600).
export const CALLER_GATE=/^(?:\\\\\.\\pipe\\AGCU\.Gate\.[a-f0-9]{32}|\/[^\0\n]{1,80}\/agcu\.[A-Za-z0-9]{6}\/gate\.[a-f0-9]{32})$/;
export async function callerGateNonce(session,timeout,expectedPermissionMode,connect=net.createConnection){
  try{
    const opened=await request(session,'caller_gate',{},Math.min(timeout,10000),expectedPermissionMode);
    if(!opened?.ok||typeof opened.gate!=='string'||!CALLER_GATE.test(opened.gate))return undefined;
    return await new Promise(resolve=>{
      let buffer='',settled=false;const socket=connect(opened.gate);
      const done=value=>{if(settled)return;settled=true;clearTimeout(deadline);socket.destroy();resolve(value);};
      const deadline=setTimeout(()=>done(undefined),5000);
      socket.setEncoding('utf8');
      socket.on('data',chunk=>{buffer+=chunk;const newline=buffer.indexOf('\n');if(newline<0){if(buffer.length>200)done(undefined);return;}const nonce=buffer.slice(0,newline).trim();done(/^[a-f0-9]{64}$/.test(nonce)?nonce:undefined);});
      socket.on('error',()=>done(undefined));socket.on('close',()=>done(undefined));
    });
  }catch{return undefined;}
}

// Another agent's task that is live and will end on its own. Anything else
// (Stop, pause, recovery, unverified owner, update, build or policy mismatch,
// an orphan) is not waited for: claim answers it at once as before.
export function waitableTurn(state){
  if(state?.ok!==true||state.owner!=='other'||state.recovered_task===true||state.client_build_mismatch||state.controller_ownership_lost)return false;
  // A fresh reservation: another agent claimed and is about to run ready.
  if(state.task_open===false)return state.state==='idle';
  // A held task reports state idle until it sends input, then active.
  return state.task_open===true&&['idle','active'].includes(state.state)&&['active','idle'].includes(state.task_liveness);
}
// Wait in this process for another agent's task to end, so a killed shell
// leaves nothing queued. Polls status (no side effects) and returns when the
// controller looks free or the budget is spent. The whole ready must fit
// under the 100 s request deadline and common 120 s agent shell limits.
export const TURN_WAIT_MS=45000;
export async function awaitTurn(status,{budgetMs=TURN_WAIT_MS,sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms)),now=()=>Date.now(),pollMs=1000}={}){
  const start=now();let state=await status();
  while(waitableTurn(state)&&now()-start<budgetMs){await sleep(Math.min(pollMs,Math.max(0,budgetMs-(now()-start))));state=await status();}
  return {waited_ms:Math.max(0,now()-start),still_owned:waitableTurn(state)};
}

export async function request(session,command,args={},timeout=100000,expectedPermissionMode,{turnWait=awaitTurn}={}){
  if(session.task_protocol===1&&command==='ready'&&!session.task_token){
    const status=()=>request(session,'status',{},5000,expectedPermissionMode).catch(()=>null);
    let waited=0,claim;
    for(;;){
      const turn=await turnWait(status,{budgetMs:Math.max(0,TURN_WAIT_MS-waited)});waited+=turn.waited_ms;
      if(turn.still_owned)return {ok:false,error:{code:'task_owned',message:`Another agent's task is still running after waiting ${Math.round(waited/1000)} s. No input was sent. Run ready again to keep waiting your turn; do not end or stop the other task.`},waited_ms:waited,next_action:'wait_for_turn_then_ready'};
      claim=await request(session,'claim',{},timeout,expectedPermissionMode);
      // Lost a race to another claimer: keep waiting only while its task is live.
      if(claim.ok||claim.error?.code!=='task_owned'||waited>=TURN_WAIT_MS||!waitableTurn(await status()))break;
    }
    if(!claim.ok&&waited>0)claim.waited_ms=waited;
    if(claim.ok&&waited>0)session.turn_waited_ms=waited;
    if(!claim.ok)return claim;
    if(typeof claim.task_token!=='string'||claim.task_token.length!==64||!/^[a-f0-9]{64}$/.test(claim.task_token))throw Object.assign(Error('Task reservation did not return valid context; no desktop action was requested.'),{code:'task_claim_unconfirmed'});
    session.task_token=claim.task_token;
  }
  // #60: prove which app runs this CLI. Any failure sends no nonce, and the
  // service keeps every AI app blocked.
  const callerNonce=command==='ready'&&session.caller_gate_protocol===1?await callerGateNonce(session,timeout,expectedPermissionMode):undefined;
  return new Promise((resolve,reject)=>{
    let buffer='',settled=false,connected=false;
    const socket=net.createConnection(session.pipe);
    socket.setEncoding('utf8');
    const transportFailure=(code,message)=>Object.assign(Error(message),{code,...(connected?{delivery_unknown:true,observe_before_continuing:true,cancellation_requested:true}:{})});
    const done=(error,result)=>{if(settled)return;settled=true;clearTimeout(deadline);socket.destroy();if(error&&session.task_token)error.task_token=session.task_token;error?reject(error):resolve(command==='ready'&&session.task_token?{...result,task_token:session.task_token,...(session.turn_waited_ms?{waited_ms:session.turn_waited_ms}:{})}:result);};
    // Absolute deadline: partial bytes cannot keep a hung action alive forever.
    // Closing the connection requests server cancellation, not proof of cleanup.
    const deadline=setTimeout(()=>done(transportFailure('request_timeout','Desktop request timed out. Cancellation was requested; completion is unconfirmed. Inspect status and the actual app before continuing; do not replay the action.')),timeout);
    socket.on('connect',()=>{connected=true;socket.write(JSON.stringify({secret:session.secret,task_token:session.task_token,command,args,expected_build_id:BUILD_ID,expected_permission_mode:expectedPermissionMode,...(callerNonce?{caller_nonce:callerNonce}:{})})+'\n');});
    socket.on('data',chunk=>{
      buffer+=chunk;
      if(Buffer.byteLength(buffer)>4*1024*1024)return done(transportFailure('service_response_too_large','Desktop response exceeded its limit. Completion is unconfirmed; inspect the app without replaying the action.'));
      const newline=buffer.indexOf('\n');if(newline<0)return;
      let result;
      try{
        result=JSON.parse(buffer.slice(0,newline));
        if(!result||Array.isArray(result)||typeof result!=='object'||typeof result.ok!=='boolean')throw Error();
      }catch{
        return done(transportFailure('invalid_service_response','Desktop returned an invalid acknowledgement. Completion is unconfirmed; inspect the app without replaying the action.'));
      }
      done(null,result);
    });
    socket.on('error',()=>done(transportFailure(connected?'connection_lost':'session_unavailable',connected?'Desktop connection lost; input delivery may be unknown. Do not replay the action. Inspect status and observe again.':sessionUnavailableMessage())));
    socket.on('end',()=>{if(!settled)done(transportFailure('session_disconnected','Desktop session disconnected before acknowledging completion; inspect the app without replaying the action.'));});
    socket.on('close',()=>{if(!settled)done(transportFailure(connected?'connection_lost':'session_unavailable','Desktop connection closed before acknowledging completion; inspect status before continuing.'));});
  });
}

function readyOptions(args){
  if(!args||typeof args!=='object'||Array.isArray(args))validate('computer_ready',args);
  const {apps,launch,reason,...readyArgs}=args;
  validate('computer_ready',readyArgs);
  if((apps!==undefined&&typeof apps!=='boolean')||(reason!==undefined&&typeof reason!=='string')||
     (launch!==undefined&&(typeof launch!=='string'||!launch.trim()||apps===true))){
    throw Object.assign(Error('Use ready --apps or ready --launch APP [--reason TEXT]. No desktop request was sent.'),{code:'bad_arguments'});
  }
  if(launch!==undefined){
    const input={app:launch,reason:reason??'Open the requested application',observe:true};
    validate('computer_launch',input);
    return {readyArgs,command:'launch',input};
  }
  return {readyArgs,command:apps?'apps':undefined,input:{}};
}

async function printStartup(session,status,options,permissionMode){
  if(!options){printReply(status);return;}
  const ready=await request(session,'ready',options.readyArgs,15000,permissionMode);
  if(!options.command||!ready.ok||ready.ready!==true||ready.error||ready.next_action!=='discover_or_launch'){
    printReply(ready);return;
  }
  // Keep the follow-up outside service discovery retries. A lost reply may
  // mean that the application already launched.
  const result=await request(session,options.command,options.input,100000,permissionMode).catch(recordedFailureReply);
  const {task_token,session_handle,task_started,update_notice,stop_hotkey}=ready;
  printReply({ready:true,task_token,session_handle,task_started,update_notice,...(stop_hotkey?{stop_hotkey}:{}),...result});
  if(!result.ok)process.exitCode=1;
}

export async function main(){
  const words=process.argv.slice(2);
  if(words[0]==='--task'){const prefix=words.splice(0,2);if(words.length===0)throw Object.assign(Error('--task needs a token and command'),{code:'bad_arguments'});words.splice(1,0,...prefix);}
  const [rawCommand,...rest]=words;const command=rawCommand?.replace(/^computer_/,'');
  let taskToken;const taskIndex=rest.indexOf('--task');
  if(taskIndex>=0){taskToken=rest[taskIndex+1];if(typeof taskToken!=='string'||taskToken.length!==64||!/^[a-f0-9]{64}$/.test(taskToken)||rest.lastIndexOf('--task')!==taskIndex)throw Object.assign(Error('Invalid --task capability'),{code:'bad_arguments'});rest.splice(taskIndex,2);}
  if(command==='diagnostics'){applyDeployment(loadDeployment());if(rest.some(a=>a!=='--submit'))throw Object.assign(Error('Use diagnostics [--submit]'),{code:'bad_arguments'});printReply(await diagnostics(dataDir(),{submit:rest.includes('--submit')}));return;}
  if(command==='report_draft'||command==='report_submit'||command==='report_never'){
    applyDeployment(loadDeployment());const dir=dataDir();const bad=()=>Object.assign(Error('Use '+describeCommand(command).usage),{code:'bad_arguments'});
    if(command==='report_never'){if(rest.length)throw bad();printReply(reportNever(dir));return;}
    const values=[];let dryRun=false;
    for(let i=0;i<rest.length;i++){const flag=rest[i];
      if(flag==='--dry-run'&&command==='report_submit')dryRun=true;
      else if(flag===(command==='report_draft'?'--finding':'--draft')&&typeof rest[i+1]==='string'&&!rest[i+1].startsWith('--'))values.push(rest[++i]);
      else throw bad();}
    if(command==='report_draft')printReply(reportDraft(dir,values));
    else{if(values.length!==1)throw bad();printReply(reportSubmit(dir,values[0],{dryRun}));}
    return;
  }
  if(command==='update'){
    const deployment=applyDeployment(loadDeployment());if(!deployment.installed)throw Error('Updates require a supported installation.');
    if(rest.length!==1||!['status','check','apply','rollback'].includes(rest[0]))throw Object.assign(Error('Use update status|check|apply|rollback'),{code:'bad_arguments'});
    // Use immutable release Node, not the mutable short launcher being replaced.
    const {spawn}=await import('node:child_process');const {nativePlatform}=await import('../server/platform.mjs');
    const asynchronous=['apply','rollback'].includes(rest[0]);
    const child=spawn(fileURLToPath(new URL('../'+nativePlatform().node,import.meta.url)),[fileURLToPath(new URL('./update.mjs',import.meta.url)),path.dirname(dataDir()),rest[0],...(asynchronous?[String(process.pid)]:[])],{windowsHide:true,detached:asynchronous,stdio:asynchronous?'ignore':['ignore','inherit','inherit']});
    if(asynchronous){await new Promise((resolve,reject)=>{child.once('spawn',resolve);child.once('error',reject);});child.unref();printReply({queued:true,next_action:'inspect_update_status',message:'Update worker waits for this launcher to exit before replacing files.'});return;}
    await new Promise((resolve,reject)=>{child.once('error',reject);child.once('exit',code=>{process.exitCode=code??1;resolve();});});return;
  }
  if(rest[0]==='--help'){printReply(describeCommand(command));return;}
  if(command==='describe'||(command==='--help'&&rest[0])){
    // describe --command NAME is the form its own schema names (#213).
    if(command==='describe')for(let i=rest.indexOf('--command');i>=0;i=rest.indexOf('--command'))rest.splice(i,1);
    if(rest[0]==='--all')printReply({commands:[...LIFECYCLE,...TOOLS.map(tool=>describeCommand(tool.name))]});
    else if(rest.length>1)printReply({commands:rest.map(describeCommand)});
    else printReply(rest[0]?describeCommand(rest[0]):{commands:[...LIFECYCLE,...TOOLS.map(tool=>({command:tool.name.replace(/^computer_/,''),description:tool.description}))].map(({command,description})=>({command,description}))});return;
  }
  if(!command||command==='--help'){
    console.log('Native desktop skill (no MCP)\n'+commandList()+helpText());return;
  }
  const jsonMode=rest[0]==='--json';if(jsonMode)rest.shift();
  replyMode=jsonMode||(rest.length&&(!rest[0].startsWith('--')||rest[0]==='--request'))?'json':'brief';
  const schema=describeCommand(command).inputSchema;
  const args=command==='run'?parseRunArguments(schema,rest,describeCommand):parseArguments(schema,rest);
  let startup;
  if(command==='ready')startup=readyOptions(args);
  else if(TOOLS.some(tool=>tool.name==='computer_'+command))validate('computer_'+command,args);
  else if(command==='plan')validatePlanArguments(args);
  else if(command==='restart'){if(args.approved!==true)throw Object.assign(Error('Ask the person in chat first. After a yes, run restart --approved.'),{code:'bad_arguments'});}
  else if(Object.keys(args).length)throw Object.assign(Error('This lifecycle command takes no arguments.'),{code:'bad_arguments'});
  const policy=applyDeployment(loadDeployment());
  const file=path.join(dataDir(),'desktop-session.json');
  if(command==='start'||command==='serve'||command==='ready'||command==='restart'){
    // A live service already owns/prepared its private directory. Reapplying
    // ACLs across that tree races its atomic diagnostic journal publication.
    // Verify the private root when reconnecting; the service owns initialization.
    storageOperation(fs.existsSync(file)?'verify':'data',dataDir());
    if(command==='serve'&&policy.idle_policy==='release'){
      // The App sidecar waits while another controller of this installation
      // runs, or while an update or install holds it, and takes over when that
      // ends. Exiting instead left it down for the rest of the App session.
      const {serveDesktop}=await import('../server/desktop-service.mjs');
      markSupervisor(path.dirname(dataDir()));
      const outcome=await superviseSidecar({installRoot:path.dirname(dataDir()),releaseRoot:fileURLToPath(new URL('..',import.meta.url)),
        probe:saved=>request(saved,'status',{},1500,policy.permission_mode),
        serve:()=>serveDesktop({idlePolicy:policy.idle_policy||'shutdown'}),
        onWait:reason=>printReply({ok:true,service_mode:'standby',waiting_for:reason,build_version:VERSION,build_id:BUILD_ID})});
      if(outcome.superseded){
        printReply({ok:false,error:{code:'release_superseded',message:'A newer release owns this installation; the App starts it from the updated sidecar definition.'}});
        // Bounded pace if the App restarts this same definition again.
        await new Promise(resolve=>setTimeout(resolve,10000));process.exitCode=1;return;
      }
      const cancel=scheduleUpdates(policy);outcome.server.once('close',cancel);
      printReply({ok:true,...outcome.status(),service_mode:'foreground',requires_background_execution:true});return;
    }
    if(command==='restart'){
      const {endUnresponsiveController}=await import('./approved-restart.mjs');
      await endUnresponsiveController({file,directory:dataDir(),probe:session=>request(session,'status',{},5000,policy.permission_mode)});
    }
    let existing,saved;
    try{saved=JSON.parse(fs.readFileSync(file));saved.task_token=taskToken;existing=await request(saved,'status',{},1500,policy.permission_mode);}catch{}
    if(existing?.ok){
      if(existing.build_id!==BUILD_ID||existing.build_version!==VERSION)throw Object.assign(Error('This skill and the running service use different builds. Do not interrupt an active task or change a pinned deployment. Inspect the intended scope and use a matching installed version.'),{code:'version_mismatch'});
      if(existing.permission_mode!==policy.permission_mode)throw Object.assign(Error('A different permission policy owns the live session. Finish and shutdown its task before using this installed policy; no override was applied.'),{code:'deployment_policy_mismatch'});
      return printStartup(saved,existing,startup,policy.permission_mode);
    }
    // An unresponsive live service may still be controlling the desktop. Never
    // replace its capability file or create a competing guardian after timeout.
    if(recordedProcessAlive(saved?.pid,file)){
      throw Object.assign(Error('The existing desktop service is still running but did not answer. No replacement was launched and no input was sent. Ask the person in chat whether you may restart it; after a yes, run `restart --approved` yourself.'),{code:'session_unresponsive'});
    }
    if(command==='serve'){
      const {serveDesktop}=await import('../server/desktop-service.mjs');
      const service=await serveDesktop({idlePolicy:policy.idle_policy||'shutdown'});
      const cancel=scheduleUpdates(policy);service.server.once('close',cancel);
      printReply({ok:true,...service.status(),service_mode:'foreground',requires_background_execution:true});return;
    }
    // Fixed deployment policy: never accept permission overrides in an action.
    // Host-managed is opt-in at installation; default is local human dialogs.
    if(!['standalone','host-managed'].includes(policy.permission_mode))throw Error('Invalid installed desktop policy');
    // With the App sidecar on, its controller is the one to use: a controller
    // started here would live in the agent's terminal, which the App ends with
    // the command. The sidecar comes back within seconds of any exit.
    const sidecarWait=sidecarEnabled(policy)?sidecarWaitMs(path.dirname(dataDir())):0;
    if(sidecarWait>0){
      const ready=await waitForSidecarController({timeoutMs:sidecarWait,found:async()=>{
        const session=JSON.parse(fs.readFileSync(file));session.task_token=taskToken;
        const found=await request(session,'status',{},1500,policy.permission_mode);
        return found.ok&&found.build_id===BUILD_ID&&found.permission_mode===policy.permission_mode?{session,found}:null;}});
      if(ready)return printStartup(ready.session,ready.found,startup,policy.permission_mode);
    }
    const child=spawn(process.execPath,[fileURLToPath(new URL('../server/desktop-service.mjs',import.meta.url)),'--serve'],{detached:true,windowsHide:true,stdio:'ignore',env:{...process.env,AGCU_PERMISSION_MODE:policy.permission_mode}});child.unref();
    for(let i=0;i<100;i++){
      await new Promise(resolve=>setTimeout(resolve,100));
      let session,found;
      try{
        session=JSON.parse(fs.readFileSync(file));session.task_token=taskToken;
        found=await request(session,'status',{},1500,policy.permission_mode);
      }catch(error){if(command==='ready'&&!['ENOENT','session_unavailable'].includes(error.code))throw error;continue;}
      if(found.ok&&found.build_id===BUILD_ID&&found.permission_mode===policy.permission_mode)return printStartup(session,found,startup,policy.permission_mode);
    }
    throw Error('Native session did not start; run the service in foreground for diagnostics.');
  }
  // Asked for, even when no service can hear it: the next ready must not say that nobody pressed Stop.
  if(command==='stop'&&process.platform==='darwin')try{clearUnaskedStop(path.join(dataDir(),'emergency.stop'));}catch{}
  if(!fs.existsSync(file)){
    if(command==='status'){const latch=readStopLatch(path.join(dataDir(),'emergency.stop'));printReply({ok:true,state:latch?'stopped':'not_running',...(latch?.unconfirmed?{control_reason:'guardian_stop_unconfirmed'}:{}),...(latch?.invalid?{control_reason:'stop_persistence_failed'}:{}),build_version:VERSION,build_id:BUILD_ID,reconnect_required:true});return;}
    throw Object.assign(Error(noSessionMessage()),{code:'no_session'});
  }
  const session=JSON.parse(fs.readFileSync(file));session.task_token=taskToken;
  if(command==='plan'){
    const steps=loadPlan(args.plan_file);
    const call=(name,input)=>{if(name==='run')validate('computer_run',input);return request(session,name,input,100000,policy.permission_mode).catch(failureReply);};
    const renew=async()=>{const ended=await request(session,'end',{},100000,policy.permission_mode).catch(failureReply);if(!ended.ok)return ended;session.task_token=undefined;const handle=ended.session_handle??ended.result?.session_handle;return request(session,'ready',handle?{session_handle:handle}:{},15000,policy.permission_mode).catch(failureReply);};
    const result=await runPlan({steps,hwnd:args.hwnd,observationId:args.observation_id,reason:args.reason,ledgerFile:args.ledger,call,renew,checkpointEvery:args.checkpoint_every??6,maxRenewals:args.renew_budget??1,resolvePending:args.resolve_pending});
    printReply(result);if(!result.ok)process.exitCode=1;return;
  }
  if(command==='shutdown'){
    const previous=await request(session,'status',{},100000,policy.permission_mode);
    // Preserve an old adapter's stop during migration, before that process exits.
    if(previous.state==='stopped')persistStopLatch(path.join(dataDir(),'emergency.stop'),{unconfirmed:previous.control_reason==='guardian_stop_unconfirmed'});
  }
  const result=await request(session,command,args,100000,policy.permission_mode);printReply(result);if(!result.ok)process.exitCode=1;
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url))main().catch(async error=>{printReply(await recordedFailureReply(error));process.exitCode=1;});
