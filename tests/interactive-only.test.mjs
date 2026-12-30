import test from 'node:test';
import assert from 'node:assert/strict';
import {Runtime} from '../server/runtime.mjs';
import {TOOLS,validate,call} from '../server/desktop-tools.mjs';
import {parseArguments,parseRunArguments} from '../scripts/arguments.mjs';

function makeRuntime({snapshots=[],epoch=1,windowInfo=null}={}){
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
   info:{pid:99,stable:true},
   async call(op,args){
    calls.push({op,args});
    if(op==='authorize')return {result:{sensitive:false}};
    if(op==='snapshot'){
     const snap=snapshots[Math.min(idx++,snapshots.length-1)];
     return {result:snap};
    }
    if(op==='screenshot')return {result:{width:800,height:600,data:'AA=='}};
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
 runtime.waitChange=Runtime.prototype.waitChange.bind(runtime);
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

test('interactive_only does not falsely trigger OCR on a readable window with few controls',async()=>{
 const nodes=[
  {i:0,depth:0,role:'Window',name:'Article'},
  {i:1,depth:1,role:'Text',name:'Paragraph 1'},
  {i:2,depth:1,role:'Text',name:'Paragraph 2'},
  {i:3,depth:1,role:'Text',name:'Paragraph 3'},
  {i:4,depth:1,role:'Button',name:'Close',patterns:['Invoke']}
 ];
 const {runtime,calls}=makeRuntime({snapshots:[{snapshot_id:'s1',title:'Article',hwnd:7,nodes}]});
 await runtime.observe({hwnd:7,with_image:true,interactive_only:true});
 const shot=calls.find(c=>c.op==='screenshot');
 assert.ok(shot);
 assert.notEqual(shot.args.ocr,true);
});

test('wait_change after interactive_only compares the whole tree and detects new non-actionable text',async()=>{
 const before=[
  {i:0,depth:0,role:'Window',name:'Export'},
  {i:1,depth:1,role:'Text',name:'Working...'},
  {i:2,depth:1,role:'Button',name:'Cancel',patterns:['Invoke']}
 ];
 const finished=[
  {i:0,depth:0,role:'Window',name:'Export'},
  {i:1,depth:1,role:'Text',name:'Working...'},
  {i:2,depth:1,role:'Button',name:'Cancel',patterns:['Invoke']},
  {i:3,depth:1,role:'Text',name:'Finished'}
 ];
 const {runtime,calls}=makeRuntime({
  snapshots:[
   {snapshot_id:'s1',title:'Export',hwnd:7,nodes:before},
   // First wait_change poll: unchanged window (must NOT falsely report a change).
   {snapshot_id:'s2',title:'Export',hwnd:7,nodes:before},
   // Second wait_change poll: only a non-actionable "Finished" label appeared.
   {snapshot_id:'s3',title:'Export',hwnd:7,nodes:finished}
  ]
 });
 const initial=await runtime.observe({hwnd:7,with_image:false,interactive_only:true});
 assert.doesNotMatch(initial.metadata.tree,/Working\.\.\./);
 const result=await runtime.waitChange({hwnd:7,observation_id:initial.metadata.observation_id,timeout_ms:5000,reason:'Wait for status label'});
 assert.equal(result.changed,true);
 assert.equal(result.wait_metrics.observations,2);
 assert.equal(calls[1].args.max_nodes,500);
 assert.match(result.metadata.tree,/Text "Finished"/);
});

test('wait_change after interactive_only refuses a baseline whose full tree was incomplete',async()=>{
 const nodes=[
  {i:0,depth:0,role:'Window',name:'Export'},
  {i:1,depth:1,role:'Text',name:'Status',text_unread:true},
  {i:2,depth:1,role:'Button',name:'Cancel',patterns:['Invoke']}
 ];
 const {runtime}=makeRuntime({snapshots:[{snapshot_id:'s1',title:'Export',hwnd:7,nodes}]});
 const initial=await runtime.observe({hwnd:7,with_image:false,interactive_only:true});
 assert.equal(initial.metadata.tree_incomplete,false);
 await assert.rejects(
  runtime.waitChange({hwnd:7,observation_id:initial.metadata.observation_id,timeout_ms:1000,reason:'Wait'}),
  {code:'wait_observation_incomplete'}
 );
});

test('wait_change after interactive_only with query keeps query and detects non-actionable subtree changes',async()=>{
 const before=[
  {i:0,depth:0,role:'Window',name:'Settings'},
  {i:1,depth:1,role:'Group',name:'Export panel'},
  {i:2,depth:2,role:'Button',name:'Run export',patterns:['Invoke']},
  {i:3,depth:1,role:'Group',name:'Other panel'},
  {i:4,depth:2,role:'Text',name:'Unrelated'}
 ];
 const after=[
  {i:0,depth:0,role:'Window',name:'Settings'},
  {i:1,depth:1,role:'Group',name:'Export panel'},
  {i:2,depth:2,role:'Button',name:'Run export',patterns:['Invoke']},
  {i:5,depth:2,role:'Text',name:'Finished'},
  {i:3,depth:1,role:'Group',name:'Other panel'},
  {i:4,depth:2,role:'Text',name:'Unrelated'}
 ];
 const {runtime}=makeRuntime({
  snapshots:[
   {snapshot_id:'s1',title:'Settings',hwnd:7,nodes:before},
   {snapshot_id:'s2',title:'Settings',hwnd:7,nodes:after}
  ]
 });
 const initial=await runtime.observe({hwnd:7,with_image:false,query:'Export panel',interactive_only:true});
 const result=await runtime.waitChange({hwnd:7,observation_id:initial.metadata.observation_id,timeout_ms:2000,reason:'Wait in export panel'});
 assert.equal(result.changed,true);
 assert.match(result.metadata.tree,/Text "Finished"/);
 assert.doesNotMatch(result.metadata.tree,/Unrelated/);
});

test('interactive_only with small max_nodes still walks 500 nodes and keeps full-tree wait_change',async()=>{
 const base=[
  {i:0,depth:0,role:'Window',name:'Dialog'},
  ...Array.from({length:20},(_,k)=>({i:k+1,depth:1,role:'Text',name:`Label ${k+1}`})),
  {i:21,depth:1,role:'Button',name:'Back',patterns:['Invoke']},
  {i:22,depth:1,role:'Button',name:'Next',patterns:['Invoke']},
  {i:23,depth:1,role:'Button',name:'Cancel',patterns:['Invoke']},
  {i:24,depth:1,role:'Button',name:'Help',patterns:['Invoke']}
 ];
 const done=[...base,{i:25,depth:1,role:'Text',name:'Finished'}];
 const {runtime,calls}=makeRuntime({
  snapshots:[
   {snapshot_id:'s1',title:'Dialog',hwnd:7,nodes:base},
   {snapshot_id:'s2',title:'Dialog',hwnd:7,nodes:base},
   {snapshot_id:'s3',title:'Dialog',hwnd:7,nodes:done}
  ]
 });
 const initial=await runtime.observe({hwnd:7,with_image:false,interactive_only:true,max_nodes:10});
 assert.equal(calls[0].args.max_nodes,500);
 assert.equal(initial.metadata.tree_incomplete,false);
 assert.match(initial.metadata.tree,/Button "Back"/);
 assert.match(initial.metadata.tree,/Button "Help"/);
 const waited=await runtime.waitChange({hwnd:7,observation_id:initial.metadata.observation_id,timeout_ms:5000,reason:'Wait'});
 assert.equal(waited.changed,true);
 assert.equal(waited.wait_metrics.observations,2);
 assert.equal(calls[1].args.max_nodes,500);
 assert.match(waited.metadata.tree,/Text "Finished"/);
});

test('computer_run step with interactive_only feeds full-tree baseline into following wait_change',async()=>{
 const initialNodes=[
  {i:0,depth:0,role:'Window',name:'Job'},
  {i:1,depth:1,role:'Button',name:'Start',patterns:['Invoke']},
  {i:2,depth:1,role:'Text',name:'Idle'}
 ];
 const runningNodes=[
  {i:0,depth:0,role:'Window',name:'Job'},
  {i:1,depth:1,role:'Button',name:'Start',patterns:['Invoke']},
  {i:2,depth:1,role:'Text',name:'Working...'}
 ];
 const doneNodes=[
  {i:0,depth:0,role:'Window',name:'Job'},
  {i:1,depth:1,role:'Button',name:'Start',patterns:['Invoke']},
  {i:2,depth:1,role:'Text',name:'Working...'},
  {i:3,depth:1,role:'Text',name:'Finished'}
 ];
 const {runtime}=makeRuntime({
  snapshots:[
   {snapshot_id:'s1',title:'Job',hwnd:7,nodes:initialNodes},
   {snapshot_id:'s2',title:'Job',hwnd:7,nodes:runningNodes},
   {snapshot_id:'s3',title:'Job',hwnd:7,nodes:runningNodes},
   {snapshot_id:'s4',title:'Job',hwnd:7,nodes:doneNodes}
  ]
 });
 const start=await runtime.observe({hwnd:7,with_image:false});
 const res=await call(runtime,'computer_run',{
  hwnd:7,
  observation_id:start.metadata.observation_id,
  reason:'Click Start and wait for Finished',
  steps:[
   {kind:'click',name:'Start',role:'Button',risk:'routine',observe:{interactive_only:true,with_image:false}},
   {kind:'wait_change',timeout_ms:5000}
  ]
 });
 assert.equal(res.changed,true);
 assert.equal(res.batch.completed.length,2);
 assert.match(res.metadata.tree,/Text "Finished"/);
});

test('CLI flag --interactive-only parses on snapshot, actions and run steps',()=>{
 const snapSchema=TOOLS.find(t=>t.name==='computer_snapshot').inputSchema;
 const clickSchema=TOOLS.find(t=>t.name==='computer_click').inputSchema;
 const runSchema=TOOLS.find(t=>t.name==='computer_run').inputSchema;
 const describe=name=>({inputSchema:TOOLS.find(t=>t.name==='computer_'+name).inputSchema});

 const snap=parseArguments(snapSchema,['--hwnd','7','--interactive-only','--no-image']);
 validate('computer_snapshot',snap);
 assert.deepEqual(snap,{hwnd:7,interactive_only:true,with_image:false});

 const click=parseArguments(clickSchema,['--hwnd','7','--observation-id','f','--index','3','--reason','r','--interactive-only']);
 validate('computer_click',click);
 assert.deepEqual(click.observe,{with_image:false,interactive_only:true});

 const batch=parseRunArguments(runSchema,['--hwnd','7','--observation-id','f','--reason','r','--step','click','--index','3','--step','key','--keys','enter','--interactive-only','--no-image'],describe);
 validate('computer_run',batch);
 assert.equal(batch.steps[1].observe.interactive_only,true);
 assert.equal(batch.steps[1].observe.with_image,false);
});
