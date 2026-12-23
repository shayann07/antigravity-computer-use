import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { testDirectory } from './paths.mjs';
import { parseStream, phases, redactTask, redactLine, controllerCommands } from '../bench/lib/stream.mjs';
import { readReceipts, sliceTake } from '../bench/lib/receipts.mjs';
import { loadComparison, takeOrder, resetOut, spread, applySwaps } from '../bench/lib/plan.mjs';
import { decide } from '../bench/lib/gate.mjs';

// The bench drives Windows apps and parses Windows paths; it is Windows-only.
const wtest = (name, fn) => test(name, { skip: process.platform !== 'win32' && 'Windows-only harness' }, fn);

test('every shipped comparison loads and has its task and skill files', () => {
  const bench = new URL('../bench/', import.meta.url);
  const files = fs.readdirSync(new URL('comparisons/', bench)).filter(f => f.endsWith('.json'));
  assert.ok(files.length > 0);
  for (const file of files) {
    const c = loadComparison(JSON.parse(fs.readFileSync(new URL('comparisons/' + file, bench), 'utf8')));
    assert.match(fs.readFileSync(new URL(`tasks/${c.task}.md`, bench), 'utf8'), /\{\{SKILL\}\}/, file);
    for (const v of c.variants) if (v.skill !== 'installed') assert.ok(fs.existsSync(new URL(`skills/${v.skill}.json`, bench)), file);
  }
});

// Synthetic, real-shaped events (from agy 1.5.25 print-mode logs). Not benchmark evidence.
const launcher = { node: 'D:\\Apps\\CU\\cu-node.exe', script: 'D:\\Apps\\CU\\cu.mjs' };
const cmd = sub => `& '${launcher.node}' '${launcher.script}' --task abc123 ${sub} --hwnd 5`;
const ev = (t_ms, event) => ({ t_ms, line: JSON.stringify(event) });
const step = (index, extra) => ({ event: 'step_update', step_update: { conversation_id: 'c1', step_index: index, ...extra } });
const tool = (index, state, name, parameters, more = {}) => step(index, { step_type: 'tool', state, tool_name: name, tool_info: { name, parameters, ...more } });
const staged = 'D:\\Work\\repo\\.localdata\\bench\\out\\skill';
const installed = 'C:\\Users\\u\\.gemini\\config\\skills\\computer-use';

function sampleLog() {
  return [
    ev(14000, { event: 'init', conversation_id: 'c1', init: { model: 'claude-sonnet-5-5-medium', permission_mode: 'request-review', tools: [] } }),
    ev(14010, step(0, { step_type: 'user_input', state: 'DONE' })),
    ev(20000, step(3, { step_type: 'agent_response', state: 'DONE', duration_seconds: 3.5, usage: { input_tokens: 40000, output_tokens: 100, cache_read_tokens: 9000 } })),
    ev(20500, tool(4, 'DONE', 'read_file', { Path: staged + '\\SKILL.md' })),
    ev(21000, tool(5, 'DONE', 'run_command', { CommandLine: cmd('ready') })),
    ev(22000, tool(6, 'DONE', 'view_file', { Path: 'D:\\Apps\\CU\\data\\observations\\x.jpg' })),
    ev(22100, tool(7, 'ERROR', 'read_file', { Path: installed + '\\SKILL.md' }, { error: { message: 'tool call denied by pre-tool hook: Benchmark run' } })),
    ev(23000, step(8, { step_type: 'agent_response', state: 'DONE', duration_seconds: 2, usage: { input_tokens: 1000, output_tokens: 50 } })),
    ev(24000, tool(9, 'DONE', 'run_command', { CommandLine: cmd('describe') })),
    ev(25000, tool(10, 'DONE', 'run_command', { CommandLine: 'whoami' })),
    ev(26000, tool(11, 'DONE', 'run_command', { CommandLine: cmd('end') })),
    ev(27000, step(12, { step_type: 'agent_response', state: 'DONE', duration_seconds: 1 })),
    { t_ms: 27100, line: 'not json' },
    ev(27200, { event: 'result', result: { status: 'SUCCESS', response: 'done' } }),
  ];
}

wtest('the stream parser counts turns, tools, controller calls, images and skill reads', () => {
  const p = parseStream(sampleLog(), { launcher, stagedSkill: staged, installedSkills: [installed] });
  assert.equal(p.turns, 3);
  assert.equal(p.model_seconds, 6.5);
  assert.equal(p.tokens.input, 41000);
  assert.equal(p.controller_calls, 3);
  assert.deepEqual(p.by_subcommand, { ready: 1, describe: 1, end: 1 });
  assert.equal(p.describe_calls, 1);
  assert.equal(p.image_views, 1);
  assert.equal(p.staged_skill_read, true);
  assert.deepEqual(p.installed_skill_reads, []);
  assert.equal(p.denied.length, 1);
  assert.deepEqual(p.other_commands, ['whoami']);
  assert.equal(p.malformed_lines, 1);
  assert.equal(p.status, 'SUCCESS');
  assert.deepEqual(phases(p, 28000), { cli_start_ms: 14000, prepare_ms: 7000, operate_ms: 5000, finish_ms: 2000, total_ms: 28000 });
});

wtest('task tokens are redacted and subcommands found after leading options', () => {
  assert.equal(redactTask("x --task 'deadbeef' ready"), "x --task <redacted> ready");
  const raw = JSON.stringify({ step_update: { tool_info: { parameters: { CommandLine: 'cu.mjs --task "deadbeef" end' } } } });
  const kept = JSON.parse(redactLine(raw)).step_update.tool_info.parameters.CommandLine;
  assert.equal(kept, 'cu.mjs --task <redacted> end');
  assert.equal(redactLine('not json --task abc'), 'not json --task <redacted>');
  assert.deepEqual(controllerCommands(cmd('snapshot'), launcher), ['snapshot']);
  assert.equal(controllerCommands('node other.mjs ready', launcher), null);
  const p = parseStream([ev(1, tool(1, 'DONE', 'run_command', { CommandLine: 'echo --task secret' }))], { launcher });
  assert.ok(!JSON.stringify(p).includes('secret'));
});

wtest('a killed run without a result event still parses', () => {
  const p = parseStream(sampleLog().slice(0, 6), { launcher });
  assert.equal(p.status, null);
  assert.equal(p.end_reply_ms, null);
  assert.equal(phases(p, 30000).operate_ms, null);
});

const receipt = (seq, at, command, pid = 7) => ({ id: `${pid}.${seq}`, at, command, elapsed_ms: 10, ok: true, build_id: 'a'.repeat(64) });

wtest('receipts are read across rotation and sliced from ready to end', () => {
  const dir = testDirectory('bench-receipts');
  const file = path.join(dir, 'desktop-receipts.jsonl');
  fs.writeFileSync(file + '.previous', JSON.stringify(receipt(1, '2026-12-09T00:00:01.000Z', 'computer_ready')) + '\n');
  fs.writeFileSync(file, [receipt(2, '2026-12-09T00:00:02.000Z', 'computer_snapshot'), receipt(3, '2026-12-09T00:00:03.000Z', 'computer_end')].map(r => JSON.stringify(r)).join('\n') + '\nbroken\n');
  const { rows, malformed } = readReceipts(file);
  assert.equal(rows.length, 3); assert.equal(malformed, 1);
  const take = sliceTake(rows, { startIso: '2026-12-09T00:00:00.500Z', endIso: '2026-12-09T00:00:04.000Z' });
  assert.equal(take.complete, true, take.problems.join());
  assert.equal(take.report.calls, 3);
  assert.equal(take.report.first_boundary_verified, true);
});

wtest('a trace without end, with a second service, or with outside receipts is incomplete', () => {
  const base = [receipt(1, '2026-12-09T00:00:01.000Z', 'computer_ready'), receipt(2, '2026-12-09T00:00:02.000Z', 'computer_end')];
  assert.deepEqual(sliceTake(base.slice(0, 1), { startIso: '2026-12-09T00:00:00Z', endIso: '2026-12-09T00:00:03Z' }).problems, ['no_end']);
  assert.ok(sliceTake([...base, receipt(1, '2026-12-09T00:00:01.500Z', 'computer_status', 9)], { startIso: '2026-12-09T00:00:00Z', endIso: '2026-12-09T00:00:03Z' }).problems.includes('second_service_process'));
  assert.ok(sliceTake([...base, receipt(3, '2026-12-09T00:00:02.500Z', 'computer_snapshot')], { startIso: '2026-12-09T00:00:00Z', endIso: '2026-12-09T00:00:03Z' }).problems.includes('receipts_outside_task'));
});

wtest('comparisons must differ only in the declared variable', () => {
  const ok = { workload: 'w', variable: 'model', variants: [{ name: 'm', model: 'a', skill: 'installed' }, { name: 'h', model: 'b', skill: 'installed' }] };
  assert.equal(loadComparison(ok).variable, 'model');
  assert.throws(() => loadComparison({ ...ok, variants: [ok.variants[0], { name: 'h', model: 'b', skill: 'x' }] }), /differ only/);
  assert.throws(() => loadComparison({ ...ok, variable: 'skill' }), /differ only/);
  assert.throws(() => loadComparison({ ...ok, variants: [ok.variants[0]] }), /exactly two/);
});

wtest('take order is counterbalanced', () => {
  assert.deepEqual(takeOrder(3), [0, 1, 1, 0, 0, 1]);
  assert.deepEqual(takeOrder(2), [0, 1, 1, 0]);
  assert.throws(() => takeOrder(0));
});

wtest('reset deletes only .localdata/bench/out and refuses a junction', () => {
  const root = testDirectory('bench-reset');
  const out = path.join(root, '.localdata', 'bench', 'out');
  fs.mkdirSync(path.join(out, 'result'), { recursive: true });
  fs.writeFileSync(path.join(out, 'result', 'old.txt'), 'x');
  fs.writeFileSync(path.join(root, '.localdata', 'bench', 'keep.txt'), 'keep');
  resetOut(root);
  assert.equal(fs.existsSync(path.join(out, 'result', 'old.txt')), false);
  assert.equal(fs.readFileSync(path.join(root, '.localdata', 'bench', 'keep.txt'), 'utf8'), 'keep');
  for (const sub of ['work', 'skill', 'result']) assert.ok(fs.statSync(path.join(out, sub)).isDirectory());
  const root2 = testDirectory('bench-reset-link');
  const target = testDirectory('bench-reset-target');
  fs.writeFileSync(path.join(target, 'precious.txt'), 'p');
  fs.mkdirSync(path.join(root2, '.localdata', 'bench'), { recursive: true });
  try { fs.unlinkSync(path.join(root2, '.localdata', 'bench', 'out')); } catch { /* first run */ }
  fs.symlinkSync(target, path.join(root2, '.localdata', 'bench', 'out'), 'junction');
  assert.throws(() => resetOut(root2), /link/);
  assert.equal(fs.readFileSync(path.join(target, 'precious.txt'), 'utf8'), 'p');
});

wtest('the gate allows only the launcher and reads in allowed folders', () => {
  const policy = { launcher, readDirs: [staged, 'D:\\Apps\\CU\\data\\observations'], denyDirs: [installed] };
  assert.equal(decide({ name: 'run_command', args: { CommandLine: cmd('ready') } }, policy).decision, 'allow');
  assert.equal(decide({ name: 'run_command', args: { CommandLine: cmd('ready') + '; whoami' } }, policy).decision, 'deny');
  assert.equal(decide({ name: 'run_command', args: { CommandLine: 'whoami' } }, policy).decision, 'deny');
  assert.equal(decide({ name: 'view_file', args: { Path: 'd:/apps/cu/data/observations/a.jpg' } }, policy).decision, 'allow');
  assert.equal(decide({ name: 'view_file', args: { Path: installed + '\\SKILL.md' } }, policy).decision, 'deny');
  assert.equal(decide({ name: 'view_file', args: { Path: 'C:\\Users\\u\\secret.txt' } }, policy).decision, 'deny');
  assert.equal(decide({ name: 'write_to_file', args: {} }, policy).decision, 'deny');
  assert.equal(decide({ name: 'command_status', args: {} }, policy).decision, 'allow');
});

wtest('spread gives median and range', () => {
  assert.deepEqual(spread([3, 1, 2, NaN]), { median: 2, min: 1, max: 3, n: 3 });
  assert.equal(spread([]), null);
});

wtest('the gate lets quoted text hold backticks but refuses chaining outside quotes', () => {
  const policy = { launcher, readDirs: [], denyDirs: [] };
  assert.equal(decide({ name: 'run_command', args: { CommandLine: cmd('set_value') + ' --text "a`nb|c;d" --reason \'x;y\'' } }, policy).decision, 'allow');
  assert.equal(decide({ name: 'run_command', args: { CommandLine: cmd('end') + ' | Out-File x' } }, policy).decision, 'deny');
});

wtest('applySwaps swaps each paragraph once, keeps CRLF and refuses drift', () => {
  const swaps = [{ why: 'x', before: 'b\nc\n', after: 'B\n' }];
  assert.equal(applySwaps('a\r\nb\r\nc\r\n', swaps), 'a\r\nB\r\n');
  assert.throws(() => applySwaps('a\n', swaps), /matched 0 times/);
  assert.throws(() => applySwaps('b\nc\nb\nc\n', swaps), /matched 2 times/);
  assert.equal(applySwaps('$& b\nc\n', [{ before: 'b\nc\n', after: '$&\n' }]), '$& $&\n');
});

wtest('no-69 swap list matches the skill source exactly once', () => {
  const { swaps } = JSON.parse(fs.readFileSync(new URL('../bench/skills/no-69.json', import.meta.url), 'utf8'));
  const text = fs.readFileSync(new URL('../skills/computer-use/SKILL.md', import.meta.url), 'utf8');
  assert.ok(applySwaps(text, swaps).includes('at visual checkpoints'));
});

wtest('Claude Code engine: model split and stream counts', async () => {
  const { claudeModel, parseClaudeStream, toGateCall, hookReply } = await import('../bench/lib/claude.mjs');
  assert.deepEqual(claudeModel('claude-sonnet-5-5-high'), { model: 'claude-sonnet-5-5', effort: 'high' });
  assert.deepEqual(claudeModel('claude-sonnet-5-5'), { model: 'claude-sonnet-5-5', effort: null });
  const launcher = { node: 'C:/i/cu-node.exe', script: 'C:/i/cu.mjs' };
  const ev = (t_ms, o) => ({ t_ms, line: JSON.stringify(o) });
  const use = (id, mid, name, input) => ev(0, { type: 'assistant', message: { id: mid, content: [{ type: 'tool_use', id, name, input }], usage: { input_tokens: 10, output_tokens: 2 } } });
  const res = (t, id, is_error = false, content = 'ok') => ev(t, { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, is_error, content }] } });
  const lines = [
    ev(5, { type: 'system', subtype: 'init', session_id: 's1', model: 'claude-sonnet-5-5' }),
    use('a', 'm1', 'Read', { file_path: 'C:/stage/skill/SKILL.md' }), res(10, 'a'),
    use('b', 'm2', 'Bash', { command: '"C:/i/cu-node.exe" "C:/i/cu.mjs" ready --launch x' }), res(20, 'b'),
    use('c', 'm3', 'Read', { file_path: 'C:/i/data/observations/f.jpg' }), res(25, 'c'),
    use('d', 'm4', 'Glob', { pattern: '*' }), res(26, 'd', true, 'Benchmark run: this tool is not available'),
    use('e', 'm5', 'Bash', { command: '"C:/i/cu-node.exe" "C:/i/cu.mjs" --task "t" end' }), res(30, 'e'),
    ev(31, { type: 'result', subtype: 'success', result: 'done', duration_api_ms: 4200 }),
  ];
  const p = parseClaudeStream(lines, { launcher, stagedSkill: 'C:/stage/skill' });
  assert.equal(p.turns, 5); assert.equal(p.controller_calls, 2); assert.equal(p.image_views, 1);
  assert.equal(p.staged_skill_read, true); assert.equal(p.denied.length, 1); assert.equal(p.end_reply_ms, 30);
  assert.equal(p.first_controller_ms, 20); assert.equal(p.model_seconds, 4.2); assert.equal(p.tokens.input, 50);
  assert.deepEqual(toGateCall({ tool_name: 'Bash', tool_input: { command: 'x' } }), { name: 'run_command', args: { CommandLine: 'x' }, shell: 'bash' });
  assert.equal(toGateCall({ tool_name: 'Glob', tool_input: {} }).name, 'claude:Glob');
  assert.equal(hookReply({ decision: 'deny', reason: 'r' }).hookSpecificOutput.permissionDecision, 'deny');
});

wtest('gate refuses expansion inside double quotes', () => {
  const launcher = { node: 'C:/i/cu-node.exe', script: 'C:/i/cu.mjs' };
  const policy = { launcher: { node: 'c:\i\cu-node.exe', script: 'c:\i\cu.mjs' }, readDirs: [], denyDirs: [] };
  const run = (cmd, shell) => decide({ name: 'run_command', args: { CommandLine: cmd }, shell }, policy).decision;
  const pre = '"c:\i\cu-node.exe" "c:\i\cu.mjs" ';
  assert.equal(run(pre + "ready --reason 'a; b'"), 'allow');
  assert.equal(run(pre + 'ready --reason "$(whoami)"'), 'deny');
  assert.equal(run(pre + 'ready --reason "`whoami`"', 'bash'), 'deny');
  assert.equal(run(pre + "ready --reason '$(literal)'", 'bash'), 'allow');
  void launcher;
});
