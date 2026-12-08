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

/** Marks each field with its source (ADR-0010). */
export function withSources(values = {}, sources = {}) {
  const row = { sources: {} };
  for (const key of METRIC_FIELDS) {
    const src = sources[key] || (values[key] == null ? NO_DATA : 'desconocida');
    row[key] = values[key] ?? null;
    row.sources[key] = src;
  }
  return row;
}