// Parse an agy print-mode stream-json log (one JSON event per line, each line
// stamped on arrival by the runner) into the counts a take record needs.
// result.status is recorded but never treated as proof the task was done.
import path from 'node:path';

const IMAGE = /\.(png|jpe?g|webp|bmp|gif)$/i;
const HOOK_DENIED = /denied by pre-tool hook/i;

// Redact task tokens before any command line is stored.
export const redactTask = line => String(line).replace(/(--task\s+)(['"]?)[^\s'"\\]+\2/gi, '$1<redacted>');

// Redact a raw stream line. JSON lines are redacted string by string so the
// stored line stays valid JSON; other lines fall back to redactTask.
export function redactLine(line) {
  let event;
  try { event = JSON.parse(line); } catch { return redactTask(line); }
  const walk = v => typeof v === 'string' ? redactTask(v) : Array.isArray(v) ? v.map(walk)
    : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)])) : v;
  return JSON.stringify(walk(event));
}

const normal = value => String(value || '').replaceAll('/', '\\').toLowerCase();

// Returns the controller subcommands a command line runs through the launcher,
// or null when the line does not run the launcher. Chained commands are not
// controller calls: the gate refuses them, and the parser reports them.
export function controllerCommands(line, launcher) {
  const text = normal(line), script = normal(launcher.script);
  if (!text.includes(script)) return null;
  const tail = String(line).slice(text.indexOf(script) + script.length).replace(/^['"]/, '').trim();
  const tokens = tail.split(/\s+/).filter(Boolean);
  let i = 0;
  while (i < tokens.length && tokens[i].startsWith('--')) i += 2;
  return [tokens[i] ? tokens[i].replace(/['"]/g, '') : 'unknown'];
}

export function parseStream(lines, { launcher, stagedSkill, installedSkills = [] } = {}) {
  const out = {
    conversation_id: null, model: null, permission_mode: null, status: null, response: null,
    turns: 0, model_seconds: 0, tokens: { input: 0, output: 0, thinking: 0, cache_read: 0 },
    tools: {}, tool_errors: 0, denied: [], controller_calls: 0, by_subcommand: {}, describe_calls: 0,
    image_views: 0, staged_skill_read: false, installed_skill_reads: [], other_commands: [],
    malformed_lines: 0, first_controller_ms: null, end_reply_ms: null, init_ms: null, last_ms: null,
  };
  const seenTurns = new Set();
  for (const { t_ms, line } of lines) {
    let event;
    try { event = JSON.parse(line); } catch { out.malformed_lines++; continue; }
    out.last_ms = t_ms;
    if (event.event === 'init') {
      out.init_ms = t_ms; out.conversation_id = event.conversation_id ?? null;
      out.model = event.init?.model ?? null; out.permission_mode = event.init?.permission_mode ?? null;
      continue;
    }
    if (event.event === 'result') {
      out.status = event.result?.status ?? null;
      out.response = String(event.result?.response ?? '').slice(0, 2048);
      continue;
    }
    const step = event.step_update;
    if (!step) continue;
    if (step.step_type === 'agent_response' && step.state === 'DONE' && !seenTurns.has(step.step_index)) {
      seenTurns.add(step.step_index); out.turns++;
      out.model_seconds += Number(step.duration_seconds) || 0;
      const u = step.usage || {};
      out.tokens.input += u.input_tokens || 0; out.tokens.output += u.output_tokens || 0;
      out.tokens.thinking += u.thinking_tokens || 0; out.tokens.cache_read += u.cache_read_tokens || 0;
      continue;
    }
    if (step.step_type !== 'tool' || step.state === 'ACTIVE') continue;
    const name = step.tool_name || step.tool_info?.name || 'unknown';
    const params = step.tool_info?.parameters || {};
    out.tools[name] = (out.tools[name] || 0) + 1;
    if (step.state === 'ERROR') {
      out.tool_errors++;
      const message = String(step.tool_info?.error?.message || '');
      if (HOOK_DENIED.test(message)) out.denied.push({ tool: name, detail: redactTask(params.CommandLine || params.Path || '').slice(0, 300) });
    }
    if (params.CommandLine !== undefined) {
      const subs = launcher ? controllerCommands(params.CommandLine, launcher) : null;
      if (subs && step.state === 'DONE') {
        out.controller_calls++;
        if (out.first_controller_ms === null) out.first_controller_ms = t_ms;
        for (const sub of subs) {
          out.by_subcommand[sub] = (out.by_subcommand[sub] || 0) + 1;
          if (sub === 'describe') out.describe_calls++;
          if (sub === 'end') out.end_reply_ms = t_ms;
        }
      } else if (!subs) out.other_commands.push(redactTask(params.CommandLine).slice(0, 300));
    }
    const file = params.Path || params.AbsolutePath || params.FilePath;
    if (file && step.state === 'DONE') {
      if (IMAGE.test(file)) out.image_views++;
      const f = normal(path.resolve(file));
      if (stagedSkill && f === normal(path.join(stagedSkill, 'SKILL.md'))) out.staged_skill_read = true;
      if (installedSkills.some(dir => f.startsWith(normal(dir) + '\\'))) out.installed_skill_reads.push(file);
    }
  }
  out.model_seconds = Math.round(out.model_seconds * 1000) / 1000;
  return out;
}

// Phases on the runner's monotonic clock (ms since spawn); null when unknown.
export function phases(parsed, exitMs) {
  const span = (a, b) => (a === null || b === null || a === undefined || b === undefined ? null : b - a);
  return {
    cli_start_ms: parsed.init_ms,
    prepare_ms: span(parsed.init_ms, parsed.first_controller_ms),
    operate_ms: span(parsed.first_controller_ms, parsed.end_reply_ms),
    finish_ms: span(parsed.end_reply_ms, exitMs),
    total_ms: exitMs,
  };
}
