export const METRIC_FIELDS = [
  'tokensIn',
  'tokensOut',
  'tokensCache',
  'turns',
  'durationMs',
  'verify',
  'firstPass',
  'mergeBroke',
  'interrupts',
];

export const NO_DATA = 'sin dato';

/**
 * @typedef {{ sources: Record<string, string>, [key: string]: unknown }} MetricFieldsRow
 */

/**
 * Marks each field with its source (ADR-0010).
 * @param {Record<string, unknown>} [values]
 * @param {Record<string, string>} [sources]
 * @returns {MetricFieldsRow}
 */
export function withSources(values = {}, sources = {}) {
  /** @type {MetricFieldsRow} */
  const row = { sources: {} };
  for (const key of METRIC_FIELDS) {
    const src = sources[key] || (values[key] == null ? NO_DATA : 'desconocida');
    row[key] = values[key] ?? null;
    row.sources[key] = src;
  }
  return row;
}
