import { readMetrics } from './read.mjs';

/**
 * @typedef {import('./read.mjs').MetricRow} MetricRow
 * @typedef {{ agent?: string, model?: string }} MetricFilter
 * @typedef {{ agent: string, model: string, samples: number, firstPassRate: number | null, verifyRate: number | null, medianTokensIn: number | null, medianDurationMs: number | null }} AgentStats
 */

/**
 * @param {Array<number | null | undefined>} nums
 * @returns {number | null}
 */
function median(nums) {
  const list = nums.filter((n) => Number.isFinite(n)).sort((a, b) => (/** @type {number} */ (a)) - (/** @type {number} */ (b)));
  if (!list.length) return null;
  const mid = Math.floor(list.length / 2);
  return list.length % 2 ? /** @type {number} */ (list[mid]) : (/** @type {number} */ (list[mid - 1]) + /** @type {number} */ (list[mid])) / 2;
}

/**
 * @param {MetricRow[]} rows
 * @param {MetricFilter} [filter]
 * @returns {MetricRow[]}
 */
export function filterMetrics(rows, { agent, model } = {}) {
  return rows.filter((row) => {
    if (agent && row.agent !== agent) return false;
    if (model && row.model !== model) return false;
    return true;
  });
}

/**
 * FR-ME-03: first-try success, median tokens and median time.
 * @param {string} workspace
 * @param {MetricFilter} [filter]
 * @returns {AgentStats}
 */
export function aggregateAgentStats(workspace, { agent, model } = {}) {
  const rows = filterMetrics(readMetrics(workspace), { agent, model });
  const firstPass = rows.filter((r) => r.firstPass === true).length;
  const verified = rows.filter((r) => r.verify === true || r.verify === 'pass').length;
  const tokensIn = rows.map((r) => r.tokensIn);
  const duration = rows.map((r) => r.durationMs);
  return {
    agent: agent || '*',
    model: model || '*',
    samples: rows.length,
    firstPassRate: rows.length ? firstPass / rows.length : null,
    verifyRate: rows.length ? verified / rows.length : null,
    medianTokensIn: median(tokensIn),
    medianDurationMs: median(duration),
  };
}
