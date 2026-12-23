# Optional Windows global hotkey to bring Antigravity forward from any app.
# Uses a standard Start Menu .lnk hotkey; no daemon, elevation, or Stop changes.
[CmdletBinding()]
param(
    [string]$Hotkey = 'Ctrl+Alt+A',
    [string]$ShortcutPath,
    [string]$TargetPath,
    [switch]$Clear,
    [switch]$DryRun
)

$ErrorActionPreference = 'Stop'

if ([Environment]::OSVersion.Platform -ne 'Win32NT') {
    throw 'This shortcut helper only runs on Windows.'
}

if (-not $ShortcutPath) {
    $ShortcutPath = Join-Path ([Environment]::GetFolderPath('Programs')) 'Antigravity.lnk'
}
$ShortcutPath = [IO.Path]::GetFullPath($ShortcutPath)
if ([IO.Path]::GetExtension($ShortcutPath) -ine '.lnk') {
    throw 'ShortcutPath must end with .lnk.'
}

if (-not $TargetPath) {
    $TargetPath = Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'Programs\Antigravity\Antigravity.exe'
}
$TargetPath = [IO.Path]::GetFullPath($TargetPath)

function Normalize-SummonHotkey {
    param([Parameter(Mandatory = $true)][string]$Raw)
    $parts = @($Raw -split '\+' | ForEach-Object { $_.Trim() } | Where-Object { $_ -ne '' })
    if ($parts.Count -eq 0) { throw 'Hotkey cannot be empty.' }

    $hasCtrl = $false
    $hasAlt = $false
    $hasShift = $false
    $keys = New-Object System.Collections.Generic.List[string]

    foreach ($part in $parts) {
        switch -Regex ($part) {
            '^(?i)(ctrl|control)$' { $hasCtrl = $true; continue }
            '^(?i)(alt|menu)$' { $hasAlt = $true; continue }
            '^(?i)shift$' { $hasShift = $true; continue }
            '^(?i)(win|windows|lwin|rwin|super|meta|cmd|command)$' {
                throw 'Windows/Meta shortcuts are not supported by .lnk hotkeys.'
            }
            '^(?i)(esc|escape)$' {
                throw 'Esc is reserved for emergency Stop.'
            }
            default { $keys.Add($part.ToUpperInvariant()) }
        }
    }

    if ($keys.Count -ne 1) {
        throw "Hotkey must include exactly one key with modifiers (got '$Raw')."
    }
    $key = $keys[0]
    if ($key -eq 'DEL') { $key = 'DELETE' }

    if ($hasAlt -and -not $hasCtrl -and -not $hasShift -and $key -eq 'F4') {
        throw 'Alt+F4 is reserved by Windows.'
    }
    if ($hasCtrl -and $hasAlt -and $key -eq 'DELETE') {
        throw 'Ctrl+Alt+Delete is reserved by Windows.'
    }
    if ($hasCtrl -and $hasAlt -and $key -eq 'F12') {
        throw 'Ctrl+Alt+F12 and Ctrl+Alt+Shift+F12 are reserved for emergency Stop.'
    }
    if ($key -notmatch '^([A-Z0-9]|F([1-9]|1[0-1]))$') {
        throw "Unsupported hotkey key '$key'. Use A-Z, 0-9, or F1-F11 (F12 is reserved for Stop)."
    }

    $modifierCount = [int]$hasCtrl + [int]$hasAlt + [int]$hasShift
    if ($modifierCount -lt 2) {
        throw 'Use at least two modifiers (for example Ctrl+Alt+A or Ctrl+Shift+A) so normal typing is unaffected.'
    }

    $ordered = New-Object System.Collections.Generic.List[string]
    if ($hasCtrl) { $ordered.Add('Ctrl') }
    if ($hasAlt) { $ordered.Add('Alt') }
    if ($hasShift) { $ordered.Add('Shift') }
    $ordered.Add($key)
    return ($ordered -join '+')
}

$normalized = $null
if (-not $Clear) {
    $normalized = Normalize-SummonHotkey -Raw $Hotkey
}

if ($DryRun) {
    [ordered]@{
        ok = $true
        action = $(if ($Clear) { 'clear' } else { 'set' })
        dry_run = $true
        shortcut_path = $ShortcutPath
        target_path = $(if ($Clear) { $null } else { $TargetPath })
        hotkey = $(if ($Clear) { '' } else { $normalized })
    } | ConvertTo-Json -Compress
    return
}

function Get-HotkeyModifierAndVk {
    param([Parameter(Mandatory = $true)][string]$CanonicalHotkey)
    $parts = @($CanonicalHotkey -split '\+' | ForEach-Object { $_.Trim() } | Where-Object { $_ -ne '' })
    [uint32]$mods = 0x4000 # MOD_NOREPEAT
    $key = $null
    foreach ($part in $parts) {
        switch -Regex ($part) {
            '^(?i)ctrl$' { $mods = $mods -bor 0x0002; continue }
            '^(?i)alt$' { $mods = $mods -bor 0x0001; continue }
            '^(?i)shift$' { $mods = $mods -bor 0x0004; continue }
            default { $key = $part.ToUpperInvariant() }
        }
    }
    if (-not $key) { return $null }
    if ($key -match '^[A-Z0-9]$') {
        [uint32]$vk = [int][char]$key
    } elseif ($key -match '^F([1-9]|1[0-1])$') {
        [uint32]$vk = 0x70 + ([int]$Matches[1] - 1)
    } else {
        return $null
    }
    return @{ Modifiers = $mods; Vk = $vk }
}

function Test-ShellHotkeyRegistered {
    param(
        [Parameter(Mandatory = $true)][string]$ShortcutFile,
        [Parameter(Mandatory = $true)][string]$CanonicalHotkey
    )
    if (-not ('AgcuShortcutShell' -as [type])) {
        Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class AgcuShortcutShell {
    [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
    public static extern void SHChangeNotify(int wEventId, uint uFlags, string dwItem1, IntPtr dwItem2);
    [DllImport("user32.dll", SetLastError = true)]
    public static extern bool RegisterHotKey(IntPtr hWnd, int id, uint fsModifiers, uint vk);
    [DllImport("user32.dll")]
    public static extern bool UnregisterHotKey(IntPtr hWnd, int id);
}
"@
    }
    $dir = Split-Path -Parent $ShortcutFile
    [AgcuShortcutShell]::SHChangeNotify(0x00002000, 0x0005, $ShortcutFile, [IntPtr]::Zero) # SHCNE_UPDATEITEM
    if ($dir) {
        [AgcuShortcutShell]::SHChangeNotify(0x00001000, 0x0005, $dir, [IntPtr]::Zero) # SHCNE_UPDATEDIR
    }
    $spec = Get-HotkeyModifierAndVk -CanonicalHotkey $CanonicalHotkey
    if ($null -eq $spec) { return $null }
    # If RegisterHotKey succeeds, nothing (including Explorer) has bound this chord yet.
    if ([AgcuShortcutShell]::RegisterHotKey([IntPtr]::Zero, 0x4147, $spec.Modifiers, $spec.Vk)) {
        [void][AgcuShortcutShell]::UnregisterHotKey([IntPtr]::Zero, 0x4147)
        return $false
    }
    return $true
}

$shell = New-Object -ComObject WScript.Shell
$exists = Test-Path -LiteralPath $ShortcutPath
$activeInShell = $null
if ($Clear) {
    if (-not $exists) {
        throw "Shortcut not found: $ShortcutPath"
    }
    $shortcut = $shell.CreateShortcut($ShortcutPath)
    $shortcut.Hotkey = ''
    $shortcut.Save()
    $savedHotkey = $shell.CreateShortcut($ShortcutPath).Hotkey
} else {
    if (-not $exists) {
        if (-not (Test-Path -LiteralPath $TargetPath)) {
            throw "Target executable not found: $TargetPath"
        }
        $parent = Split-Path -Parent $ShortcutPath
        if ($parent -and -not (Test-Path -LiteralPath $parent)) {
            New-Item -ItemType Directory -Force -Path $parent | Out-Null
        }
    }
    $shortcut = $shell.CreateShortcut($ShortcutPath)
    if (-not $exists) {
        $shortcut.TargetPath = $TargetPath
        $shortcut.WorkingDirectory = Split-Path -Parent $TargetPath
    }
    $shortcut.Hotkey = $normalized
    $shortcut.Save()
    $savedHotkey = $shell.CreateShortcut($ShortcutPath).Hotkey
    $activeInShell = Test-ShellHotkeyRegistered -ShortcutFile $ShortcutPath -CanonicalHotkey $normalized
}

[ordered]@{
    ok = $true
    action = $(if ($Clear) { 'clear' } else { 'set' })
    dry_run = $false
    shortcut_path = $ShortcutPath
    target_path = $shortcut.TargetPath
    hotkey = $savedHotkey
    active_in_shell = $activeInShell
    activation_note = $(if ($activeInShell -eq $false) {
        'Saved to .lnk, but Explorer has not registered this hotkey yet. Restart Explorer, sign out and back in, or open the shortcut Properties dialog and click OK.'
    } else { $null })
} | ConvertTo-Json -Compress
