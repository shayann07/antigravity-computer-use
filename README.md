<h1 align="center">Antigravity Computer Use</h1>

<p align="center"><b>Desktop computer use for agents on Windows and macOS.</b><br>Your agent sees the screen and drives real apps on Windows and macOS: desktop automation with your real mouse and keyboard.</p>

<p align="center">Works with <b>Antigravity</b>, <b>Claude Code</b> and <b>Codex</b>.</p>

<p align="center">
  <a href="https://github.com/shayann07/antigravity-computer-use/releases/latest"><img src="https://img.shields.io/github/v/release/shayann07/antigravity-computer-use?label=release&amp;color=80abcf" alt="Latest release"></a>
  <img src="https://img.shields.io/badge/Windows%20%7C%20macOS-697e92" alt="Windows and macOS">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-9ac7dc" alt="MIT license"></a>
  <a href="https://github.com/shayann07/antigravity-computer-use/stargazers"><img src="https://img.shields.io/github/stars/shayann07/antigravity-computer-use?style=flat&amp;color=80abcf" alt="GitHub stars"></a>
</p>

https://github.com/user-attachments/assets/67d22708-ac70-44bf-9570-acfd81f5a3ae

<p align="center">
  <b>/computer-use let Gemini 4 Hydrogen paint this in Microsoft Paint.</b><br>
  <sub>One prompt in Antigravity. The agent drove Paint through a stroke plan scripted from the photo: 2,553 strokes in 40 exact colours, about an hour of real painting, shown 200× faster.
  The bar and glow are drawn in, since they're hidden from screen recordings by default. <a href="#long-desktop-automation-jobs-in-one-command">How it was painted</a></sub>
</p>

<p align="center"><a href="#install"><b>Install</b></a>: ask your agent, or run one line.</p>

Type `/computer-use` in Antigravity and say what you want done. The agent reads
the app, then clicks, types, drags and fills in dialogs with your real mouse and
keyboard. It uses the model you already have: no API key, no second LLM, no MCP
server.

Coding agents can write and run code, but they can't use the apps on your desktop. They
can't click through a settings dialog, test the UI they just built, or fill in a form in a
program with no API. This skill lets them.

- **Drives real apps.** It reads the accessibility tree and a screenshot, then clicks, types, drags and fills in dialogs with your mouse and keyboard.
- **Safe by default.** Every app needs your approval, terminals and editors are click-only, and Esc stops it at once.
- **Windows and macOS.** The same commands and replies on both.
- **Games and timing.** It holds keys for exact durations and shows what happened while they were down.
- **Recovers on its own.** After a crash, a restart or a Stop, without sending input.

## Install

**Ask your agent.** Paste this into Antigravity:

```text
Install the computer use skill from https://github.com/shayann07/antigravity-computer-use
with the one-line installer for this computer. Show me the command before you run it.
```

**Or run one line.** It checks the release's SHA-256 before installing anything.

```powershell
# Windows, PowerShell
irm https://raw.githubusercontent.com/shayann07/antigravity-computer-use/main/install.ps1 | iex
```

```sh
# macOS, Terminal (then grant Accessibility and Screen Recording when asked)
curl -fsSLO https://raw.githubusercontent.com/shayann07/antigravity-computer-use/main/install.sh && sh install.sh
```

**Using another agent?** Any agent with a local terminal and access to the interactive Windows or macOS desktop can follow the installed skill. From 2.0.0, use `--also-codex`, `--also-claude-code`, or repeat `--skill-root` for other agents that load `SKILL.md`. In Codex, invoke `$antigravity-computer-use`. [Install for your agent](docs/INSTALLATION.md#other-local-agents)

```powershell
# Windows, also for Claude Code and Codex
& ([scriptblock]::Create((irm https://raw.githubusercontent.com/shayann07/antigravity-computer-use/main/install.ps1))) -AlsoClaudeCode -AlsoCodex
```

```sh
# macOS, also for Claude Code and Codex
curl -fsSLO https://raw.githubusercontent.com/shayann07/antigravity-computer-use/main/install.sh && sh install.sh --also-claude-code --also-codex
```

**Claude Code plugin.** In Claude Code, add this repository as a plugin marketplace and install the plugin:

```text
/plugin marketplace add shayann07/antigravity-computer-use
/plugin install antigravity-computer-use@antigravity-computer-use
```

The plugin carries the skill, and the desktop runtime still comes from the one-line installer above. If the runtime is missing, Claude shows you the installer line for your system and runs it only after you say yes. Ask Claude to test or operate an app, or invoke `/antigravity-computer-use:computer-use`. An install made with `--also-claude-code` already gives Claude Code the same skill as `/computer-use`, so use one or the other.

<details>
<summary><b>Or by hand</b>, checking the SHA-256 yourself</summary>

**Windows.** Download `AntigravityComputerUse-<version>-windows-x64.zip` and
`SHA256SUMS.txt` from the latest release, then in PowerShell, in the download folder:

```powershell
$zip = Get-Item .\AntigravityComputerUse-*-windows-x64.zip
$want = ((Select-String -Path .\SHA256SUMS.txt -SimpleMatch $zip.Name).Line -split '\s+')[0]
(Get-FileHash $zip -Algorithm SHA256).Hash.ToLower() -eq $want   # must print True
Expand-Archive $zip -DestinationPath .
.\AntigravityComputerUse-windows-x64\install.cmd --integration direct --sidecar
```

**macOS.** Download the `macos-arm64` (Apple silicon) or `macos-x64` (Intel)
archive and `SHA256SUMS.txt`, then in Terminal, in the download folder:

```sh
shasum -a 256 -c SHA256SUMS.txt --ignore-missing   # must print OK
tar -xzf AntigravityComputerUse-*-macos-*.tar.gz
```

Run `macos-bundle/install.command`, then `Setup.Mac.Permissions.command`. [Mac guide](docs/MACOS.md)

</details>

<details>
<summary><b>Windows Defender flagged it?</b></summary>

Defender can flag `AxonHost.exe` as `Trojan:Win32/Wacatac.B!ml`. The `!ml` means a
machine-learning guess, not a known threat: AxonHost is unsigned, and it does what
remote-control malware also does (reads windows, takes screenshots, sends mouse and
keyboard input). Code signing through the SignPath Foundation is in progress ([#149](https://github.com/shayann07/antigravity-computer-use/issues/149)).

If Defender removes `AxonHost.exe` before or after you install, you usually don't need to do
anything: the installer and the app rebuild it from the C# source included in the download,
with the compiler built into Windows. That source is checked against the release manifest first.
If Defender removed the whole download, or you'd rather keep the prebuilt file, use the steps below.

1. Check that your copy is ours: compare the archive's SHA-256 with `SHA256SUMS.txt`
   from the release page (see "Or by hand" above).
2. If it matches, restore the file in Windows Security > Virus & threat protection >
   Protection history, and choose **Allow on device**.
3. It helps everyone if you report the false positive too:
   [microsoft.com/wdsi/filesubmission](https://www.microsoft.com/wdsi/filesubmission).

Only allow a copy whose hash matches. If it doesn't match, delete it and download again from the release page.

</details>

Then open Antigravity and try:

```text
/computer-use
Open Paint, draw a red circle in the middle, save it to my Desktop as circle.png.
```

## See what the agent is doing

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/media/glow-dark.png">
    <img src="docs/media/hero-glow.png" width="640" alt="A soft blue glow around the window the agent is working in.">
  </picture>
</p>

A soft glow outlines the window it is working in, and a small bar says what it
is doing right now.

<p align="center">
  <img src="docs/media/bar-states.png" width="440" alt="Three states of the control bar: Antigravity is working, Waiting for your answer, and Stopped because you pressed Esc.">
</p>

## Approvals before it touches any app

<p align="center">
  <img src="docs/media/access-card.png" width="420" alt="An access card asking to allow Antigravity to use Notepad with full control until a new conversation starts, with Allow and Deny.">
</p>

Nothing runs without your OK: through Antigravity's own approvals with the
one-line install, or with this card in [standalone mode](docs/INSTALLATION.md#permission-policy),
where saving, pasting and deleting ask again. Terminals and code editors are
always click-only, so it can't type commands into them.

## One key stops computer use

<p align="center">
  <img src="docs/media/settings-menu.png" width="380" alt="The Settings menu: show bar and glow in recordings, move the bar, glow brightness, and a reminder that Esc or Ctrl+Alt+F12 stops at once (Ctrl+Alt+Shift+F12 if another program holds that key).">
</p>

<kbd>Esc</kbd> stops it at once, wherever you are, and lets go of every key and
button. Ask it to carry on and it starts fresh. Sign-ins and admin prompts are
always left to you.

## Long desktop automation jobs in one command

`plan` sends many steps at once, so the model doesn't have to think between
every click. A 30-turn task drops to about 9.

The portrait at the top took one prompt. Gemini 4 Hydrogen ran a single `plan` of 2,832 steps that pick 40 exact colours in
Paint's colour editor and paint each one as long back-and-forth rows. It ran
unattended for about 65 minutes.

<p align="center">
  <a href="docs/media/paint-vs-photo.jpg"><img src="docs/media/paint-vs-photo.jpg" width="620" alt="Left: the portrait Gemini 4 Hydrogen painted in Microsoft Paint through /computer-use. Right: the original photo."></a><br>
  <sub>Click to open full size.</sub>
</p>

<p align="center">
  <img src="docs/media/paint-progress.jpg" width="760" alt="Four moments from the real run: the dress blocked in at 9 minutes, more of the figure at 24, the braid and hands at 43, and the finished portrait at about 65 minutes.">
</p>

<p align="center">⭐ If that made you want to try it, <b>a star helps others find it.</b></p>

## Learn more

[Install guide](docs/INSTALLATION.md) · [Mac guide](docs/MACOS.md) ·
[Security](SECURITY.md) · [Code signing](docs/CODE-SIGNING.md) · [Changelog](CHANGELOG.md) ·
[Contributing](CONTRIBUTING.md)

MIT licensed. Not affiliated with Google.
Built on [ridelink0/claude-computer-use](https://github.com/ridelink0/claude-computer-use); see [UPSTREAM.json](UPSTREAM.json).
