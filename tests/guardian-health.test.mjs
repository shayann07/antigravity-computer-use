// Native controls that hang without exiting (SIGSTOP on a Mac) used to wedge
// the controller for good: Stop and End timed out as unconfirmed, ready and
// shutdown refused, and nothing ever ended the hung process. The guardian now
// checks its own process while no request is pending and kills it, by its own
// handle, after consecutive missed replies. Inert: fake processes, no input.
import test from 'node:test';import assert from 'node:assert/strict';import {EventEmitter} from 'node:events';import {PassThrough} from 'node:stream';import {lfLines} from '../server/lf-lines.mjs';
import {Guardian} from '../server/guardian.mjs';

// answer: reply to every request; silent: read requests but never reply.
function fakeChild({answer=true}={}){
 const child=new EventEmitter();child.stdin=new PassThrough();child.stdout=new PassThrough();child.stderr=new PassThrough();child.pid=4242;child.signals=[];child.requests=[];
 child.kill=signal=>{child.signals.push(signal);setImmediate(()=>child.emit('close',null,signal||'SIGTERM'));return true;};
 lfLines(child.stdin).on('line',line=>{let m;try{m=JSON.parse(line);}catch{return;}child.requests.push(m);if(answer&&m.id!==undefined)child.stdout.write(JSON.stringify({id:m.id,state:'idle'})+'\n');});
 setImmediate(()=>child.stdout.write(JSON.stringify({ev:'ready',pid:child.pid})+'\n'));
 return child;
}
function make(options={},childOptions={}){
 const children=[];
 const guardian=new Guardian({},{spawnProcess:()=>{const c=fakeChild(childOptions);children.push(c);return c;},host:()=>({exe:'fixture'}),bootTimeout:2000,healthIntervalMs:20,healthTimeoutMs:20,healthOp:'attach',now:()=>0,...options});
 // A fixed clock: a slow runner cannot make a tick look late and skip it.
 return {guardian,children};
}
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const stderrQuiet=t=>{const write=process.stderr.write;process.stderr.write=()=>true;t.after(()=>{process.stderr.write=write;});};

test('hung native controls are killed after consecutive missed checks and reported as exited',async t=>{
 stderrQuiet(t);
 const {guardian,children}=make({},{answer:false});
 const states=[];guardian.on('state',(state,reason)=>states.push([state,reason]));
 await guardian.start();
 await sleep(300);
 assert.deepEqual(children[0].signals,['SIGKILL'],'the hung process is killed by its own handle');
 assert.equal(guardian.unresponsiveKilled?.pid,4242);
 assert.ok(guardian.unresponsiveKilled.misses>=2,'one miss is not enough');
 assert.equal(guardian.proc,null,'the exit path ran');
 assert.deepEqual(states.at(-1),['stopped','guardian_exited']);
 assert.equal(guardian.lastExit.unresponsive,true,'the exit record says why, for status and the incident');
 assert.ok(children[0].requests.every(m=>m.op==='attach'),'only the side-effect-free check is sent');
});

test('answering native controls are never killed',async t=>{
 const {guardian,children}=make({shutdownGrace:20,killTimeout:200});
 await guardian.start();
 await sleep(300);
 assert.deepEqual(children[0].signals,[]);
 assert.ok(children[0].requests.filter(m=>m.op==='attach').length>=3,'checks keep running');
 await guardian.close({normal:true});
});

test('no check is sent while a request is pending, such as an open access prompt',async t=>{
 const {guardian,children}=make({},{answer:false});
 await guardian.start();
 // A prompt the fake never answers stays pending for this whole test.
 const prompt=guardian.prompt({kind:'app'}).catch(()=>{});
 await sleep(300);
 assert.deepEqual(children[0].signals,[],'a pending prompt is never taken for a hang');
 assert.deepEqual(children[0].requests.map(m=>m.op),['prompt']);
 children[0].emit('close',0,null);await prompt;
});

test('a late tick after sleep resets the count instead of killing',async t=>{
 stderrQuiet(t);
 let clock=0;
 const {guardian,children}=make({now:()=>clock},{answer:false});
 await guardian.start();
 // Every tick looks late, as after a long sleep: never counts a miss.
 const advance=setInterval(()=>{clock+=1000;},5);
 await sleep(300);clearInterval(advance);
 assert.deepEqual(children[0].signals,[]);
 assert.deepEqual(children[0].requests,[]);
 children[0].emit('close',0,null);
});

test('checks are off unless asked for, and never start the controls',async t=>{
 const {guardian,children}=make({healthIntervalMs:0},{answer:false});
 await sleep(100);
 assert.equal(children.length,0,'no process is spawned by a check');
 await guardian.start();
 await sleep(200);
 assert.deepEqual(children[0].requests,[]);
 assert.deepEqual(children[0].signals,[]);
 children[0].emit('close',0,null);
});

test('the runtime turns checks on for macOS and Windows, each with the check its controls answer',async()=>{
 const fs=await import('node:fs');
 const source=fs.readFileSync(new URL('../server/runtime.mjs',import.meta.url),'utf8');
 assert.match(source,/new Guardian\(env,\{healthIntervalMs:\['darwin','win32'\]\.includes\(process\.platform\)\?10000:0\}\)/);
 const g=fs.readFileSync(new URL('../server/guardian.mjs',import.meta.url),'utf8');
 assert.match(g,/healthOp=process\.platform==='win32'\?'visual_status':'attach'/);
});

test('a reply to any request restarts the miss count, so misses must be consecutive',async t=>{
 stderrQuiet(t);
 // Silent to checks, but the process emits a line between them, as a live
 // process does while it serves real requests.
 const {guardian,children}=make({healthMisses:2},{answer:false});
 await guardian.start();
 const chatter=setInterval(()=>children[0].stdout.write(JSON.stringify({ev:'state',state:'idle'})+'\n'),15);
 await sleep(300);clearInterval(chatter);
 assert.deepEqual(children[0].signals,[],'lines from the process prove it is alive');
 children[0].emit('close',0,null);
});

test('a request that becomes pending while a check waits is not counted as a miss',async t=>{
 stderrQuiet(t);
 const {guardian,children}=make({healthTimeoutMs:60,healthMisses:1},{answer:false});
 await guardian.start();
 // Let one check go out, then open a prompt the fake never answers.
 await sleep(30);
 const prompt=guardian.prompt({kind:'app'}).catch(()=>{});
 await sleep(300);
 assert.deepEqual(children[0].signals,[]);
 children[0].emit('close',0,null);await prompt;
});

test('status says when the controls were ended for not answering',async()=>{
 const fs=await import('node:fs');
 const source=fs.readFileSync(new URL('../server/runtime.mjs',import.meta.url),'utf8');
 assert.match(source,/!this\.guardian\.proc&&this\.guardian\.lastExit\?\.unresponsive===true\?\{controls_ended_unresponsive:true\}/);
});

test('Windows controls are checked with visual_status, which they answer; attach is silent there',async t=>{
 stderrQuiet(t);
 const {guardian,children}=make({healthOp:'visual_status'});
 await guardian.start();
 await sleep(200);
 assert.deepEqual(children[0].signals,[],'answered checks never kill the controls');
 assert.ok(children[0].requests.length>=2&&children[0].requests.every(m=>m.op==='visual_status'),JSON.stringify(children[0].requests));
 await guardian.close({normal:true});
});
