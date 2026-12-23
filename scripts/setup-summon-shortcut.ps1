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

$shell = New-Object -ComObject WScript.Shell
$exists = Test-Path -LiteralPath $ShortcutPath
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
}

[ordered]@{
    ok = $true
    action = $(if ($Clear) { 'clear' } else { 'set' })
    dry_run = $false
    shortcut_path = $ShortcutPath
    target_path = $shortcut.TargetPath
    hotkey = $savedHotkey
} | ConvertTo-Json -Compress
