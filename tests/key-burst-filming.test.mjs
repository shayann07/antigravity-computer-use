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
  guardian:{send(m){events.push(m.op);},async request(m){events.push(m.op);return {allowed:true};},async prompt(m){events.push('prompt:'+m.action_op);return {allowed:r.approve!==false,decision:r.approve===false?'deny':'allow',permit:'p'};}},
  sessions:{async withInput(_op,_meta,fn){return fn();}},
  driver:{epoch:1,info:{pid:99},async start(){},async call(op,payload){r.lastPayload=payload;
   if(op==='authorize'){r.authorized=payload;return {result:{sensitive:payload.action_op==='record_human'}};}
   if(op==='record_human'){events.push('record_human');return {result:{keys:'w:500',segments:1,total_ms:500,ended:'idle'}};}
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

const onPlatform=async(platform,run)=>{const real=Object.getOwnPropertyDescriptor(process,'platform');Object.defineProperty(process,'platform',{value:platform});try{return await run();}finally{Object.defineProperty(process,'platform',real);}};
test('macOS films only the target window, so the bar and its Stop stay on screen during a filmed burst',()=>onPlatform('darwin',async()=>{
 // The Mac burst films SCContentFilter(desktopIndependentWindow:): the bar is
 // never in a frame. Hiding it took Stop away for the whole burst (live, 17 Dec).
 const s=await withKey(stub());await key(s.r,{keys:'w:100',frames:3});
 assert(s.events.includes('key'));assert(!s.events.includes('capture')&&!s.events.includes('capture_end'),JSON.stringify(s.events));
}));
test('a filmed burst hides local controls around the keys, even when the driver throws',()=>onPlatform('win32',async()=>{
 let s=await withKey(stub());await key(s.r,{keys:'w:100',frames:3});
 const k=s.events.indexOf('key');assert(k>0);assert.equal(s.events.lastIndexOf('capture',k),s.events.indexOf('capture'));assert(s.events.indexOf('capture')<k&&s.events.indexOf('capture_end')>k,JSON.stringify(s.events));
 s=await withKey(stub({throwOnKey:true}));
 await assert.rejects(key(s.r,{keys:'w:100',frames:3}),e=>e.code==='input_outcome_unknown');
 assert(s.events.includes('capture')&&s.events.indexOf('capture_end')>s.events.indexOf('key'),JSON.stringify(s.events));
 s=await withKey(stub());await key(s.r,{keys:'w:100'});assert(!s.events.includes('capture'),'no frames, no hiding');
}));

test('macOS sends chosen moments and up to 16 frames to native, as Windows does',()=>onPlatform('darwin',async()=>{
 let s=await withKey(stub());await key(s.r,{keys:'w:2000',at:[500,1000,1500]});
 assert(s.events.includes('key'));assert.equal(s.r.lastPayload.at,'500,1000,1500');
 s=await withKey(stub());await key(s.r,{keys:'w:2000',frames:16});
 assert(s.events.includes('key'));assert.equal(Number(s.r.lastPayload.frames),16);
}));
test('macOS sends crop and hud to native as fractions of the last full image, as Windows does',()=>onPlatform('darwin',async()=>{
 const s=await withKey(stub());s.r.lastImageSize=new Map([[7,{width:1400,height:788}]]);
 await key(s.r,{keys:'w:1500',frames:2,crop:[700,394,700,394],hud:'0,0,140,79'});
 const p=s.r.lastPayload;assert(s.events.includes('key'));
 assert.deepEqual(p.crop_fractions,[0.5,0.5,0.5,0.5]);assert.deepEqual(p.hud_fractions,[0,0,0.1,0.10025380710659898]);
 assert.equal(p.crop,undefined);assert.equal(p.hud,undefined);
}));
test('macOS sends first and then with a timed burst to native, as Windows does',()=>onPlatform('darwin',async()=>{
 const s=await withKey(stub());await key(s.r,{keys:'w:500',first:'esc',then:'esc',frames:2});
 assert(s.events.includes('key'));assert.equal(s.r.lastPayload.first,'esc');assert.equal(s.r.lastPayload.then,'esc');
}));
test('macOS refuses reads, listen, record, pacing and more than 16 frames before any key is sent',async()=>{
 const real=Object.getOwnPropertyDescriptor(process,'platform');
 Object.defineProperty(process,'platform',{value:'darwin'});
 try{
  for(const extra of [{read:'0,0,50,50',frames:4},{listen:true},{record:true},{pacing:true},{frames:17}]){
   const s=await withKey(stub());
   await assert.rejects(key(s.r,{keys:'w:1500',...extra}),e=>e.code==='frame_options_unsupported',JSON.stringify(extra));
   assert(!s.events.includes('key'),'no key sent for '+JSON.stringify(extra));
  }
  for(const keys of ['pad.a:100','w+pad.rt=1:500','none:50,PAD.LX=-1:100']){
   const s=await withKey(stub());
   await assert.rejects(key(s.r,{keys}),e=>e.code==='frame_options_unsupported'&&/Windows-only/.test(e.message),keys);
   assert(!s.events.includes('key'),'no key sent for '+keys);
  }
 }finally{Object.defineProperty(process,'platform',real);}
});

test('crop and hud go to native as fractions of the last full image; at goes as one list; at alone films',{skip:process.platform==='darwin'},async()=>{
 const s=await withKey(stub());s.r.lastImageSize=new Map([[7,{width:1400,height:788}]]);
 await key(s.r,{keys:'w:1500',at:[500,1000],crop:[700,394,700,394],hud:'0,0,140,79'});
 const p=s.r.lastPayload;
 assert.equal(p.at,'500,1000');
 assert.deepEqual(p.crop_fractions,[0.5,0.5,0.5,0.5]);
 assert.deepEqual(p.hud_fractions,[0,0,0.1,0.10025380710659898]);
 assert.equal(p.crop,undefined);assert.equal(p.hud,undefined);
 assert(s.events.includes('capture')&&s.events.includes('capture_end'),'frames chosen with at hide the controls from capture');
});

test('a crop outside the last image or without one is refused before any key',{skip:process.platform==='darwin'},async()=>{
 const none=await withKey(stub());
 await assert.rejects(key(none.r,{keys:'w:1500',frames:2,crop:[0,0,100,100]}),e=>e.code==='no_image'&&/crop/.test(e.message)&&/No input was sent/.test(e.message));
 const s=await withKey(stub());s.r.lastImageSize=new Map([[7,{width:1400,height:788}]]);
 await assert.rejects(key(s.r,{keys:'w:1500',frames:2,crop:[1300,0,200,100]}),e=>e.code==='bad_arguments'&&/crop/.test(e.message));
 for(const t of [none,s])assert(!t.events.includes('key'));
});

test('read regions go to native as fractions, four numbers each, up to four regions',{skip:process.platform==='darwin'},async()=>{
 const s=await withKey(stub());s.r.lastImageSize=new Map([[7,{width:1400,height:788}]]);
 await key(s.r,{keys:'w:1500',frames:3,read:[700,394,700,394,0,0,140,79]});
 const p=s.r.lastPayload;
 assert.deepEqual(p.read_fractions,[[0.5,0.5,0.5,0.5],[0,0,0.1,0.10025380710659898]]);
 assert.equal(p.read,undefined);
 const csv=await withKey(stub());csv.r.lastImageSize=new Map([[7,{width:1400,height:788}]]);
 await key(csv.r,{keys:'w:1500',frames:3,read:'700,394,700,394'});
 assert.deepEqual(csv.r.lastPayload.read_fractions,[[0.5,0.5,0.5,0.5]]);
 for(const read of [[0,0,10],[0,0,10,10,5],Array(20).fill(1),[1300,0,200,100]]){
  const t=await withKey(stub());t.r.lastImageSize=new Map([[7,{width:1400,height:788}]]);
  await assert.rejects(key(t.r,{keys:'w:1500',frames:3,read}),e=>e.code==='bad_arguments'&&/read/.test(e.message)&&/No input was sent/.test(e.message),JSON.stringify(read));
  assert(!t.events.includes('key'));
 }
 const none=await withKey(stub());
 await assert.rejects(key(none.r,{keys:'w:1500',frames:2,read:[0,0,100,100]}),e=>e.code==='no_image'&&/read/.test(e.message));
});

test('listen needs a timed burst, and its files travel beside the result, saved as paths',{skip:process.platform==='darwin'},async()=>{
 const chord=await withKey(stub());
 await assert.rejects(key(chord.r,{keys:'enter',listen:true}),e=>e.code==='bad_arguments'&&/timed burst/.test(e.message));
 assert(!chord.events.includes('key'));
 const s=await withKey(stub());const call=s.r.driver.call;
 s.r.driver.call=async(op,payload)=>op==='key'?{result:{held_ms:900,audio:{window_ms:250,windows:[{at_ms:0,rms_db:-20,peak_db:-14,hz:440}]},audio_spectrogram:{data:Buffer.from('jpg').toString('base64'),mime:'image/jpeg',width:10,height:256},audio_wav:{data:Buffer.from('RIFF').toString('base64'),mime:'audio/wav'}}}:call(op,payload);
 const out=await key(s.r,{keys:'w:900',listen:true});
 assert.equal(out.result.audio.windows[0].hz,440);
 assert.equal(out.result.audio_spectrogram,undefined);assert.equal(out.result.audio_wav,undefined);
 assert.equal(out.audio_spectrogram.width,10);assert(out.audio_wav.data);
 const {compact}=await import('../server/desktop-service.mjs');const fs=await import('node:fs');const path=await import('node:path');const {testDirectory}=await import('./paths.mjs');
 const dir=testDirectory('audio-compact');fs.rmSync(dir,{recursive:true,force:true});fs.mkdirSync(dir,{recursive:true});
 const saved=compact(out,dir);
 assert.equal(fs.readFileSync(saved.audio_wav.path,'utf8'),'RIFF');assert.match(saved.audio_wav.path,/-audio\.wav$/);
 assert.equal(fs.readFileSync(saved.audio_spectrogram.path,'utf8'),'jpg');assert.equal(saved.audio_spectrogram.view_only,true);
 assert(!JSON.stringify(saved).includes(Buffer.from('RIFF').toString('base64')),'no audio bytes in the reply');
 const {content}=await import('../server/desktop-tools.mjs');
 const blocks=content(out);assert.equal(blocks.length,1,'audio is never an inline image');
 assert(!blocks[0].text.includes(out.audio_wav.data));
});

test('record needs a timed burst; the runtime picks the file, and the video comes back as a kept path',{skip:process.platform==='darwin'},async()=>{
 const chord=await withKey(stub());
 await assert.rejects(key(chord.r,{keys:'enter',record:true}),e=>e.code==='bad_arguments'&&/timed burst/.test(e.message));
 assert(!chord.events.includes('key'));
 const fps=await withKey(stub());
 await assert.rejects(key(fps.r,{keys:'w:900',record_fps:10}),e=>e.code==='bad_arguments'&&/need record/.test(e.message));
 assert(!fps.events.includes('key'));
 assert(fps.r.frames.has('o1'),'a refused argument leaves the frame usable');
 const plain=await withKey(stub());await key(plain.r,{keys:'w:900',__record_path:'C:/elsewhere/x.mp4'});
 assert.equal(plain.r.lastPayload.__record_path,undefined,'a caller never chooses where native writes');
 const s=await withKey(stub());const call=s.r.driver.call;let sent;
 s.r.driver.call=async(op,payload)=>{if(op!=='key')return call(op,payload);sent=payload;return {result:{held_ms:900,record:{path:payload.__record_path,seconds:0.9,frames:14,fps:15,width:640,height:400,started_ms:3}}};};
 const out=await key(s.r,{keys:'w:900',record:true,record_fps:15,__record_path:'C:/elsewhere/x.mp4'});
 const path=await import('node:path');const {dataDir}=await import('../server/build.mjs');
 assert.equal(path.dirname(sent.__record_path),path.join(dataDir(),'observations'));assert.match(sent.__record_path,/burst-[0-9a-f-]+\.mp4$/);
 assert.equal(sent.record_fps,15);
 assert.equal(out.result.record,undefined);assert.equal(out.record.frames,14);
 const {compact}=await import('../server/desktop-service.mjs');const fs=await import('node:fs');const {testDirectory}=await import('./paths.mjs');
 const dir=testDirectory('record-compact');fs.rmSync(dir,{recursive:true,force:true});fs.mkdirSync(path.join(dir,'observations'),{recursive:true});
 for(let i=0;i<55;i++)fs.writeFileSync(path.join(dir,'observations','old-'+i+'.mp4'),'x');
 const saved=compact(out,dir);
 assert.equal(saved.record.path,sent.__record_path);assert.match(saved.record.kept,/newest/);
 assert(fs.readdirSync(path.join(dir,'observations')).length<=50,'old videos are pruned like pictures');
});

test('pacing needs a timed burst and goes to native as asked',{skip:process.platform==='darwin'},async()=>{
 const chord=await withKey(stub());
 await assert.rejects(key(chord.r,{keys:'enter',pacing:true}),e=>e.code==='bad_arguments'&&/timed burst/.test(e.message));
 assert(!chord.events.includes('key'));
 const s=await withKey(stub());await key(s.r,{keys:'w:900',pacing:true});
 assert.equal(s.r.lastPayload.pacing,true);
});

const record=(r,extra)=>Runtime.prototype.action.call(r,'record_human',{hwnd:7,observation_id:'o1',risk:'routine',reason:'Learn the jump',...extra});

test('every recording waits for the person on the local card; a denial records nothing',{skip:process.platform==='darwin'},async()=>{
 let s=await withKey(stub());await record(s.r,{ms:4000});
 assert(s.events.indexOf('prompt:record_human')>=0&&s.events.indexOf('prompt:record_human')<s.events.indexOf('record_human'),JSON.stringify(s.events));
 s=await withKey(stub());s.r.approve=false;
 await assert.rejects(record(s.r,{}),e=>e.code==='permission_denied');
 assert(!s.events.includes('record_human'),'nothing recorded after a denial');
});

// Owner, 17 Dec: the agent chooses the length; 10 minutes and 60 s of idle are only ceilings.
test('a recording is held to 1 s to 10 minutes and 0.5 to 60 seconds of idle',{skip:process.platform==='darwin'},async()=>{
 for(const [args,ms,idle] of [[{ms:999999,idle_end_ms:1},600000,500],[{ms:10,idle_end_ms:99999},1000,60000],[{ms:90000},90000,2000],[{},10000,2000]]){
  const s=await withKey(stub());s.r.deadline=Date.now()+3600000;await record(s.r,args);
  assert.equal(s.r.lastPayload.ms,ms,JSON.stringify(args));assert.equal(s.r.lastPayload.idle_end_ms,idle,JSON.stringify(args));
 }
 const short=await withKey(stub());short.r.deadline=Date.now()+30000;await record(short.r,{ms:120000});
 assert(short.r.lastPayload.ms<=29000&&short.r.lastPayload.ms>=27000,'a recording never outlasts the session: '+short.r.lastPayload.ms);
 const none=await withKey(stub());none.r.deadline=Date.now()+1500;await assert.rejects(record(none.r,{}),e=>e.code==='session_limit');
});

test('macOS refuses record_human before anything is approved or recorded',async()=>{
 const real=Object.getOwnPropertyDescriptor(process,'platform');Object.defineProperty(process,'platform',{value:'darwin'});
 try{const s=await withKey(stub());
  await assert.rejects(record(s.r,{}),e=>e.code==='frame_options_unsupported');
  assert(!s.events.includes('record_human')&&!s.events.some(e=>String(e).startsWith('prompt:')),JSON.stringify(s.events));
 }finally{Object.defineProperty(process,'platform',real);}
});

test('the approval card says what will happen in plain words, never the raw request',async()=>{
 const {approvalText}=await import('../server/runtime.mjs');
 const w={path:'C:\\Windows\\notepad.exe'};
 const rec=approvalText('record_human',{hwnd:7,observation_id:'o1',ms:8000,reason:'Learn the jump'},w);
 assert.match(rec,/Record the keys you press in notepad for up to 8 seconds/);
 assert.match(String(approvalText('record_human',{ms:120000},w)),/for up to 2 minutes/);
 assert.match(String(approvalText('record_human',{ms:150000},w)),/for up to 2 min 30 s/);
 assert.match(rec,/nothing is saved/);assert.match(rec,/Why: Learn the jump/);
 for(const [op,args] of [['record_human',{hwnd:7,observation_id:'o1'}],['file_dialog',{hwnd:7,path:'C:\\a.txt',action:'save'}],['launch',{app:'calc.exe'}],['paste',{hwnd:7,text:'x'.repeat(500)}],['mystery_op',{hwnd:7}]]){
  const t=approvalText(op,args,w,'Save');
  assert(!/[{}]|"hwnd"|observation_id|operation/.test(t),op+': '+t);
  assert(t.split('\r\n').every(l=>l.length<=220),op+' has an overlong line');
  assert.match(t,/No reason was given|Why:/);
  const head=t.split('\r\n')[0];assert(head.length<=64&&head.endsWith('?'),op+' heading must be a short question: '+head);
 }
 assert.match(approvalText('file_dialog',{path:'C:\\a.txt',action:'save'},w),/^Save a file\?\r\nSave as C:\\a\.txt in notepad\./);
 const long=approvalText('file_dialog',{path:'C:\\Users\\owner\\'+'deep-folder\\'.repeat(12)+'meeting.txt',action:'save'},w).split('\r\n')[1];
 assert.match(long,/^Save as C:\\Users.*….*meeting\.txt in notepad\.$/,'a long path keeps its file name: '+long);
 assert.match(approvalText('launch',{app:'calc.exe',reason:'Open the calculator'}),/^Open an app\?\r\nOpen calc\.exe\./);
});

test('a macOS refusal of a Windows-only option keeps the observation for the next try',async()=>{
 const real=Object.getOwnPropertyDescriptor(process,'platform');Object.defineProperty(process,'platform',{value:'darwin'});
 try{
  for(const [op,extra] of [['key',{keys:'pad.a:100'}],['key',{keys:'w:500',listen:true}],['record_human',{}],['key',{keys:'w:500',hold_after_ms:1000}]]){
   const s=await withKey(stub());
   await assert.rejects(Runtime.prototype.action.call(s.r,op,{hwnd:7,observation_id:'o1',risk:'routine',reason:'x',...extra}),e=>e.code==='frame_options_unsupported',op);
   assert(s.r.frames.has('o1'),op+' '+JSON.stringify(extra)+' used up the observation');
  }
 }finally{Object.defineProperty(process,'platform',real);}
});

// #213: one recording returns the person's keys with pictures, read-outs, sound, video and pacing of that play.
test('record_human takes the burst capture options, held to a minute, and says so on the card',{skip:process.platform==='darwin'},async()=>{
 const {approvalText}=await import('../server/runtime.mjs');
 const s=await withKey(stub());s.r.deadline=Date.now()+3600000;s.r.lastImageSize=new Map([[7,{width:1400,height:788}]]);
 await record(s.r,{ms:300000,frames:6,read:[700,394,700,394],listen:true,record:true,pacing:true});
 const p=s.r.lastPayload;
 assert.equal(p.ms,60000,'a recording that captures is held to a minute');
 assert.deepEqual(p.read_fractions,[[0.5,0.5,0.5,0.5]]);assert.equal(p.read,undefined);
 assert.match(p.__record_path,/record-[0-9a-f-]+\.mp4$/);
 assert.deepEqual(s.events.filter(e=>e==='capture'||e==='capture_end'),['capture','capture_end'],'filming hides the local controls and shows them again');
 const card=approvalText('record_human',{ms:300000,frames:6,record:true,listen:true},{path:'C:/Games/Game.exe'});
 assert.match(card,/for up to 60 seconds/);assert.match(card,/your keys are not saved/);
 assert.match(card,/It also takes pictures of that window, films that window and hears that app's sound; those are kept/);
 assert.doesNotMatch(approvalText('record_human',{ms:300000},{path:'C:/Games/Game.exe'}),/It also/);
 // Without capture the 10-minute ceiling stands and no video path is chosen.
 const plain=await withKey(stub());plain.r.deadline=Date.now()+3600000;await record(plain.r,{ms:300000,__record_path:'C:/evil.mp4'});
 assert.equal(plain.r.lastPayload.ms,300000);assert.equal(plain.r.lastPayload.__record_path,undefined);
 const bad=await withKey(stub());bad.r.lastImageSize=new Map([[7,{width:1400,height:788}]]);
 await assert.rejects(record(bad.r,{frames:2,read:[0,0,10]}),e=>e.code==='bad_arguments'&&/Nothing was recorded/.test(e.message));
 assert(!bad.events.includes('record_human'));
});
