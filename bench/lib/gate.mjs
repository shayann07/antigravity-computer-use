// Pre-tool gate for unattended takes. agy runs it before every tool call with
// the call on stdin; it prints {"decision":"allow"} or a deny with a reason.
// Allowed: the installed controller launcher (nothing chained), command
// status/wait tools, and reads inside the allowed folders. The policy file
// (gate-policy.json next to this script) is written by the bench per take.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const READ_TOOLS = new Set(['view_file', 'read_file', 'list_dir']);
const FREE_TOOLS = new Set(['command_status', 'manage_task', 'wait', 'wait_5_seconds', 'finish']);
const norm = value => path.resolve(String(value || '')).replaceAll('/', '\\').toLowerCase();

export function decide(call, policy) {
  const name = call?.name || '';
  const args = call?.args || {};
  if (FREE_TOOLS.has(name)) return { decision: 'allow' };
  if (name === 'run_command') {
    const line = String(args.CommandLine || '').trim();
    const lower = line.replaceAll('/', '\\').toLowerCase();
    const node = policy.launcher.node.toLowerCase(), script = policy.launcher.script.toLowerCase();
    const prefixes = [`& '${node}' '${script}'`, `& "${node}" "${script}"`, `"${node}" "${script}"`, `'${node}' '${script}'`];
    const prefix = prefixes.find(p => lower.startsWith(p));
    // Quoted text may hold any character (PowerShell `n newlines too); outside
    // quotes, chaining, pipes and subexpressions are refused.
    const bare = prefix === undefined ? '' : lower.slice(prefix.length).replace(/'[^']*'|"(?:[^"`]|`.)*"/g, "''");
    const chained = /[;&|`]|\$\(|\r|\n/.test(bare);
    if (prefix !== undefined && !chained) return { decision: 'allow' };
    return { decision: 'deny', reason: 'Benchmark run: only the computer-use controller command may run, one per call.' };
  }
  if (READ_TOOLS.has(name)) {
    const file = norm(args.Path || args.AbsolutePath || args.DirectoryPath || '');
    const blocked = policy.denyDirs.some(dir => file === norm(dir) || file.startsWith(norm(dir) + '\\'));
    const ok = !blocked && policy.readDirs.some(dir => file === norm(dir) || file.startsWith(norm(dir) + '\\'));
    if (ok) return { decision: 'allow' };
    return { decision: 'deny', reason: blocked ? 'Benchmark run: use the staged skill named in the task, not the installed copy.' : 'Benchmark run: reading outside the task folders is not allowed.' };
  }
  return { decision: 'deny', reason: 'Benchmark run: this tool is not available; use the computer-use controller.' };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const here = path.dirname(fileURLToPath(import.meta.url));
  let input = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', c => { input += c; });
  process.stdin.on('end', () => {
    let result;
    try {
      const policy = JSON.parse(fs.readFileSync(path.join(here, 'gate-policy.json'), 'utf8'));
      const payload = JSON.parse(input);
      result = decide(payload.toolCall, policy);
      fs.appendFileSync(path.join(here, 'gate-log.jsonl'), JSON.stringify({ at: new Date().toISOString(), tool: payload.toolCall?.name, decision: result.decision }) + '\n');
    } catch {
      result = { decision: 'deny', reason: 'Benchmark gate could not read the call.' };
    }
    process.stdout.write(JSON.stringify(result));
  });
}
