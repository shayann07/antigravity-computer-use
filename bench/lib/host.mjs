// Everything the bench reads or starts on this PC: the installed controller
// (read-only), agy, the Bench Notes test app, quota and identity hashes.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline';

export const sha256 = data => createHash('sha256').update(data).digest('hex');
export const EMPTY_SHA256 = sha256('');
const fileSha = file => { try { return sha256(fs.readFileSync(file)); } catch { return EMPTY_SHA256; } };

const SKILL_HOMES = () => [
  path.join(os.homedir(), '.gemini', 'config', 'skills', 'computer-use'),
  path.join(os.homedir(), '.claude', 'skills', 'computer-use'),
  path.join(os.homedir(), '.agents', 'skills', 'antigravity-computer-use'),
];

export function findInstall() {
  const skills = SKILL_HOMES().filter(dir => fs.existsSync(path.join(dir, 'SKILL.md')));
  for (const dir of skills) {
    let deployment;
    try { deployment = JSON.parse(fs.readFileSync(path.join(dir, 'deployment.json'), 'utf8')); } catch { continue; }
    const target = deployment.target;
    if (!target) continue;
    return {
      target, permission_mode: deployment.permission_mode, skill: dir, installedSkills: skills,
      launcher: { node: path.join(target, 'cu-node.exe'), script: path.join(target, 'cu.mjs') },
      receipts: path.join(target, 'data', 'desktop-receipts.jsonl'),
      observations: path.join(target, 'data', 'observations'),
    };
  }
  throw Error('No installed computer-use skill with a deployment.json was found.');
}

export function controllerStatus(install) {
  const r = spawnSync(install.launcher.node, [install.launcher.script, 'status'], { encoding: 'utf8', windowsHide: true, timeout: 60000 });
  try { return JSON.parse(r.stdout); } catch { return { ok: false, error: { code: 'status_unreadable', message: (r.stdout + r.stderr).slice(0, 300) } }; }
}

// A reason the desktop is not free for a take, or null. A stopped service is
// fine: the take's own ready starts it.
export function statusBlocker(status) {
  if (status?.ok === false) return status.error?.code === 'session_unavailable' ? null : status.error?.code || 'status_failed';
  const text = JSON.stringify(status || {});
  if (/"task_open":true|"state":"(active|controlled|stopping)"/.test(text)) return 'task_open';
  return null;
}

export function agyPath() {
  const local = path.join(process.env.LOCALAPPDATA || '', 'agy', 'bin', 'agy.exe');
  if (fs.existsSync(local)) return local;
  throw Error('agy.exe was not found under %LOCALAPPDATA%\\agy\\bin.');
}
export const agyVersion = agy => spawnSync(agy, ['--version'], { encoding: 'utf8', windowsHide: true, timeout: 60000 }).stdout.trim();

// `agy usage` prints "<family>\t<window>\t<n>%\t<reset>" lines.
export function parseUsage(text) {
  return String(text).split(/\r?\n/).map(line => line.split('\t')).filter(c => c.length >= 3 && /%$/.test(c[2].trim()))
    .map(([family, window, pct, resets]) => ({ family: family.trim(), window: window.trim(), remaining: Number(pct.trim().slice(0, -1)), resets: (resets || '').trim() }));
}
export function quotaBlocker(usage, model, floor = 20) {
  const family = /^gemini/i.test(model) ? 'Gemini Models' : 'Claude and GPT models';
  const rows = usage.filter(u => u.family === family);
  if (!rows.length) return 'quota_unknown';
  const low = rows.find(u => u.remaining < floor);
  return low ? `quota_low:${low.window}:${low.remaining}%` : null;
}

export function buildApp(root) {
  const source = path.join(root, 'tests', 'BenchNotesTarget.cs');
  const exe = path.join(root, '.localdata', 'bench', 'bin', `BenchNotesTarget-${fileSha(source).slice(0, 12)}.exe`);
  if (fs.existsSync(exe)) return exe;
  fs.mkdirSync(path.dirname(exe), { recursive: true });
  const csc = path.join(process.env.WINDIR, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
  const r = spawnSync(csc, ['-nologo', '-target:exe', '-r:System.Windows.Forms.dll', '-r:System.Drawing.dll', '-out:' + exe, source], { encoding: 'utf8', windowsHide: true });
  if (r.status !== 0) throw Error('Bench Notes did not compile: ' + (r.stdout + r.stderr).slice(0, 500));
  return exe;
}

export function startApp(exe, folder) {
  return new Promise((resolve, reject) => {
    const child = spawn(exe, [folder], { windowsHide: false, stdio: ['ignore', 'pipe', 'pipe'] });
    const timer = setTimeout(() => { child.kill(); reject(Error('Bench Notes did not start.')); }, 15000);
    child.on('error', reject);
    createInterface({ input: child.stdout }).once('line', line => { clearTimeout(timer); resolve({ child, ...JSON.parse(line) }); });
  });
}

function dirHashes(dir) {
  const out = {};
  const walk = d => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else out[path.relative(dir, p).replaceAll('\\', '/')] = fileSha(p); } };
  walk(dir);
  return Object.fromEntries(Object.entries(out).sort());
}

export function identity({ model, agy, version, appExe, prompt, stagedSkill, gatePolicy, printTimeout, task, engine = 'agy' }) {
  const hardware = { cpu: os.cpus()[0]?.model, cores: os.cpus().length, ram_gib: Math.round(os.totalmem() / 2 ** 30), os: os.release() };
  return {
    platform: process.platform, arch: process.arch, agent_model: model, host_version: version,
    app_sha256: fileSha(appExe), input_sha256: sha256(prompt),
    settings_sha256: sha256(JSON.stringify({ skill: dirHashes(stagedSkill), gemini_md: fileSha(path.join(os.homedir(), '.gemini', 'GEMINI.md')), ...(engine === 'claude' ? { claude_md: fileSha(path.join(os.homedir(), '.claude', 'CLAUDE.md')) } : {}), gate: sha256(JSON.stringify({ ...gatePolicy, readDirs: undefined })), printTimeout, task })),
    hardware_sha256: sha256(JSON.stringify(hardware)), engine_sha256: fileSha(agy), model_sha256: sha256(model),
  };
}
