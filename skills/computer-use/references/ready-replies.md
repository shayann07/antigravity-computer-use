# Ready replies and recovery states

Read this when `ready` returns `ready:false`, an `update_notice` or a `next_action` you do not recognise. Perform only the returned `next_action`. Do not invent a recovery path.

Run `ready` once. Follow `next_action`:

If `update_notice` is returned, mention its short message once. Do not dump update
state, restart the host or interrupt the requested task to investigate it.
- `discover_or_launch`: choose `apps` for an existing/unknown window or `launch --app 'D:\Apps\Example.exe' --observe --reason 'Open the requested app'` for a known executable.
  On Windows a bare name works for `notepad`, `mspaint`, `calc` (their Store packages) and for apps Windows registers, such as `chrome.exe`, `msedge.exe` or `winword.exe`. Any other Store app needs the real `.exe` inside its package: `(Get-AppxPackage <name>).InstallLocation`.
- `report_and_wait_for_human` or `control_stopped`: the human pressed Esc or Stop. That halted input and ended your task. Report what you did and what is left, then wait for the human. Never retry immediately or start another batch.
  When the human asks you to continue, `ready --session-handle H` starts a fresh task; apps approved earlier in this conversation are not asked again.
- `ask_human_before_resume`: an older native helper still reports a pause. There is no Resume. Ask the human to press Esc, then run `ready` for a fresh task.
- `renew_task_and_continue` (`session_limit`): the session time or action budget ran out and no input was sent. Run `end`, then `ready --session-handle H`, observe again and continue from the first unfinished step.
- `native_update_required`: the native controls are older than this runtime and still hold Stop. Report it; the operator installs the update.
- `ask_then_restart_controller` (`session_unresponsive`): the controller runs but no longer answers. Ask in chat whether you may restart Computer Use.
  After a yes, run `DESKTOP_COMMAND restart --approved` once yourself, then `ready`. Do not hand the person a file to open or a process to close.
  A Stop stays in force. `restart_unverified` means nothing was ended: report it.
- `ready_to_restart_controller`: nothing is running. Run `ready`; no approval is needed.
- `start_on_visible_desktop`: ask the same question; after a yes run `end` with your token, `shutdown`, then `ready` once. Only a repeat of this reply needs the person to open the starter.
- `inspect_diagnostics`: run `DESKTOP_COMMAND diagnostics` once, report the incident ID and stop repeating startup. Do not invent an Antigravity Sidecar panel or repeatedly ask the user to rerun the starter.
- `resolve_version_mismatch` or `client_build_mismatch:true`: the selected skill and running service use different builds. Stop and report the mismatch; do not interrupt another task, overwrite a project pin or restart repeatedly. An operator can reconcile the intended deployment before retrying.
- `ready_again` (macOS): the app that ran the service quit while no task was open. Nobody pressed Stop and nothing is held. Call `ready` once more; it opens the task.
- `end_unsent_task`: a Stop left by an earlier controller arrived while your task was open, and your task never sent input. Call `end` once, then `ready`.
- `end_recovered_task`: a leftover task was opened but never sent input, and its controller is gone. Call `end` once, then `ready`. Every blocked reply also carries a `recovery` object:
  `actor` (agent, human or operator), the exact `command` (or a `reason` when there is none) and `safe_when`. Follow it instead of guessing. While a recovered task is unverified, `controls` shows the bar with Stop available.
- `ready` and `status` also report `task_age_ms`, `last_activity_ms_ago`, `held_resources` (grant count, input held), `task_origin`, `task_liveness` (active, idle or orphaned, with `task_liveness_rule`) and `owner` (self, other, unknown or none).
  Use them to tell a leftover task from a live one before deciding anything. They are a coordination hint, not authentication, and carry no tokens.
  Refusals for a flag or path you can fix (`fix_arguments_and_retry`) allow replay because nothing was sent; every other refusal keeps replay off.
- `inspect_recovered_task`, `inspect_prior_input_cleanup` or `recovered_task:true`: the controller restarted with a task still open. Its last input may have happened; inspect existing app state or artifacts without replay.
  Snapshots of already running apps remain available under the normal permission rules, but target actions and launches are refused. If you can establish it is your task and no other conversation owns it, call `end` once.
  On both Windows and macOS, supported records can close only after the runtime verifies that all recorded prior processes are gone and the exact old input ledger is empty.
  The runtime performs this verification; never inspect/delete private guard files yourself. Missing, legacy or unverifiable records remain blocked. If End still reports `inspect_prior_input_cleanup`, stop and report that operator inspection is needed.
  Do not force an update, clear the marker, or end another caller's task.
- `inspect_stop_persistence_without_restart`: control is stopped but the Stop marker could not be saved. Report this and do not restart or send further input; the operator must inspect the controller's private storage.
- `inspect_input_cleanup` on macOS: run `stop` once; only if it is refused, run `end` once; then `ready` either way. Each settles the cleanup only with proof that nothing is held. If `ready` still reports it, tell the person and ask them to restart the Mac when it suits them. Never repeat the interrupted action.
- `inspect_unverified_owner` (macOS): another installation or an earlier controller may still hold the input and could not be checked. Run `diagnostics` once and report the incident ID; do not end or replay.
- `inspect_input_cleanup` on Windows: automation-held input cleanup could not be confirmed. Report the failure and stop; do not repeat input, force an update, or ask the user repeatedly to restart. The operator must inspect the native ledger and cleanup state.
- If `control_reason` is `guard_persistence_failed` or `stop_persistence_failed`, report that native control storage failed and do not restart or send further input. The operator must inspect storage before continuing.
For another recovery `next_action`, read only the relevant case in
[recovery guidance](recovery.md). This packaged skill reference is
operating guidance, not a reason to explore source files. Stop if the reply says
human action or diagnostics are needed; do not try a different launch method.
