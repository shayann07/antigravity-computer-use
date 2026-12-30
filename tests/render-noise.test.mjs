import test from 'node:test';
import assert from 'node:assert/strict';
import {buildRows,renderSnapshot,blindTreeNote} from '../server/render.mjs';

test('drops nameless Electron/Chromium wrapper chains and decorative icons with only Invoke',()=>{
 const snap={
  snapshot_id:'s1',title:'Chat',hwnd:100,web:true,
  nodes:[
   {i:0,depth:0,role:'Window',name:'Chat'},
   {i:1,depth:1,role:'Document',text:'app://./index.html#/chat'},
   {i:2,depth:2,role:'Unknown',patterns:['Invoke']},
   {i:3,depth:3,role:'Unknown',patterns:['Invoke']},
   {i:4,depth:4,role:'Group',patterns:['Invoke']},
   {i:5,depth:5,role:'Pane',aid:'view_42',patterns:['Invoke']},
   {i:6,depth:6,role:'Button',name:'Minimize',patterns:['Invoke']},
   {i:7,depth:7,role:'Image',patterns:['Invoke']},
   {i:8,depth:6,role:'Window',name:'Message List',patterns:['Invoke']},
   {i:9,depth:7,role:'Unknown',patterns:['Invoke']},
   {i:10,depth:8,role:'Unknown',patterns:['Invoke']},
   {i:11,depth:9,role:'Text',name:'Hello',patterns:['Invoke']},
   {i:12,depth:9,role:'Image',name:'Attachment',patterns:['Invoke']},
   {i:13,depth:6,role:'Edit',name:'Composer',patterns:['Value','Invoke'],state:{focused:true}},
   {i:14,depth:6,role:'Button',name:'Send',patterns:['Invoke'],state:{disabled:true}}
  ]
 };
 const built=buildRows(snap);
 assert.deepEqual(built.rows.map(r=>r.i),[1,6,8,11,12,13,14]);
 assert.equal(built.pruned,7);
 const out=renderSnapshot(snap,{maxRows:80});
 assert.doesNotMatch(out,/Unknown \[Invoke\]/);
 assert.doesNotMatch(out,/Group \[Invoke/);
 assert.doesNotMatch(out,/Pane/);
 assert.doesNotMatch(out,/\[7\]\s+Image/);
 assert.match(out,/\[6\]\s{2} Button "Minimize"/);
 assert.match(out,/\[11\]\s{4} Text "Hello" \[Invoke\]/);
 assert.match(out,/\[12\]\s{4} Image "Attachment" \[Invoke\]/);
 assert.match(out,/\[14\]\s{2} Button "Send" \{disabled\}/);
});

test('keeps nameless scrollable containers so scroll can target them by index',()=>{
 const snap={
  snapshot_id:'s1b',title:'Feed',hwnd:100,web:true,
  nodes:[
   {i:0,depth:0,role:'Window',name:'Feed'},
   {i:1,depth:1,role:'Document',text:'https://example.com/feed'},
   {i:2,depth:2,role:'Unknown',patterns:['Invoke']},
   {i:3,depth:3,role:'Pane',patterns:['Scroll']},
   {i:4,depth:4,role:'Pane',aid:'view_42',patterns:['Scroll']},
   {i:5,depth:4,role:'Group',patterns:['Scroll']},
   {i:6,depth:4,role:'Group',patterns:['Invoke','Scroll']},
   {i:7,depth:4,role:'Unknown',patterns:['Scroll']},
   {i:8,depth:5,role:'Group',patterns:['Invoke']},
   {i:9,depth:6,role:'Text',name:'Item 1'}
  ]
 };
 const built=buildRows(snap);
 assert.deepEqual(built.rows.map(r=>r.i),[1,3,4,5,6,7,9]);
 assert.equal(built.pruned,2);
 const out=renderSnapshot(snap,{maxRows:80});
 assert.match(out,/\[3\]\s+Pane/);
 assert.match(out,/\[4\]\s+Pane/);
 assert.match(out,/\[5\]\s+Group \[Scroll\]/);
 assert.match(out,/\[6\]\s+Group \[Invoke,Scroll\]/);
 assert.match(out,/\[7\]\s+Unknown \[Scroll\]/);
 assert.doesNotMatch(out,/\[2\]/);
 assert.doesNotMatch(out,/\[8\]/);
});

test('preserves nameless controls that have semantic role, landmark, id, state or non-passive patterns in web windows',()=>{
 const snap={
  snapshot_id:'s2',title:'App',hwnd:101,web:true,
  nodes:[
   {i:0,depth:0,role:'Window',name:'App'},
   {i:1,depth:1,role:'Document',text:'https://example.com/app'},
   {i:2,depth:2,role:'Button',patterns:['Invoke']},
   {i:3,depth:2,role:'Custom',patterns:['Invoke']},
   {i:4,depth:2,role:'Unknown',name:'Z♪',patterns:['Invoke']},
   {i:5,depth:2,role:'Group',landmark:'main',patterns:['Invoke']},
   {i:6,depth:2,role:'Group',aid:'composer-box',patterns:['Invoke']},
   {i:7,depth:2,role:'Group',patterns:['ExpandCollapse']},
   {i:8,depth:2,role:'Pane',patterns:['Invoke'],state:{focused:true}},
   {i:9,depth:2,role:'Unknown',text:'Status ok',patterns:['Invoke']},
   {i:10,depth:2,role:'Image',patterns:['Invoke'],state:{disabled:true}},
   {i:11,depth:2,role:'Group',patterns:['Invoke'],text_unread:true},
   {i:12,depth:2,role:'Image',patterns:['Invoke'],state:{expanded:true}}
  ]
 };
 const built=buildRows(snap);
 assert.deepEqual(built.rows.map(r=>r.i),[1,2,3,4,5,6,7,8,9,10,11,12]);
 assert.equal(built.pruned,0);
});

test('keeps nameless clickable images and wrappers in native (non-web) windows',()=>{
 const snap={
  snapshot_id:'s2b',title:'Media Player',hwnd:101,
  nodes:[
   {i:0,depth:0,role:'Window',name:'Media Player'},
   {i:1,depth:1,role:'Image',patterns:['Invoke']},
   {i:2,depth:1,role:'Pane',patterns:['Invoke']},
   {i:3,depth:1,role:'Group',patterns:['Invoke']},
   {i:4,depth:1,role:'Unknown',patterns:['Invoke']}
  ]
 };
 const built=buildRows(snap);
 assert.deepEqual(built.rows.map(r=>r.i),[0,1,2,3,4]);
 assert.equal(built.pruned,0);
 const out=renderSnapshot(snap,{maxRows:80});
 assert.match(out,/\[1\]\s+Image \[Invoke\]/);
 assert.equal(blindTreeNote(snap),'');
});

test('blindTreeNote and buildRows agree when an Electron page contains only nameless Invoke wrappers',()=>{
 const snap={
  snapshot_id:'s3',title:'Canvas App',hwnd:102,web:true,
  nodes:[
   {i:0,depth:0,role:'Window',name:'Canvas App'},
   {i:1,depth:1,role:'Document',text:'https://example.com/canvas'},
   {i:2,depth:2,role:'Unknown',patterns:['Invoke']},
   {i:3,depth:3,role:'Group',patterns:['Invoke']},
   {i:4,depth:4,role:'Image',patterns:['Invoke']}
  ]
 };
 const built=buildRows(snap);
 assert.deepEqual(built.rows.map(r=>r.i),[1]);
 assert.equal(built.pruned,3);
 assert.match(blindTreeNote(snap),/^BLIND TREE: the page is in the tree but has nothing in it/);

 const noDoc={
  snapshot_id:'s4',title:'Electron App',hwnd:103,web:true,
  nodes:[
   {i:0,depth:0,role:'Window',name:'Electron App'},
   {i:1,depth:1,role:'Pane',aid:'view_1'},
   {i:2,depth:2,role:'Group',aid:'view_2',patterns:['Invoke']}
  ]
 };
 const noDocBuilt=buildRows(noDoc);
 assert.deepEqual(noDocBuilt.rows.map(r=>r.i),[0]);
 assert.equal(noDocBuilt.pruned,2);
 assert.match(blindTreeNote(noDoc),/--force-renderer-accessibility/);
});
