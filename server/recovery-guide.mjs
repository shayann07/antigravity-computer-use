// One table for every next_action the runtime and scripts can return.
// actor: who must act next (agent, human at the desk, or operator inspecting
// private evidence). command: the exact CLI command, or null with a reason.
// safe_when: the condition under which that step is safe. Replies receive this
// as an additive `recovery` object; tests fail when a next_action has no entry.
const A='agent',H='human',O='operator';
const entry=(actor,command,safe_when,reason)=>Object.freeze(command===null?{actor,command,safe_when,reason}:{actor,command,safe_when});
// Found by producing each unconfirmed state on a Mac: stop settles it while the
// controls answer or have just exited with the task open; once the task is
// closed and its controls are gone, only end can check the same proof.
export const MAC_CLEANUP_STEPS='Run stop once. Only if stop is refused, run end once. Then run ready either way: it starts a fresh task. Each step settles the cleanup only with proof that nothing is held. If ready still reports it unconfirmed, the controls no longer answer: tell the person, ask them to restart the Mac when it suits them, then run ready.';
export const inputCleanupEntry=(platform=process.platform)=>platform==='darwin'
 ?entry(A,'stop',MAC_CLEANUP_STEPS+' Never replay the interrupted action.')
 :entry(O,'diagnostics','Run diagnostics once. When status shows no input held and the native worker has exited, run stop once: it confirms the cleanup only with proof, and the next ready starts a fresh task. Never replay the interrupted action, and do not restart the controller.');
// The controller restarted with a task open that had sent input. On macOS end
// checks the ledger and the recorded processes itself and closes the task only
// with proof, so it is the next step, not something to hold back.
export const priorInputEntry=(platform=process.platform)=>platform==='darwin'
 ?entry(A,'end','Run end once: it closes the leftover task only with proof that no key or button is held. Then run ready. Never replay the interrupted action. If end is refused, run diagnostics once and report the incident ID.')
 :entry(O,'diagnostics','Run diagnostics once and report the incident ID; the previous task may have sent input, so do not end or replay until its cleanup is verified. controls shows the bar with Stop available.');
export const RECOVERY_GUIDE=Object.freeze({
 discover_or_launch:entry(A,'apps','Controls are visible and the task is ready.'),
 observe_again:entry(A,'snapshot','Always; take a fresh observation before any further input.'),
 use_returned_frame:entry(A,null,'The reply carries a fresh frame and no input was sent; continue from its observation_id instead of taking another snapshot.','The refusal already includes the current view.'),
 keep_window_size:entry(A,null,'Nothing was changed. The window has a fixed size; use it as it is, or minimise or restore it. Do not try to resize it another way.','The app does not allow this window to be resized.'),
 restore_before_observing:entry(A,'window_state','This task minimised the window. Run window_state --state restore on it once before observing it again; do not poll a minimised window.'),
 focus_target_then_observe:entry(A,'focus','The target window still exists; observe again after focusing.'),
 discover_apps_then_observe:entry(A,'apps','Always; pick the window again from the list before observing.'),
 inspect_effect_without_replay:entry(A,'snapshot','Always; check what changed and never repeat the uncertain action.'),
 observe_and_retarget:entry(A,'snapshot','No click or other input reached the target. Observe again, then target the control by index or name, or wait until the covering window is gone; never click through it.'),
 fix_drag_points:entry(A,'drag','No input was sent. Send the drag once with either from/to or 2 to 400 points.'),
 fix_app_path:entry(A,'launch','Nothing was started. Launch again once with the full path of an existing executable; for a Windows 11 Store app use the .exe inside (Get-AppxPackage <name>).InstallLocation. No approval or setup step is involved.'),
 observe_app_no_picker:entry(A,'snapshot','No filename was entered. The control did not open a picker; observe the app and send file_dialog only after a picker is seen.'),
 retry_file_dialog_with_keyboard:entry(A,'file_dialog','Nothing was pasted and no confirmation was sent. Observe the dialog, then run file_dialog alone once with --entry-method keyboard; a filename mismatch is refused before confirmation.'),
 enter_without_clipboard:entry(A,'snapshot','Nothing was pasted. Observe again, then enter short text with type, a file name with file_dialog --entry-method keyboard, or ask the human to copy something else first.'),
 fix_arguments_and_resume_after_completed:entry(A,'describe','Earlier steps in this batch were already sent (see completed). Do not replay the batch. Correct the step at failed_index, observe again, and send only the steps from failed_index on.'),
 fix_arguments_and_retry:entry(A,'describe','Nothing was sent to the desktop, so replay is allowed. Correct the flag, selector, path or text named in the error (describe COMMAND lists the accepted flags) and run the command once more.'),
 choose_permitted_target:entry(A,'apps','No input was sent. Do not retry this target or key; pick a different window or action, or tell the human which step they must do themselves.'),
 await_human_unlock:entry(H,null,'The human unlocks the desktop; then run ready again.','The lock screen is human-only.'),
 wait_for_update:entry(A,'status','Wait until status shows the update finished; send no input meanwhile.'),
 wait_for_pending_operation:entry(A,'status','Wait for the running action to finish (status shows it), then send the next one.'),
 run_agent_unsandboxed:entry(H,null,'The human runs the agent so its terminal commands are not sandboxed (normal integrity), then asks again.','The agent runs commands at Low integrity, which Windows keeps away from the desktop controller on purpose.'),
 ready_to_restart_controller:entry(A,'ready','No controller is running, so ready starts one. No approval or manual step is needed. Do not replay the interrupted action: observe again first.'),
 ask_then_restart_controller:entry(A,'restart','Ask the person in chat whether you may restart Computer Use. After a yes, run restart --approved once yourself, then ready; never ask them to open a file. It sends no input and keeps any Stop.'),
 ready_after_sidecar_restart:entry(A,'ready','Run ready: it waits for the App sidecar\'s controller, or starts one when Antigravity is closed. Do not replay the interrupted action: observe again first.'),
 ready_then_use_task_token:entry(A,'ready','No other task is open in this session.'),
 end_owned_task_then_shutdown:entry(A,'end','This session owns the open task.'),
 end_then_shutdown_lost_controller:entry(A,'end','The controller lost its hold on this installation and has stopped input. Run end, then shutdown, then ready: it starts a fresh controller. Never replay the interrupted action.'),
 ready_again:entry(A,'ready','The app that ran the service quit while no task was open. Nobody pressed Stop, and nothing is held. Run ready once more; it opens the task.'),
 end_unsent_task:entry(A,'end','The reply reports prior_stop_check "A task is open" for your own task that sent no input; run end once, then ready.'),
 end_recovered_task:entry(A,'end','The reply reports the leftover task never sent input and its owner is gone; run end once.'),
 wait_for_turn_then_ready:entry(A,'ready','Another agent is still using the desktop and nothing was sent. Run ready again to keep waiting your turn; never end or stop the other task.'),
 wait_for_controller_then_observe:entry(A,'status','Wait until status shows no other task, then observe again.'),
 wait_for_task_end:entry(A,'status','Wait until status shows task_open false before updating.'),
 inspect_recovered_task:entry(A,'end','Run end once; if it is refused, follow the recovery in that reply.'),
 inspect_status_then_human_controls:entry(A,'status','Read status; if stopped, ask the human to use the control bar.'),
 await_user_decision:entry(H,null,'The human answers the approval prompt on screen.','Approvals are human-only.'),
 human_leaves_password_box:entry(H,null,'The person moves the focus out of the password box; then ask before recording again. Nothing was recorded.','Keys are never recorded in a password box.'),
 report_and_wait_for_human:entry(H,null,'The human stopped the task. Report what was done and wait for the human to ask again; never retry immediately. The next ready starts a fresh task and asks for app approval again.','Only the human restarts work after Stop.'),
 renew_task_and_continue:entry(A,'end','The session or action budget ran out and no input was sent. Run end, then ready, then observe and continue from the first unfinished step.'),
 ask_human_before_resume:entry(H,null,'An older native helper reports a pause and there is no Resume. The human presses Esc; ready then starts a fresh task.','Only the human ends a pause.'),
 native_update_required:entry(O,'update','The native controls are older than this runtime and still hold Stop. Install the update that removes the native latch.'),
 inspect_owner_stop:entry(O,null,'The operator inspects the unconfirmed Stop from the installation that holds it.','Only that installation can settle its Stop.'),
 await_human_window_recovery:entry(H,null,'The human restores or shows the target window.','Window state is changed by the human.'),
 await_human_space_switch:entry(H,null,'The human switches to the desktop or Space holding the target.','Desktop switching is human-only.'),
 await_human_fullscreen_exit:entry(H,null,'The human leaves full screen on the target.','Full-screen exit is human-only.'),
 await_human_permission_grant:entry(H,null,'The human grants the requested OS permission in System Settings to the app that started Computer Use (the app running the agent) and to AxonHost, then quits and reopens that app.','OS permissions are human-only.'),
 human_close_other_copy:entry(H,null,'The human closes the other copy of Computer Use, or ends its task; then run ready again.','Only one copy can control this PC at a time.'),
 start_on_visible_desktop:entry(A,'end','Ask the person in chat whether you may restart Computer Use. After a yes, run end with your task token, shutdown, then ready once yourself. Only if the same reply returns can your terminal not reach their screen; then ask them to open the installed Start Computer Use launcher once.'),
 human_free_stop_hotkey:entry(H,null,'The human frees Ctrl+Alt+F12 or its fallback Ctrl+Alt+Shift+F12: usually by turning off Intel graphics hotkeys (igfxEM.exe), or by closing another computer-use helper or an older Computer Use; then the agent runs end, then ready.','Control never starts without its emergency Stop hotkey.'),
 await_legacy_owner_shutdown:entry(H,null,'The human closes the older controller that still owns the desktop.','The older controller cannot be ended by this one.'),
 inspect_prior_input_cleanup:priorInputEntry(),
 inspect_unverified_owner:entry(O,'diagnostics','Run diagnostics once and report the incident ID. Another installation or an earlier controller may still hold the input and could not be checked, so do not end or replay.'),
 inspect_input_cleanup:inputCleanupEntry(),
 inspect_stop_persistence_without_restart:entry(O,'diagnostics','Run diagnostics once; private storage must be writable before control resumes.'),
 inspect_stop_recovery:entry(O,'diagnostics','Run diagnostics once and report the incident ID.'),
 inspect_diagnostics:entry(O,'diagnostics','Run diagnostics once and report the incident ID; do not repeat the failing command.'),
 resolve_version_mismatch:entry(O,'shutdown','No task is open; then start the installed launcher again.'),
 diagnostic_journal_invalid:entry(O,null,'Report the incident ID; the private journal needs inspection.','Repair needs human inspection of private data.'),
 shutdown_for_update:entry(A,'shutdown','No task is open.'),
 inspect_update_status:entry(O,'update','Run update status once and report the result.'),
 inspect_update_result:entry(O,'update','Run update status once and report the last error.'),
 apply_when_idle:entry(A,null,'The signed update applies automatically once no task is open.','Applied by the updater, not by a command.'),
 update_available:entry(H,'update','The human chooses to apply the update while no task is open.'),
 continue_task:entry(A,null,'Nothing to do; continue the current task.','No action needed.'),
 task_state_unavailable:entry(O,'diagnostics','Run diagnostics once; task state could not be read, so do not update.'),
 reporting_in_progress:entry(A,null,'Another report is being sent; check again later.','A report is already in progress.'),
 reporting_lock_unavailable:entry(O,'diagnostics','Run diagnostics once and report the incident ID.'),
 inspect_interrupted_update:entry(O,'update','Run update status once; the installer keeps the previous release until it verifies.'),
 all_deployments_pinned:entry(O,null,'Unpin a deployment to allow updates.','Pins are an owner decision.'),
 no_signed_release_for_platform:entry(O,null,'Wait for a signed release for this platform.','No compatible release exists yet.'),
 release_signing_not_configured:entry(O,null,'Configure release signing before publishing.','Signing keys are owner-held.'),
 retry_next_day:entry(A,null,'Retry after the daily limit resets.','Rate-limited until tomorrow.'),
 reporting_backoff:entry(A,null,'Retry after the stated backoff.','Reporting is rate-limited.'),
 reporting_consent_required:entry(H,null,'The human consents to sending the report.','Reporting needs consent.'),
 pending_reporting_preferences:entry(H,null,'The human chooses reporting preferences.','Reporting needs consent.'),
 reporting_intent_invalid:entry(A,null,'Fix the report request arguments and retry once.','Invalid request.'),
 github_authentication_or_network_required:entry(H,null,'The human signs in to GitHub or restores network access.','Authentication is human-only.'),
 github_lookup_invalid:entry(O,null,'Report the lookup error.','Unexpected GitHub response.'),
 github_submission_outcome_unknown:entry(O,null,'Check the repository for the report before retrying; never resubmit blindly.','The submission may already exist.')
});
export function recoveryFor(nextAction){return typeof nextAction==='string'?RECOVERY_GUIDE[nextAction]:undefined;}
export function withRecovery(value){
 if(!value||typeof value!=='object'||Array.isArray(value)||value.recovery!==undefined)return value;
 const recovery=recoveryFor(value.next_action);if(recovery)return {...value,recovery};
 // A blocked reply must never leave the reader without a next step. Only the
 // recovery object is added; next_action and every other field stay untouched.
 const blocked=value.ok===false||value.ready===false||!!value.error||!!value.verification_error;
 return blocked?{...value,recovery:RECOVERY_GUIDE.inspect_diagnostics}:value;
}
