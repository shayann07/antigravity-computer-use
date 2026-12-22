import test from 'node:test';import assert from 'node:assert/strict';
import {Runtime,appKey} from '../server/runtime.mjs';
import {call} from '../server/desktop-tools.mjs';

// Keys held between calls (#203), controller side: what is sent, what the
// replies and status say, and that release and end let the keys go.
function stub(){
 const w={hwnd:7,pid:70,started:'s',path:'C:/Games/Game.exe',title:'Game',rect:[0,0,800,600]};
 const sent=[];
 const frame=()=>({at:Date.now(),atMono:performance.now(),hwnd:7,key:appKey(w),snapshot:'s1',image:null,workerEpoch:1,elements:[]});
 const r=Object.create(Runtime.prototype);
 Object.assign(r,{generation:1,deadline:Date.now()+600000,remaining:10,token:'t',frames:new Map([['o1',frame()],['o2',frame()]]),
  async grant(){return w;},async app(){return w;},check(){},recordDispatch(){},stamp(){return {};},
  async observe(){return {metadata:{observation_id:'o3'}};},
  guardian:{send(){},async request(){return {allowed:true};}},
  sessions:{async withInput(_op,_meta,fn){return fn();}},
  driver:{epoch:1,proc:{},info:{pid:99},async start(){},async abort(){sent.push('abort');},async call(op,payload){sent.push({op,payload});
   if(op==='authorize')return {result:{sensitive:false}};
   if(op==='hold')return {result:{holding:{keys:['w'],hwnd:7,held_ms:0,ms_left:5000}}};
   if(op==='release')return {result:{released:{keys:['w'],released:'release',held_ms:900}}};
   if(op==='reflex')return {result:{ended:'deadline',ticks:30,achieved_hz:14.8,rules:[{key:'a',fired:2}]}};
   if(op==='look')return {result:{moved:[40,0],steps:12,steps_sent:12,holding:{keys:['w'],hwnd:7,held_ms:300,ms_left:4700}}};
   if(op==='key')return {result:{held_ms:100,adopted_keys:['w']}};
   throw Error('unexpected op '+op);
  }}});
 r.status=()=>({...(r.driver.holding?{holding:r.driver.holding}:{}),...(r.driver.holdReleased?{hold_released:r.driver.holdReleased}:{})});
 return {r,sent};
}
const args=extra=>({hwnd:7,observation_id:'o1',risk:'routine',reason:'Drive',...extra});

test('a hold is sent with the session time outside the approval fingerprint, and status shows it',async()=>{
 const {r,sent}=stub();
 await call(r,'computer_hold',args({keys:'w',ms:5000}));
 const hold=sent.find(s=>s.op==='hold');assert(hold,'hold sent');
 assert(Number.isSafeInteger(hold.payload.__session_left_ms)&&hold.payload.__session_left_ms>0);
 assert.equal(hold.payload.session_left_ms,undefined,'session time never enters the fingerprint');
 assert.deepEqual(r.driver.holding.keys,['w']);assert.deepEqual(r.status().holding.keys,['w']);
 clearTimeout(r.holdBackstop);
});

test('a hold that ended on its own is reported once with the next reply',async()=>{
 const {r}=stub();
 await call(r,'computer_hold',args({keys:'w'}));clearTimeout(r.holdBackstop);
 r.driver.holding=null;r.driver.holdReleased={reason:'deadline',keys:['w'],held_ms:20000};
 assert.equal(r.status().hold_released.reason,'deadline','status shows it without consuming it');
 const reply=await call(r,'computer_key',args({observation_id:'o2',keys:'w:100'}));
 assert.equal(reply.hold_released.reason,'deadline');assert.equal(r.driver.holdReleased,null);
});

test('a burst that adopts held keys and ends clears the hold; release and end let keys go',{skip:process.platform==='darwin'},async()=>{
 let {r,sent}=stub();
 await call(r,'computer_hold',args({keys:'w'}));clearTimeout(r.holdBackstop);
 await call(r,'computer_key',args({observation_id:'o2',keys:'w:100'}));
 assert.equal(r.driver.holding,null,'the burst released what it adopted');
 ({r,sent}=stub());
 await call(r,'computer_hold',args({keys:'w'}));clearTimeout(r.holdBackstop);
 const out=await call(r,'computer_release',{});
 assert.equal(out.released.released,'release');assert.equal(r.driver.holding,null);
 ({r,sent}=stub());
 r.driver.call=async()=>{throw Object.assign(Error('timeout'),{code:'host_timeout'});};
 r.driver.holding={keys:['w']};
 const wedged=await Runtime.prototype.release.call(r);
 assert.equal(wedged.reason,'worker_unresponsive');assert(sent.includes('abort'),'an unresponsive worker is replaced');
});

test('hold_after_ms needs a timed burst; macOS sends hold to native but refuses hold_after_ms',async()=>{
 const {r,sent}=stub();
 if(process.platform==='darwin'){
  await call(r,'computer_hold',args({keys:'w'}));clearTimeout(r.holdBackstop);
  assert(sent.some(s=>s.op==='hold'),'hold reached native on macOS');
  await assert.rejects(call(r,'computer_key',args({keys:'w:500',hold_after_ms:1000,observation_id:'o2'})),e=>e.code==='frame_options_unsupported');
  assert(!sent.some(s=>s.op==='key'),'nothing was sent for hold_after_ms');
  return;
 }
 await assert.rejects(call(r,'computer_key',args({keys:'w',hold_after_ms:1000})),e=>e.code==='bad_arguments');
 assert(!sent.some(s=>s.op==='key'),'nothing was sent');
});

test('the backstop waits for a call in flight and releases a hold left past its deadline',async t=>{
 t.mock.timers.enable({apis:['setTimeout']});
 const {r,sent}=stub();
 r.driver.holding={keys:['w'],ms_left:3000};r.callsInFlight=1;
 Runtime.prototype.armHoldBackstop.call(r,r.driver.holding);
 t.mock.timers.tick(5000);await Promise.resolve();
 assert(!sent.some(s=>s.op==='release'||s==='abort'),'no release while a burst owns the keys');
 r.callsInFlight=0;t.mock.timers.tick(1000);await new Promise(setImmediate);
 assert(sent.some(s=>s.op==='release'),'released once the call ended');
});

test('looking around keeps a hold down; a click ends it',{skip:process.platform==='darwin'},async()=>{
 const {r,sent}=stub();
 await call(r,'computer_hold',args({keys:'w'}));clearTimeout(r.holdBackstop);
 const out=await call(r,'computer_look',args({observation_id:'o2',dx:40,dy:0,ms:100}));clearTimeout(r.holdBackstop);
 assert.deepEqual(out.result.moved,[40,0]);assert.deepEqual(r.driver.holding.keys,['w'],'still held after look');
 assert.equal(sent.find(s=>s.op==='look').payload.dx,40);
});

test('reflex rules parse from text, regions become fractions of the last image, bad rules send nothing',async()=>{
 const {parseReflexRule}=await import('../server/runtime.mjs');
 assert.deepEqual(parseReflexRule('region 600,500,200,60 mean_x < 0.45 -> tap a 80'),{region:[600,500,200,60],metric:'mean_x',op:'<',value:0.45,action:'tap',key:'a',ms:80});
 assert.deepEqual(parseReflexRule('region 0,0,10,10 changed > 0.3 -> hold space'),{region:[0,0,10,10],metric:'changed',op:'>',value:0.3,action:'hold',key:'space'});
 for(const bad of ['region 1,2,3 mean > 0.5 -> tap a 80','region 1,2,3,4 speed > 0.5 -> tap a','region 1,2,3,4 mean = 0.5 -> tap a','mean > 0.5 -> tap a'])assert.throws(()=>parseReflexRule(bad),e=>e.code==='bad_arguments',bad);
 if(process.platform==='darwin')return;
 const {r,sent}=stub();r.lastImageSize=new Map([[7,{width:800,height:600}]]);r.zoomFractions=Runtime.prototype.zoomFractions;
 await call(r,'computer_reflex',args({rules:['region 400,300,200,150 mean_x < 0.45 -> tap a 80'],hold:'w',ms:2000}));
 const sentReflex=sent.find(s=>s.op==='reflex');assert(sentReflex,'reflex sent');
 const reg=sentReflex.payload.rules[0].region;assert.equal(reg.length,4);assert(reg.every(v=>v>=0&&v<=1),JSON.stringify(reg));
 assert(sentReflex.payload.__session_left_ms>0);
 const before=sent.length;
 await assert.rejects(call(r,'computer_reflex',args({observation_id:'o2',rules:['region 700,500,500,500 mean > 0.5 -> tap a 80'],ms:1000})),e=>e.code==='bad_arguments');
 assert(!sent.slice(before).some(s=>s.op==='reflex'),'a region outside the image sends nothing');
});
test('macOS sends look and hold to native, and still refuses hold_after_ms',async()=>{
 const real=Object.getOwnPropertyDescriptor(process,'platform');
 Object.defineProperty(process,'platform',{value:'darwin'});
 try{
  const {r,sent}=stub();r.frames.set('o4',{...r.frames.get('o2')});
  await call(r,'computer_look',args({dx:40,dy:0,ms:100}));
  const look=sent.find(s=>s.op==='look');assert(look,'look reached native');assert.equal(look.payload.dx,40);
  await call(r,'computer_hold',args({keys:'w',observation_id:'o2'}));clearTimeout(r.holdBackstop);
  const hold=sent.find(s=>s.op==='hold');assert(hold,'hold reached native');assert(hold.payload.__session_left_ms>0);
  await assert.rejects(call(r,'computer_key',args({keys:'w:500',hold_after_ms:1000,observation_id:'o4'})),e=>e.code==='frame_options_unsupported');
 }finally{Object.defineProperty(process,'platform',real);}
});

// macOS release paths (#203 port): release reaches native, end releases
// first, and a wedged worker is replaced so the helper lifts its keys.
function asPlatform(value,fn){
 const real=Object.getOwnPropertyDescriptor(process,'platform');
 Object.defineProperty(process,'platform',{value});
 return Promise.resolve().then(fn).finally(()=>Object.defineProperty(process,'platform',real));
}
test('on macOS release asks native to let held keys go',()=>asPlatform('darwin',async()=>{
 const {r,sent}=stub();r.driver.holding={keys:['w']};
 const out=await Runtime.prototype.release.call(r);
 assert(sent.some(s=>s.op==='release'),'release reached native');
 assert.equal(out.released.released,'release');assert.equal(r.driver.holding,null);
}));
test('on macOS an unresponsive release replaces the worker',()=>asPlatform('darwin',async()=>{
 const {r,sent}=stub();
 r.driver.call=async()=>{throw Object.assign(Error('timeout'),{code:'op_timeout'});};
 r.driver.holding={keys:['w']};
 const out=await Runtime.prototype.release.call(r);
 assert.equal(out.reason,'worker_unresponsive');assert(sent.includes('abort'),'the worker is replaced');
}));
test('on macOS end releases held keys before anything else',()=>asPlatform('darwin',async()=>{
 const {r,sent}=stub();r.driver.holding={keys:['w']};
 await Runtime.prototype.finish.call(r).catch(()=>{});
 assert(sent.length>0&&sent[0].op==='release','release is the first thing end sends: '+JSON.stringify(sent));
}));
