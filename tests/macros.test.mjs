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
 await assert.rejects(call(r,'computer_run',{hwnd:7,observation_id:'o1',reason:'Drive',save:'typed',steps:[{kind:'type',text:'secret'}]}),e=>e.code==='bad_arguments'&&/carries text/.test(e.message));
 assert.deepEqual(listMacros(dir),[],'text is never saved');
 await assert.rejects(call(r,'computer_run',{hwnd:7,observation_id:'o1',reason:'Drive',macro:'lap',steps:[{kind:'key',keys:'w'}]}),e=>e.code==='bad_arguments');
 await assert.rejects(call(r,'computer_run',{hwnd:7,observation_id:'o1',reason:'Drive'}),e=>e.code==='bad_arguments');
 await assert.rejects(call(r,'computer_run',{hwnd:7,observation_id:'o1',reason:'Drive',macro:'lap'}),e=>e.code==='macro_not_found');
 saveMacro(dir,'lap',[{kind:'key',keys:'w:100'}]);
 r.action=async(op,args)=>{seen.push({op,args});return {result:{held_ms:100},input_completed:true};};
 const out=await call(r,'computer_run',{hwnd:9,observation_id:'o5',reason:'Replay',macro:'lap'});
 assert.equal(seen.length,1,JSON.stringify(out));assert.equal(seen[0].op,'key');assert.equal(seen[0].args.hwnd,9);assert.equal(seen[0].args.reason,'Replay');assert.equal(seen[0].args.observation_id,'o5');assert.equal(seen[0].args.keys,'w:100');
});

test('the CLI parses hold, look and a macro replay into tool arguments',async()=>{
 const {describeCommand}=await import('../scripts/desktop.mjs');const {parseArguments,parseRunArguments}=await import('../scripts/arguments.mjs');
 const hold=parseArguments(describeCommand('hold').inputSchema,['--hwnd','7','--observation-id','o1','--keys','w+a','--ms','5000','--reason','Drive']);
 assert.equal(hold.keys,'w+a');assert.equal(hold.ms,5000);assert.equal(hold.hwnd,7);
 const look=parseArguments(describeCommand('look').inputSchema,['--hwnd','7','--observation-id','o1','--dx','-300','--dy','0','--ms','250','--reason','Steer']);
 assert.equal(look.dx,-300);assert.equal(look.dy,0);
 const run=parseRunArguments(describeCommand('run').inputSchema,['--hwnd','7','--observation-id','o1','--macro','lap-start','--reason','Replay'],describeCommand);
 assert.equal(run.macro,'lap-start');assert.equal(run.steps,undefined);
 const reflex=parseArguments(describeCommand('reflex').inputSchema,['--hwnd','7','--observation-id','o1','--ms','1000','--reason','Lane','--rules','region 600,500,200,60 mean_x < 0.45 -> tap a 80;region 600,500,200,60 mean_x > 0.55 -> tap d 80']);
 assert.deepEqual(reflex.rules,['region 600,500,200,60 mean_x < 0.45 -> tap a 80','region 600,500,200,60 mean_x > 0.55 -> tap d 80']);
});
