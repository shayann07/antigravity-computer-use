import test from 'node:test';import assert from 'node:assert/strict';import {EventEmitter} from 'node:events';
import fs from 'node:fs';
import {Runtime} from '../server/runtime.mjs';
import {accessRefusal,ACCESS} from '../server/policy.mjs';
import {TOOLS} from '../server/desktop-tools.mjs';

function runtime(result){
 const guardian=new EventEmitter();guardian.messages=[];guardian.send=m=>{guardian.messages.push(m);return true;};guardian.request=async()=>({state:'idle',controls_visible:true});
 guardian.prompt=async()=>({allowed:true});
 const calls=[];const w={hwnd:5,pid:20,started:'s',path:'C:/x/mspaint.exe',process:'mspaint',title:'Paint'};
 const driver={epoch:1,info:{pid:999},async abort(){},async call(op,payload){calls.push({op,payload});if(op==='authorize')return {result:{sensitive:false}};if(op==='list_apps')return {result:{windows:[w]}};return {result};}};
 const r=new Runtime({guardian,driver,sessions:{register(){},close(){},async withInput(_o,_t,run){return run();}}});

 r.state='active';r.token='t';r.deadline=Date.now()+10000;r.grant=async()=>w;
 return {r,calls};
}

test('window_state is a click-tier tool with a fixed set of states',()=>{
 assert.equal(accessRefusal(ACCESS.CLICK,'window_state',{}),null);
 const tool=TOOLS.find(t=>t.name==='computer_window_state');
 assert.ok(tool);
 assert.deepEqual(tool.inputSchema.properties.state.enum,['minimize','maximize','restore']);
 assert.deepEqual(tool.inputSchema.required,['hwnd','state','reason']);
});

test('an unknown state is refused before any window change',async()=>{
 const {r,calls}=runtime({});
 try{
  await assert.rejects(r.action('window_state',{hwnd:5,state:'fullscreen',reason:'fixture'}),e=>e.code==='bad_arguments');
  assert.equal(calls.filter(c=>c.op==='window_state').length,0);
 }finally{try{fs.unlinkSync(r.guardFile);}catch{}}
});

test('macOS passes maximise and resize to the native host instead of refusing them',async()=>{
 const platform=Object.getOwnPropertyDescriptor(process,'platform');
 Object.defineProperty(process,'platform',{value:'darwin'});
 try{
  for(const [op,args] of [['window_state',{state:'maximize'}],['resize_window',{client_width:800,client_height:600}]]){
   const {r,calls}=runtime({state_before:'normal',state:'maximized',requested:'maximized',matched:true});
   try{await r.action(op,{hwnd:5,reason:'fixture',...args});}catch(e){assert.notEqual(e.code,'unsupported_action',op);}
   finally{try{fs.unlinkSync(r.guardFile);}catch{}}
   assert.equal(calls.filter(c=>c.op===op).length,1,op);
  }
 }finally{Object.defineProperty(process,'platform',platform);}
});

test('minimise clears old frames, needs no observation and asks for a restore before observing',async()=>{
 const {r,calls}=runtime({state_before:'normal',state:'minimized',requested:'minimize',matched:true});
 r.frames.set('old',{at:Date.now(),hwnd:5});r.windowFailures=new Map([[5,{code:'window_minimized'}]]);
 try{
  const out=await r.action('window_state',{hwnd:5,state:'minimize',reason:'fixture'});
  assert.equal(out.next_action,'restore_before_observing');
  assert.equal(out.input_completed,true);assert.equal(out.verification_required,false);
  assert.equal(r.frames.size,0);assert.equal(r.windowFailures.has(5),false);
  const sent=calls.find(c=>c.op==='window_state');
  assert.equal(sent.payload.state,'minimize');assert.equal(sent.payload.hwnd,5);
  assert.equal('reason' in sent.payload,false);
 }finally{try{fs.unlinkSync(r.guardFile);}catch{}}
});

test('a minimise the window did not take is reported as unverified',async()=>{
 const {r}=runtime({state_before:'normal',state:'minimized',requested:'minimize',matched:false});
 try{
  const out=await r.action('window_state',{hwnd:5,state:'minimize',reason:'fixture'});
  assert.equal(out.verification_required,true);
 }finally{try{fs.unlinkSync(r.guardFile);}catch{}}
});

test('a fixed-size window gets a keep-size step, not diagnostics',async()=>{
 const {recoveryAdvice}=await import('../server/recovery.mjs');const {RECOVERY_GUIDE}=await import('../server/recovery-guide.mjs');
 for(const code of ['window_not_maximizable','window_not_resizable']){
  const advice=recoveryAdvice({error:{code}});
  assert.equal(advice.next_action,'keep_window_size',code);assert.equal(advice.replay_allowed,false);
 }
 assert.equal(RECOVERY_GUIDE.keep_window_size.actor,'agent');
});
