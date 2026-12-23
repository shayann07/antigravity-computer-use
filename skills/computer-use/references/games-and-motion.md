# Games and motion

Each image you open costs a model turn, so get the most from each one.

- **Contact sheets.** `key --keys "w:3000,w+a:1500" --frames 4` holds the keys and returns `sheet.path`: one labelled picture of the window at evenly spaced moments while the keys were down (the last just before release). `burst` also returns one sheet. View the sheet, not each frame. Sheets are view-only: never take pixel coordinates from them.
- **Choosing the frames.** `--frames` takes up to 16. `--at 500,2000,3500` takes the frames at those moments of the burst instead of evenly spaced (rising, in ms, at most 16; it sets the frame count).
  `--crop X,Y,W,H` shows only that part of the window in each frame (for example the road), and `--hud X,Y,W,H` adds a small inset of another part (for example the speedometer) in each frame's bottom-right corner. Both take x,y,width,height in the pixels of your last full image of the window, as `--zoom` does.
  `--frames`, `--at`, `--crop` and `--hud` work on Windows and macOS; the options below are Windows only.
  `--read X,Y,W,H` reads the text in that part on every frame (speed, gear, lap time) and returns it in `frame_figures` as `read`, one value per region; give up to 4 regions as groups of four numbers.
  With `--read` the reply is numbers only, much cheaper than a picture; add `--sheet true` to get the picture too. An empty value means nothing readable was there; `read_unavailable` means Windows OCR was missing or too slow.
  Leave room around a readout: a speed grows leftwards as it gains digits. An empty value can still mean an unread glyph, so check a sheet before trusting it.
  `--listen true` hears the approved app during a timed burst, and only that app: `audio` gives `rms_db`, `peak_db` and the dominant pitch `hz` every 250 ms (engine pitch rises with revs), and `audio_spectrogram` and `audio_wav` are file paths you can open. `audio_unavailable` says why nothing was heard; `silent: true` means the app made no sound.
  `--record true` films the approved window during a timed burst to an MP4 (no sound; `--record_fps` up to 30, default 15; `--record_width` up to 1280, default 960). `record.path` is the file, kept with the newest pictures;
  `record.capture` is `window` when it was read from the GPU (keeps 30 a second in a game) or `screen` for the slower screen copy. `record_unavailable` says why no video was written. Windows only.
  `--pacing true` times every new frame the approved window shows during a timed burst, from outside the game: `pacing` gives `avg_ms`, `avg_fps`, `low_1pct_fps`, `worst_ms` and `over_33ms` (frames slower than 30 fps). It never exceeds the display refresh, and a still picture sends no frames. Windows only.
  On macOS these options are refused for now; `--frames`, `--at`, `--crop`, `--hud`, `--first` and `--then` work there.
- **Watching without input (Windows).** `burst --hwnd H --ms 8000 --frames 8 --reason TEXT` watches for 0.5 to 15 seconds with the same `--at`, `--crop`, `--hud`, `--read`, `--listen`, `--record` and `--pacing` as a timed burst, but presses nothing.
  The window need not be in front, no observation is used up and no action is counted: watch a replay, a cutscene or the person driving. The reply says `input_sent: false`.
- **Figures without viewing.** A filmed burst also returns `frame_figures`: for each frame its `at_ms` (when it was really taken), `brightness` (0 to 1) and `changed` (the share of the picture that moved since the previous frame, 0 to 1). A `changed` near 0 while you held the throttle means nothing moved: the game is paused, a menu is open, or the car is stuck.
  Read these before deciding to open the sheet.
- **Burst length.** A timed burst holds keys for up to 15 seconds in total (32 segments, each up to 9,999 ms; for a longer hold repeat the key in the next segment, as in `w:9999,w:5001`, and it stays down). Esc, Win, Alt and Ctrl cannot be held. Every key is released at the end, on Stop or Esc, and when the window loses focus. On macOS Shift, Option, Cmd, Fn and Caps Lock cannot be held either.
- **Shift chords.** In a segment that newly presses Shift with another key (`shift+w:800`), Shift goes down first and the other key about 30 ms later (at most half the segment), so a game reads the key as shifted. The lead comes out of that segment; later segments keep their times. Ctrl, Alt, Win and Esc are refused in bursts.
- **Smaller pictures.** `--max-width 320` (100 to 1400) shrinks the picture from `snapshot` and the one returned after an action. Smaller pictures are cheaper to view; text may become unreadable.
- **Zoom.** `snapshot --image --zoom X,Y,W,H` returns a closer picture of that region, given in the pixels of your last full image of the same window. It is view-only: pixel clicks need a full-window observation.
- **Waiting for something to happen.** `watch --hwnd H --region X,Y,W,H --timeout-ms 10000` sends no input and returns as soon as that part of the window visibly changes, with a fresh observation. `timed_out:true` means nothing changed. `--threshold` (1 to 255, default 12) sets how large a brightness change counts.
- **Text in a game.** Many web games draw their speed, gear or score as page text. Find the group that holds the readout in the tree once (for example a region named "Live driving instruments"), then `snapshot --query "<that name>"` returns all its values without an image. A query for a label alone (such as `km/h`) returns only that label, not the number beside it.
- **Time limits.** An observation is single-use and expires after `observation_expires_in_ms` (at most 90 s). The control session lasts 10 minutes; `session_ms_left` shows what is left. When it ends you get `session_limit`: run `end`, then `ready`, and observe again. A refusal that sent nothing, such as `obscured`, leaves the observation usable.
- **Speed.** Actions report `timing_ms` (before, during and after input). A timed burst skips the settle wait before its follow-up observation.
- **Pausing.** A plain `key --keys esc` reaches the app (for example to open a game's pause menu) and does not stop the skill; only the human's physical Esc stops it. Esc cannot be held inside a timed burst. To pause the game while you read a sheet, add `--then esc` to the burst: Esc is tapped once right after the burst ends (only if it ran to its end in the same window).
  `--first esc` taps it just before the burst starts, to unpause. Both take one key; Win, Alt and Ctrl are refused (on macOS also Cmd, Option, Control, Shift, Fn and Caps Lock).
- **Letting go.** `none:0` as a segment releases every key at that point. An interrupted burst (Stop, Esc or focus lost) lists the keys it let go in `released_keys`.
- **Plan short loops.** Decide a few seconds of driving at a time, then look once. Use the game's own pause or cruise features when you need to think for longer.
- Holding between calls (Windows and macOS): `hold --keys w --ms 8000` keeps the car driving
  while you read a sheet. It ends on its deadline, `release`, any other action, Stop,
  Esc, focus loss or `end`; the next reply carries `hold_released` with the reason
  (`stopped` also covers a paused or expired session).
  `look` keeps held keys down, and a timed burst on the same window adopts them without
  lifting them. `--hold-after-ms 3000` lets a burst end holding its last keys (Windows only).
  A failed call ends it too. On macOS Cmd, Option, Control, Shift, Fn and Caps Lock cannot be held.
- Looking around: `look --dx 300 --dy 0 --ms 250` turns a game camera by
  relative mouse units in smooth 8 ms steps; a hold stays down through it, so you can
  steer while driving. The reply's `moved` says how far it got if focus was lost.
  On macOS the pointer must start over the window. At its edge the pointer waits and the camera keeps
  turning (`pointer_at_edge: true`), unless another app covers that edge (`stopped: pointer_left_window`); without a game that hides the pointer, nothing turns any more then. There a hold watches the app, not the window:
  moving to another window of the same app keeps the keys down until the deadline or `release`.
- Safari ignores the first Esc in a game that hides the pointer; press Esc again and
  check that the game let go.
- Macros: `run --save lap-start --steps ...` keeps a plan that validated, by name;
  `run --macro lap-start` replays it on the window and frame you give, with every
  step checked and approved again. Names are lowercase letters, digits and dashes.
- Reflexes (Windows): `reflex --rules "region 600,500,200,60 mean_x < 0.45 -> tap a 80"
  --hold w --ms 10000` reacts locally about 15 times a second with no model round trip.
  Metrics: `mean` brightness, `mean_x` the bright centre left to right, `changed` share.
  Values run 0 to 1; regions are in your last full image's pixels; separate rules with `;`. The reply gives
  `achieved_hz`, how each rule fired and why it ended; every key is lifted at the end.
- Gamepad (Windows): add `pad.` controls to a timed burst to drive a virtual Xbox 360
  controller, for example `key --keys "pad.rt=0.8+pad.lx=-0.4:1200,pad.a:100,none:200"`.
  Buttons: `a b x y lb rb back start ls rs up down left right guide`. Sticks `lx ly rx ry`
  run from -1 to 1 (`ly=1` is up); triggers `lt rt` run from 0 to 1 (`pad.rt` alone is full).
  They mix with keys, and frames, `--read`, `--record` and the rest work as usual. Each
  segment sets the whole pad: controls not named in a segment return to rest, and the pad
  rests at the end, on Stop and on Esc. The reply's `pad` gives `slot`, `plugged: true` and `plugged_now`, which is true only on the burst that plugged it in; later bursts reuse the same pad.
  The pad stays plugged in until `end`, so the game does not see it come and go. A game
  may only notice it after `plugged_now: true`; open its controller settings if it ignores it.
- Gamepad driver: the pad needs the ViGEmBus driver. `gamepad_driver_missing` or
  `gamepad_driver_incompatible` means it is missing or outdated; tell the person to run the
  gamepad install command from the hint. Windows asks them for permission; never try to
  raise that prompt yourself. `gamepad_notice` in a `ready` reply means a driver update shipped:
  pass its message on once. Online games with anti-cheat may block or flag virtual
  controllers: use the pad there only if the person says so. On macOS `pad.` is refused.
- Learning from the person (Windows only; macOS refuses it): `record_human --hwnd H --observation-id F
  --risk routine --ms 10000 --reason TEXT` records the person playing a moment in the approved window and
  returns `keys`, a timed burst you replay with `key --keys "<keys>"`. You choose how long it records (`--ms`, up to 10 minutes); one burst holds at most 15 s or 32 segments, so a longer recording also returns `bursts`, every burst in order: replay each with `key`, or several as `run` key steps (with `pad.` controls if they used
  a controller). A local card asks the person every time; tell them to play once they allow it. Only their own
  keys in that window count, never your input, never Esc, Win, Alt or Ctrl (`dropped_keys`), and nothing is
  saved to disk. Presses that went to another window come back only as a count (`ignored_keys`). It ends at
  `ms`, after `idle_end_ms` (default 2 s, up to 60 s; raise it when the person will pause) without a change (`ended: idle`), on focus loss or Esc. A
  focused password box refuses or discards the recording (`password_field`).
  To see the same play, add the timed-burst capture options (`--frames`, `--at`, `--crop`, `--hud`, `--read`, `--listen`, `--record`, `--pacing`): times count from the recording's start, so the keys line up with the pictures, read-outs, sound and video.
  A recording that captures is held to 60 s; the card tells the person what else is taken, and a password box discards the pictures and video too.
  The person's Esc stops the recording and your task: in a game that pauses on Esc, ask them to pause another way.
