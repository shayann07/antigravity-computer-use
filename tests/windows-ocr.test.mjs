import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';
import {windowsOcrReferences} from '../server/build.mjs';

const read=file=>fs.readFileSync(new URL(file,import.meta.url),'utf8');

test('Windows OCR compiles only against in-box pieces and is optional',()=>{
 const build=read('../server/build.mjs');
 assert.match(build,/path\.join\(HERE, 'native', 'WindowsOcr\.cs'\)/);
 assert.match(build,/\.\.\.\(ocrRefs \? \['-define:WINRT_OCR'\] : \[\]\)/);
 // No Windows SDK union metadata: only the system's own per-namespace files.
 assert.doesNotMatch(build,/UnionMetadata|Windows Kits/);
 if(process.platform==='win32'){
  const refs=windowsOcrReferences();
  assert.ok(Array.isArray(refs),'a stock Windows has everything OCR needs');
  for(const r of refs)assert.ok(fs.existsSync(r),r);
 }
});

test('OCR runs on its own thread with a deadline and never on a zoomed picture',()=>{
 const ocr=read('../server/native/WindowsOcr.cs'),host=read('../server/native/AxonHost.cs'),runtime=read('../server/runtime.mjs');
 assert.match(ocr,/SetApartmentState\(ApartmentState\.MTA\)/);
 assert.match(ocr,/if \(!worker\.Join\(timeoutMs\)\) return null;/);
 assert.match(ocr,/#else\s+return null;\s+#endif/);
 assert.match(host,/Bool\(Get\(a, "ocr"\), false\) && Get\(a, "zoom"\) == null/);
 assert.match(runtime,/needsOcr=\['darwin','win32'\]\.includes\(process\.platform\)&&\(nodes\.length<=2\|\|rendered\.includes\('BLIND TREE'\)\|\|blindTreeNote\(tree\)!==''\)/);
});

test('a custom-drawn window with an ordinary title bar is still a blind tree',async()=>{
 const {blindTreeNote}=await import('../server/render.mjs');
 const frame=[
  {i:0,depth:0,role:'Window',name:'OCR Fixture'},
  {i:1,depth:1,role:'TitleBar',name:'OCR Fixture',aid:'TitleBar'},
  {i:2,depth:2,role:'MenuBar',name:'System Menu Bar'},
  {i:3,depth:3,role:'MenuItem',name:'System',patterns:['ExpandCollapse']},
  {i:4,depth:2,role:'Button',name:'Minimize',patterns:['Invoke']},
  {i:5,depth:2,role:'Button',name:'Maximize',patterns:['Invoke']},
  {i:6,depth:2,role:'Button',name:'Close',patterns:['Invoke']},
 ];
 assert.match(blindTreeNote({nodes:frame}),/^BLIND TREE: only the title bar came back/);
 // Anything readable in the window itself keeps it out.
 assert.equal(blindTreeNote({nodes:[...frame,{i:7,depth:1,role:'Button',name:'Start',patterns:['Invoke']}]}),'');
 // A canvas surface under the title bar is named as the surface.
 assert.match(blindTreeNote({nodes:[...frame,{i:7,depth:1,role:'Custom'}]}),/^BLIND TREE: \[7\] Custom is all this window has/);
});

// macOS has no TitleBar node: the traffic lights and the title text sit
// directly under the window, so a canvas window looked readable and never got
// OCR. The walk marks them frame_control and they count as the window frame.
test('a macOS canvas window with only its traffic lights and title is a blind tree',async()=>{
 const {blindTreeNote}=await import('../server/render.mjs');
 const frame=[
  {i:0,depth:0,role:'Window',name:'CanvasTest'},
  {i:1,depth:1,role:'Button',name:'close button',patterns:['Invoke'],frame_control:true},
  {i:2,depth:1,role:'Button',name:'full screen button',patterns:['Invoke'],frame_control:true},
  {i:3,depth:1,role:'Button',name:'minimise button',patterns:['Invoke'],frame_control:true},
  {i:4,depth:1,role:'Text',name:'CanvasTest',frame_control:true},
 ];
 assert.match(blindTreeNote({nodes:frame}),/^BLIND TREE: only the title bar came back/);
 assert.match(blindTreeNote({nodes:[...frame,{i:5,depth:1,role:'Image'}]}),/^BLIND TREE: \[5\] Image is all this window has/);
 assert.equal(blindTreeNote({nodes:[...frame,{i:5,depth:1,role:'Button',name:'Play',patterns:['Invoke']}]}),'','a real control keeps it readable');
 // Without the mark the same buttons are the app's own and the tree is readable.
 assert.equal(blindTreeNote({nodes:frame.map(({frame_control,...n})=>n)}),'');
 const host=read('../server/native/AxonHost.swift');
 assert.match(host,/let macFrameSubroles: Set<String> = \["AXCloseButton", "AXMinimizeButton", "AXZoomButton", "AXFullScreenButton"\]/);
 assert.match(host,/if depth == 1 && \(macFrameSubroles\.contains\(subrole\) \|\| \(role == "AXStaticText" && !title\.isEmpty && \(name == title \|\| textVal == title\)\)\) \{ node\["frame_control"\] = true \}/);
});
