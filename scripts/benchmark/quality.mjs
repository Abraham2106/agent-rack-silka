// Quality by task with the same rod on the two roads (TB-03). The base are the fields of
// src/silka/metrics (buildTaskMetric); Repairs and outOfScope provide the Benchmark's cumshot.
import { buildTaskMetric } from '../../src/silka/metrics/record.mjs';
import { NO_DATA } from '../../src/silka/metrics/fields.mjs';

export const QUALITY_FIELDS = ['verify', 'firstPass', 'repairs', 'mergeBroke', 'outOfScope'];

function bool(v) {
  if (v === true || v === 'pass') return true;
  if (v === false || v === 'fail') return false;
  return null;
}

function count(v) {
  const n = Number(v);
  return Number.isInteger(n) && n >= 0 ? n : null;
}

/**
 * Record a task with buildTaskMetric and return quality with exactly QUALITY_FIELDS,
 * the same for both roads. A missing data is left in null (no data), never in 0.
 */
export function buildQualityRecord({ id, agent, model = null, verify, firstPass, mergeBroke, repairs, outOfScope }) {
  const metric = buildTaskMetric({ id, agent, model, verify: bool(verify), firstPass: bool(firstPass), mergeBroke: bool(mergeBroke) });
  const quality = {
    verify: bool(metric.verify),
    firstPass: bool(metric.firstPass),
    repairs: count(repairs),
    mergeBroke: bool(metric.mergeBroke),
    outOfScope: count(outOfScope),
  };
  const sources = {
    verify: metric.sources.verify,
    firstPass: metric.sources.firstPass,
    mergeBroke: metric.sources.mergeBroke,
    repairs: quality.repairs == null ? NO_DATA : 'benchmark:reparaciones',
    outOfScope: quality.outOfScope == null ? NO_DATA : 'benchmark:git-diff',
  };
  return { quality, sources };
}

/** Files changed out of the range allowed by the task (route prefixes). */
export function outOfScopeCount(changedFiles, allowedPrefixes) {
  const allowed = allowedPrefixes.map((p) => p.replace(/\\/g, '/'));
  return changedFiles
    .map((f) => f.replace(/\\/g, '/'))
    .filter((f) => !allowed.some((p) => f === p || f.startsWith(p.endsWith('/') ? p : `${p}/`)))
    .length;
}
