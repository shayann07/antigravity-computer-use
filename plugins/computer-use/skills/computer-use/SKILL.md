---
name: computer-use
description: Operate and visually verify real Windows and macOS desktop applications, including development builds, through the Antigravity Computer Use runtime installed on this computer. Use for interactive app testing, screenshots, controls, dialogs, canvas gestures and task verification. You run its terminal commands yourself.
---

# Computer use

This plugin connects Claude Code to the Antigravity Computer Use runtime. The
runtime is installed separately, from a release whose SHA-256 the installer
checks, and it writes its own instructions with the exact command for this
computer. Those instructions stay current when the runtime updates itself, so
follow them rather than anything remembered from an earlier task.

It works on Windows and macOS, with Claude Code running on the same computer
as the desktop you control. On any other system, say that it is not supported
and stop.

## Load the installed instructions

Read the first of these files that exists:

1. `.agents/skills/computer-use/SKILL.md` in the current project (a
   project-local install)
2. The global install: `~/.gemini/config/skills/computer-use/SKILL.md` on
   macOS, `%USERPROFILE%\.gemini\config\skills\computer-use\SKILL.md` on
   Windows
3. `~/.claude/skills/computer-use/SKILL.md` (an install made with
   `--also-claude-code`)

Skip a file that still contains `{{DESKTOP_COMMAND}}`: that is the
uninstalled template, not an installed copy.

Then follow that file exactly for the whole task, starting with its single
`ready` call. Its links to `references/...` are relative to the folder the
file is in; read them from there when it tells you to.

## When the runtime is not installed

If none of those files exists, the runtime is not installed. Installing it
adds a desktop control service to the computer and, on macOS, asks for
Accessibility and Screen Recording, so it needs the user's go-ahead. Tell the
user, show them the one line for their system, and run it only after they say
yes:

```powershell
# Windows, PowerShell
irm https://raw.githubusercontent.com/shayann07/antigravity-computer-use/main/install.ps1 | iex
```

```sh
# macOS, Terminal
curl -fsSL https://raw.githubusercontent.com/shayann07/antigravity-computer-use/main/install.sh | sh
```

When it finishes, load the installed instructions as above and carry on with
the task. If the installer fails, report its exact error and stop.
