import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import test from 'node:test';
import {projectRoot, testDirectory} from './paths.mjs';

const scriptPath = path.join(projectRoot, 'scripts', 'setup-summon-shortcut.ps1');
const isWindows = process.platform === 'win32';

function runHelper(args) {
  return spawnSync(
    'powershell',
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', scriptPath, ...args],
    {encoding: 'utf8'}
  );
}

function normalizeTokens(value) {
  return value
    .toLowerCase()
    .split('+')
    .map(part => part.trim())
    .filter(Boolean)
    .sort()
    .join('+');
}

test('setup-summon-shortcut dry-run returns default Ctrl+Alt+A', {skip: !isWindows}, () => {
  const dir = testDirectory('summon-shortcut-dry-run');
  const lnk = path.join(dir, 'Antigravity.lnk');
  const res = runHelper(['-DryRun', '-ShortcutPath', lnk]);
  assert.equal(res.status, 0, res.stderr || res.stdout);
  const payload = JSON.parse(res.stdout.trim());
  assert.equal(payload.ok, true);
  assert.equal(payload.dry_run, true);
  assert.equal(payload.action, 'set');
  assert.equal(payload.shortcut_path, lnk);
  assert.equal(payload.hotkey, 'Ctrl+Alt+A');
  assert.equal(fs.existsSync(lnk), false);
});

test('setup-summon-shortcut refuses emergency Stop and reserved chords', {skip: !isWindows}, () => {
  const dir = testDirectory('summon-shortcut-refuse');
  const lnk = path.join(dir, 'Antigravity.lnk');
  const forbidden = [
    ['Ctrl+Alt+F12', /emergency Stop/i],
    ['Alt+Ctrl+Shift+F12', /emergency Stop/i],
    ['Esc', /emergency Stop/i],
    ['Ctrl+Alt+Esc', /emergency Stop/i],
    ['Ctrl+Alt+Del', /reserved by Windows/i],
    ['Alt+F4', /reserved by Windows/i],
    ['Win+R', /Windows\/Meta/i],
    ['Ctrl+A', /at least two modifiers/i],
    ['Ctrl+Alt+Space', /Unsupported hotkey key/i],
  ];
  for (const [hotkey, pattern] of forbidden) {
    const res = runHelper(['-DryRun', '-ShortcutPath', lnk, '-Hotkey', hotkey]);
    assert.notEqual(res.status, 0, `expected failure for ${hotkey}`);
    assert.match(res.stderr + res.stdout, pattern, `unexpected error for ${hotkey}`);
  }
});

test('setup-summon-shortcut sets, updates and clears a .lnk inside test storage', {skip: !isWindows}, () => {
  const dir = testDirectory('summon-shortcut-roundtrip');
  const lnk = path.join(dir, 'Antigravity.lnk');
  const target = process.execPath;

  const setRes = runHelper(['-ShortcutPath', lnk, '-TargetPath', target, '-Hotkey', 'Alt+Ctrl+A']);
  assert.equal(setRes.status, 0, setRes.stderr || setRes.stdout);
  const setPayload = JSON.parse(setRes.stdout.trim());
  assert.equal(setPayload.ok, true);
  assert.equal(normalizeTokens(setPayload.hotkey), 'a+alt+ctrl');
  assert.equal(typeof setPayload.active_in_shell, 'boolean');
  assert.equal(fs.existsSync(lnk), true);

  const updateRes = runHelper(['-ShortcutPath', lnk, '-Hotkey', 'Ctrl+Shift+K']);
  assert.equal(updateRes.status, 0, updateRes.stderr || updateRes.stdout);
  const updatePayload = JSON.parse(updateRes.stdout.trim());
  assert.equal(normalizeTokens(updatePayload.hotkey), 'ctrl+k+shift');

  const clearRes = runHelper(['-ShortcutPath', lnk, '-Clear']);
  assert.equal(clearRes.status, 0, clearRes.stderr || clearRes.stdout);
  const clearPayload = JSON.parse(clearRes.stdout.trim());
  assert.equal(clearPayload.action, 'clear');
  assert.equal(clearPayload.hotkey, '');

  fs.rmSync(dir, {recursive: true, force: true});
});
