import test from 'node:test';import assert from 'node:assert/strict';import net from 'node:net';import path from 'node:path';import fs from 'node:fs';
import {waitableTurn,awaitTurn,request,TURN_WAIT_MS} from '../scripts/desktop.mjs';
import {RECOVERY_GUIDE} from '../server/recovery-guide.mjs';
import {testDirectory} from './paths.mjs';

const live={ok:true,owner:'other',task_open:true,state:'active',task_liveness:'active'};

test('only another agent\'s live task or fresh reservation is waited for',()=>{
 assert.equal(waitableTurn(live),true);
 assert.equal(waitableTurn({...live,task_liveness:'idle'}),true);
 assert.equal(waitableTurn({...live,state:'idle'}),true,'a held task reports idle until it sends input');
 assert.equal(waitableTurn({ok:true,owner:'other',task_open:false,state:'idle'}),true,'reservation');
 for(const state of [
  {...live,owner:'self'},{...live,owner:'unknown'},{...live,owner:'none'},
  {...live,state:'stopped'},{...live,state:'paused'},{...live,task_liveness:'orphaned'},
  {...live,recovered_task:true},{...live,client_build_mismatch:true},{...live,controller_ownership_lost:true},
  {ok:true,owner:'other',task_open:false,state:'stopped'},{...live,ok:false},null
 ])assert.equal(waitableTurn(state),false,JSON.stringify(state));
});

test('the wait polls status until the other task ends, within its budget',async()=>{
 let clock=0;const sleeps=[];const states=[live,live,{ok:true,owner:'none',task_open:false,state:'idle'}];
 const out=await awaitTurn(async()=>states.shift(),{sleep:async ms=>{sleeps.push(ms);clock+=ms;},now:()=>clock});
 assert.deepEqual(out,{waited_ms:2000,still_owned:false});assert.deepEqual(sleeps,[1000,1000]);
});

test('the wait gives up at its budget and says the task is still owned',async()=>{
 let clock=0,polls=0;
 const out=await awaitTurn(async()=>{polls++;return live;},{budgetMs:3500,sleep:async ms=>{clock+=ms;},now:()=>clock});
 assert.equal(out.still_owned,true);assert.equal(out.waited_ms,3500);assert.equal(polls,5);
 assert.ok(TURN_WAIT_MS<=45000,'wait plus ready must fit common 60 s agent shell limits');
});

test('a Stop or orphan is never waited for',async()=>{
 let slept=false;
 for(const state of [{...live,state:'stopped'},{...live,task_liveness:'orphaned'}]){
  const out=await awaitTurn(async()=>state,{sleep:async()=>{slept=true;}});
  assert.equal(out.still_owned,false);
 }
 assert.equal(slept,false);
});

test('the still-owned reply has a recovery step that runs ready again',()=>{
 assert.equal(RECOVERY_GUIDE.wait_for_turn_then_ready.command,'ready');
 assert.equal(RECOVERY_GUIDE.wait_for_turn_then_ready.actor,'agent');
});

function fakeService(handler){
 const dir=testDirectory('turn-wait');fs.mkdirSync(dir,{recursive:true});
 // macOS caps a socket path at 104 bytes and CI checkouts are deep, so the
 // socket stays in .localdata but is named relative to the working folder.
 const socket=path.join(dir,`s${process.pid}.sock`),relative=path.relative(process.cwd(),socket);
 const pipe=process.platform==='win32'?`\\\\.\\pipe\\agcu-turn-${process.pid}-${Date.now()}`:relative.length<socket.length?relative:socket;
 const seen=[];
 const server=net.createServer(socket=>{let buffer='';socket.setEncoding('utf8');socket.on('data',chunk=>{buffer+=chunk;const i=buffer.indexOf('\n');if(i<0)return;const message=JSON.parse(buffer.slice(0,i));seen.push(message.command);socket.end(JSON.stringify(handler(message,seen))+'\n');});});
 return new Promise(resolve=>server.listen(pipe,()=>resolve({pipe,seen,close:()=>new Promise(r=>server.close(r))})));
}

test('ready waits for another agent, then claims once the controller is free',async()=>{
 let statusCalls=0;
 const service=await fakeService(message=>{
  if(message.command==='status'){statusCalls++;return statusCalls<3?live:{ok:true,owner:'none',task_open:false,state:'idle'};}
  if(message.command==='claim')return {ok:true,task_token:'a'.repeat(64)};
  if(message.command==='ready')return {ok:true,ready:true};
  return {ok:false,error:{code:'unexpected'}};
 });
 try{
  const session={pipe:service.pipe,secret:'s',task_protocol:1};
  let waitedFor=0;
  const result=await request(session,'ready',{},10000,undefined,{turnWait:(status,options)=>awaitTurn(status,{...options,pollMs:5,now:()=>waitedFor,sleep:async ms=>{waitedFor+=ms;}})});
  assert.equal(result.ok,true);assert.equal(result.task_token,'a'.repeat(64));
  assert.deepEqual(service.seen.filter(c=>c!=='status'),['claim','ready']);
  assert.equal(statusCalls,3);assert.ok(waitedFor>0);
  assert.equal(result.waited_ms,10,'a ready that waited says how long');
 }finally{await service.close();}
});

test('ready that is still blocked after the wait sends no claim and no input',async()=>{
 const service=await fakeService(message=>message.command==='status'?live:{ok:false,error:{code:'unexpected'}});
 try{
  const session={pipe:service.pipe,secret:'s',task_protocol:1};
  const result=await request(session,'ready',{},10000,undefined,{turnWait:async()=>({waited_ms:45000,still_owned:true})});
  assert.equal(result.ok,false);assert.equal(result.error.code,'task_owned');assert.equal(result.next_action,'wait_for_turn_then_ready');assert.equal(result.waited_ms,45000);
  assert.deepEqual(service.seen,[]);
 }finally{await service.close();}
});

test('a claim lost to another waiter keeps waiting while that task is live',async()=>{
 let claims=0,busyPolls=0;
 const service=await fakeService(message=>{
  if(message.command==='status')return claims===1&&busyPolls++<2?live:{ok:true,owner:'none',task_open:false,state:'idle'};
  if(message.command==='claim'){claims++;return claims===1?{ok:false,error:{code:'task_owned',message:'raced'}}:{ok:true,task_token:'b'.repeat(64)};}
  if(message.command==='ready')return {ok:true,ready:true};
 });
 try{
  const session={pipe:service.pipe,secret:'s',task_protocol:1};
  const turnWait=(status,options)=>awaitTurn(status,{...options,sleep:async()=>{}});
  const result=await request(session,'ready',{},10000,undefined,{turnWait});
  assert.equal(result.ok,true);assert.equal(claims,2);
 }finally{await service.close();}
});
