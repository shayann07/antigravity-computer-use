// Unattended timing harness (#74). Runs one comparison: two variants that
// differ in one declared thing, n takes each in counterbalanced order, each
// take an agy print-mode run gated to the computer-use controller.
//   node bench/bench.mjs check --comparison bench/comparisons/effort-claude.json
//   node bench/bench.mjs run --comparison <file> [--takes 3] [--quota-floor 20] [--engine agy|claude]
//   node bench/bench.mjs summarize .localdata/bench/runs/<series>
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseStream, phases, redactLine } from './lib/stream.mjs';
import { readReceipts, sliceTake } from './lib/receipts.mjs';
import { loadComparison, takeOrder, resetOut, spread, applySwaps } from './lib/plan.mjs';
import { findInstall, controllerStatus, statusBlocker, agyPath, agyVersion, parseUsage, quotaBlocker, buildApp, startApp, identity } from './lib/host.mjs';
import { claudeArgs, parseClaudeStream, settingsFor } from './lib/claude.mjs';
import { compareRuns, formatComparisonMarkdown } from '../scripts/compare-runs.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EXPECTED = 'Bench line one\nBench line two\nBench line three';
const PRINT_TIMEOUT_S = 480;

function args(argv) {
  const [command, ...rest] = argv, opts = { command, takes: 3, floor: 20, engine: 'agy' };
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === '--comparison') opts.comparison = rest[++i];
    else if (a === '--takes') opts.takes = Number(rest[++i]);
    else if (a === '--quota-floor') opts.floor = Number(rest[++i]);
    else if (a === '--engine') opts.engine = rest[++i];
    else if (!a.startsWith('--') && !opts.folder) opts.folder = a;
    else throw Error('Unknown option ' + a);
  }
  return opts;
}

function prepare(opts) {
  if (process.platform !== 'win32') throw Error('The bench runs on Windows only.');
  const comparison = loadComparison(path.resolve(opts.comparison));
  const install = findInstall();
  if (install.permission_mode !== 'host-managed') throw Error('The installed controller is not host-managed, so each take would wait for a person to approve the app.');
  ensureService(install); // a stopped service would hide an open task
  const blocker = statusBlocker(controllerStatus(install));
  if (blocker) throw Error('The desktop controller is not free: ' + blocker);
  if (!['agy', 'claude'].includes(opts.engine)) throw Error('--engine is agy or claude.');
  let agy, version, usage = null;
  if (opts.engine === 'agy') {
    agy = agyPath(); version = 'agy ' + agyVersion(agy);
    usage = parseUsage(spawnSync(agy, ['usage'], { encoding: 'utf8', windowsHide: true, timeout: 60000 }).stdout);
    for (const v of comparison.variants) { const q = quotaBlocker(usage, v.model, opts.floor); if (q) throw Error(`Not starting ${v.model}: ${q}.`); }
  } else {
    // Claude Code has no quota readout here; it shares the owner's plan limits.
    agy = claudePath(); version = 'claude ' + spawnSync(agy, ['--version'], { encoding: 'utf8', windowsHide: true, timeout: 60000 }).stdout.trim();
  }
  for (const v of comparison.variants) if (v.skill !== 'installed') applySwaps(fs.readFileSync(path.join(install.skill, 'SKILL.md'), 'utf8'), JSON.parse(fs.readFileSync(path.join(root, 'bench', 'skills', v.skill + '.json'), 'utf8')).swaps);
  const template = fs.readFileSync(path.join(root, 'bench', 'tasks', comparison.task + '.md'), 'utf8');
  return { comparison, install, engine: opts.engine, agy, version, usage, template, appExe: buildApp(root) };
}

function stageTake(ctx, variant) {
  const out = resetOut(root);
  const skill = path.join(out, 'skill'), work = path.join(out, 'work'), result = path.join(out, 'result');
  fs.cpSync(ctx.install.skill, skill, { recursive: true });
  if (variant.skill !== 'installed') {
    if (!/^[a-z0-9-]+$/.test(variant.skill)) throw Error('A skill variant names a file in bench/skills.');
    const { swaps } = JSON.parse(fs.readFileSync(path.join(root, 'bench', 'skills', variant.skill + '.json'), 'utf8'));
    const file = path.join(skill, 'SKILL.md');
    fs.writeFileSync(file, applySwaps(fs.readFileSync(file, 'utf8'), swaps));
  }
  const agents = path.join(work, '.agents');
  fs.mkdirSync(agents, { recursive: true });
  fs.copyFileSync(path.join(root, 'bench', 'lib', 'gate.mjs'), path.join(agents, 'gate.mjs'));
  const policy = { launcher: ctx.install.launcher, readDirs: [skill, ctx.install.observations, result, path.join(process.env.USERPROFILE, '.gemini', 'antigravity-cli', 'brain')], denyDirs: ctx.install.installedSkills };
  fs.writeFileSync(path.join(agents, 'gate-policy.json'), JSON.stringify(policy, null, 1));
  fs.writeFileSync(path.join(agents, 'hooks.json'), JSON.stringify({ 'bench-gate': { PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: `"${process.execPath}" gate.mjs`, timeout: 10 }] }] } }, null, 1));
  const settings = path.join(agents, 'claude-settings.json');
  if (ctx.engine === 'claude') fs.writeFileSync(settings, JSON.stringify(settingsFor(process.execPath, path.join(agents, 'gate.mjs')), null, 1));
  const prompt = ctx.template.replaceAll('{{SKILL}}', skill);
  return { out, skill, work, result, agents, policy, prompt, settings };
}

function claudePath() {
  const r = spawnSync('where', ['claude'], { encoding: 'utf8', windowsHide: true });
  const exe = r.stdout.split(/\r?\n/).find(l => /claude\.exe$/i.test(l.trim()));
  if (!exe) throw Error('claude.exe was not found on PATH.');
  return exe.trim();
}

function engineArgs(ctx, take, model) {
  if (ctx.engine === 'claude') return claudeArgs(take.prompt, model, take.settings);
  return ['-p', take.prompt, '--output-format', 'stream-json', '--model', model, '--print-timeout', PRINT_TIMEOUT_S + 's',
    // request-review runs commands in agy's terminal sandbox, where the controller
    // cannot even start (Access is denied). The workspace gate still refuses
    // every call that is not the controller, under this mode too (probe p7).
    '--dangerously-skip-permissions'];
}

function runEngine(exe, argv, cwd) {
  return new Promise(resolve => {
    const started = performance.now(), startIso = new Date().toISOString(), lines = [];
    const child = spawn(exe, argv, { cwd, windowsHide: false, stdio: ['ignore', 'pipe', 'pipe'] });
    let buffer = '', stderr = '', killed = false;
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      buffer += chunk;
      for (let i; (i = buffer.indexOf('\n')) >= 0;) { const line = buffer.slice(0, i); buffer = buffer.slice(i + 1); if (line.trim()) lines.push({ t_ms: Math.round(performance.now() - started), line }); }
    });
    child.stderr.on('data', c => { stderr += c; });
    // Kill agy itself only, never its child tree: the controller service must survive.
    const killer = setTimeout(() => { killed = true; child.kill(); }, (PRINT_TIMEOUT_S + 60) * 1000);
    child.on('close', code => {
      clearTimeout(killer);
      if (buffer.trim()) lines.push({ t_ms: Math.round(performance.now() - started), line: buffer });
      resolve({ code, killed, lines, stderr: stderr.slice(0, 4000), startIso, endIso: new Date().toISOString(), exit_ms: Math.round(performance.now() - started) });
    });
  });
}

// A take's own ready cannot start the controller from agy's process
// (desktop_context_unavailable), so the bench starts it from its own desktop
// session when the service has idled out. This is the installed starter's first step.
function ensureService(install) {
  if (controllerStatus(install).error?.code !== 'session_unavailable') return;
  spawnSync(install.launcher.node, [install.launcher.script, 'start'], { encoding: 'utf8', windowsHide: true, timeout: 90000 });
}

async function runTake(ctx, series, index, variant) {
  ensureService(ctx.install);
  const blocker = statusBlocker(controllerStatus(ctx.install));
  if (blocker) throw Error('The desktop controller is not free before take ' + (index + 1) + ': ' + blocker);
  const take = stageTake(ctx, variant);
  const app = await startApp(ctx.appExe, take.result);
  let run;
  try { run = await runEngine(ctx.agy, engineArgs(ctx, take, variant.model), take.work); }
  finally { try { process.kill(app.pid); } catch { /* already closed */ } }
  const evidence = path.join(series, `take-${String(index + 1).padStart(2, '0')}-${variant.name}`);
  fs.mkdirSync(evidence, { recursive: true });
  fs.writeFileSync(path.join(evidence, 'stream.jsonl'), run.lines.map(l => JSON.stringify({ t_ms: l.t_ms, line: redactLine(l.line) })).join('\n') + '\n');
  for (const f of ['gate-log.jsonl']) if (fs.existsSync(path.join(take.agents, f))) fs.copyFileSync(path.join(take.agents, f), path.join(evidence, f));
  const outputFile = path.join(take.result, 'notes.txt');
  const text = fs.existsSync(outputFile) ? fs.readFileSync(outputFile, 'utf8') : null;
  if (text !== null) fs.copyFileSync(outputFile, path.join(evidence, 'notes.txt'));
  const parsed = (ctx.engine === 'claude' ? parseClaudeStream : parseStream)(run.lines, { launcher: ctx.install.launcher, stagedSkill: take.skill, installedSkills: ctx.install.installedSkills });
  const { rows } = readReceipts(ctx.install.receipts);
  const trace = sliceTake(rows, { startIso: run.startIso, endIso: run.endIso });
  fs.writeFileSync(path.join(evidence, 'receipts.jsonl'), trace.receipts.map(r => JSON.stringify(r)).join('\n') + '\n');
  const after = controllerStatus(ctx.install), afterBlocker = statusBlocker(after);
  const output_verified = text !== null && text.replace(/\r\n/g, '\n').replace(/\n+$/, '') === EXPECTED;
  const completed = output_verified && trace.complete && !afterBlocker && !run.killed;
  const failure = [!output_verified && 'output_not_verified', !trace.complete && 'trace:' + trace.problems.join('+'), afterBlocker && 'after:' + afterBlocker, run.killed && 'timeout',
    parsed.installed_skill_reads.length && 'installed_skill_read', !parsed.staged_skill_read && 'staged_skill_not_read'].filter(Boolean);
  const benchmark = { ...identity({ model: variant.model, agy: ctx.agy, version: ctx.version, appExe: ctx.appExe, prompt: take.prompt, stagedSkill: take.skill, gatePolicy: take.policy, printTimeout: PRINT_TIMEOUT_S, task: ctx.comparison.task, engine: ctx.engine }), variable: ctx.comparison.variable === 'model' ? ['agent_model', 'model_sha256'] : ['settings_sha256'] };
  const record = { take: index + 1, variant: variant.name, model: variant.model, start: run.startIso, end: run.endIso, exit_code: run.code, result_status: parsed.status,
    phases: phases(parsed, run.exit_ms), turns: parsed.turns, model_seconds: parsed.model_seconds, tokens: parsed.tokens, tools: parsed.tools, denied: parsed.denied,
    other_commands: parsed.other_commands, controller_calls: parsed.controller_calls, by_subcommand: parsed.by_subcommand, describe_calls: parsed.describe_calls,
    image_views: parsed.image_views, conversation_id: parsed.conversation_id, output_verified, completed, failure, benchmark,
    receipts: trace.report, status_after: afterBlocker ? after : 'idle' };
  fs.appendFileSync(path.join(series, 'takes.jsonl'), JSON.stringify(record) + '\n');
  return record;
}

// The compare-runs report for one take: whole agent run as the wall time,
// the receipt interval's controller metrics attached.
export function takeReport(record, workload) {
  const r = record.receipts;
  return { ...r, measurement_scope: 'host_task', workload, from: record.start, to: record.end, wall_ms: record.phases.total_ms, receipt_wall_ms: r.wall_ms,
    completed: record.completed, success: record.completed, output_verified: record.output_verified, benchmark: record.benchmark };
}

export function summarize(folder) {
  const takes = fs.readFileSync(path.join(folder, 'takes.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
  const meta = JSON.parse(fs.readFileSync(path.join(folder, 'series.json'), 'utf8'));
  const names = meta.comparison.variants.map(v => v.name);
  const metrics = { total_s: t => t.phases.total_ms / 1000, cli_start_s: t => t.phases.cli_start_ms / 1000, prepare_s: t => t.phases.prepare_ms / 1000, operate_s: t => t.phases.operate_ms / 1000,
    turns: t => t.turns, model_s: t => t.model_seconds, controller_calls: t => t.controller_calls, describe_calls: t => t.describe_calls, image_views: t => t.image_views,
    service_s: t => (t.receipts?.service_ms ?? NaN) / 1000, input_tokens: t => t.tokens.input };
  const rows = names.map(name => {
    const ok = takes.filter(t => t.variant === name && t.completed && !t.failure.length);
    return { name, ok, failed: takes.filter(t => t.variant === name).length - ok.length, stats: Object.fromEntries(Object.entries(metrics).map(([k, f]) => [k, spread(ok.map(f))])) };
  });
  let comparison = null;
  if (rows.every(r => r.ok.length >= 3)) {
    const pick = r => r.ok.toSorted((a, b) => a.phases.total_ms - b.phases.total_ms)[Math.floor(r.ok.length / 2)];
    comparison = compareRuns(takeReport(pick(rows[0]), meta.comparison.workload), takeReport(pick(rows[1]), meta.comparison.workload));
  }
  const fmt = s => (s ? `${+s.median.toFixed(1)} (${+s.min.toFixed(1)}-${+s.max.toFixed(1)})` : '-');
  const md = [`# Bench ${path.basename(folder)}: ${names.join(' vs ')}`, '', `Successful takes: ${rows.map(r => `${r.name} ${r.ok.length} (failed ${r.failed})`).join(', ')}.`, '',
    `| Metric (median, range) | ${names.join(' | ')} |`, `| --- | ${names.map(() => '---:').join(' | ')} |`,
    ...Object.keys(metrics).map(k => `| ${k} | ${rows.map(r => fmt(r.stats[k])).join(' | ')} |`), '',
    comparison ? formatComparisonMarkdown(comparison) : 'Fewer than three successful takes per variant: no pair comparison.', ''].join('\n');
  fs.writeFileSync(path.join(folder, 'summary.md'), md);
  fs.writeFileSync(path.join(folder, 'summary.json'), JSON.stringify({ rows: rows.map(({ ok, ...r }) => r), comparison }, null, 1));
  return md;
}

async function main() {
  const opts = args(process.argv.slice(2));
  if (opts.command === 'summarize') return console.log(summarize(path.resolve(opts.folder)));
  if (!['check', 'run'].includes(opts.command)) throw Error('Commands: check | run | summarize');
  const ctx = prepare(opts);
  const order = takeOrder(opts.takes);
  console.log(JSON.stringify({ install: ctx.install.target, agy: ctx.version, usage: ctx.usage, app: ctx.appExe, order: order.map(i => ctx.comparison.variants[i].name) }, null, 1));
  if (opts.command === 'check') return;
  const lock = path.join(root, '.localdata', 'bench', 'bench.lock');
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  fs.writeFileSync(lock, String(process.pid), { flag: 'wx' });
  try {
    const series = path.join(root, '.localdata', 'bench', 'runs', new Date().toISOString().replace(/[:.]/g, '-'));
    fs.mkdirSync(series, { recursive: true });
    fs.writeFileSync(path.join(series, 'series.json'), JSON.stringify({ comparison: ctx.comparison, engine: ctx.engine, agy: ctx.version, usage_before: ctx.usage, order }, null, 1));
    for (let i = 0; i < order.length; i++) {
      const record = await runTake(ctx, series, i, ctx.comparison.variants[order[i]]);
      console.log(`take ${i + 1}/${order.length} ${record.variant}: ${record.completed ? 'ok' : 'FAILED ' + record.failure.join(', ')} ${record.phases.total_ms} ms, ${record.turns} turns`);
      if (record.status_after !== 'idle' || record.failure.some(f => f === 'timeout' || f.startsWith('after:'))) { console.log('Series stopped: the controller is not free after this take.'); break; }
    }
    console.log(summarize(series));
  } finally { fs.rmSync(lock, { force: true }); }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main().catch(error => { console.error(error.message); process.exitCode = 1; });
