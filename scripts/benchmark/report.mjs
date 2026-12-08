// Markdown report of the Benchmark (TB-04, TB-05). Just use measured data: do not call suppliers.
import fs from 'node:fs';
import path from 'node:path';

export const GOAL_SAVINGS = 0.7;
export const LIMITS = [
  'Counts only manager input, output, and cached tokens. Tokens used inside delegated agents are excluded.',
  'Each mode runs once per task; run-to-run variance is not measured.',
  'These are small, bounded repository tasks, not a representative sample of an entire project.',
  'Task verification is the only quality measure. Weak checks can overstate quality.',
  'Cost comes from provider reports; missing data is shown as unavailable.',
];

const NO_DATA = 'sin dato';

function sumOrNull(values) {
  if (values.some((v) => v == null)) return null;
  return values.reduce((a, b) => a + b, 0);
}

function rateOrNull(values) {
  if (values.some((v) => v == null) || values.length === 0) return null;
  return values.filter(Boolean).length / values.length;
}

/** Total of a path from its results per task. A missing data returns the total null. */
export function aggregatePath(results) {
  const u = results.map((r) => r.usage);
  const q = results.map((r) => r.quality);
  return {
    tasks: results.length,
    tokensIn: sumOrNull(u.map((x) => x.tokensIn)),
    tokensOut: sumOrNull(u.map((x) => x.tokensOut)),
    tokensCache: sumOrNull(u.map((x) => x.tokensCache)),
    costUsd: sumOrNull(u.map((x) => x.costUsd)),
    verifyRate: rateOrNull(q.map((x) => x.verify)),
    firstPassRate: rateOrNull(q.map((x) => x.firstPass)),
    repairs: sumOrNull(q.map((x) => x.repairs)),
    mergeBroke: sumOrNull(q.map((x) => (x.mergeBroke == null ? null : x.mergeBroke ? 1 : 0))),
    outOfScope: sumOrNull(q.map((x) => x.outOfScope)),
  };
}

/**
 * Compare the two roads. Savings only exist if both have tokensIn. Quality is compared
 * dimension to dimension: savings with lower quality are reported as such, never as net improvement.
 */
export function evaluate(solo, silka) {
  const savings = solo.tokensIn && silka.tokensIn != null ? 1 - silka.tokensIn / solo.tokensIn : null;
  const pairs = [
    [silka.verifyRate, solo.verifyRate, 'up'],
    [silka.firstPassRate, solo.firstPassRate, 'up'],
    [silka.repairs, solo.repairs, 'down'],
    [silka.mergeBroke, solo.mergeBroke, 'down'],
    [silka.outOfScope, solo.outOfScope, 'down'],
  ];
  const known = pairs.every(([a, b]) => a != null && b != null);
  const worse = pairs.some(([a, b, dir]) => a != null && b != null && (dir === 'up' ? a < b : a > b));
  const qualityEqualOrBetter = known ? !worse : null;

  let verdict;
  if (savings == null) verdict = NO_DATA;
  else if (savings >= GOAL_SAVINGS && qualityEqualOrBetter === true) verdict = 'cumple';
  else verdict = 'no cumple';

  let note = '';
  if (savings != null && savings > 0 && worse) note = 'Savings come at lower quality: no net improvement.';
  else if (savings != null && savings >= GOAL_SAVINGS && qualityEqualOrBetter !== true) {
    note = 'Savings reach the 70% target, but equal or better quality was not established.';
  }
  return { savings, qualityEqualOrBetter, verdict, note };
}

const pct = (x) => (x == null ? 'unavailable' : `${(x * 100).toFixed(1)}%`);
const num = (x) => (x == null ? 'unavailable' : String(x));
const money = (x) => (x == null ? 'unavailable' : `$${x.toFixed(4)}`);

/**
 * @param {object} p
 * @param {string} p.date        fecha de la corrida (YYYY-MM-DD)
 * @param {string} p.commit      commit del que partieron ambos caminos
 * @param {object} p.models      { solo, silka } modelos usados
 * @param {object[]} p.solo      resultados por tarea del camino solo
 * @param {object[]} p.silka     resultados por tarea del camino con Silka
 * @param {string[]} [p.limits]  límites de la medición (por defecto LIMITS)
 */
export function buildReport({ date, commit, tasksHash, models, solo, silka, limits = LIMITS }) {
  const a = aggregatePath(solo);
  const b = aggregatePath(silka);
  const e = evaluate(a, b);
  const row = (label, f) => `| ${label} | ${f(a)} | ${f(b)} |`;
  const lines = [
    `# Manager token benchmark: ${date}`,
    '',
    `- Base commit (both modes): \`${commit}\``,
    `- Task file (SHA-256): \`${tasksHash ?? 'unavailable'}\``,
    `- Standalone model: ${models?.solo ?? 'unavailable'}`,
    `- Model with Silka: ${models?.silka ?? 'unavailable'}`,
    `- Tasks: ${a.tasks} standalone and ${b.tasks} with Silka`,
    '',
    '## Comparison',
    '',
    '| Metric | Standalone | With Silka |',
    '| --- | ---: | ---: |',
    row('Manager input tokens', (x) => num(x.tokensIn)),
    row('Manager output tokens', (x) => num(x.tokensOut)),
    row('Cached tokens read', (x) => num(x.tokensCache)),
    row('Reported cost (USD)', (x) => money(x.costUsd)),
    row('Verification pass rate', (x) => pct(x.verifyRate)),
    row('First-pass success rate', (x) => pct(x.firstPassRate)),
    row('Repairs', (x) => num(x.repairs)),
    row('Merge failures', (x) => num(x.mergeBroke)),
    row('Out-of-scope files', (x) => num(x.outOfScope)),
    '',
    '## Savings and target',
    '',
    `- Input token savings: ${e.savings == null ? 'unavailable (not calculated)' : pct(e.savings)}`,
    `- Equal or better quality with Silka: ${e.qualityEqualOrBetter == null ? 'unavailable' : e.qualityEqualOrBetter ? 'yes' : 'no'}`,
    `- v1 target (NFR-TOK-01: at least 70% fewer input tokens with equal or better quality): **${e.verdict === 'cumple' ? 'met' : e.verdict === 'no cumple' ? 'not met' : 'unavailable'}**`,
  ];
  if (e.note) lines.push(`- ${e.note}`);
  lines.push('', '## Measurement limitations', '', ...limits.map((l) => `- ${l}`), '');
  return lines.join('\n');
}

/**
 * Save the report in docs/benchmarks/<fecha>.md and return the route. If that file already exists
 * (another run of the same day), use <fecha>-2.md, -3.md...: never overwrite an earlier report.
 */
export function writeReport(dir, date, markdown) {
  fs.mkdirSync(dir, { recursive: true });
  let file = path.join(dir, `${date}.md`);
  for (let n = 2; fs.existsSync(file); n += 1) file = path.join(dir, `${date}-${n}.md`);
  fs.writeFileSync(file, markdown, 'utf8');
  return file;
}
