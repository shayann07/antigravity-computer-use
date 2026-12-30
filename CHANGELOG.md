# Changelog

## Unreleased

- On Windows, `update apply` now works on a copy that was installed but never started. It failed with `update_worker_failed` and left the old version in place. Automatic updates were not affected.
- On macOS, the setup steps and permission errors now name the app that has to be allowed. macOS checks the app that started Computer Use (such as Antigravity or Terminal), so allowing only AxonHost still ended in `accessibility_denied`. The steps for macOS 27.3 include it too. Reported by @Rylan-lz, confirmed on macOS 27.3 by @Siriu5J (#154).
- `snapshot` and actions accept `--interactive-only`, which lists only the controls that can be acted on, for a much shorter reply in busy windows. `wait_change` still compares the whole window, so new text such as "Finished" is noticed. Contributed by @xixi25937 (#245).
- In browser and Electron windows, unnamed wrappers and decorative images that carry no information are no longer listed. Ordinary desktop apps are listed as before. Contributed by @xixi25937 (#246).

## 2.0.4 - Computer Use stays running, stuck installs recover

- In Antigravity, Computer Use now restarts by itself. Its App sidecar was registered to restart only after a crash, so after a clean exit it stayed down, and agents stopped with `session_unavailable` and asked you to start it by hand. The sidecar now always restarts. When it finds another controller already running, it waits and takes over once that controller exits. With the sidecar on, `start` and `ready` use its controller instead of starting one in the agent's terminal, and a lost controller tells the agent to run `ready` again (#197).
- Installing over a running install no longer asks you to run `shutdown` first. When its controller is idle with no task, the installer closes it and holds it off until the install finishes. A running task still makes the installer stop and explain why (#197).
- On Windows, the first start of the on-screen controls after an install now has 30 seconds instead of 10, so a slow first start no longer fails with `guardian_start_timeout`. Startup failures now keep their real code in diagnostics instead of `unknown` (#199).
- When an automatic update waits instead of installing, `update status` now says why (for example a task still open), and the controller names the condition that held it back. It used to keep waiting with no reason given (#198).
- On Windows, an install stuck in `guardian_stop_unconfirmed` with an old task open can be updated again. When the controller that opened the task, and everything it started, is gone with nothing held, the installer carries the task over and the new version's `end` closes it. Anything that might still hold a key or button keeps refusing. Reported by @0x-denzel (#194, #196).
- On macOS, killing the native helper while a task is open no longer leaves Computer Use stuck. `end` then `ready` work again for a task that sent no input, and a Stop that was never confirmed clears when there is proof nothing was held (#190).
- On macOS, a helper that hangs without exiting is detected within about 30 s and ended, so normal recovery runs. `status` then shows `controls_ended_unresponsive` (#190).
- On macOS, the controller now exits on SIGTERM even when shutdown cannot confirm a Stop. It used to need `kill -9` (#190).
- On macOS, the one-line installer frees an install that is already stuck, but only when that is safe. It installs into the folder the skill points at, and it skips the permission dialog when the helper's signer has not changed (#190).
- On macOS, the install command downloads first and then runs, so a failed download is reported instead of silently doing nothing (#190).
- On macOS, error messages no longer mention Windows-only things such as exebox terminals, WMI or a `D:` drive, or advise quitting Antigravity, which never freed the install folder (#190).
- On macOS in a language other than English, clicks, moves and scrolls are no longer all refused as `obscured`. The occlusion check knew the Dock by its English name, and the Dock's name is translated (for example "程序坞" in Simplified Chinese), so its full-screen layer counted as covering every point. The Dock is now recognised by its system program. Diagnosed by @loganzzzzz (#200).
- On Windows, a game that keeps rendering and taking input is no longer refused as `window_not_responding` after a few idle seconds. Windows' own "not responding" flag is now confirmed by asking the window directly, with a 500 ms wait, before anything is refused. Minimise, maximise and restore use the same check (#202).
- On Windows, an app whose window still answers while its accessibility is stuck (seen in a CAD app while a floating tool palette is open) is no longer refused as `window_not_responding`. Observing it returns the picture with no control tree and says why, screenshots and pixel actions keep working, and named controls are refused with `accessibility_busy` until the app answers again. Reported by @Schaepes (#212).
- On Windows, the picture of a covered window now shows everything where the app has it. Older apps that Windows stretches for display scaling came back shrunk into the top-left corner, and other windows sat a few pixels too far right, so positions read from the picture were off (#227).
- Installing now clears out what earlier installs left behind: old versions, the Node copy in old backups, and update packages already applied. These took up to about 200 MB each and were never removed. The version in use, the two newest backups and every version they need are kept, and if a record is missing or unreadable nothing is deleted. Rolling back to an older backup is refused before anything changes, with the backups that still work. An automatic update from 2.0.3 does not clean up yet; running the 2.0.4 installer does. If 2.0.3 stops updating with `service_lease_timeout`, too many old versions are the likely cause: run the 2.0.4 installer once. The updater now allows 30 seconds for that step instead of 5.
- When the controller loses its ownership lock, any caller can now run `end`, then `shutdown`. If the agent that started the task was gone, both were refused as `task_owned` and the controller stayed stuck (#222).
- On Windows, a Stop left behind by an old controller no longer stays stuck because Windows gave one of its old process numbers to an unrelated program. `end`, `shutdown` and installing were refused until that program closed.
- Computer Use no longer refuses to start after a crash because another program now has the old controller's process number. `ready`, the starter file, the App sidecar and the installer all said the service was still running until that program closed.
- When the controller runs but stops answering, the agent asks you in chat and, after a yes, restarts it itself with `restart --approved`. It used to ask you to open a file by hand. It ends only its own controller and never clears a Stop.
- The Windows host no longer contains features the product never used: locking the mouse and keyboard, attaching to other programs' consoles, listing every process and a both-Ctrl shortcut. Both Windows programs now carry their real name, publisher and version instead of a compiler placeholder. This gives antivirus software less to object to, but does not replace code signing (#149).
- When no controller answers, `status` and other commands now tell the agent to run `ready` itself first, which usually starts one, and to ask a person only if that fails. They used to ask for a person straight away. A controller on the wrong desktop no longer claims that a Stop is still in force.
- After a task's session times out and its native controls then exit, the reply is now a normal Stop, not a storage failure (#190).
- Claude Code can install the skill as a plugin: `/plugin marketplace add shayann07/antigravity-computer-use`, then `/plugin install antigravity-computer-use@antigravity-computer-use`. The plugin reads the instructions of the runtime installed on the computer. If the runtime is missing, it shows the one-line installer and runs it only after you say yes (#221).
- Games (Windows and macOS): filmed key bursts take up to 16 frames at chosen moments (`--at`), can crop to a region and inset a HUD, and on Windows report brightness and change per frame without viewing (#203).
- Games (Windows and macOS): `--first`/`--then` tap one key before or after a burst, and an interrupted burst names the keys it let go (#203).
- Games (Windows and macOS): `hold` and `release` keep keys down between calls, with every release path (deadline, Stop, Esc, focus loss, next action, end) reported (#203).
- Games (Windows and macOS): `look` turns a game camera with smooth relative mouse motion, and a held key stays down through it (#203).
- `run --save NAME` keeps a validated plan and `run --macro NAME` replays it, each step approved again (#203).
- Games (Windows): `reflex` runs up to 8 pixel rules about 15 times a second for up to 15 s, tapping or holding keys without a model round trip, and reports the rate it achieved (#203).
- Games (Windows): if the native worker dies during `hold` or `reflex`, the keys it held are released within a few seconds. They used to stay down until Stop or `end`.
- Games (Windows): `--read X,Y,W,H` reads a region as text on every burst frame (speed, gear, lap time) and returns a table instead of pictures. Big HUD digits, a lone gear digit and thin fonts read reliably, and a window edge inside the region no longer reads as `1`, even with text showing through it (#203, #207, #208).
- Games (Windows): `--listen` hears the approved app during a burst: loudness, peak and pitch every 250 ms, with a spectrogram and WAV saved to files, never inline. Only that app's audio is captured (#203).
- Games (Windows): `--record` films a burst to an MP4 at about 30 fps from the GPU, and `--pacing` reports the window's own frame times (average, 1% low, frames over 33 ms) without admin rights (#203).
- Games (Windows): a virtual Xbox 360 controller. `pad.` controls go inside timed bursts with analog sticks and triggers, and the pad unplugs when the burst ends. The signed ViGEmBus 1.22.0 driver ships pinned and installs only if you opt in (#203).
- Games (Windows): `record_human` lets you play a moment yourself and gives the agent your keys (and controller) back as a burst it can replay. You approve every recording on the card. It covers only the approved window and never records passwords, Esc, Win, Alt or Ctrl. The agent chooses the length, up to 10 minutes; it stops when you go idle, and a long recording comes back as several bursts to replay in order. Your keys are never saved to disk. With `--frames`, `--read`, `--listen`, `--record` or `--pacing` it also captures the same play, for up to 60 s, and the card says so (#203, #213).
- On Windows in host-managed mode, the `record_human` card now records what the person chose (allowed, denied or timed out) instead of `host-authorized`, as on the Mac.
- Games (Windows): `burst --ms` watches a window for up to 15 s with the same frames, read-outs, sound, video and pacing as a timed burst, without pressing anything or needing the window in front, for example to watch a replay or you driving (#213).
- The record card warns that Esc stops the recording and the agent's task. After `input_cleanup_failed`, the reply says how to clear it. `describe --command NAME` works (#213).
- On Windows, capturing an approved window that is hidden, minimised or on another virtual desktop no longer copies other apps' pixels into the picture.
- Approval cards ask a short question and say what will happen in plain words, instead of showing the raw request. Long paths keep their file name. On Windows the card counts down its 90 s auto-deny.
- On Windows, native controls that hang without exiting are detected within about 30 s and ended, so `end` and `ready` work again instead of refusing until a restart (#210).
- On Windows, `focus` and `close_window` now work on a window that answers while its accessibility is stuck, such as the Steam store page. Its snapshot was already an image-only frame with OCR text (#224).
- On Windows, the LiquidGlass host is stored compressed, so the install takes about 55 MB less disk space. The download size is unchanged.
- Games (Windows): in a timed burst, Shift now goes down about 30 ms before the key it modifies, so a game no longer reads `shift+w` as a plain `w` (#203).
- `run` steps can be marked optional (`--optional`): a step whose target is missing, ambiguous or covered, or whose wait is not met, is reported as skipped and the batch continues. Anything that may have sent input still stops it.
- On macOS, a click by index goes to the part of the control that shows. A control scrolled fully out of view is refused with `no_click_point`, where the click used to land on whatever was drawn there and report success (#223).
- On macOS, Notification Center's own window over the whole display no longer makes every click `obscured`. A real banner under the click point still does (#200).
- On macOS, going to sleep no longer makes Computer Use lose its ownership of the desktop (#222).
- On macOS, the bar and its Stop stay on screen during a filmed burst, and the access card counts down its auto-deny.
- On macOS, a key or mouse button can no longer stay down after a helper process dies. Every release is seen by macOS before it is recorded (#233).
- On macOS, text for one app can no longer end up in Terminal when Terminal is in front with no window open (#233).
- On macOS, the first click after switching to another window, also one of the same app, is no longer refused as covered (#200, #233).
- On macOS, the first app list of a task no longer leaves out running apps, and pressing a button that opens a panel is confirmed instead of reported as unknown (#233).
- On macOS, the Open and Save pickers work again, and the result is checked against the exact file. Saving needs `--action save`, and a "Replace?" question is never answered for you (#233).
- On macOS, `scroll --into-view` works on ordinary buttons, and menu and popover items past the window's edge can be clicked (#233).
- On macOS, a refused click says plainly that nothing was sent, and a partly sent action never claims that (#233).
- On macOS, after Antigravity quits with no task open, `ready` says to run it once more instead of waiting for you. Advice after an unconfirmed Stop, a lost service or a restart names the steps that work (#201, #222, #233).
- On macOS, a missing system permission is named, instead of a reply that you denied the app (#233).
- On macOS, the helper's memory no longer grows with every request (#233).
- On Windows, a paste that landed is no longer reported as an unknown outcome because the app changed its line breaks or non-breaking spaces, or was briefly unreadable. Such a paste now replies `text_reformatted: true` (#232).
- The skill now says where `--no-image` goes in a `run` (inside the last `--step`), and the refusal for a misplaced one says so too (#232).
- On macOS, saving works when the system shows folder names in another language, and no longer lists the folder, which could raise a permission prompt.
- The card that asks to allow an app now shows the task first, then where the app is. The long program path on macOS and the process number are gone.

## 2.0.3 - Mac snapshot and controller fixes, cleaner reinstall

- On macOS, a snapshot no longer times out when an app exposes text with Unicode line or paragraph separators (U+2028, U+2029), as Qt apps do for soft line breaks. The reply was split at those characters and lost. Diagnosed by @KyawZinLatt (#184).
- A controller whose native controls exit while it is idle (sleep, a host crash) now records a normal Stop that the next `ready` clears. It used to report `stop_persistence_failed`, after which `end`, `shutdown` and the updater all refused.
- A `ready` that fails before a task opens (a storage or permission refusal) no longer keeps its task reservation. Every later `ready` used to wait 45 s and report another agent's task.
- The control bar names the app you see, not the command-line helper it starts.
- The one-line installer works after the old install folder was moved or deleted. It used to fail reading the missing release.

## 2.0.2 - Agent names on the control bar, honest wait timeouts

- The control bar names Codex and ChatGPT when they drive the computer. It used to show the previous agent's name and icon, so a Codex task read as "Claude is working".
- A wait whose text never appears now reports a plain timeout. When the time ran out just as a new check began, it reported that the check could not start, and sent the agent to inspect the app instead.
- When private storage refuses a folder, for example one another account can replace, the message now names that folder.

## 2.0.1 - Mac key bursts, canvas OCR and update fixes

- On macOS, a key burst sent right after a Cmd chord (such as Cmd+N) no longer turns its letters into shortcuts. The keys inherited the Cmd the system still reported, so `x` became Cut and `s` opened a Save sheet. Every burst key is now sent with no modifiers.
- On macOS, a native window drawn without accessibility (a game or a canvas app) now gets OCR like it does on Windows. Its close, minimise and zoom buttons and its title no longer count as readable content.
- On macOS, burst frames are captured on schedule. Each frame used to wait for the one before, so a slow capture pushed every later frame back and dropped the last ones.
- On macOS, the first snapshot of a task that needs OCR is faster: Vision's text models load in the background while the accessibility tree is read.
- On macOS, `apps` and `ready --apps` list the windows of an app launched a moment earlier. They could be missing for several seconds.
- On Windows, a key burst stopped with Esc reports how long the keys were held and how many segments finished, as a finished burst does.
- On Windows, `ready --launch` accepts `notepad`, `mspaint`, `calc` and other names Windows itself registers, including the Store versions of Notepad, Paint and Calculator.
- A task token from a task that has ended, or from before a controller restart, now says it is stale and to run `ready` again, instead of reading like a usage error.
- The installer no longer refuses with "An update owns this installation" when an update worker exited without removing its lock.
- The update check reads the signed update note from the release download link first, so a busy network that hits GitHub's API rate limit still finds updates.
- When antivirus blocks the host download during an update, the host is rebuilt once per process, and only for file errors such as a blocked or removed file.

## 2.0.0 - Games and held keys, Windows and Mac parity, self-healing recovery, antivirus-proof install

- On Windows, when the agent runs its commands at Low integrity (the Antigravity CLI sandbox does), the reply is now `caller_low_integrity` with the fix: run the agent without the sandbox. It used to say the service was unreachable or unresponsive. Nothing is bypassed (#156).
- On macOS 27.3 and later, where the permission prompts no longer appear, setup and the permission errors say where to add AxonHost in System Settings, and setup opens the Screen Recording pane. Older macOS keeps the prompt flow (#154).
- On macOS 27.2, clicks are no longer refused as covered because of the system's full-screen MenuBarAgent layer. Real menus still count as covering (#161).
- On macOS, after you allow an app on the access card, the keyboard goes back to the app that was in front. Keys sent right after an Allow used to go nowhere while the reply said ok.
- On macOS, a key burst stopped with Esc now reports how long the keys were held and how many segments finished, as a finished burst does, instead of only an unknown outcome.
- The skill tells the agent how to recognise a sandboxed terminal (the launcher fails with "Access is denied", or the reply is `caller_low_integrity`) and to ask you to run it without the sandbox (#156).
- The Windows LiquidGlass helper is built with SkiaSharp 4.159.0.
- On macOS, Cmd+N, Cmd+W and other chords that open or close a window report ok instead of `input_outcome_unknown`. A busy app opening a new window keeps its window handle, and a burst whose app loses the foreground returns `interrupted` with `focus_lost`.
- A window handle wrongly marked stale recovers once `apps` lists it again. A reused handle that now belongs to another process stays refused.
- The service exits on the first SIGTERM, including after a human Stop, while a stopped task is still open, and while a Stop is still being acknowledged. A failed signal shutdown is written to stderr.
- `quick-install` accepts `--also-codex` and `--also-claude-code` and passes them to the full installer.
- The lock that keeps a recovered task closed is now named the recovery lock (`recovery_locked`, `AGCU_RECOVERY_LOCKED`). The unused `human_rearm_required` reply field is gone. Behaviour is unchanged.
- On Windows, when another program holds Ctrl+Alt+F12 (Intel's graphics hotkeys often do), the Stop hotkey becomes Ctrl+Alt+Shift+F12. The `ready` reply, the bar's tooltip and the access card say which one is live; Esc and the bar's Stop work either way.
- If the local controls cannot start (for example both Stop hotkeys are taken), `ready` now says why (`stop_hotkey_unavailable`, `input_monitoring_unavailable`, or the system's own reason) and nothing is locked: `end` closes the task and the next `ready` tries again. Before, the failed start was treated as an unconfirmed Stop that no command could clear.
- On Windows, a first install no longer fails on a PC whose D: drive is a CD-ROM or other non-fixed drive; D: is used only when it is a ready, fixed NTFS disk.
- On Windows, if antivirus removes or blocks `AxonHost.exe`, installing still works: the download now includes the host's C# source, checked against the release manifest like every other file, and the installer builds the host from it with the compiler built into Windows. From 2.0.0 on, signed updates do the same when the host's download is removed or blocked, and an installed copy whose host is removed later rebuilds it when it next starts. Only the host may be missing; any other missing or changed file is still refused (#149).
- The README says what to do when Windows Defender flags `AxonHost.exe` (#149), and that Linux is not supported yet (#163).
- Games and apps that need held keys: `key --keys "w:1200,w+a:800,none:200"` holds each segment's keys for its duration in one action (32 segments, 15 seconds). A key in consecutive segments stays down, and every key is released at the end, on Stop or Esc, or when the window loses focus. Esc, Win, Alt and Ctrl cannot be held. Windows only for now.
- On Windows, a controller whose guardian died mid-action (a crash, or antivirus removing it) no longer stays locked. After a restart, `ready` recommends `end` when every recorded process is gone. `end` restores the system cursors and closes the task only when the old input record shows no key or button held. It never sends input itself.
- On Windows, an unconfirmed Stop left by a controller that has since exited no longer locks every later task with `guardian_stop_unconfirmed`. `ready` settles it once the guard it names is idle or stopped, holds no input, and its processes are gone, then reports the Stop as usual. If such a Stop arrives while your own task is open and that task sent no input, `ready` returns `end_unsent_task`, and `end` settles it on the same checks. When it still refuses, `ready` reports the check that failed in `prior_stop_check`, and `end` names it in its error message.
- Key bursts can last up to 15 seconds, and `--frames 1..8` returns one labelled contact sheet of the window captured while the keys are held, so one viewed image shows what happened. `burst` also returns a contact sheet.
- On Windows, `snapshot --zoom X,Y,W,H` returns a closer, view-only picture of part of the window, in the pixels of your last full image. `--max-width` now also applies to the picture returned after an action.
- On Windows, an unconfirmed Stop left before a restart no longer stays locked because Windows gave one of its recorded process ids to an unrelated process. A recorded process that started before the current boot counts as gone. A task opened under such a Stop and then interrupted by a restart now ends with `end` once both the task and the earlier Stop are proven clean. The Windows installer settles such an earlier controller's Stop with the same proof, as on macOS. An install that is already locked gets this fix by running the installer again; the automatic updater still waits on an unconfirmed Stop.
- When a minimised or hidden window is observed again before `focus`, the reply still points to one `focus` attempt for two more observations instead of sending the agent straight to a human (#159).
- On Windows, a `set_value` that leaves a field showing its earlier text (common in Chromium editors) says so and suggests one `type` or paste after observing. Typed and pasted text in such editors gets 1.5 seconds to show up before the outcome is reported as unknown (#157).
- New `watch` command: waits without sending input until part of a window visibly changes, then returns a fresh observation.
- When the 10-minute control session ends, the next call reports `session_limit` instead of a misleading `stale_observation`. Observations report `observation_expires_in_ms` and `session_ms_left`, and a refusal that sent nothing (such as `obscured`) no longer uses up the observation.
- A timed key burst no longer waits 180 ms before its follow-up observation, and actions report `timing_ms` (before, during and after input). Filmed bursts now really hide the local controls while recording; a faulty check had skipped both.
- On Windows, a clean `end` now brings back the window you had in front when the task began, but only while a window the task drove is still in front; a window you switched to yourself is left alone, and nothing happens after Stop or for a minimised window (#158). macOS does the same at the app level: the app you had in front comes back only while an app the task drove is still in front.
- New `window_state` tool minimises, maximises or restores any approved window through the system, including apps with custom title bars. Maximise is refused for windows that cannot be resized. On macOS, maximise fills the screen's working area without entering full screen, and restore returns the earlier frame.
- `resize_window` now works on macOS; the size applies to the whole window frame, since macOS does not expose another app's content area.
- `snapshot --zoom`, `watch` and the `burst` contact sheet now work on macOS too, with the same arguments and replies as on Windows. A zoomed picture is cut from a sharper capture, so small text stays readable.
- Timed key bursts (`key --keys "w:1200,w+a:800"`, with optional `--frames`) now work on macOS. Each held key is recorded before it is pressed and released at the end, on Stop, on expiry and when the app loses the foreground. Esc, Caps Lock and the modifier keys cannot be held there.
- On Windows, a snapshot of a window whose accessibility tree is blind (a game, canvas or video surface) now carries the text on screen with its position, read by the OCR engine built into Windows, as macOS already did. It adds no dependency.
- `AxonHost.exe` now carries its product name, publisher, description and version in its file properties, so people and security reviewers can see what it is.
- When several agents share one installation (Antigravity, Claude Code and Codex), `ready` now waits up to 45 seconds for another agent's task to end instead of refusing at once, and says to run `ready` again if it is still busy. Stopped, paused, recovered or abandoned tasks are not waited for.
- On Windows, apps started with `launch` no longer inherit the worker's output pipes. An Electron app such as Antigravity could show "EPIPE: broken pipe" after the service restarted; console programs now get their own console, as when started from Explorer.
- A minimised Store app such as Calculator or Settings is recognised as itself again, so `focus`, `fit_window` and `window_state` can bring it back instead of refusing it as the system frame host.
- A snapshot query for a chat box's visible placeholder (for example Antigravity's "Ask anything") now also returns the input beside it, whose accessible name differs (#157).
- Windows input actions start about 80–120 ms sooner. One resident helper now holds the per-action input fence instead of a new helper process for every action. The fence still covers only the action itself, and a helper that dies mid-action still makes the outcome unknown and stops control.
- The optional MCP adapter no longer crashes when closing fails (for example, when Stop delivery is unconfirmed). It reports the error and exits with code 1; the Stop and task records are kept as before.
- A timed burst that is too long or malformed is refused before anything is sent, keeps its observation usable, and returns `fix_arguments_and_retry` instead of a diagnostics lockout.
- On Windows, keys now carry their scan code, so browsers, WebView2 apps and games that read the physical key (`event.code`) receive them.
- On Windows, typing into a target that exposes no readable text, such as Calculator, reports `text_verified: false` instead of stopping with an unknown outcome.
- Out-of-range arguments such as `--settle-ms 2400` return `bad_arguments` with advice to fix and retry, instead of a diagnostics lockout. No input is sent (#151).
- `ready --apps` and `ready --launch APP --reason TEXT` combine readiness with window discovery or an observed launch in one call. On a fresh install, the first `ready` waits for the new service to publish its session instead of failing with `ENOENT` (#154).

- Windows typing and text paste verify the edit against the target field. If the field cannot confirm delivery, the controller reports an unknown outcome and asks for observation before further input. The skill also covers delayed publish confirmation and recovering a lost task token (#146).
- After a controller restart, `ready` can recommend `end` for a verified, undispatched task under an unconfirmed Stop. It checks the original Stop episode, input ledger and recorded actors. End repeats the checks before closing the task (#151).
- The Mac and Windows bootstrap scripts pin archive SHA-256 digests. The global direct installer supports additional Codex, Claude Code and custom agent skills directories, prints concise reinstall errors and skips creating an empty MCP configuration. Installed examples use the platform's shell (#148).

## 1.0.6 - Packaged Windows apps keep their own approval; safer rollback, plans and paste

- On Windows, packaged apps such as Calculator, Settings and Windows Security are identified by their own process rather than the shared window frame, so each keeps its own approval and access tier. A packaged window whose app cannot be identified is refused.
- On Windows, state files (the input record, the guardian's state, the watchdog and saved approvals) are replaced with a short retry while another program briefly holds them, and the service's own readers no longer block that replace. Clicks and Stop no longer fail with `input_cleanup_failed` or `stop_persistence_failed` because a scanner or reader touched the file at the wrong moment (#132).
- `install.sh` stages each run in its own private folder, so two installers running at once no longer delete each other's verified download (#140).
- On a Mac, `fit_window` fits windows to the area the Dock and the menu bar leave free, instead of the whole display (#138).
- The `plan` help now gives the real `--renew-budget` default, 1.
- `plan` records each batch before sending it. If the CLI dies before the outcome is saved, the next run halts with `plan_batch_unconfirmed` instead of sending the same input again; check the window, then rerun with `--resolve-pending landed` or `--resolve-pending none` (#133).
- Rollback writes Antigravity's `config.json` and `mcp_config.json` atomically, so an interrupted rollback can no longer truncate settings you added after installing (#134). It also reads configuration the way the installer does, so a file with a byte-order mark or a blank backup no longer stops it, and it checks every file before changing the first (#135).
- In notify mode, a pending update is downloaded once and re-verified on later checks instead of being staged again every day; a newer release replaces the old stage (#136).
- A paste on Windows no longer puts the old clipboard back over a copy you made while the target was getting focus; it stops before typing anything (#137).
- A failed same-build quick reinstall no longer leaves the Sidecar enabled without its definition: the definition is written first and any partial change is undone (#139).
- Physical Esc does the slow part of stopping off the keyboard hook, and the hooks are reinstalled for every task, so Windows cannot silently drop Esc monitoring after a slow stop.

## 1.0.5 - Mac input stays in the approved app; Esc stays a stop

- On a Mac, typing, keys and drags no longer follow you into another app. The helper used to read the front-most app from a cached value that could stay stale for seconds, so keystrokes meant for TextEdit could land in whatever you had switched to. Every input check now asks Accessibility which app has focus right now, falls back to the front-most window on screen, and refuses when neither answers (#122).
- When you press Esc (or the Stop button, or the stop shortcut) during an action, that action now returns `control_stopped` with `stopped_by_human: true` instead of a crash-like `host_exited`, so the agent reports that you stopped it instead of restarting. `ready` refuses for 60 seconds after a human stop, `status` shows `stopped_by_human`, and `plan` treats the interrupted step as sent and never replays it (#122).
- When a running service or an open task blocks an install or rollback, the message names the commands that free it (`end`, then `shutdown`, with the launcher's full path), or says to quit Antigravity.

## 1.0.4 - Easier install, launch by name on Mac, clearer errors

- macOS installs in one line: `curl -fsSL https://raw.githubusercontent.com/shayann07/antigravity-computer-use/main/install.sh | sh` picks the archive for Apple silicon or Intel, checks its SHA-256 and stops if it differs, installs, then opens the permission setup. Files fetched with curl are not quarantined, so Gatekeeper does not block the setup scripts.
- The Windows ZIP has a double-click installer, `Install.Computer.Use.cmd`, with the recommended defaults (global skill and background startup).
- The README's Install section opens with a prompt to paste into Antigravity, or any coding agent that can run commands, so the agent installs the skill, showing each command first and leaving macOS permission prompts to you.
- On a Mac, `launch` accepts an app name such as `TextEdit`: it is looked up in /Applications, /System/Applications (and Utilities) and ~/Applications. A path is still used exactly as given (#122).
- An invalid `computer_run` step now names the step and the reason, with the `invalid_steps` code and "No input was sent.", instead of a bare refusal (#122).
- When you press Esc, the agent says that you stopped it rather than reporting a clean finish (#122).
- macOS docs: why there is no access card with the default install and how to choose standalone, Gatekeeper and curl downloads, the `stopped` status after Esc, and removal steps that name every path (#123).

## 1.0.3 - Freed tasks, step pictures and short recordings

- A task whose caller disappeared without ending it no longer blocks every other conversation until a restart. A human Stop releases it at once, and a task that has been orphaned for 30 minutes with no approved app or held input is ended by the next `ready`. A task still in use stays protected (#114).
- `run --images all` returns a screenshot after every step, not only the last, so the state between steps can be shown (#53).
- New `burst` command: 2 to 10 screenshots of an approved window at a fixed interval (50 to 1000 ms), for checking a short animation or transition (#56).
- Windows screenshots crop to the window's visible frame, so the invisible resize border no longer shows pixels from the window behind. Every image reports its `scale` and the app's `client` area inside the image, and says that only the newest 50 images are kept (#52).

## 1.0.2 - Long typing and browser app windows

- Typing up to the 400-character limit no longer stops partway with an unknown outcome in slower apps. Native typing is paced, and a long `type` now gets a deadline in proportion to its length instead of a fixed 30 seconds.
- A browser app window (`msedge --app`, an installed web app) that opened behind another window used to show only its title bar, because Chromium builds a page's tree only once the window has been in front. The snapshot now says so (`PAGE NOT EXPOSED YET`) and tells the agent to focus the window and observe again.

## 1.0.1 - Plans recover from covered targets

- `plan` no longer stops when a tooltip or popup covers the next target (`obscured`) or a pixel step gets a frame without a screenshot (`no_image`): both are refused before any input, so it takes a fresh frame, with its screenshot, and continues from that step, also partway through a batch.

## 1.0.0 - Stable release for Windows and macOS

- Pause and Resume are removed. The tools `computer_pause` and `computer_resume` no longer exist; Esc or the bar's Stop ends the task and the next `ready` starts a fresh one.
- A request to use an app shows the app's name (Windows and macOS), what its access tier allows and a tier tag ("Full control" or "Click only"), with how long the approval lasts.
- Windows keeps the apps you approved across a guardian restart or an update, per conversation, for up to 24 hours without use. A click-only approval never covers full control.
- Ctrl+Shift and Cmd+Shift shortcuts other than S, V and X no longer ask for approval. The key rule matched the "s" of "shift", so every such chord was treated as Save, Paste or Cut.
- A launched app is brought to the front before its first screenshot, so you see what the agent will work on and a window that resizes as it activates no longer refuses the first click (`window_moved`).
- `plan` no longer re-sends a batch after the CLI's own request timeout or a dropped connection: the whole batch counts as landed and the plan halts for a look.
- The control bar can be thrown: it glides on with its own speed, squashes against a screen edge it hits fast and springs back to shape, and lands on a dock it stops near. Put down slowly, it stays where you leave it.
- In the Settings menu, unticked rows sit at the left and a tick slides in and out, matching macOS.
- The glow's bright part now also moves to actions that do not move the real pointer, such as background clicks.
- macOS: the bar, its Settings menu and the access card now match Windows: a 440×48 dark bar with two lines, Stop and Settings at 44×44, a 312-wide menu that opens with a 0.96 scale, the Windows spring when the bar lands on a dock, and Reduce Motion support. There is no Pause or Resume on the Mac (#99).
- macOS: the window glow widens as it fades in, lights the edges inside the screen for full-screen windows, and has Soft, Medium and Bright levels (#99).
- macOS: the access card is shown even when the helper is not the active app; before, it could exist without being visible. The bar stays, reading "Waiting for your answer", while a card waits (#99).
- macOS: a Stop left stuck after the guardian was killed mid-task now settles once every recorded helper is gone and the input ledger is empty (#99).
- macOS: clicks on an app's own alert or sheet are no longer refused as covered (#99).
- macOS: `drag` with `points` draws one continuous stroke through every point, with the Windows timing; before, it was refused (`points_unsupported`). An unnamed pixel stroke still asks for approval (#99).
- macOS: a pixel click's approval label is the name of the element under the point, as on Windows; an unnamed target still asks (#99).
- macOS: Esc shows "You pressed Esc" on the bar; the glow stays on its own window (behind windows that cover it, lit inside at screen edges and under the menu bar); no second, drawn cursor (#99).
- macOS: a Stop left when quitting the host app ended the service and its guardian together now settles on the next `ready`, or when a newer build is installed. Every recorded helper, the controller included, must be gone by process id and start time, and the input ledger empty; it settles to an ordinary Stop that the following `ready` clears (#99).
- macOS: when Antigravity starts the service, macOS checks Antigravity's own Accessibility and Screen Recording permissions, so a helper update needs no new permission. Only the setup application's own AxonHost entry loses Screen Recording after an update. Helpers are signed with the project's own certificate, not an Apple Developer ID (#99).
- macOS: while the agent works, a soft blue glow follows the real pointer, as on Windows. macOS does not let a background helper replace the arrow itself (#99).
- The installed bundle now includes `conversation-approvals.mjs`; without it the installed service could not start (#99).
- A refusal raised before any input (`target_not_observed`, `no_image`, a bad point) no longer spends the observation, so the next call can reuse its `observation_id` (#49).
- The skill's command table now lists `key` (`--keys`), `key` accepts `--text` as an alias, a repeated array flag explains the accepted `X,Y` or JSON form, range errors name the range, and `no_image` says how to get a screenshot (#46, #48, #53).

## 0.3.0-beta.7 - Long planned tasks (Windows)

- `plan` runs a long pre-computed list of steps (drawing, form filling, data entry) as checked batches of 8, records progress in a ledger, resumes without replaying input that may have landed, returns a frame every few batches to check, and can renew the task when the action budget runs out (#92).
- The skill teaches complex work: measure and calibrate first, plan offline with a scored preview, run with `plan`, then compare the result with the goal (#92).
- When another window covers the target during a capture, the window is rendered directly instead of failing, and capture refusals point back to observing again (#91).
- This release is Windows-only; macOS remains experimental and unqualified on hardware.

## 0.3.0-beta.6 - Faster app operation (Windows)

- `run` batches several steps in one command, and pixel steps chained inside one `run` each get a fresh screenshot (#82, #85).
- `wait --until-gone` waits up to about 3 s for its label to appear and, when refused, returns a fresh frame to act on (#83, #84).
- WebView2 apps are read as web content, and native windows are walked 24 levels deep, so lists such as Explorer rows are visible (#70, #84).
- `drag --points` draws one continuous stroke through up to 400 points, for curves and handwriting-like input. macOS refuses points drags for now (#85).
- A check capture spoiled by a passing overlay is retried once instead of skipping the rest of a batch. The launch refusal now says how to find a Windows Store app's real executable (#86).
- A bad `launch` path now advises fixing the path instead of collecting diagnostics, and the skill tells the model plainly to run the commands itself (#87).
- This release is Windows-only; macOS remains experimental and unqualified on hardware.

## 0.3.0-beta.5 - Stop, ownership and recovery (Windows)

- Stop that may not have reached the native controls is kept as uncertain across native writes, restart and update; unknown input delivery is never replayed. Normal End never clears an emergency Stop.
- Task ownership: tasks get capabilities issued by the server, and a per-account native lease and journal coordinates installations. End needs a native cleanup acknowledgement, and cleanup by current and prior actors is verified.
- Recovery after a restart is no longer a dead end (#47, #57). A leftover task that provably never sent input can be ended once. `controls` shows the bar with Stop available and re-arm locked while the previous task's cleanup is unverified. Every blocked reply now names who acts next, the exact command and when it is safe (`recovery`).
- `ready` reports `task_started`; use `status` to check state after `end` (#55).
- The Windows control bar moves away from the target before a click (HUD avoidance).
- Internal maintainer notes are no longer shipped in release bundles.
- macOS changes in this source (native glass, consent fencing, compiler leases) are compiled in CI only. This release is Windows-only; macOS remains experimental and unqualified on hardware.

## 2026-10-28 - repository presentation

- Reworked the README with original branding, CI/release/license badges, the labelled historical real demo, installation and concise qualification limits.
- Updated the GitHub About description, download homepage and searchable topics.
- Corrected obsolete draft/pending installation guidance and refreshed the Claude Code continuation brief.
- Retired six redundant work branches after ancestry review; the only unique README draft remains under an archive tag. No runtime or release asset changed.

## 0.3.0-beta.2 - silent startup and control cleanup (26 October 2026)

- Passive startup/status/End/shutdown no longer starts the guardian merely because Stop is saved.
- Native controls start hidden; End hides the bar and stopped controls auto-dismiss after eight seconds. Added explicit controls reveal for human re-arm and a Hide action while stopped.
- Capture completion cannot resurrect a hidden bar; Stop remains latched and human-only re-arm is unchanged.
- Actual native lifecycle checks passed; source checks: 139 passed, zero failed, five explicit ACL skips. Full AI workflow, physical queued/held-input interruption and hardware qualification on this changed helper remain open.
- On 27 October, re-enabled the owner's existing Sidecar entry. Actual Antigravity-managed beta.2 startup and native read-only discovery passed without a manual launcher or whole-App restart; unrelated settings and Stop were preserved. This configuration repair did not create a new runtime build.

## 0.3.0-beta.1 - direct native Windows skill

- Direct skill scripts and persistent authenticated native service replace the default MCP route. No extra model or credentials.
- Real-app fixes: numeric ranges, indexed keyboard focus, owned pickers, Unicode transport, bounded observation settling, worker epochs and explicit input-delivery evidence.
- Persistent emergency Stop across replacement, independent input/cursor cleanup and Keep working by default.
- Stronger soft breathing ice-blue edges, smaller halo, original pointer and distinct text insertion cursor with correct hotspot.
- Manifest integrity preflight before installer writes; configuration-preserving upgrade/rollback, source provenance CI and fresh-folder release packaging.
- Qualification includes real Upscaly and editor workflows; see VALIDATION.md for exact build boundaries and unavailable hardware. Earlier checkpoints below are historical.

## 2026-10-24 - dev7 installed qualification

- Actual Agent Manager confirmed the exact dev7 pin and lifecycle schemas after the dev5 real AI workflow and dev6 actual JPEG-viewing/Unicode regression.
- Native hotkey interrupted a held real-app drag, released the owned button and skipped seven queued actions. Stop survived service replacement. Both human re-arms and physical Esc were observed.
- The Stop harness's unsupported final close argument was corrected separately after preserving its failed receipt; all prior safety assertions passed. This is not reported as a clean whole-script pass.
- Covered-target capture passed without pixels from an unapproved cover. An older-helper leak did not reproduce; no failing-before claim. 66 automated checks pass. Native helper changed to SHA256 98793c75fa416cdf3a7233b0e400b831268a454c2ab5bf94f8bc12e7c7705d02.
- No new public release. Older dev7 source/lifecycle entries below precede native hardening and do not describe the final installed bytes.

### Dev7 native capture hardening

- Check all higher windows intersecting the target rectangle instead of sampling five points.
- Fail clearly if a covered window cannot render itself; never return a covering-window screenshot as the app. Discard screen pixels if coverage changes during capture.
- Reject legacy screen_occluded replies before delivering an image to the agent. 66 automated checks pass; native helper rebuilt. The installed capture and Stop witnesses are recorded above.

## 2026-10-24 - dev7 lifecycle discovery

- Complete describe/start/shutdown schemas, including conventional COMMAND --help, after actual Antigravity tried describe start.
- Make the real JPEG-viewing step explicit with the Agent Manager App's actually tested read_file tool and require UTF-8 requests.
- 65 checks pass. Actual Agent Manager dev5 AI/pause-resume/second-session and dev6 JPEG/semantic/Unicode witnesses are recorded privately; final installed emergency Stop/human re-arm checks remain pending. Native helper bytes unchanged.

## 2026-10-24 - dev6 actual Antigravity integration feedback

- Add describe COMMAND / --help COMMAND with exact argument schemas. Ordinary skill operation no longer needs source inspection.
- Emit ASCII-escaped JSON at the CLI boundary to prevent legacy PowerShell OEM decoding from corrupting Unicode labels and values. Actual Windows PowerShell437 pipeline round-trip passes Urdu, joiners and emoji.
- Require launch/observation of a prebuilt app before inferring or starting development-server prerequisites.
- 65 source checks pass, including preventing a queued input-lease action from running after Stop. Native helper bytes unchanged; dev6 live acceptance is pending.

## 2026-10-24 - dev5 connection recovery

- Give a clear recovery error when a saved service pipe is unreachable. Distinguish connection loss after possible input delivery; do not replay it.
- Refuse to launch a competing controller when an existing live service fails to answer.
- 62 automated checks pass, including both regressions. Native helper bytes unchanged from dev4. Fresh Antigravity/native stop-resume qualification remains pending.

## 2026-10-24 - dev4 reliability work

- Real peer editor feedback: preserve Unicode joiners and bidi marks; add foreground HWND hints, clear idle-service recovery, and bounded screenshot settling.
- Bind observations to native-worker epoch. Refuse stale element indexes after helper replacement before input delivery.
- Report input_completed with verification_error when input succeeded but its subsequent observation failed; stop batches without replay.
- Treat failed held-input recovery as a control Stop; native Resume/Re-arm/activation stay blocked while the owned-input journal is uncleared.
- 59 automated controller checks pass; full native helper compiles. This entry is source evidence, not new Antigravity or hardware qualification.

## 0.3.0-dev.1 — unpublished reliability rework

- Numeric slider values, indexed keyboard focus and verified owned-dialog input fencing.
- Compact observations, deeper bounded queries, expected-state waits and actionable native errors.
- Matching-request cancellation, retained stop reasons and renewed human-resume deadline.
- Skill protocol conflict correction, real app/output verification guidance and recursive reference installation.
- Explicit runtime version/build identity, correct completion diagnostics and saved takeover-mode reporting before native startup.
- Packaging preserves the source-addressed native binary; repeated packaging verifies its identity instead of forcing a new compiler artifact.

Actual Upscaly 1x/zero-enhancement PNG/JPEG exports and indexed-key regressions passed in Agent Manager. This does not qualify AI inference, all workflows or visual parity. The app's import/status/publication defects were repaired separately. See VALIDATION.md for remaining limits.

## 0.2.0 — Windows beta

First public release of the native Antigravity Agent Manager integration.

- Global `/computer-use` skill and 21 MCP tools, using Antigravity's existing model.
- Windows accessibility, screenshots, Unicode input, real cursor movement, clicks, scroll and drag.
- Minimal native controls, breathing ice-blue glow and custom cursor with independent restoration.
- Manual pause and optional Smart takeover; human Resume/re-arm and independent emergency stop.
- Process identity and observation fencing, bounded batches, automation-owned input recovery, and fail-closed input lease acquisition.
- Portable Node/native bundle, preserving installation, update and rollback.

Local evidence includes automated tests, native fixture workflows, real Agent Manager two-session acceptance and physical Smart takeover/Resume. Mixed-DPI hardware and code signing remain unverified. See VALIDATION.md for precise boundaries.
