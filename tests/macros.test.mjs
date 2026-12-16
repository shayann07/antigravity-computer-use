import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';import path from 'node:path';
import {testDirectory} from './paths.mjs';
import {saveMacro,loadMacro,listMacros,MAX_MACROS} from '../server/macros.mjs';
import {call} from '../server/desktop-tools.mjs';

const fresh=()=>{const d=path.join(testDirectory('macros'),'run-'+process.pid+'-'+Math.random().toString(36).slice(2));fs.mkdirSync(d,{recursive:true});return d;};

test('macros save and load by name, refuse bad names, missing and corrupt files, and cap the count',()=>{
 const dir=fresh(),steps=[{kind:'key',keys:'w:800'},{kind:'key',keys:'enter'}];
 assert.equal(saveMacro(dir,'lap-start',steps),'lap-start');assert.deepEqual(loadMacro(dir,'lap-start'),steps);
 assert.deepEqual(listMacros(dir),['lap-start']);
 for(const bad of ['../x','Lap','a b','','-x','x'.repeat(41)])assert.throws(()=>saveMacro(dir,bad,steps),e=>e.code==='bad_arguments',bad);
 assert.throws(()=>loadMacro(dir,'nope'),e=>e.code==='macro_not_found');
 fs.writeFileSync(path.join(dir,'broken.json'),'{');assert.throws(()=>loadMacro(dir,'broken'),e=>e.code==='macro_unreadable');
 fs.writeFileSync(path.join(dir,'empty.json'),JSON.stringify({version:1,steps:[]}));assert.throws(()=>loadMacro(dir,'empty'),e=>e.code==='macro_unreadable');
 const full=fresh();for(let i=0;i<MAX_MACROS;i++)saveMacro(full,'m'+i,steps);
 assert.throws(()=>saveMacro(full,'one-more',steps),e=>e.code==='macro_limit');saveMacro(full,'m0',steps);
});

test('run saves a validated plan and replays it with the window and reason of the replay',async()=>{
 const dir=fresh(),seen=[];
 const r={macroDir:dir,driver:{}};
 // A plan that fails validation is not saved.
 await assert.rejects(call(r,'computer_run',{hwnd:7,observation_id:'o1',reason:'Drive',save:'bad',steps:[{kind:'nope'}]}));
 assert.deepEqual(listMacros(dir),[]);
 await assert.rejects(call(r,'computer_run',{hwnd:7,observation_id:'o1',reason:'Drive',macro:'lap',steps:[{kind:'key',keys:'w'}]}),e=>e.code==='bad_arguments');
 await assert.rejects(call(r,'computer_run',{hwnd:7,observation_id:'o1',reason:'Drive'}),e=>e.code==='bad_arguments');
 await assert.rejects(call(r,'computer_run',{hwnd:7,observation_id:'o1',reason:'Drive',macro:'lap'}),e=>e.code==='macro_not_found');
 saveMacro(dir,'lap',[{kind:'key',keys:'w:100'}]);
 r.action=async(op,args)=>{seen.push({op,args});return {result:{held_ms:100},input_completed:true};};
 const out=await call(r,'computer_run',{hwnd:9,observation_id:'o5',reason:'Replay',macro:'lap'});
 assert.equal(seen.length,1,JSON.stringify(out));assert.equal(seen[0].op,'key');assert.equal(seen[0].args.hwnd,9);assert.equal(seen[0].args.reason,'Replay');assert.equal(seen[0].args.observation_id,'o5');assert.equal(seen[0].args.keys,'w:100');
});
