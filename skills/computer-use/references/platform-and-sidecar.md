# macOS, the sidecar and the control bar

Read this on macOS, when the sidecar is unavailable, or when you need to know how the control bar and task ownership behave.

On macOS, launch an existing `.app` bundle such as `/Applications/Example.app`; returned `hwnd` values are opaque window handles with the same observation rules. Use the application's Mac shortcuts (`cmd`/`option`) where appropriate.
Required macOS Accessibility, Screen Recording and Input Monitoring grants must be completed by the human through the installed **Setup.Mac.Permissions.command**. Never operate system permission prompts or weaken a refusal.
The native Mac adapter is experimental until the documented interactive qualification passes; a compile/contract test is not desktop acceptance.

The installed App sidecar keeps a passive listener across tasks. Finish with `end`; use `shutdown` only for updates/removal. `ready` starts a task (its reply says `task_started`); to check state after `end`, use `status`, which never opens a task.
The pinned launcher's build must match the listener. Windows Agent Manager terminal jobs can run on an isolated `exebox` desktop, even in Turbo.
The App restarts its Computer Use sidecar after every exit, so when a reply says `ready_after_sidecar_restart`, run `ready` again: it waits for the sidecar's controller. Do not replay the interrupted action. Only if that `ready` still fails is the sidecar off: then the human starts the controller starter named in SKILL.md on the normal desktop or turns the App's Computer Use sidecar back on.
Do not use WMI, switch desktops, change policy or restart a live unresponsive controller to get around this boundary.
If the desktop command itself fails with "Access is denied", or replies `caller_low_integrity`, your terminal runs in a sandbox (for example the Antigravity CLI with `--sandbox`). Stop and ask the human to run you without the sandbox; do not retry or work around it.

The direct Sidecar currently shares one task state between callers; it does not
authenticate which conversation owns the session. Individual actions are
serialized, but a second caller's `end` can clear another caller's grants and
frames between actions. Coordinate one desktop task at a time; if another task
may own it, do not start or end its session. A momentarily idle status alone
does not establish ownership. This limitation is tracked in issue #7.

Passive startup/status never opens the control bar. After Stop, the bar confirms for four seconds and hides; `controls` explicitly shows it without granting permission or sending input.
`end` hides it. Do not leave controls open during unrelated code work.
