import test from 'node:test';import assert from 'node:assert/strict';
import {Runtime,TIMED_BURST} from '../server/runtime.mjs';

// A stub runtime shaped like the one in workflow.test.mjs: one approved window,
// one fresh observation, and a driver and guardian that record what they see.
function stub({throwOnKey=false}={}){
 const w={hwnd:7,pid:70,started:'s',path:'C:/Games/Game.exe',title:'Game',rect:[0,0,800,600]};
 const events=[],observed=[];
 const r={generation:1,deadline:Date.now()+600000,remaining:10,token:'t',frames:new Map([['o1',{at:Date.now(),atMono:performance.now(),hwnd:7,key:'k',snapshot:'s1',image:null,workerEpoch:1,elements:[]}]]),
  async grant(){return w;},async app(){return w;},check(){},recordDispatch(){},stamp(){return {};},
  async observe(args){observed.push(args);return {metadata:{observation_id:'o2'}};},
  guardian:{send(m){events.push(m.op);},async request(m){events.push(m.op);return {allowed:true};}},
  sessions:{async withInput(_op,_meta,fn){return fn();}},
  driver:{epoch:1,info:{pid:99},async start(){},async call(op){
   if(op==='authorize')return {result:{sensitive:false}};
   if(op==='key'){events.push('key');if(throwOnKey)throw Object.assign(Error('worker died'),{code:'input_outcome_unknown'});return {result:{held_ms:100}};}
   throw Error('unexpected op '+op);
  }}};
 return {r,w,events,observed};
}
const key=(r,extra)=>Runtime.prototype.action.call(r,'key',{hwnd:7,observation_id:'o1',risk:'routine',reason:'Drive',...extra});
// Tests stub appKey's inputs; the frame key must match what action computes.
async function withKey(s){const {appKey}=await import('../server/runtime.mjs');if(appKey)s.r.frames.get('o1').key=appKey(s.w);return s;}

test('a timed key burst is recognised by its digits, a chord is not',()=>{
 for(const keys of ['w:100','w+a:800,none:200','none:1'])assert(TIMED_BURST.test(keys),keys);
 for(const keys of ['ctrl+a','enter','w','d'])assert(!TIMED_BURST.test(keys),keys);
});

test('a timed key burst observes with no settle; a plain key keeps the 180 ms settle',async()=>{
 let s=await withKey(stub());await key(s.r,{keys:'w:100'});assert.equal(s.observed[0].settle_ms,0);
 s=await withKey(stub());await key(s.r,{keys:'d'});assert.equal(s.observed[0].settle_ms,180,'a key named d is not a burst');
});

test('a filmed burst hides local controls around the keys, even when the driver throws',async()=>{
 let s=await withKey(stub());await key(s.r,{keys:'w:100',frames:3});
 const k=s.events.indexOf('key');assert(k>0);assert.equal(s.events.lastIndexOf('capture',k),s.events.indexOf('capture'));assert(s.events.indexOf('capture')<k&&s.events.indexOf('capture_end')>k,JSON.stringify(s.events));
 s=await withKey(stub({throwOnKey:true}));
 await assert.rejects(key(s.r,{keys:'w:100',frames:3}),e=>e.code==='input_outcome_unknown');
 assert(s.events.includes('capture')&&s.events.indexOf('capture_end')>s.events.indexOf('key'),JSON.stringify(s.events));
 s=await withKey(stub());await key(s.r,{keys:'w:100'});assert(!s.events.includes('capture'),'no frames, no hiding');
});

test('macOS refuses chosen moments, crops, HUD insets and more than 8 frames before any key is sent',async()=>{
 const real=Object.getOwnPropertyDescriptor(process,'platform');
 Object.defineProperty(process,'platform',{value:'darwin'});
 try{
  for(const extra of [{at:'500,1000'},{crop:'0,0,100,100',frames:4},{hud:'0,0,50,50',frames:4},{frames:9}]){
   const s=await withKey(stub());
   await assert.rejects(key(s.r,{keys:'w:1500',...extra}),e=>e.code==='frame_options_unsupported',JSON.stringify(extra));
   assert(!s.events.includes('key'),'no key sent for '+JSON.stringify(extra));
  }
 }finally{Object.defineProperty(process,'platform',real);}
});
