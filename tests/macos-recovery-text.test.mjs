import test from 'node:test';import assert from 'node:assert/strict';
import {RECOVERY_GUIDE,inputCleanupEntry,priorInputEntry} from '../server/recovery-guide.mjs';
import {cleanupHint} from '../server/driver.mjs';
import {recoveryAdvice} from '../server/recovery.mjs';

const WINDOWS='Run diagnostics once. When status shows no input held and the native worker has exited, run stop once: it confirms the cleanup only with proof, and the next ready starts a fresh task. Never replay the interrupted action, and do not restart the controller.';

test('macOS cleanup advice names the steps that work, in their order; Windows keeps its text',()=>{
 const mac=inputCleanupEntry('darwin'),windows=inputCleanupEntry('win32');
 assert.equal(mac.actor,'agent');assert.equal(mac.command,'stop');
 // stop first; end only when stop is refused (controls gone, task closed); ready last.
 assert.match(mac.safe_when,/^Run stop once\. Only if stop is refused, run end once\. Then run ready either way/);
 assert.match(mac.safe_when,/only with proof that nothing is held/);assert.match(mac.safe_when,/Never replay/);
 assert.match(mac.safe_when,/restart the Mac/);
 assert.deepEqual({...windows},{actor:'operator',command:'diagnostics',safe_when:WINDOWS});
 assert.deepEqual({...RECOVERY_GUIDE.inspect_input_cleanup},{...inputCleanupEntry(process.platform)});
});

test('after a restart with an open task, macOS says to end it once; Windows keeps its text',()=>{
 const mac=priorInputEntry('darwin'),windows=priorInputEntry('win32');
 assert.equal(mac.actor,'agent');assert.equal(mac.command,'end');assert.match(mac.safe_when,/only with proof/);assert.match(mac.safe_when,/Never replay/);
 assert.deepEqual({...windows},{actor:'operator',command:'diagnostics',safe_when:'Run diagnostics once and report the incident ID; the previous task may have sent input, so do not end or replay until its cleanup is verified. controls shows the bar with Stop available.'});
 assert.deepEqual({...RECOVERY_GUIDE.inspect_prior_input_cleanup},{...priorInputEntry(process.platform)});
});

test('the native worker hint gives the same macOS steps and leaves the Windows hints alone',()=>{
 assert.match(cleanupHint(undefined,'darwin'),/Run stop once\. Only if stop is refused, run end once\./);
 assert.equal(cleanupHint(undefined,'win32'),'Do not repeat the interrupted action. Once the native worker has exited, run stop once: it confirms the cleanup, and the next ready starts a fresh task.');
 assert.equal(cleanupHint('kept','win32'),'kept');
});

test('a macOS controller that lost its ownership points at end, as its hint does',{skip:process.platform!=='darwin'},()=>{
 const advice=recoveryAdvice({error:{code:'service_ownership_lost'}},'computer_ready');
 assert.equal(advice.next_action,'end_then_shutdown_lost_controller');assert.equal(advice.replay_allowed,false);
 assert.equal(RECOVERY_GUIDE[advice.next_action].command,'end');assert.match(RECOVERY_GUIDE[advice.next_action].safe_when,/end, then shutdown, then ready/);
});

test('macOS picker and out-of-view refusals send the agent back to look, never to replay',{skip:process.platform!=='darwin'},()=>{
 for(const code of ['no_click_point','focus_failed','file_dialog_not_found','file_dialog_question','file_dialog_other_name','file_dialog_path_mismatch','file_dialog_field_not_found','file_dialog_confirmation_required']){
  const advice=recoveryAdvice({error:{code}},'computer_file_dialog');
  assert.equal(advice.next_action,'observe_again',code);assert.equal(advice.replay_allowed,false,code);
 }
});

test('a pane that moved without showing the control is not a free retry; an owner that cannot be checked is not ended',{skip:process.platform!=='darwin'},()=>{
 assert.equal(recoveryAdvice({error:{code:'no_click_point'}},'computer_scroll').replay_allowed,false);
 for(const code of ['global_owner_unverified','input_lease_stale']){
  const advice=recoveryAdvice({error:{code}},'computer_ready');
  assert.equal(advice.next_action,'inspect_unverified_owner',code);assert.equal(advice.replay_allowed,false,code);
  assert.equal(RECOVERY_GUIDE[advice.next_action].command,'diagnostics');assert.match(RECOVERY_GUIDE[advice.next_action].safe_when,/do not end/);
 }
});
