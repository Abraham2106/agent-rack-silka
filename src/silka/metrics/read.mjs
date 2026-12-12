import fs from 'node:fs';
import { metricsFile } from './record.mjs';

/**
 * @typedef {{ at?: string, agent?: string, model?: string | null, tokensIn?: number | null, tokensOut?: number | null, tokensCache?: number | null, durationMs?: number | null, sources?: Record<string, string>, [key: string]: unknown }} MetricRow
 */

/**
 * @param {string} workspace
 * @returns {MetricRow[]}
 */
export function readMetrics(workspace) {
  const file = metricsFile(workspace);
  try {
    return fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).flatMap((line) => {
      try {
        const row = JSON.parse(line);
        return row && typeof row === 'object' ? [row] : [];
      } catch {
        return [];
      }
    });
  } catch {
    return [];
  }
}