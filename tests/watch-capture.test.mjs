import test from 'node:test';import assert from 'node:assert/strict';
import {Runtime,actionDeadline} from '../server/runtime.mjs';
import {TOOLS,validate} from '../server/desktop-tools.mjs';

// A runtime with one approved window and a driver that records what it is asked.
function stub({deadline=Date.now()+600000}={}){
 const w={hwnd:7,pid:70,started:'s',path:'C:/Games/Game.exe',title:'Game',rect:[0,0,800,600]};
 const events=[],calls=[];
 const r={generation:1,deadline,remaining:10,token:'t',frames:new Map(),lastImageSize:new Map([[7,{width:1400,height:788}]]),
  async grant(_h,_reason,opts){events.push('grant:'+(opts?.observationOnly?'observe':'act'));return w;},check(){},stamp(){return {};},
  guardian:{send(m){events.push(m.op);},async request(m){events.push(m.op);return {ok:true};}},
  sessions:{async withInput(){throw Error('a watch must not take the input lease');}},
  driver:{epoch:1,info:{pid:99},async start(){},async call(op,payload,opts){calls.push({op,payload,opts});
   return {result:{watch_only:true,frames:[{at_ms:250,read:['88 km/h']}],sheet:{data:'AA',width:10,height:10},audio_wav:{data:'BB'},record:{path:'C:/v.mp4'}}};}}};
 return {r,events,calls};
}
const watch=(r,extra)=>Runtime.prototype.burst.call(r,{hwnd:7,reason:'Watch the replay',ms:4000,...extra});

test('burst with ms watches through its own native op, under the observation grant, with no input lease',{skip:process.platform==='darwin'},async()=>{
 const s=stub();
 const out=await watch(s.r,{frames:4,read:[700,394,700,394],listen:true,record:true,pacing:true,crop:[0,0,700,394]});
 assert.equal(s.calls.length,1);const {op,payload,opts}=s.calls[0];
 assert.equal(op,'watch_burst');
 assert.equal(s.events[0],'grant:observe');
 assert.equal(payload.ms,4000);assert.equal(payload.frames,4);assert.equal(payload.listen,true);assert.equal(payload.pacing,true);
 assert.deepEqual(payload.read_fractions,[[0.5,0.5,0.5,0.5]]);assert.equal(payload.read,undefined);
 assert.deepEqual(payload.crop_fractions,[0,0,0.5,0.5]);
 assert.match(payload.__record_path,/watch-[0-9a-f-]+\.mp4$/);
 assert.equal(payload.keys,undefined);
 // Filming hides the local controls around the watch and always shows them again.
 assert.deepEqual(s.events.filter(e=>e==='capture'||e==='capture_end'),['capture','capture_end']);
 assert(opts.timeoutMs>=34000,'the worker gets the watch length plus capture time');
 // Pictures and sound travel beside the result, where the service saves them.
 assert.equal(out.input_sent,false);assert.equal(out.sheet.data,'AA');assert.equal(out.audio_wav.data,'BB');assert.equal(out.record.path,'C:/v.mp4');
 assert.equal(out.result.sheet,undefined);assert.deepEqual(out.result.frames,[{at_ms:250,read:['88 km/h']}]);
});

test('a watch refuses input arguments and bad capture arguments before anything is recorded',{skip:process.platform==='darwin'},async()=>{
 for(const extra of [{keys:'w:500'},{first:'enter'},{then:'esc'},{hold_after_ms:500}]){
  const s=stub();
  await assert.rejects(watch(s.r,extra),e=>e.code==='bad_arguments'&&/sends no input/.test(e.message)&&/Nothing was recorded/.test(e.message),JSON.stringify(extra));
  assert.equal(s.calls.length,0);
 }
 const bad=stub();
 await assert.rejects(watch(bad.r,{frames:2,read:[0,0,10]}),e=>e.code==='bad_arguments'&&/read/.test(e.message)&&/Nothing was recorded/.test(e.message));
 assert.equal(bad.calls.length,0);
 const fps=stub();
 await assert.rejects(watch(fps.r,{record_fps:10}),e=>e.code==='bad_arguments'&&/need record/.test(e.message));
 const late=stub({deadline:Date.now()+3000});
 await assert.rejects(watch(late.r,{ms:4000}),e=>e.code==='session_limit');
 assert.equal(late.calls.length,0);
});

test('a watch is held to 0.5 to 15 seconds; without film it does not hide the controls',{skip:process.platform==='darwin'},async()=>{
 const long=stub();await watch(long.r,{ms:90000,listen:true});
 assert.equal(long.calls[0].payload.ms,15000);
 assert.deepEqual(long.events.filter(e=>e==='capture'||e==='capture_end'),[]);
 const short=stub();await watch(short.r,{ms:10});
 assert.equal(short.calls[0].payload.ms,500);
});

test('burst without ms keeps its picture-only path',async()=>{
 const s=stub();s.r.driver.call=async(op,payload)=>{s.calls.push({op,payload});return {result:{data:'AA',width:4,height:4,capture:'screen'}};};
 const out=await Runtime.prototype.burst.call(s.r,{hwnd:7,frames:2,interval_ms:50,sheet:false,reason:'check a fade'});
 assert.equal(out.frames,2);assert.deepEqual(s.calls.map(c=>c.op),["screenshot","screenshot"]);
});

test('timed bursts and watches get a worker deadline longer than their own length',()=>{
 assert.equal(actionDeadline('key',{keys:'enter'}),undefined);
 assert(actionDeadline('key',{keys:'w:9000,w+a:5500'}).timeoutMs>=44500);
 assert.equal(actionDeadline('key',{keys:'w:100'}).timeoutMs,31100);
 assert.equal(actionDeadline('watch_burst',{ms:15000}).timeoutMs,45000);
});

test('the burst schema offers the watch options of a timed key burst',()=>{
 const props=TOOLS.find(t=>t.name==='computer_burst').inputSchema.properties;
 for(const k of ['ms','frames','at','crop','hud','read','listen','record','record_fps','record_width','pacing'])assert(props[k],k);
 assert.equal(props.frames.maximum,16);assert.equal(props.ms.maximum,15000);
 validate('computer_burst',{hwnd:7,reason:'Watch',ms:3000,frames:8,read:[0,0,10,10],listen:true,record:true,pacing:true});
});

test('burst without ms refuses the watch options instead of ignoring them',async()=>{
 for(const k of ['at','crop','hud','read','listen','record','record_fps','record_width','pacing']){
  const s=stub();
  await assert.rejects(Runtime.prototype.burst.call(s.r,{hwnd:7,frames:3,reason:'check',[k]:k==='listen'||k==='record'||k==='pacing'?true:[0,0,10,10]}),e=>e.code==='bad_arguments'&&/needs ms/.test(e.message),k);
  assert.equal(s.calls.length,0);
 }
});

test('macOS refuses a watch before anything is granted or recorded',async()=>{
 const real=Object.getOwnPropertyDescriptor(process,'platform');
 Object.defineProperty(process,'platform',{value:'darwin'});
 try{
  const s=stub();
  await assert.rejects(watch(s.r,{frames:2}),e=>e.code==='frame_options_unsupported'&&/Windows-only/.test(e.message));
  assert.equal(s.calls.length,0);assert(!s.events.some(e=>e.startsWith('grant')));
 }finally{Object.defineProperty(process,'platform',real);}
});
