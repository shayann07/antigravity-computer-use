# Games and motion

Each image you open costs a model turn, so get the most from each one.

- **Contact sheets.** `key --keys "w:3000,w+a:1500" --frames 4` holds the keys and returns `sheet.path`: one labelled picture of the window at evenly spaced moments while the keys were down (the last just before release). `burst` also returns one sheet. View the sheet, not each frame. Sheets are view-only: never take pixel coordinates from them.
- **Burst length.** A timed burst holds keys for up to 15 seconds in total (32 segments). Esc, Win, Alt and Ctrl cannot be held. Every key is released at the end, on Stop or Esc, and when the window loses focus.
- **Smaller pictures.** `--max-width 320` (100 to 1400) shrinks the picture from `snapshot` and the one returned after an action. Smaller pictures are cheaper to view; text may become unreadable.
- **Zoom.** `snapshot --image --zoom X,Y,W,H` returns a closer picture of that region, given in the pixels of your last full image of the same window. It is view-only: pixel clicks need a full-window observation.
- **Waiting for something to happen.** `watch --hwnd H --region X,Y,W,H --timeout-ms 10000` sends no input and returns as soon as that part of the window visibly changes, with a fresh observation. `timed_out:true` means nothing changed. `--threshold` (1 to 255, default 12) sets how large a brightness change counts.
- **Text in a game.** Many web games draw their speed, gear or score as page text. Try `snapshot --query speed` (or the label you see) before opening an image.
- **Time limits.** An observation is single-use and expires after `observation_expires_in_ms` (at most 90 s). The control session lasts 10 minutes; `session_ms_left` shows what is left. When it ends you get `session_limit`: run `end`, then `ready`, and observe again. A refusal that sent nothing, such as `obscured`, leaves the observation usable.
- **Speed.** Actions report `timing_ms` (before, during and after input). A timed burst skips the settle wait before its follow-up observation.
- **Pausing.** A plain `key --keys esc` reaches the app (for example to open a game's pause menu) and does not stop the skill; only the human's physical Esc stops it. Esc cannot be held inside a timed burst.
- **Plan short loops.** Decide a few seconds of driving at a time, then look once. Use the game's own pause or cruise features when you need to think for longer.
