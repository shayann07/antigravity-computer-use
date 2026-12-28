import test from 'node:test';
import assert from 'node:assert/strict';
import {Runtime,appKey} from '../server/runtime.mjs';
import {TOOLS,validate,call} from '../server/desktop-tools.mjs';
import {parseArguments,parseRunArguments} from '../scripts/arguments.mjs';

function makeRuntime({stable=true,snapshots=[],epoch=1,windowInfo=null}={}){
 let idx=0;
 const win=windowInfo||{hwnd:7,pid:42,started:'s0',path:'app.exe',rect:[0,0,800,600]};
 const calls=[];
 const runtime={
  generation:1,
  frames:new Map(),
  deadline:Date.now()+60_000,
  remaining:20,
  driver:{
   epoch,
   info:{pid:99,stable},
   async call(op,args){
    calls.push({op,args});
    if(op==='authorize')return {result:{sensitive:false}};
    if(op==='snapshot'){
     const snap=snapshots[Math.min(idx++,snapshots.length-1)];
     return {result:snap};
    }
    return {result:{ok:true}};
   }
  },
  guardian:{send(){},async request(){}},
  sessions:{async withInput(_op,_target,fn){return fn();}},
  async grant(){return win;},
  async app(){return win;},
  check(){},
  recordDispatch(){},
  stamp(){return {};}
 };
 runtime.observe=Runtime.prototype.observe.bind(runtime);
 runtime.action=Runtime.prototype.action.bind(runtime);
 return {runtime,calls,win};
}

test('interactive_only filters non-actionable rows while walking up to 500 nodes',async()=>{
 const nodes=[
  {i:0,depth:0,role:'Window',name:'Chat'},
  {i:1,depth:1,role:'Text',name:'Static notice'},
  {i:2,depth:1,role:'Text',name:'Another label'},
  {i:3,depth:1,role:'Button',name:'Send',patterns:['Invoke']},
  {i:4,depth:1,role:'Edit',name:'Message',patterns:['Value']}
 ];
 const {runtime,calls}=makeRuntime({snapshots:[{snapshot_id:'s1',title:'Chat',hwnd:7,nodes}]});
 const res=await runtime.observe({hwnd:7,with_image:false,interactive_only:true});
 assert.equal(calls[0].args.max_nodes,500);
 assert.match(res.metadata.tree,/Button "Send"/);
 assert.match(res.metadata.tree,/Edit "Message"/);
 assert.doesNotMatch(res.metadata.tree,/Static notice/);
 assert.doesNotMatch(res.metadata.tree,/Another label/);
 // Full native elements stay on the frame for observed selectors.
 assert.equal(runtime.frames.get(res.metadata.observation_id).elements.length,5);
});

test('delta returns compact diff on stable-index host and falls back when unsafe or large',async()=>{
 const base=[
  {i:0,depth:0,role:'Window',name:'Chat'},
  {i:1,depth:1,role:'Button',name:'Emoji',patterns:['Invoke']},
  {i:2,depth:1,role:'Button',name:'File',patterns:['Invoke']},
  {i:3,depth:1,role:'Edit',name:'Input',patterns:['Value'],text:''},
  {i:4,depth:1,role:'Button',name:'Send',patterns:['Invoke'],state:{disabled:true}}
 ];
 const updated=[
  {i:0,depth:0,role:'Window',name:'Chat'},
  {i:1,depth:1,role:'Button',name:'Emoji',patterns:['Invoke']},
  {i:2,depth:1,role:'Button',name:'File',patterns:['Invoke']},
  {i:3,depth:1,role:'Edit',name:'Input',patterns:['Value'],text:'Hello'},
  {i:4,depth:1,role:'Button',name:'Send',patterns:['Invoke']}
 ];
 const replaced=[
  {i:0,depth:0,role:'Window',name:'Chat'},
  {i:10,depth:1,role:'Button',name:'New A',patterns:['Invoke']},
  {i:11,depth:1,role:'Button',name:'New B',patterns:['Invoke']},
  {i:12,depth:1,role:'Button',name:'New C',patterns:['Invoke']},
  {i:13,depth:1,role:'Button',name:'New D',patterns:['Invoke']}
 ];
 const {runtime}=makeRuntime({
  stable:true,
  snapshots:[
   {snapshot_id:'s1',title:'Chat',hwnd:7,nodes:base},
   {snapshot_id:'s2',title:'Chat',hwnd:7,nodes:base},
   {snapshot_id:'s3',title:'Chat',hwnd:7,nodes:updated},
   {snapshot_id:'s4',title:'Chat',hwnd:7,nodes:replaced}
  ]
 });
 // First read with delta:true has no baseline -> full snapshot.
 const r1=await runtime.observe({hwnd:7,with_image:false,delta:true});
 assert.match(r1.metadata.tree,/5 shown/);
 assert.match(r1.metadata.tree,/Button "Emoji"/);

 // Second read unchanged -> concise "no change" delta.
 const r2=await runtime.observe({hwnd:7,with_image:false,delta:true});
 assert.match(r2.metadata.tree,/no change since s1 \(5 elements, same indices\)/);
 assert.doesNotMatch(r2.metadata.tree,/Button "Emoji"/);
 // Frame keeps the full comparable view so wait_change stays accurate.
 assert.match(runtime.frames.get(r2.metadata.observation_id).viewTree,/Button "Emoji"/);

 // Third read changes 2 of 5 rows (40% <= 60%) -> compact diff.
 const r3=await runtime.observe({hwnd:7,with_image:false,delta:true});
 assert.match(r3.metadata.tree,/changes since s2: \+0 ~2 -0, 3 same/);
 assert.match(r3.metadata.tree,/~ \[3\]\s+Edit "Input" = "Hello"/);
 assert.match(r3.metadata.tree,/~ \[4\]\s+Button "Send"/);
 assert.doesNotMatch(r3.metadata.tree,/Button "Emoji"/);

 // Fourth read replaces >60% of rows -> falls back to full listing.
 const r4=await runtime.observe({hwnd:7,with_image:false,delta:true});
 assert.match(r4.metadata.tree,/5 shown/);
 assert.match(r4.metadata.tree,/Button "New A"/);
});

test('delta falls back to full listing on non-stable hosts, view changes, truncation or worker restart',async()=>{
 const nodes=[
  {i:0,depth:0,role:'Window',name:'App'},
  {i:1,depth:1,role:'Button',name:'OK',patterns:['Invoke']}
 ];
 // macOS / non-stable host never emits index-keyed deltas.
 const nonStable=makeRuntime({stable:false,snapshots:[{snapshot_id:'s1',title:'App',hwnd:7,nodes},{snapshot_id:'s2',title:'App',hwnd:7,nodes}]});
 await nonStable.runtime.observe({hwnd:7,with_image:false});
 const macSecond=await nonStable.runtime.observe({hwnd:7,with_image:false,delta:true});
 assert.match(macSecond.metadata.tree,/2 shown/);
 assert.doesNotMatch(macSecond.metadata.tree,/no change since/);

 // Switching view (e.g. full -> interactive_only) falls back cleanly.
 const {runtime}=makeRuntime({
  stable:true,
  snapshots:[
   {snapshot_id:'s1',title:'App',hwnd:7,nodes},
   {snapshot_id:'s2',title:'App',hwnd:7,nodes},
   {snapshot_id:'s3',title:'App',hwnd:7,nodes,truncated:true},
   {snapshot_id:'s4',title:'App',hwnd:7,nodes}
  ]
 });
 await runtime.observe({hwnd:7,with_image:false});
 const switched=await runtime.observe({hwnd:7,with_image:false,interactive_only:true,delta:true});
 assert.match(switched.metadata.tree,/2 shown/);
 // Truncated read never emits a delta and clears baseline.
 const trunc=await runtime.observe({hwnd:7,with_image:false,interactive_only:true,delta:true});
 assert.equal(trunc.metadata.tree_incomplete,true);
 assert.doesNotMatch(trunc.metadata.tree,/no change since/);
 const afterTrunc=await runtime.observe({hwnd:7,with_image:false,interactive_only:true,delta:true});
 assert.doesNotMatch(afterTrunc.metadata.tree,/no change since/);

 // Worker epoch change invalidates delta baseline.
 runtime.driver.epoch=2;
 const afterRestart=await runtime.observe({hwnd:7,with_image:false,interactive_only:true,delta:true});
 assert.doesNotMatch(afterRestart.metadata.tree,/no change since/);
});

test('multi-step run with final delta diffs against pre-batch state, not an unseen intermediate step',async()=>{
 const pre=[
  {i:0,depth:0,role:'Window',name:'Editor'},
  {i:1,depth:1,role:'Button',name:'Bold',patterns:['Invoke']},
  {i:2,depth:1,role:'Button',name:'Italic',patterns:['Invoke']},
  {i:3,depth:1,role:'Edit',name:'Doc',patterns:['Value'],text:'initial'}
 ];
 const mid=[
  {i:0,depth:0,role:'Window',name:'Editor'},
  {i:1,depth:1,role:'Button',name:'Bold',patterns:['Invoke']},
  {i:2,depth:1,role:'Button',name:'Italic',patterns:['Invoke']},
  {i:3,depth:1,role:'Edit',name:'Doc',patterns:['Value'],text:'step1'}
 ];
 const post=[
  {i:0,depth:0,role:'Window',name:'Editor'},
  {i:1,depth:1,role:'Button',name:'Bold',patterns:['Invoke']},
  {i:2,depth:1,role:'Button',name:'Italic',patterns:['Invoke']},
  {i:3,depth:1,role:'Edit',name:'Doc',patterns:['Value'],text:'step1'}
 ];
 const {runtime}=makeRuntime({
  stable:true,
  snapshots:[
   {snapshot_id:'s1',title:'Editor',hwnd:7,nodes:pre},
   {snapshot_id:'s2',title:'Editor',hwnd:7,nodes:mid},
   {snapshot_id:'s3',title:'Editor',hwnd:7,nodes:post}
  ]
 });
 const initial=await runtime.observe({hwnd:7,with_image:false});
 const res=await call(runtime,'computer_run',{
  hwnd:7,
  observation_id:initial.metadata.observation_id,
  reason:'Two steps with delta',
  steps:[
   {kind:'click',index:1,risk:'routine'},
   {kind:'click',index:2,risk:'routine',observe:{with_image:false,delta:true}}
  ]
 });
 // Even though mid===post, the model last saw pre ("initial"), so delta must report ~ [3] Doc = "step1"!
 assert.match(res.metadata.tree,/changes since s1: \+0 ~1 -0, 3 same/);
 assert.match(res.metadata.tree,/~ \[3\]\s+Edit "Doc" = "step1"/);
});

test('wait_change preserves interactive_only from the baseline frame',async()=>{
 const app={hwnd:7,pid:9,started:'one',path:'example.exe'},key=appKey(app);
 const frames=new Map([['initial',{at:Date.now(),hwnd:7,key,workerEpoch:1,viewTree:'"App" hwnd=7\nLoading',viewInteractiveOnly:true}]]);
 let observed;
 const runtime={frames,generation:1,driver:{epoch:1},check(){},async grant(){return app;},async observe(a){observed=a;frames.set('fresh',{key,workerEpoch:1});return{metadata:{observation_id:'fresh',tree:'s2 "App" hwnd=7\nDone'}};}};
 const result=await Runtime.prototype.waitChange.call(runtime,{hwnd:7,observation_id:'initial',reason:'Wait'});
 assert.equal(result.changed,true);
 assert.equal(observed.interactive_only,true);
});

test('CLI flags --interactive-only and --delta parse on snapshot, actions and run steps',()=>{
 const snapSchema=TOOLS.find(t=>t.name==='computer_snapshot').inputSchema;
 const clickSchema=TOOLS.find(t=>t.name==='computer_click').inputSchema;
 const runSchema=TOOLS.find(t=>t.name==='computer_run').inputSchema;
 const describe=name=>({inputSchema:TOOLS.find(t=>t.name==='computer_'+name).inputSchema});

 const snap=parseArguments(snapSchema,['--hwnd','7','--interactive-only','--delta','--no-image']);
 validate('computer_snapshot',snap);
 assert.deepEqual(snap,{hwnd:7,interactive_only:true,delta:true,with_image:false});

 const click=parseArguments(clickSchema,['--hwnd','7','--observation-id','f','--index','3','--reason','r','--interactive-only','--delta']);
 validate('computer_click',click);
 assert.deepEqual(click.observe,{with_image:false,interactive_only:true,delta:true});

 const batch=parseRunArguments(runSchema,['--hwnd','7','--observation-id','f','--reason','r','--step','click','--index','3','--step','key','--keys','enter','--delta','--no-image'],describe);
 validate('computer_run',batch);
 assert.equal(batch.steps[1].observe.delta,true);
 assert.equal(batch.steps[1].observe.with_image,false);
});
