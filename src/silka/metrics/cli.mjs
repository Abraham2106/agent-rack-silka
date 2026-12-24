import { aggregateAgentStats } from './stats.mjs';
import { readMetrics } from './read.mjs';
import { baselineComparisonTable } from './baseline.mjs';

// The last n delivered tasks, from what was recorded. Silka does not run a
// task a second time without its context, so the legacy side has no data and
// stays null: a comparison nobody measured is not printed (ADR-0010).
/** @param {string} ws @param {number} n @returns {import('./baseline.mjs').BaselineCase[]} */
function recordedCases(ws, n) {
  /** @type {Map<string, import('./read.mjs').MetricRow>} */
  const deliveries = new Map();
  for (const row of readMetrics(ws)) {
    if (row.mergeBroke != null) continue; // the merge row of an already delivered task
    const id = String(row.id ?? '');
    deliveries.delete(id);
    deliveries.set(id, row);
  }
  return [...deliveries].slice(-n).map(([id, row]) => ({
    id,
    legacyTokens: null,
    contextTokens: row.tokensIn ?? null,
    verifyBaseline: null,
    verifyWithContext: typeof row.verify === 'boolean' ? Number(row.verify) : null,
  }));
}

/** @param {string[]} argv @param {string} workspace @returns {void} */
export function metricsCommand(argv, workspace) {
  const sub = argv[0];
  const ws = workspace || process.cwd();
  if (!sub || sub === 'ls' || sub === 'list') {
    const rows = readMetrics(ws).slice(-20);
    if (!rows.length) {
      console.log('No metrics in .silka/metrics.jsonl');
      return;
    }
    for (const row of rows) {
      console.log(`${row.at} ${row.agent} ${row.model || '-'} in=${row.tokensIn} src=${row.sources?.tokensIn}`);
    }
    return;
  }
  if (sub === 'stats') {
    const agent = argv[1];
    const model = argv[2];
    console.log(JSON.stringify(aggregateAgentStats(ws, { agent, model }), null, 2));
    return;
  }
  if (sub === 'baseline') {
    const n = Number(argv[1]) > 0 ? Math.floor(Number(argv[1])) : 5;
    const cases = recordedCases(ws, n);
    if (!cases.length) {
      console.log('No metrics in .silka/metrics.jsonl');
      return;
    }
    console.log(JSON.stringify(baselineComparisonTable(cases), null, 2));
    return;
  }
  throw new Error('Usage: silka metrics [ls|stats <agent> [model]|baseline [N]]');
}