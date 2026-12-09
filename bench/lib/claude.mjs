// Claude Code engine: command line, stream parser and the mapping from Claude
// Code's hook payload to the gate's agy-shaped call. One engine per series.
import path from 'node:path';
import { controllerCommands, redactTask } from './stream.mjs';

const IMAGE = /\.(png|jpe?g|webp|bmp|gif)$/i;
const normal = value => String(value || '').replaceAll('/', '\\').toLowerCase();

// agy model names carry the effort as a suffix; Claude Code takes it as a flag.
export function claudeModel(model) {
  const m = /^(.*)-(low|medium|high|xhigh|max)$/.exec(String(model));
  return m ? { model: m[1], effort: m[2] } : { model: String(model), effort: null };
}

export function claudeArgs(prompt, model, settingsFile) {
  const { model: name, effort } = claudeModel(model);
  return ['-p', prompt, '--output-format', 'stream-json', '--verbose', '--model', name, ...(effort ? ['--effort', effort] : []),
    '--settings', settingsFile, '--strict-mcp-config', '--allowedTools', 'Bash', 'Read', 'PowerShell'];
}

// Claude Code PreToolUse payload -> the gate's { name, args } call.
export function toGateCall(payload) {
  const tool = payload?.tool_name, input = payload?.tool_input || {};
  if (tool === 'Bash') return { name: 'run_command', args: { CommandLine: input.command }, shell: 'bash' };
  if (tool === 'PowerShell') return { name: 'run_command', args: { CommandLine: input.command } };
  if (tool === 'Read') return { name: 'view_file', args: { Path: input.file_path } };
  return { name: 'claude:' + tool, args: {} };
}

export const hookReply = result => ({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: result.decision, permissionDecisionReason: result.reason || 'Benchmark gate' } });

export function settingsFor(nodeExe, gateScript) {
  return { hooks: { PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: `"${nodeExe}" "${gateScript}" --claude`, timeout: 10 }] }] } };
}

// Same record shape as parseStream (agy) so takes and summaries are shared.
export function parseClaudeStream(lines, { launcher, stagedSkill, installedSkills = [] } = {}) {
  const out = {
    conversation_id: null, model: null, permission_mode: null, status: null, response: null,
    turns: 0, model_seconds: 0, tokens: { input: 0, output: 0, thinking: 0, cache_read: 0 },
    tools: {}, tool_errors: 0, denied: [], controller_calls: 0, by_subcommand: {}, describe_calls: 0,
    image_views: 0, staged_skill_read: false, installed_skill_reads: [], other_commands: [],
    malformed_lines: 0, first_controller_ms: null, end_reply_ms: null, init_ms: null, last_ms: null,
  };
  const pending = new Map(), seen = new Set();
  for (const { t_ms, line } of lines) {
    let e;
    try { e = JSON.parse(line); } catch { out.malformed_lines++; continue; }
    out.last_ms = t_ms;
    if (e.type === 'system' && e.subtype === 'init') {
      out.init_ms ??= t_ms; out.conversation_id = e.session_id ?? null; out.model = e.model ?? null; out.permission_mode = e.permissionMode ?? null;
    } else if (e.type === 'assistant') {
      const id = e.message?.id;
      if (id && !seen.has(id)) {
        seen.add(id); out.turns++;
        const u = e.message.usage || {};
        out.tokens.input += u.input_tokens || 0; out.tokens.output += u.output_tokens || 0; out.tokens.cache_read += u.cache_read_input_tokens || 0;
      }
      for (const c of e.message?.content || []) if (c.type === 'tool_use') pending.set(c.id, c);
    } else if (e.type === 'user') {
      for (const c of e.message?.content || []) {
        if (c.type !== 'tool_result' || !pending.has(c.tool_use_id)) continue;
        const use = pending.get(c.tool_use_id); pending.delete(c.tool_use_id);
        const name = use.name, input = use.input || {}, ok = !c.is_error;
        out.tools[name] = (out.tools[name] || 0) + 1;
        const text = Array.isArray(c.content) ? c.content.map(x => x.text || '').join(' ') : String(c.content || '');
        if (!ok) {
          out.tool_errors++;
          if (/hook|benchmark/i.test(text)) out.denied.push({ tool: name, detail: redactTask(input.command || input.file_path || '').slice(0, 300) });
        }
        if (input.command !== undefined) {
          const subs = launcher ? controllerCommands(input.command, launcher) : null;
          if (subs && ok) {
            out.controller_calls++;
            out.first_controller_ms ??= t_ms;
            for (const sub of subs) {
              out.by_subcommand[sub] = (out.by_subcommand[sub] || 0) + 1;
              if (sub === 'describe') out.describe_calls++;
              if (sub === 'end') out.end_reply_ms = t_ms;
            }
          } else if (!subs) out.other_commands.push(redactTask(input.command).slice(0, 300));
        }
        if (name === 'Read' && input.file_path && ok) {
          if (IMAGE.test(input.file_path)) out.image_views++;
          const f = normal(path.resolve(input.file_path));
          if (stagedSkill && f === normal(path.join(stagedSkill, 'SKILL.md'))) out.staged_skill_read = true;
          if (installedSkills.some(dir => f.startsWith(normal(dir) + '\\'))) out.installed_skill_reads.push(input.file_path);
        }
      }
    } else if (e.type === 'result') {
      out.status = e.subtype ?? null; out.response = String(e.result ?? '').slice(0, 2048);
      out.model_seconds = Math.round(Number(e.duration_api_ms || 0)) / 1000;
    }
  }
  return out;
}
