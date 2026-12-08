// Comparison files, take order, the reset guard and medians.
import fs from 'node:fs';
import path from 'node:path';

// A comparison names two variants that differ only in the declared variable.
export function loadComparison(value) {
  const c = typeof value === 'string' ? JSON.parse(fs.readFileSync(value, 'utf8')) : value;
  if (!c || typeof c.workload !== 'string' || !['model', 'skill'].includes(c.variable)) throw Error('A comparison needs a workload and variable "model" or "skill".');
  if (!Array.isArray(c.variants) || c.variants.length !== 2) throw Error('A comparison needs exactly two variants.');
  const [a, b] = c.variants;
  if (!a.name || !b.name || a.name === b.name) throw Error('Variants need two different names.');
  const keys = new Set([...Object.keys(a), ...Object.keys(b)].filter(k => k !== 'name'));
  const differing = [...keys].filter(k => JSON.stringify(a[k]) !== JSON.stringify(b[k]));
  if (differing.length !== 1 || differing[0] !== c.variable) throw Error(`Variants must differ only in "${c.variable}" (they differ in: ${differing.join(', ') || 'nothing'}).`);
  return c;
}

// Counterbalanced order: A B B A blocks, so warm-up and drift hit both.
export function takeOrder(n) {
  if (!Number.isSafeInteger(n) || n < 1 || n > 20) throw Error('Takes per variant must be 1 to 20.');
  const order = [];
  for (let i = 0; order.length < 2 * n; i++) order.push(...(i % 2 ? [1, 0] : [0, 1]));
  return order.slice(0, 2 * n);
}

// Delete exactly <root>/.localdata/bench/out and nothing else.
export function resetOut(root, { io = fs } = {}) {
  const out = path.join(root, '.localdata', 'bench', 'out');
  let dir = path.resolve(root);
  for (const part of ['.localdata', 'bench', 'out']) {
    dir = path.join(dir, part);
    let stat;
    try { stat = io.lstatSync(dir); } catch { break; }
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw Error('Refusing to reset: ' + dir + ' is a link or not a folder.');
  }
  if (path.resolve(out) !== path.join(path.resolve(root), '.localdata', 'bench', 'out')) throw Error('Refusing to reset an unexpected folder.');
  io.rmSync(out, { recursive: true, force: true });
  for (const sub of ['work', 'skill', 'result']) io.mkdirSync(path.join(out, sub), { recursive: true });
  return out;
}

export const median = values => {
  const v = values.filter(Number.isFinite).toSorted((x, y) => x - y);
  if (!v.length) return null;
  const m = Math.floor(v.length / 2);
  return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
};
export const spread = values => {
  const v = values.filter(Number.isFinite);
  return v.length ? { median: median(v), min: Math.min(...v), max: Math.max(...v), n: v.length } : null;
};
