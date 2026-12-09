// Select one take's controller receipts. The receipt log rotates into
// `.previous`, so both files are read. A take's trace runs from its
// computer_ready to its computer_end; anything else in the window, or a second
// service process, marks the trace incomplete.
import fs from 'node:fs';
import { measureRun } from '../../scripts/measure-run.mjs';

export function readReceipts(file, { io = fs } = {}) {
  const rows = [];
  let malformed = 0;
  for (const part of [file + '.previous', file]) {
    let text;
    try { text = io.readFileSync(part, 'utf8'); } catch { continue; }
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try { rows.push(JSON.parse(line)); } catch { malformed++; }
    }
  }
  return { rows, malformed };
}

export function sliceTake(rows, { startIso, endIso, slackMs = 2000 }) {
  const from = Date.parse(startIso) - slackMs, to = Date.parse(endIso);
  const inWindow = rows.filter(r => typeof r?.at === 'string' && Date.parse(r.at) >= from && Date.parse(r.at) <= to)
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  const pids = [...new Set(inWindow.map(r => String(r.id).split('.')[0]))];
  const problems = [];
  if (pids.length > 1) problems.push('second_service_process');
  const first = inWindow.find(r => r.command === 'computer_ready');
  const last = [...inWindow].reverse().find(r => r.command === 'computer_end');
  if (!first) problems.push('no_ready');
  if (!last) problems.push('no_end');
  if (first && last && Date.parse(last.at) < Date.parse(first.at)) problems.push('end_before_ready');
  if (first && last) {
    const outside = inWindow.filter(r => r.command !== 'computer_status' && (Date.parse(r.at) < Date.parse(first.at) || Date.parse(r.at) > Date.parse(last.at)));
    if (outside.length) problems.push('receipts_outside_task');
  }
  let report = null;
  if (first && last && pids.length === 1) {
    try {
      report = measureRun(inWindow, { pid: pids[0], since: new Date(from).toISOString(), first: first.id, through: last.id });
    } catch (error) { problems.push('measure_failed:' + error.message); }
  }
  return { complete: problems.length === 0 && report !== null, problems, report, receipts: inWindow };
}
