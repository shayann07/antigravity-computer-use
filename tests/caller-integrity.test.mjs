import test from 'node:test';
import assert from 'node:assert/strict';
import {callerIntegrityLow,withCallerIntegrity} from '../scripts/desktop.mjs';
import {withRecovery} from '../server/recovery-guide.mjs';
import {recoveryAdvice} from '../server/recovery.mjs';

// #156: a Low-integrity caller (the Antigravity CLI's sandboxed terminal) is
// told why it cannot reach the controller, instead of "unreachable".
const groups=label=>`"Everyone","Well-known group","S-1-1-0","Mandatory group, Enabled by default, Enabled group"\r\n"Mandatory Label\\${label} Mandatory Level","Label","${label==='Low'?'S-1-16-4096':label==='Medium'?'S-1-16-8192':'S-1-16-12288'}",""\r\n`;

test('Low integrity is read from the caller token on Windows only',()=>{
 const run=label=>()=>({status:0,stdout:groups(label)});
 assert.equal(callerIntegrityLow({platform:'win32',run:run('Low')}),true);
 assert.equal(callerIntegrityLow({platform:'win32',run:run('Medium')}),false);
 assert.equal(callerIntegrityLow({platform:'win32',run:run('High')}),false);
 assert.equal(callerIntegrityLow({platform:'darwin',run:()=>{throw Error('must not run');}}),false);
 assert.equal(callerIntegrityLow({platform:'win32',run:()=>({status:1,stdout:''})}),false,'an unreadable token is not called low');
 assert.equal(callerIntegrityLow({platform:'win32',run:()=>{throw Error('no whoami');}}),false);
});

test('connection failures from a Low caller become caller_low_integrity with a human next step',()=>{
 for(const code of ['session_unavailable','session_unresponsive','session_disconnected']){
  const reply=withRecovery(withCallerIntegrity({ok:false,error:{code,message:'unreachable'},next_action:'ready_to_restart_controller'},()=>true));
  assert.equal(reply.error.code,'caller_low_integrity');
  assert.equal(reply.error.cause,code);
  assert.match(reply.error.message,/Low integrity/);
  assert.match(reply.error.message,/Nothing was sent to the desktop/);
  assert.equal(reply.next_action,'run_agent_unsandboxed');
  assert.equal(reply.replay_allowed,false);
  assert.equal(reply.recovery.actor,'human');
 }
 const storage=withCallerIntegrity({ok:false,error:{code:'session_unresponsive',message:'x'},diagnostic_error:'private_diagnostic_storage_unavailable'},()=>true);
 assert.equal(storage.error.code,'caller_low_integrity');
 assert.deepEqual(recoveryAdvice({ok:false,error:{code:'caller_low_integrity'}}),{next_action:'run_agent_unsandboxed',replay_allowed:false});
});

test('other replies and Medium callers are left exactly as they were',()=>{
 const unreachable={ok:false,error:{code:'session_unavailable',message:'unreachable'}};
 assert.equal(withCallerIntegrity(unreachable,()=>false),unreachable);
 const refused={ok:false,error:{code:'protected_app',message:'no'}};
 let asked=false;assert.equal(withCallerIntegrity(refused,()=>{asked=true;return true;}),refused);
 assert.equal(asked,false,'the token is read only on connection failures');
 const ok={ok:true};assert.equal(withCallerIntegrity(ok,()=>true),ok);
});
