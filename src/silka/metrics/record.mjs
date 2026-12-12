import fs from 'node:fs';
import path from 'node:path';
import { redactSecrets } from '../redact.mjs';
import { silkaDir } from '../state.mjs';
import { withFileLock } from '../lock.mjs';
import { METRIC_FIELDS, NO_DATA, withSources } from './fields.mjs';
import { tokensFromAgentReport } from './tokens.mjs';

/**
 * @typedef {{ id?: unknown, agent?: unknown, model?: unknown, at?: string, sources?: Record<string, string>, usage?: unknown, [key: string]: unknown }} MetricInput
 * @typedef {{ id: string, agent: string, model: string | null, at: string, sources: Record<string, string>, [key: string]: unknown }} NormalizedMetric
 */

/**
 * @param {string} workspace
 * @returns {string}
 */
export function metricsFile(workspace) {
  return path.join(silkaDir(workspace), 'metrics.jsonl');
}

/**
 * @param {MetricInput} input
 * @returns {NormalizedMetric}
 */
function normalizeRecord(input) {
  const base = {
    id: String(input.id || ''),
    agent: String(input.agent || ''),
    model: input.model == null ? null : String(input.model),
    at: input.at || new Date().toISOString(),
  };
  /** @type {Record<string, unknown>} */
  const values = {};
  /** @type {Record<string, string>} */
  const sources = { ...(input.sources || {}) };
  for (const key of METRIC_FIELDS) {
    values[key] = input[key] ?? null;
    if (!sources[key]) sources[key] = values[key] == null ? NO_DATA : /** @type {string} */ (sources[key]);
  }
  const usage = tokensFromAgentReport(base.agent, input.usage);
  for (const key of /** @type {Array<'tokensIn' | 'tokensOut' | 'tokensCache'>} */ (['tokensIn', 'tokensOut', 'tokensCache'])) {
    if (values[key] == null && usage[key] != null) {
      values[key] = usage[key];
      sources[key] = /** @type {string} */ (usage.sources[key]);
    }
  }
  const merged = { ...base, ...withSources(values, sources) };
  return /** @type {NormalizedMetric} */ (merged);
}

/**
 * @param {MetricInput} input
 * @returns {NormalizedMetric}
 */
export function buildTaskMetric(input) {
  return normalizeRecord(input);
}

/**
 * @param {string} workspace
 * @param {MetricInput} record
 * @returns {NormalizedMetric}
 */
export function appendMetric(workspace, record) {
  const row = buildTaskMetric(record);
  const line = `${redactSecrets(JSON.stringify(row))}\n`;
  const file = metricsFile(workspace);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (Buffer.byteLength(line, 'utf8') > 4096) {
    return withFileLock(path.join(silkaDir(workspace), '.metrics.lock'), () => {
      fs.appendFileSync(file, line);
      return row;
    });
  }
  fs.appendFileSync(file, line);
  return row;
}
