// Adapted stdio dispatch and tool vocabulary from ridelink0/claude-computer-use (MIT).
import {contract} from './platform.mjs';
import {safeWaitMetrics} from './recovery.mjs';
import path from 'node:path';
import {saveMacro,loadMacro,listMacros} from './macros.mjs';
import {dataDir} from './build.mjs';
const str={type:'string'},num={type:'integer'},bool={type:'boolean'};
const nodeCount={...num,minimum:1,maximum:500};
const settle={...num,minimum:0,maximum:2000};
const selectorText={type:'string',minLength:1,maxLength:1000};
const target={hwnd:num,observation_id:str,index:num,name:selectorText,role:selectorText,automation_id:selectorText,x:num,y:num,risk:{type:'string',enum:['routine','sensitive'],default:'sensitive'},reason:str,observe:{type:'object',properties:{with_image:bool,max_width:{...num,minimum:100,maximum:1400},query:str,max_nodes:nodeCount,interactive_only:bool,delta:bool,settle_ms:settle},additionalProperties:false}};
const tool=(name,description,properties={},required=[])=>({name,description,inputSchema:{type:'object',properties,required,additionalProperties:false}});
export const TOOLS=[
 tool('computer_apps','List desktop apps and opaque window handles. Set include_hidden to discover minimized windows and apps on other virtual desktops; do not confuse them with closed apps.',{include_hidden:bool}),
 tool('computer_grant','Select application instance for this task under the host permission policy. Native identity checks apply; model approval flags are rejected.',{hwnd:num,reason:str},['hwnd','reason']),
 tool('computer_request_access','Ask the human to approve up to 8 apps for this task, one local dialog each. Returns the access tier of each app: full, or click for terminals and IDEs (left click and scroll only). Input goes only to approved apps. Stop revokes every approval.',{hwnds:{type:'array',items:num,minItems:1,maxItems:8},reason:str},['hwnds','reason']),
 tool('computer_snapshot','Observe accessibility controls and screenshot. Returns one-use observation_id. Literal query matches include their child controls, preserving indexes/offscreen state. interactive_only keeps actionable controls; delta returns only changed rows since the last complete read on stable-index hosts. Optional settle_ms waits up to2seconds before reading an animating UI; never repeats input.',{hwnd:num,with_image:bool,max_width:{...num,minimum:100,maximum:1400},zoom:{type:'array',items:num,minItems:4,maxItems:4},max_nodes:nodeCount,query:str,interactive_only:bool,delta:bool,settle_ms:settle,reason:str},['hwnd']),
 tool('computer_move','Move the real pointer to screenshot pixels without clicking; use to hover and inspect.',{...target},['hwnd','observation_id','x','y','reason']),
 tool('computer_click','Click an index, uniquely observed exact name/role/automation_id, or screenshot pixels. Clicks move the real cursor by default; physical:false explicitly requests a semantic action for an indexed control. Names resolve only in the current observation; ambiguity refuses. Pixel clicks always move the cursor; park_cursor:true puts it back where it was after the click, so hover menus close before the next screenshot.',{...target,button:{type:'string',enum:['left','right','middle']},clicks:{...num,minimum:1,maximum:3},physical:bool,park_cursor:bool},['hwnd','observation_id','reason']),
 tool('computer_type','Type up to 400 UTF-16 units into the observed focus/element. For larger text use explicit paste and verify the result.',{...target,text:{...str,maxLength:400}},['hwnd','observation_id','text','reason']),
 tool('computer_paste','Explicit clipboard operation: paste text into the observed editor, then restore saved clipboard formats unless another app changed it. Verify actual contents afterward.',{...target,text:{...str,maxLength:20000}},['hwnd','observation_id','text','reason']),
 tool('computer_set_value','Set an observed field by index or exact unique name/role/automation_id. Supply exactly one of text or numeric value. Inspect the result.',{...target,text:str,value:{type:'number'}},['hwnd','observation_id','reason']),
 tool('computer_key','Press a chord: ctrl+a, enter, tab, etc. Optional index focuses and verifies that control first; otherwise uses current focus. Native sensitive checks apply.',{...target,keys:str,frames:{type:'integer',minimum:0,maximum:16},frame_width:{type:'integer',minimum:160,maximum:800},at:{type:'array',items:{type:'integer'},minItems:1,maxItems:16,description:'Timed burst only: moments in ms for the frames, rising, e.g. 500,2000,3500 (sets the frame count).'},crop:{type:'array',items:num,minItems:4,maxItems:4,description:'Timed burst frames only: x,y,width,height in the pixels of your last full image of this window; each frame shows only that part.'},hold_after_ms:{type:'integer',minimum:1,maximum:60000,description:'Timed burst only (Windows): keep the last segment\'s keys down for this long after the burst, as a hold.'},hud:{type:'array',items:num,minItems:4,maxItems:4,description:'Timed burst frames only: x,y,width,height in the pixels of your last full image of this window; a small inset of that part (a HUD) in each frame.'},read:{type:'array',items:num,minItems:4,maxItems:16,description:'Windows, timed burst frames only: x,y,width,height of 1 to 4 regions (groups of four numbers) in the pixels of your last full image of this window; each frame reports the text read there (speed, gear, lap time). With read the reply leaves out the picture unless sheet is true.'},sheet:{type:'boolean',description:'With read: also send the frame sheet picture.'},listen:{type:'boolean',description:'Windows, timed bursts only: hear the approved app (only its own audio) during the burst. Returns audio: loudness, peak and pitch every 250 ms, plus paths to a spectrogram picture and a WAV.'},record:{type:'boolean',description:'Windows, timed bursts only: film the approved window during the burst to an MP4 (no sound). Returns record: the file path, seconds, frames and size.'},record_fps:{type:'integer',minimum:1,maximum:30,description:'With record: frames a second, default 15.'},record_width:{type:'integer',minimum:320,maximum:1280,description:'With record: largest video width in pixels, default 960.'},pacing:{type:'boolean',description:'Windows, timed bursts only: time each new frame the approved window shows. Returns pacing: avg_ms, avg_fps, low_1pct_fps, worst_ms and over_33ms, measured outside the game and capped by the display refresh.'},first:{type:'string',description:'Timed burst only: one key tapped just before the burst, such as esc to unpause.'},then:{type:'string',description:'Timed burst only: one key tapped right after the burst ends, such as esc to pause the game while you look.'}},['hwnd','observation_id','keys','reason']),
 tool('computer_hold','Windows and macOS: press keys and keep them down after this call returns, for a game (the car keeps driving while you read a sheet). Ends on its deadline (ms, default 20000, max 60000), on release, on any other action except look and a timed burst on the same window (which adopts the keys), on Stop or Esc, when the window loses the keyboard (on macOS, when the app does), and on end. Esc, Win, Alt and Ctrl are refused; on macOS also Cmd, Option, Shift, Fn and Caps Lock.',{...target,keys:str,ms:{type:'integer',minimum:1,maximum:60000}},['hwnd','observation_id','keys','reason']),
 tool('computer_look','Windows and macOS: turn a game\'s camera by dx, dy relative mouse units (-10000 to 10000), spread over ms (0 to 2000) in 8 ms steps. Keys held with computer_hold stay down through it. Stops on Stop or when the window loses the keyboard.',{...target,dx:{type:'integer',minimum:-10000,maximum:10000},dy:{type:'integer',minimum:-10000,maximum:10000},ms:{type:'integer',minimum:0,maximum:2000}},['hwnd','observation_id','reason']),
 tool('computer_reflex','Windows: a bounded local rule loop for games. Several times a second (hz, default 15, achieved rate reported) it reads pixel figures of regions of the window and taps or holds keys, with no model round trip. Rule text: "region X,Y,W,H mean|mean_x|changed <|> VALUE -> tap KEY MS" or "-> hold KEY"; the region is in the pixels of your last full image, VALUE 0 to 1. hold keeps keys down throughout (e.g. w). Ends after ms (15000 max), on Stop, Esc, focus loss or failing captures, and lifts every key.',{...target,rules:{type:'array',minItems:1,maxItems:8,'x-separator':';',description:'On the command line, separate rules with ;',items:{type:'string',maxLength:200}},hold:{type:'string',maxLength:40},ms:{type:'integer',minimum:1,maximum:15000},hz:{type:'integer',minimum:5,maximum:30}},['hwnd','observation_id','rules','ms','reason']),
 tool('computer_release','Let held keys go now. Always allowed, also after a Stop.'),
 tool('computer_scroll','Scroll element or screenshot point. Negative amount scrolls down.',{...target,amount:{...num,minimum:-20,maximum:20},horizontal:bool,into_view:bool},['hwnd','observation_id','reason']),
 tool('computer_drag','Drag real cursor; from/to are screenshot pixels. Or pass points (2-400 [x,y] screenshot points) for one continuous stroke through every point, such as a curve on a canvas.',{...target,from:{type:'array',items:num,minItems:2,maxItems:2},to:{type:'array',items:num,minItems:2,maxItems:2},points:{type:'array',items:{type:'array',items:num,minItems:2,maxItems:2},minItems:2,maxItems:400},steps:{...num,minimum:2,maximum:120},button:str},['hwnd','observation_id','reason']),
 tool('computer_focus','Activate an approved app.',{hwnd:num,reason:str,risk:{type:'string',enum:['routine','sensitive']}},['hwnd','reason']),
 tool('computer_resize_window','Set the client area of an approved, resizable top-level window to an exact size (DPI aware) for responsive-layout checks. On macOS the size applies to the whole window frame (applies_to: window_frame). Refuses windows without a sizing border. Replies with the resulting client size in physical and logical pixels; matched:false means the app enforced its own size limit. Clears old observations and returns fresh state.',{hwnd:num,client_width:{type:'integer',minimum:120,maximum:16384},client_height:{type:'integer',minimum:80,maximum:16384},units:{type:'string',enum:['physical','logical']},reason:str,risk:{type:'string',enum:['routine','sensitive']},observe:target.observe},['hwnd','client_width','client_height','reason']),
 tool('computer_window_state','Minimise, maximise or restore an approved top-level window with the system window command, so custom title bars do not matter. Replies with state_before, state and matched (false means the app kept its state). After minimize nothing is observed; restore it before observing.',{hwnd:num,state:{type:'string',enum:['minimize','maximize','restore']},reason:str,risk:{type:'string',enum:['routine','sensitive']},observe:target.observe},['hwnd','state','reason']),
 tool('computer_fit_window','Explicitly restore and fit an approved window onto its nearest display working area, shrinking only as needed. Clears old observations and returns fresh state. Never moves between virtual desktops.',{hwnd:num,reason:str,risk:{type:'string',enum:['routine','sensitive']},observe:target.observe},['hwnd','reason']),
 tool('computer_close_window','Ask window to close under the host permission policy. Can discard unsaved work.',{hwnd:num,reason:str},['hwnd','reason']),
 tool('computer_clipboard','Explicit clipboard read/write. Explain the data and effect under the host permission policy.',{text:str,reason:str},['reason']),
 tool('computer_launch','Launch an existing GUI application (.exe on Windows, .app on macOS) under the host permission policy. Optional observe returns the first unambiguous visible window of that exact launched PID and executable; never relaunch on observe_pending or verification_error.',{app:str,args:{type:'array',items:str},observe:bool,reason:str},['app','reason']),
 tool('computer_open','Open document/folder with its handler; separate confirmation.',{...target,path:str},['hwnd','observation_id','path','reason']),
 tool('computer_file_dialog','Fill and confirm an ALREADY OPEN native file picker. Use owner hwnd, fresh frame and exact path. entry_method clipboard explicitly uses temporary clipboard-preserving paste for atomic filename entry; keyboard is the compatibility default. Never confirms a mismatched filename.',{...target,path:str,action:{type:'string',enum:['open','save']},entry_method:{type:'string',enum:['keyboard','clipboard']}},['hwnd','observation_id','path','reason']),
 tool('computer_run','Run 1-8 predictable actions or observed waits sequentially. images:"all" returns a screenshot after every step, not only the last. Combined polling budgets are at most30seconds; slow observations can extend actual elapsed time. Stop on first failure or unmet wait; do not replay completed steps. A step with optional:true that is refused before any input (target not found, ambiguous, obscured) or whose wait is not met is reported as skipped and the batch goes on; any other failure still stops it.',{hwnd:num,observation_id:str,save:{type:'string',maxLength:40,description:'Save these steps under this name after they validate.'},macro:{type:'string',maxLength:40,description:'Replay the steps saved under this name instead of steps.'},steps:{type:'array',minItems:1,maxItems:contract.batch_steps,items:{type:'object'}},images:{type:'string',enum:['last','all']},reason:str},['hwnd','observation_id','reason']),
 tool('computer_wait','Wait for expected UI text without repeating input: until waits for text to appear; until_gone waits for text you observed (such as a Cancel or progress label) to disappear, and the text must be visible when the wait starts. Supply exactly one. Optional abort_on strings stop early on a known failure; failures win if success and failure appear together. Do not combine abort_on with query: filtering may hide failures. Returns a fresh observation; with_image controls screenshot capture.',{hwnd:num,until:selectorText,until_gone:selectorText,abort_on:{type:'array',minItems:1,maxItems:8,items:selectorText},timeout_ms:{...num,minimum:100,maximum:30000},query:str,with_image:bool,reason:str},['hwnd','reason']),
 tool('computer_burst','Capture 2-10 screenshots of an approved window at a fixed interval (50-1000 ms), for checking a short animation or transition. Pictures only: no accessibility tree, no input, no observation_id. Windows: add ms (500-15000) to watch for that long with the timed-burst capture options instead: frames (up to 16), at, crop, hud, read, listen, record and pacing work as on a key burst, but nothing is pressed, the window need not be in front and no observation is used up.',{hwnd:num,ms:{type:'integer',minimum:500,maximum:15000},frames:{...num,minimum:0,maximum:16},interval_ms:{...num,minimum:50,maximum:1000},max_width:{...num,minimum:100,maximum:1400},sheet:bool,reason:str},['hwnd','reason']),
 tool('computer_record_human','Windows: record the person playing a moment in an approved window, without sending input, and return it as a timed burst in keys that computer_key can replay (keys and, if the person uses one, a controller as pad. controls). The person approves each recording on the local card, then plays; the bar shows that a recording is running. You choose the length: ends at ms (1000 to 600000, default 10000), after idle_end_ms (500 to 60000, default 2000) without a change, when the window loses focus, or on Esc. Esc, Win, Alt and Ctrl are never recorded. Add frames, at, crop, hud, read, listen, record or pacing to capture the same play as a timed burst does, timed from the start of the recording; a recording that captures is held to 60000 ms.',{...target,ms:{...num,minimum:1000,maximum:600000},idle_end_ms:{...num,minimum:500,maximum:60000}},['hwnd','observation_id','reason']),
 tool('computer_watch','Wait, without sending input, until part of an approved window visibly changes (a region given as x,y,width,height in the pixels of your last full image of that window, or the whole window). Returns changed, after_ms and a fresh observation when it changed.',{hwnd:num,region:{type:'array',items:num,minItems:4,maxItems:4},timeout_ms:{...num,minimum:100,maximum:30000},threshold:{...num,minimum:1,maximum:255},with_image:bool,max_width:{...num,minimum:100,maximum:1400},reason:str},['hwnd','reason']),
 tool('computer_wait_change','Wait for the accessible text tree to differ from a fresh observation. Returns a fresh text-only observation. A change is not proof of success, and pixel-only changes may be invisible.',{hwnd:num,observation_id:str,timeout_ms:{...num,minimum:100,maximum:30000},reason:str},['hwnd','observation_id','reason']),
 tool('computer_feedback','Record an agent-observed concern as bounded, unverified local metadata. Automatic GitHub submission requires the installation reporting preference and authentication. No free text, screenshots, paths or task content are accepted.',{category:{type:'string',enum:['cursor_visual','focus','observation','workflow','performance','missing_capability','unexpected_pause','other']},operation:{type:'string',enum:['observe','click','type','scroll','drag','keyboard','launch','wait','update','other']},evidence:{type:'string',enum:['suspected','observed','reproduced']}},['category','operation','evidence']),
 tool('computer_end','Finish normally; no Antigravity restart needed.'),
 tool('computer_controls','Explicitly show local controls so the human has Stop. Showing controls never grants an app or sends input.'),
 tool('computer_ready','Start a task: check readiness and reveal local controls once. Pass the session_handle from your previous ready in this conversation so approved apps are not asked again; omit it in a new conversation. Follow next_action.',{session_handle:{type:'string',maxLength:64}}),
 tool('computer_stop','Stop: halt input at once, release inputs, end the task and revoke app approvals. Report and wait for the human; never retry immediately.'),
 tool('computer_status','Read status without permission prompts or screenshots.')
];
// A watch (burst with ms) and a recording of the person take the same
// capture options as a timed key burst (#213).
{const key=TOOLS.find(x=>x.name==='computer_key').inputSchema.properties;for(const name of ['computer_burst','computer_record_human']){const p=TOOLS.find(x=>x.name===name).inputSchema.properties;for(const k of ['at','crop','hud','read','listen','record','record_fps','record_width','pacing'])p[k]=key[k];if(name==='computer_record_human'){p.frames=key.frames;p.sheet=key.sheet;}}}
// optional:true run steps may be skipped only when the runtime refused them
// before sending anything and kept the frame (runtime.mjs UNSENT_REFUSALS and
// NO_INPUT_REFUSALS): a missing, ambiguous or covered target. Argument mistakes
// and every uncertain outcome still stop the batch.
const OPTIONAL_SKIPPABLE=new Set(['target_not_observed','ambiguous_observed_target','obscured','hud_target_obscured','pointer_outside_window']);
const OPS={computer_move:'move',computer_click:'click',computer_type:'type',computer_paste:'paste',computer_key:'key',computer_hold:'hold',computer_look:'look',computer_reflex:'reflex',computer_record_human:'record_human',computer_scroll:'scroll',computer_drag:'drag',computer_focus:'focus',computer_fit_window:'fit_window',computer_resize_window:'resize_window',computer_window_state:'window_state',computer_close_window:'close_window',computer_set_value:'set_value',computer_clipboard:'clipboard',computer_open:'open',computer_file_dialog:'file_dialog'};
// Schema and argument errors are raised before any input is sent, so they carry
// bad_arguments and route to fix_arguments_and_retry instead of diagnostics.
export function validate(name,args){
 try{validateArgs(name,args);}catch(e){if(!e.code)e.code='bad_arguments';throw e;}
}
function validateArgs(name,args){
 const s=TOOLS.find(t=>t.name===name)?.inputSchema;if(!s)throw new Error('Unknown tool');
 const visit=(t,v,k)=>{
  if(t.type==='integer'&&!Number.isSafeInteger(v))throw new Error(k+' must be integer');
  if((t.type==='integer'||t.type==='number')&&(!Number.isFinite(v)||(t.minimum!=null&&v<t.minimum)||(t.maximum!=null&&v>t.maximum)))throw new Error(k+' is outside the allowed range'+(t.minimum!=null&&t.maximum!=null?' ('+t.minimum+' to '+t.maximum+')':t.minimum!=null?' (at least '+t.minimum+')':t.maximum!=null?' (at most '+t.maximum+')':'')+'; no input was sent');
  if(t.type==='string'&&typeof v!=='string')throw new Error(k+' must be text');
  if(t.type==='string'&&t.maxLength!=null&&v.length>t.maxLength)throw new Error(k+' exceeds the allowed length');
  if(t.type==='string'&&t.minLength&&v.trim().length<t.minLength)throw new Error(k+' is empty');
  if(t.type==='boolean'&&typeof v!=='boolean')throw new Error(k+' must be boolean');
  if(t.type==='array'&&(!Array.isArray(v)||(t.maxItems&&v.length>t.maxItems)||(t.minItems&&v.length<t.minItems)))throw new Error('Invalid '+k);
  if(t.enum&&!t.enum.includes(v))throw new Error('Invalid '+k);
  if(t.type==='array'&&t.items)v.forEach((item,i)=>visit(t.items,item,`${k}[${i}]`));
  if(t.type==='object'){
   if(!v||typeof v!=='object'||Array.isArray(v))throw new Error(k+' must be an object');
   for(const key of t.required||[])if(!Object.hasOwn(v,key))throw new Error('Required field: '+k+'.'+key);
   for(const [key,value] of Object.entries(v)){
    if(t.additionalProperties===false&&!Object.hasOwn(t.properties||{},key))throw new Error('Unsupported field: '+k+'.'+key);
    if(t.properties?.[key])visit(t.properties[key],value,k+'.'+key);
   }
  }
 };
 visit(s,args,'arguments');
 if(name==='computer_wait'&&Object.hasOwn(args,'until')===Object.hasOwn(args,'until_gone'))throw new Error('Supply exactly one of until or until_gone; no input was sent.');
 if(name==='computer_wait'&&args.abort_on?.length&&args.query?.trim())throw new Error('A query can hide failure labels. Omit query when using abort_on; no input was sent.');
 if(name==='computer_set_value'&&(Object.hasOwn(args,'text')===Object.hasOwn(args,'value')))throw new Error('Supply exactly one of text or value');
 const pixel=Object.hasOwn(args,'x')||Object.hasOwn(args,'y');
 const named=['name','role','automation_id'].some(k=>Object.hasOwn(args,k));
 if(pixel&&(!Object.hasOwn(args,'x')||!Object.hasOwn(args,'y')))throw new Error('Supply both x and y for a pixel target');
 if(pixel&&Object.hasOwn(args,'index'))throw new Error('Supply an accessibility index or screenshot coordinates, not both');
 if(named&&(pixel||Object.hasOwn(args,'index')))throw new Error('Do not mix exact observed names with index or pixel targeting');
 if(['computer_click','computer_scroll','computer_set_value'].includes(name)&&!pixel&&!named&&!Object.hasOwn(args,'index'))throw new Error('Supply an observed index, unique exact name/role/id, or allowed screenshot coordinates');
 if(name==='computer_set_value'&&pixel)throw new Error('Set value requires an observed accessible control');
 if(name==='computer_move'&&named)throw new Error('Move uses screenshot coordinates');
 if(name==='computer_drag'&&(pixel||named||Object.hasOwn(args,'index')))throw new Error('Drag uses only from/to screenshot coordinates');
}
export async function call(r,name,a){
 if(r)r.callsInFlight=(r.callsInFlight||0)+1;
 let result;try{result=await callTool(r,name,a);}finally{if(r)r.callsInFlight--;}
 // Keys held between calls: the reply says what is still held, and a hold
 // that ended since the last reply (deadline, Stop, focus) is reported once.
 if(result&&typeof result==='object'&&!Array.isArray(result)&&r?.driver){
  // Actions answer {result:{holding,...}}; release answers at the top level.
  const native=result.result&&typeof result.result==='object'?result.result:result;
  if(native.holding&&typeof native.holding==='object'){r.driver.holding={...native.holding,until:Date.now()+(Number(native.holding.ms_left)||0)};r.armHoldBackstop?.(native.holding);}
  const ended=r.driver.holdReleased;if(ended&&name!=='computer_status'){result.hold_released=ended;r.driver.holdReleased=null;}
  if(OPS[name]&&OPS[name]!=='hold'&&r.driver.holding&&!native.holding)r.driver.holding=null;
 }
 return result;
}
async function callTool(r,name,a){
 validate(name,a);
 if(name==='computer_status')return r.status();
 if(name==='computer_controls')return r.showControls();
 if(name==='computer_ready')return r.ready(a);
 if(name==='computer_apps'){
  const windows=(await r.driver.call('list_apps',{include_hidden:a.include_hidden===true})).result.windows.filter(w=>![r.guardian.pid,r.driver.info?.pid,process.pid,process.ppid].includes(w.pid));
  // The stale refusal tells the agent to run apps once. A handle apps lists
  // again is usable again: its next use still re-checks identity against the
  // process it was first seen with, so a reused handle stays refused.
  for(const w of windows)r.staleHandles?.delete(Number(w.hwnd));
  return {windows};
 }
 if(name==='computer_grant')return {approved:await r.grant(a.hwnd,a.reason)};
 if(name==='computer_request_access')return r.requestAccess(a);
 if(name==='computer_snapshot')return r.observe(a);
 if(name==='computer_wait')return r.wait(a);
 if(name==='computer_wait_change')return r.waitChange(a);
 if(name==='computer_burst')return r.burst(a);
 if(name==='computer_watch')return r.watch(a);
 if(name==='computer_feedback')return r.feedback(a);
 if(name==='computer_end')return r.finish();
 if(name==='computer_stop')return r.stop();
 if(name==='computer_release')return r.release();
 if(name==='computer_launch')return r.launch(a);
 if(name==='computer_run'){
  const macroDir=r.macroDir||path.join(dataDir(),'macros');
  if(a.macro!=null&&a.steps!=null)throw Object.assign(Error('Give steps or macro, not both. No input was sent.'),{code:'bad_arguments'});
  if(a.macro!=null)a={...a,steps:loadMacro(macroDir,a.macro)};
  if(!Array.isArray(a.steps))throw Object.assign(Error('run needs steps or a saved macro. No input was sent.'),{code:'bad_arguments'});
  if(a.macro!=null)validate(name,a);
  // Validate the whole plan before sending the first input. A typo in step8
  // must not execute steps1-7 and then throw away their delivery evidence.
  // A step that fails validation reports which step and why, with a code the
  // agent can act on, instead of a bare refusal.
  const invalid=(e,i,kind)=>Object.assign(e,{code:e.code||'invalid_steps',message:(i!=null?`Step ${i+1}${kind?' ('+kind+')':''}: `:'')+e.message.replace(/\s*No input was sent\.?$/i,'').replace(/([^.!?])$/,'$1.')+' No input was sent.'});
  let plan;try{plan=a.steps.map(({kind,optional,...rest},i)=>{try{
   if(optional!==undefined&&typeof optional!=='boolean')throw new Error('optional must be true or false.');
   const n='computer_'+kind;if(!OPS[n]&&!['computer_wait','computer_wait_change'].includes(n))throw new Error('Unsupported batch step '+kind);
   if(kind==='record_human')throw new Error('record_human records a person and cannot be a batch step; call it on its own.');
   const properties=TOOLS.find(t=>t.name===n).inputSchema.properties;
   if(!Object.hasOwn(properties,'hwnd'))throw new Error('Batch steps must target their owner window; use explicit paste for text instead of a window-free clipboard step.');
   if(Object.hasOwn(rest,'hwnd')||Object.hasOwn(rest,'observation_id'))throw new Error('Batch steps cannot replace the owner window or frame.');
   const args={hwnd:a.hwnd,reason:a.reason,...rest};
   const framed=Object.hasOwn(properties,'observation_id');if(framed)args.observation_id=a.observation_id;
   // A pixel step (move, drag or x/y) needs a screenshot of the frame it acts
   // on, so the step before it captures one automatically.
   const following=a.steps[i+1],nextPixel=!!following&&(['move','drag'].includes(following.kind)||Object.hasOwn(following,'x')||Object.hasOwn(following,'y'));
   // The CLI always sends an explicit with_image, so a following pixel step
   // must override it; an extra capture is always safe.
   if(properties.observe)args.observe={with_image:i===a.steps.length-1,...rest.observe,...(nextPixel||a.images==='all'?{with_image:true}:{})};
   // Between two strokes of one chain, the hand-off frame is never shown to the
   // model; it only carries fresh geometry and the occlusion-checked capture for
   // the next pixel step. The post-drag paint settle buys nothing there, so skip
   // it. Every other step, the last step and an explicit settle_ms keep it.
   const pureFollowing=nextPixel&&!['index','name','role','automation_id'].some(k=>Object.hasOwn(following,k));
   if(kind==='drag'&&pureFollowing&&properties.observe&&!Object.hasOwn(rest.observe||{},'settle_ms'))args.observe.settle_ms=0;
   validate(n,args);return {kind,n,args,framed,optional:optional===true};
  }catch(e){throw invalid(e,i,kind);}});
  const waitBudget=plan.filter(step=>['computer_wait','computer_wait_change'].includes(step.n)).reduce((sum,step)=>sum+(step.args.timeout_ms??15000),0);
  if(waitBudget>contract.batch_wait_ms)throw new Error('Combined batch waits must not exceed30seconds.');
  for(let i=0;i<plan.length;i++)if(['computer_wait','computer_wait_change'].includes(plan[i].n)){
   const next=plan[i+1];
   const needsImage=!!next&&(['computer_move','computer_drag'].includes(next.n)||Object.hasOwn(next.args,'x')||Object.hasOwn(next.args,'y'));
   if(needsImage)throw invalid(new Error('A pixel action cannot use an unseen batch observation. End the batch, inspect a fresh screenshot, then act.'),i+1,plan[i+1].kind);
   if(plan[i].n==='computer_wait'&&!Object.hasOwn(plan[i].args,'with_image'))plan[i].args.with_image=a.images==='all'||!next;
  }
  }catch(e){throw e.code?e:invalid(e);}
  // Saved once the whole plan validates, before its first input.
  // A saved plan never keeps the user's text on disk.
  if(a.save!=null){const text=a.steps.findIndex(st=>['type','paste','set_value','clipboard','paste_files'].includes(st.kind));if(text>=0)throw Object.assign(Error(`Step ${text+1} (${a.steps[text].kind}) carries text, which a saved macro does not keep. Save the plan without it. No input was sent.`),{code:'bad_arguments'});saveMacro(macroDir,a.save,a.steps);}
  const completed=[];let last=null,lastGood=null;let observation=a.observation_id;
  // Keep the last tree the model actually saw so a final-step delta diffs
  // against pre-batch state instead of an unseen intermediate step.
  const savedTree=r?.lastTrees?.get(a.hwnd);
  const skip=(i,kind,code)=>completed.push({index:i,kind,ok:false,optional_skipped:true,code});
  for(let i=0;i<plan.length;i++){
   const {kind,n,args,framed,optional}=plan[i];
   if(i===plan.length-1&&args.observe?.delta===true&&savedTree)r.lastTrees.set(a.hwnd,savedTree);
   try{
    last=await call(r,n,framed?{...args,observation_id:observation}:args);
    if(!last||typeof last!=='object'||Array.isArray(last))return {ok:false,delivery_unknown:true,error:{code:'input_outcome_unknown',message:'The step returned no usable result. Inspect the app; do not replay it.'},completed,failed_index:i,skipped:plan.length-i-1,observe_before_continuing:true};
    if(last.ok===false&&optional&&last.delivery_unknown!==true&&last.input_completed!==true&&OPTIONAL_SKIPPABLE.has(last.error?.code)){skip(i,kind,last.error.code);continue;}
    if(last.ok===false){
     const error=last.error&&typeof last.error==='object'&&!Array.isArray(last.error)&&typeof last.error.code==='string'
      ?last.error:{code:'batch_step_failed',message:'The step reported failure. Inspect the app before continuing.'};
     const framed=error.code==='wait_label_not_observed'&&typeof last.metadata?.observation_id==='string';
     return {...last,ok:false,error,completed,failed_index:i,skipped:plan.length-i-1,...(framed?{}:{observe_before_continuing:true})};
    }
    // images:"all" keeps each step's screenshot so the state between steps can be shown (#53).
    const stepImage=a.images==='all'&&i<plan.length-1&&last.image&&typeof last.image==='object'?{image:last.image}:{};
    completed.push({index:i,kind,ok:true,...stepImage,...(['computer_wait','computer_wait_change'].includes(n)&&last.wait_metrics?{wait_metrics:last.wait_metrics}:{})});
    if(last.verification_error)return {...last,batch:{completed,failed_index:i,skipped:plan.length-i-1,phase:'verification'}};
    if(optional&&(n==='computer_wait'&&!last.matched&&!last.aborted||n==='computer_wait_change'&&!last.changed)&&!last.incomplete&&typeof last.metadata?.observation_id==='string'){completed.pop();skip(i,kind,n==='computer_wait'?'wait_condition_timeout':'wait_change_timeout');observation=last.metadata.observation_id;lastGood=last;continue;}
    if(n==='computer_wait'&&!last.matched){
     completed.pop();return {...last,ok:false,verification_error:{code:last.aborted?'wait_failure_observed':last.incomplete?'wait_observation_incomplete':'wait_condition_timeout',message:last.aborted?'A known failure was observed. Inspect the returned state; do not replay prior steps.':last.incomplete?'The accessible tree was incomplete; inspect the returned state before continuing. Do not replay prior steps.':'Expected observed text was not found. Inspect the returned state; do not replay prior steps.'},batch:{completed,failed_index:i,skipped:plan.length-i-1,phase:'wait'}};
    }
    if(n==='computer_wait_change'&&!last.changed){
     completed.pop();return {...last,ok:false,verification_error:{code:last.incomplete?'wait_observation_incomplete':'wait_change_timeout',message:last.incomplete?'The accessible tree was incomplete; inspect the returned state before continuing. Do not replay prior steps.':'No accessible tree change was observed. Inspect the returned state; do not replay prior steps.'},batch:{completed,failed_index:i,skipped:plan.length-i-1,phase:'wait'}};
    }
    observation=last.metadata?.observation_id;lastGood=last;
   }catch(e){
    if(optional&&e.delivery_unknown!==true&&e.input_completed!==true&&OPTIONAL_SKIPPABLE.has(e.code)){skip(i,kind,e.code);continue;}
    return {ok:false,completed,failed_index:i,skipped:plan.length-i-1,...(safeWaitMetrics(e.wait_metrics)?{wait_metrics:safeWaitMetrics(e.wait_metrics)}:{}),...(e.delivery_unknown===true||e.code==='input_outcome_unknown'?{delivery_unknown:true}:{}),error:{code:e.code||'batch_step_failed',message:e.message,...(e.hint?{hint:e.hint}:{})},observe_before_continuing:true};}
  }
  // A skipped step kept the frame, so the last good reply still describes the window.
  const skippedOptional=completed.filter(c=>c.optional_skipped).length;
  if(!lastGood)lastGood=await call(r,'computer_snapshot',{hwnd:a.hwnd,reason:a.reason,with_image:a.images==='all'});
  return {...lastGood,batch:{completed,skipped:0,...(skippedOptional?{optional_skipped:skippedOptional}:{})}};
 }
 return r.action(OPS[name],a);
}
// Step images from images:"all" go out as their own image blocks, in order,
// with only their geometry left in the text (#53).
function stepImages(clean){
 const blocks=[];
 for(const key of ['batch','']){
  const holder=key?clean[key]:clean;if(!holder||!Array.isArray(holder.completed))continue;
  const steps=holder.completed.map(step=>{
   if(!step?.image?.data)return step;
   blocks.push({type:'image',data:step.image.data,mimeType:step.image.mime||'image/jpeg'});
   return {...step,image:{width:step.image.width,height:step.image.height,source:step.image.source,scale:step.image.scale,client:step.image.client}};
  });
  if(key)clean[key]={...holder,completed:steps};else clean.completed=steps;
 }
 return blocks;
}
export function content(v){
 const image=v?.image;const clean={...v};const steps=stepImages(clean);
 // A contact sheet already shows every frame; send it instead of each one.
 if(Array.isArray(clean.images)){for(const shot of clean.images)if(shot?.data&&!v?.sheet?.data)steps.push({type:'image',data:shot.data,mimeType:shot.mime||'image/jpeg'});clean.images=clean.images.map(shot=>({width:shot?.width,height:shot?.height,source:shot?.source,scale:shot?.scale,at_ms:shot?.at_ms}));}
 if(v?.metadata){
  clean.metadata={...v.metadata};
  // The rendered tree already contains the observation-scoped control indexes.
  // Avoid sending the same accessibility hierarchy twice on every action.
  if(clean.metadata.tree)delete clean.metadata.elements;
  delete clean.metadata.image;
 }
 if(image)clean.image={width:image.width,height:image.height,source:image.source,scale:image.scale,client:image.client};
 const sheet=v?.sheet?.data?v.sheet:null;if(sheet)clean.sheet={width:sheet.width,height:sheet.height,cells:sheet.cells,view_only:true};
 // Audio files are paths for the agent to open when it wants them, never inline.
 for(const k of ['audio_spectrogram','audio_wav'])if(clean[k]?.data){const {data,...rest}=clean[k];clean[k]={...rest,not_saved:true};}
 return [{type:'text',text:JSON.stringify(clean)},...steps,...(sheet?[{type:'image',data:sheet.data,mimeType:sheet.mime||'image/jpeg'}]:[]),...(image?.data?[{type:'image',data:image.data,mimeType:image.mime||'image/jpeg'}]:[])];
}
