#!/usr/bin/env node
// Perf regression gate: re-measure current HEAD with evals/perf/baseline.mjs
// and compare every median against the committed baseline-8ce52a4 report.
//
// Usage:
//   node evals/perf/compare.mjs [options]
//     --baseline <path>             baseline report JSON (default: evals/perf/baseline-8ce52a4.json)
//     --current <path>              reuse an existing baseline.mjs report instead of re-measuring
//     --sections <a,b,...>          measured sections only (forwarded to baseline.mjs --sections)
//     --hub-reps=<n> --bridge-reps=<n> --supervisor-n=<n> --terminal-pairs=<n> --replay-pairs=<n>
//                                   forwarded verbatim to baseline.mjs
//     --skip-resources --skip-evals-smoke   forwarded verbatim to baseline.mjs
//     --regression-pct <n>          max gated regression % (default 25)
//     --abs-floor-ms <n>            absolute floor ms for metrics with baseline <100 ms (default 10)
//     --abs-floor-large-ms <n>      absolute floor ms for metrics with baseline >=100 ms (default 100)
//     --resource-regression-pct <n> max RAM/CPU regression % (default: --regression-pct)
//     --output-dir <dir>            where compare-<head>.{md,json} are written (default: evals/perf)
//   Exit codes: 0 = no gated metric regressed beyond threshold; 1 = gated
//   regression; 2 = usage/configuration/measurement error. CI-usable.
//
// Regression thresholds (defaults, configurable above) and justification:
// - Latency: FAIL only when the median regresses BOTH >25% relative AND by
//   more than an absolute floor (10 ms for sub-100 ms medians, 100 ms for
//   >=100 ms/startup medians). 25% sits well above the intra-run spread of
//   the 8ce52a4 baseline (hubStartup samples span ~3% of their median,
//   bridgeStartup ~5%, supervisor/terminal p95-median gaps ~10-12%), so it
//   catches real regressions without gating on run-to-run noise. The
//   absolute floors stop tiny medians (e.g. a 3.77 ms supervisor tick, where
//   +25% is <1 ms of scheduler noise) from flaking the gate, and keep the
//   50 ms hub-ready poll granularity (baseline method hubReadyPollMs=50)
//   from failing startup metrics on sub-poll jitter.
// - RAM (working-set bytes) and CPU (% of one core): gated on >25% relative
//   regression only, no absolute floor — these medians are large/stable
//   sampled values, and a relative floor alone is the honest signal.
// - Install sizes (node_modules/tracked bytes): reported, not gated — they
//   vary with platform/npm layout (junctions vs copies) more than with code.
// - Tokens: never estimated. The fake model reports no usage, so tokens
//   stay N/D and are skipped (baseline blocker text is carried through).
//
// Measurement is NOT forked here: without --current this script spawns
// evals/perf/baseline.mjs (optionally restricted via --sections) and reads
// the baseline-<head>.json report it writes. No network is used by the
// comparison itself; baseline.mjs spawns hubs/bridges on ephemeral ports
// with temp HOME/SILKA_* dirs, exactly as a direct run would.

import { spawnSync, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..', '..');

export const DEFAULT_THRESHOLDS = {
  maxRegressionPct: 25,
  absFloorSmallMs: 10,
  absFloorLargeMs: 100,
  largeMetricMinMs: 100,
  resourceMaxRegressionPct: 25,
};

export function normalizeThresholds(overrides = {}) {
  const maxRegressionPct = overrides.maxRegressionPct ?? DEFAULT_THRESHOLDS.maxRegressionPct;
  return {
    maxRegressionPct,
    absFloorSmallMs: overrides.absFloorSmallMs ?? DEFAULT_THRESHOLDS.absFloorSmallMs,
    absFloorLargeMs: overrides.absFloorLargeMs ?? DEFAULT_THRESHOLDS.absFloorLargeMs,
    largeMetricMinMs: overrides.largeMetricMinMs ?? DEFAULT_THRESHOLDS.largeMetricMinMs,
    resourceMaxRegressionPct: overrides.resourceMaxRegressionPct ?? maxRegressionPct,
  };
}

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const round2 = (v) => (v == null ? null : Math.round(v * 100) / 100);
const round4 = (v) => (v == null ? null : Math.round(v * 10000) / 10000);

function medianOf(section) {
  if (!section || section.status === 'ND') return null;
  return num(section.median);
}
function sectionBlocker(section) {
  return section?.blocker ? String(section.blocker) : null;
}

// Metric catalogue: how to read each headline value out of a baseline.mjs report.
export const METRIC_DEFS = [
  { id: 'hubStartupMedian', label: 'Hub startup to ready', unit: 'ms', kind: 'latency',
    value: (r) => medianOf(r?.hubStartup), section: (r) => r?.hubStartup },
  { id: 'bridgeStartupMedian', label: 'Bridge startup (initialize + listTools)', unit: 'ms', kind: 'latency',
    value: (r) => medianOf(r?.bridgeStartup), section: (r) => r?.bridgeStartup },
  { id: 'supervisorIdleMedian', label: 'Supervisor tick idle', unit: 'ms', kind: 'latency',
    value: (r) => medianOf(r?.supervisor?.idle), section: (r) => r?.supervisor },
  { id: 'supervisorBusyMedian', label: 'Supervisor tick busy', unit: 'ms', kind: 'latency',
    value: (r) => medianOf(r?.supervisor?.busy), section: (r) => r?.supervisor },
  { id: 'terminalObserveRuntimeMedian', label: 'Terminal observation observeRuntime', unit: 'ms', kind: 'latency',
    value: (r) => medianOf(r?.terminal?.observeRuntime), section: (r) => r?.terminal },
  { id: 'terminalStatusMedian', label: 'Terminal observation full status', unit: 'ms', kind: 'latency',
    value: (r) => medianOf(r?.terminal?.status), section: (r) => r?.terminal },
  { id: 'replayFastMedian', label: 'Confirmed replay fast (readSent)', unit: 'ms', kind: 'latency',
    value: (r) => medianOf(r?.replay?.fast), section: (r) => r?.replay },
  { id: 'replayLockedMedian', label: 'Confirmed replay locked path', unit: 'ms', kind: 'latency',
    value: (r) => medianOf(r?.replay?.locked), section: (r) => r?.replay },
  { id: 'hubWorkingSetIdleBytes', label: 'Hub working set idle', unit: 'B', kind: 'resource',
    value: (r) => (r?.resources?.idle?.status === 'ND' ? null : num(r?.resources?.idle?.workingSetBytes?.median)),
    section: (r) => r?.resources?.idle ?? r?.resources },
  { id: 'hubWorkingSetLoadBytes', label: 'Hub working set under load', unit: 'B', kind: 'resource',
    value: (r) => (r?.resources?.load?.status === 'ND' ? null : num(r?.resources?.load?.workingSetBytes?.median)),
    section: (r) => r?.resources?.load ?? r?.resources },
  { id: 'hubCpuIdlePct', label: 'Hub CPU idle (% of one logical core)', unit: '%', kind: 'resource',
    value: (r) => (r?.resources?.idle?.status === 'ND' ? null : num(r?.resources?.idle?.cpuPercentOfOneLogicalCore)),
    section: (r) => r?.resources?.idle ?? r?.resources },
  { id: 'hubCpuLoadPct', label: 'Hub CPU under load (% of one logical core)', unit: '%', kind: 'resource',
    value: (r) => (r?.resources?.load?.status === 'ND' ? null : num(r?.resources?.load?.cpuPercentOfOneLogicalCore)),
    section: (r) => r?.resources?.load ?? r?.resources },
  { id: 'nodeModulesBytes', label: 'Install size node_modules', unit: 'B', kind: 'size',
    value: (r) => num(r?.installSize?.nodeModules?.bytes), section: (r) => r?.installSize },
  { id: 'trackedBytes', label: 'Tracked repo size (checked out)', unit: 'B', kind: 'size',
    value: (r) => num(r?.installSize?.tracked?.bytes), section: (r) => r?.installSize },
  { id: 'tokensPerCase', label: 'Tokens per eval smoke case', unit: 'tok/case', kind: 'tokens',
    value: (r) => num(r?.evalsSmoke?.tokensPerCase), section: (r) => r?.evalsSmoke },
];

/** Extract every headline metric value (or null when N/D) from a baseline.mjs report. */
export function extractMetrics(report) {
  const results = report?.results ?? {};
  const out = {};
  for (const def of METRIC_DEFS) {
    const value = def.value(results);
    out[def.id] = {
      value,
      blocker: value == null ? (sectionBlocker(def.section(results)) ?? 'not measured') : null,
    };
  }
  return out;
}

/** Evaluate one metric against the thresholds. Pure: fixture objects in, verdict out. */
export function evaluateMetric(def, baselineValue, currentValue, thresholds = {}) {
  const t = normalizeThresholds(thresholds);
  const gated = def.kind === 'latency' || def.kind === 'resource';
  const base = { id: def.id, label: def.label, unit: def.unit, kind: def.kind, gated };
  if (baselineValue == null || currentValue == null) {
    return {
      ...base, baseline: baselineValue ?? null, current: currentValue ?? null,
      delta: null, deltaPct: null, ratio: null, verdict: 'SKIP',
      reason: baselineValue == null && currentValue == null ? 'N/D on both sides'
        : baselineValue == null ? 'N/D in baseline' : 'N/D in current measurement',
    };
  }
  const delta = round2(currentValue - baselineValue);
  if (baselineValue === 0) {
    const failed = gated && currentValue > 0;
    return {
      ...base, baseline: baselineValue, current: currentValue, delta, deltaPct: null, ratio: null,
      verdict: failed ? 'FAIL' : 'PASS',
      reason: failed ? 'baseline is 0 and current is positive' : 'both sides are 0',
    };
  }
  const deltaPct = round2((delta / baselineValue) * 100);
  const ratio = round4(currentValue / baselineValue);
  const common = { ...base, baseline: baselineValue, current: currentValue, delta, deltaPct, ratio };
  if (!gated) {
    return { ...common, verdict: 'REPORT', reason: def.kind === 'tokens'
      ? 'reported only (tokens are never estimated and do not gate)'
      : 'reported only (install size is not gated)' };
  }
  if (def.kind === 'resource') {
    const failed = deltaPct > t.resourceMaxRegressionPct;
    return {
      ...common, verdict: failed ? 'FAIL' : 'PASS',
      reason: failed
        ? `regressed ${deltaPct}% > ${t.resourceMaxRegressionPct}% resource threshold`
        : `within ${t.resourceMaxRegressionPct}% resource threshold`,
    };
  }
  // latency
  const floor = baselineValue >= t.largeMetricMinMs ? t.absFloorLargeMs : t.absFloorSmallMs;
  const overPct = deltaPct > t.maxRegressionPct;
  const overFloor = delta > floor;
  if (overPct && overFloor) {
    return {
      ...common, verdict: 'FAIL',
      reason: `regressed ${deltaPct}% (> ${t.maxRegressionPct}%) and ${delta} ms (> ${floor} ms floor)`,
    };
  }
  return {
    ...common, verdict: 'PASS',
    reason: overPct
      ? `over ${t.maxRegressionPct}% but absolute delta ${delta} ms is within the ${floor} ms floor`
      : `within ${t.maxRegressionPct}% latency threshold`,
  };
}

/** Pure comparison of two baseline.mjs report objects. */
export function compareReports(baselineReport, currentReport, thresholds = {}) {
  const t = normalizeThresholds(thresholds);
  const baselineMetrics = extractMetrics(baselineReport);
  const currentMetrics = extractMetrics(currentReport);
  const metrics = METRIC_DEFS.map((def) => {
    const b = baselineMetrics[def.id];
    const c = currentMetrics[def.id];
    const evaluated = evaluateMetric(def, b.value, c.value, t);
    return {
      ...evaluated,
      baselineBlocker: b.value == null ? b.blocker : null,
      currentBlocker: c.value == null ? c.blocker : null,
    };
  });
  const counts = { PASS: 0, FAIL: 0, SKIP: 0, REPORT: 0 };
  for (const m of metrics) counts[m.verdict] += 1;
  const gatePassed = counts.FAIL === 0;
  return { thresholds: t, metrics, counts, gatePassed, verdict: gatePassed ? 'PASS' : 'FAIL' };
}

/** Evals-smoke summary embedded in a baseline.mjs report (for the leaderboard/outputs). */
export function extractEvalsSmoke(report) {
  const ev = report?.results?.evalsSmoke;
  // baseline.mjs sets evalsSmoke.status='ND' when tokens are unreported even
  // though the suites WERE measured; only a missing/skipped section (no
  // suites at all) counts as not measured here.
  if (!ev || (!ev.suites && ev.totalCases == null)) {
    return { status: 'ND', blocker: ev?.blocker ?? 'evalsSmoke section not measured', suites: null, totalCases: null, tokensPerCase: null };
  }
  let ok = null;
  if (ev.suites) ok = Object.values(ev.suites).reduce((acc, s) => acc + (typeof s?.ok === 'number' ? s.ok : 0), 0);
  return {
    status: 'measured',
    model: ev.model ?? null,
    judge: ev.judge ?? null,
    durationMs: ev.durationMs ?? null,
    suites: ev.suites ?? null,
    totalCases: ev.totalCases ?? null,
    ok,
    tokensPerCase: ev.tokensPerCase ?? null,
    blocker: ev.blocker ?? null,
  };
}

export function formatMetricValue(unit, value) {
  if (value == null) return 'N/D';
  if (unit === 'B') return `${(value / 1048576).toFixed(2)} MiB`;
  if (unit === 'ms') return `${value.toFixed(2)} ms`;
  if (unit === '%') return `${value.toFixed(2)}%`;
  if (unit === 'tok/case') return `${value.toFixed(2)} tok/case`;
  return String(value);
}

function fmtDelta(m) {
  if (m.delta == null) return 'N/D';
  const sign = m.delta > 0 ? '+' : '';
  return `${sign}${m.unit === 'B' ? `${(m.delta / 1048576).toFixed(2)} MiB` : `${m.delta.toFixed(2)} ${m.unit}`}`;
}

export function formatCompareMarkdown(data) {
  const { baselineReport, currentReport, comparison, generatedAt, gitSha, headShort, baselineRef, baselinePathLabel } = data;
  const t = comparison.thresholds;
  const bMachine = baselineReport?.machine;
  const cMachine = currentReport?.machine;
  const lines = [];
  lines.push(`# Perf compare ${baselineRef} → ${headShort}`);
  lines.push('');
  lines.push(`- Generated by \`evals/perf/compare.mjs\` at ${generatedAt} for commit ${gitSha} (short ${headShort}); baseline ${baselineRef} from \`${baselinePathLabel}\`.`);
  lines.push(`- Gate verdict: **${comparison.verdict}** (PASS=${comparison.counts.PASS} FAIL=${comparison.counts.FAIL} SKIP=${comparison.counts.SKIP} REPORT=${comparison.counts.REPORT}). Exit code ${comparison.gatePassed ? 0 : 1}.`);
  lines.push(`- Baseline machine: ${bMachine?.platform ?? 'N/D'}; ${bMachine?.cpuModel ?? 'N/D'} (${bMachine?.logicalProcessors ?? 'N/D'} logical); Node ${bMachine?.node ?? 'N/D'}; generated ${baselineReport?.generatedAt ?? 'N/D'}.`);
  lines.push(`- Current machine: ${cMachine?.platform ?? 'N/D'}; ${cMachine?.cpuModel ?? 'N/D'} (${cMachine?.logicalProcessors ?? 'N/D'} logical); Node ${cMachine?.node ?? 'N/D'}; generated ${currentReport?.generatedAt ?? 'N/D'}; sections: ${JSON.stringify(currentReport?.method?.sections ?? 'all (default)')}.`);
  lines.push(`- Reproduce: \`node evals/perf/baseline.mjs\` then \`node evals/perf/compare.mjs --current evals/perf/baseline-${headShort}.json\`, or \`node evals/perf/compare.mjs\` to re-measure.`);
  lines.push('');
  lines.push('## Thresholds');
  lines.push('');
  lines.push(`- Latency fails only when median regresses >${t.maxRegressionPct}% AND >${t.absFloorSmallMs} ms (baseline <${t.largeMetricMinMs} ms) or >${t.absFloorLargeMs} ms (baseline >=${t.largeMetricMinMs} ms).`);
  lines.push(`- RAM/CPU fails on >${t.resourceMaxRegressionPct}% relative regression (no absolute floor). Sizes reported only; tokens N/D skipped, never estimated.`);
  lines.push('- Justification: 25% is above the 8ce52a4 intra-run spread (hub ~3%, bridge ~5%, supervisor/terminal p95-median ~10-12%); absolute floors keep sub-100 ms ticks and the 50 ms hub poll from flaking the gate on noise. See the header of \`evals/perf/compare.mjs\`.');
  lines.push('');
  lines.push('| Metric | Baseline | Current | Delta | Δ% | Ratio | Verdict | Reason |');
  lines.push('|---|---|---|---|---|---|---|---|');
  for (const m of comparison.metrics) {
    const skipBlockers = [...new Set([
      m.current == null ? m.currentBlocker : null,
      m.baseline == null ? m.baselineBlocker : null,
    ].filter(Boolean))];
    const reason = m.verdict === 'SKIP'
      ? `${m.reason}${skipBlockers.length ? `: ${skipBlockers.join('; ')}` : ''}`
      : m.reason;
    lines.push(`| ${m.label} | ${formatMetricValue(m.unit, m.baseline)} | ${formatMetricValue(m.unit, m.current)} | ${fmtDelta(m)} | ${m.deltaPct == null ? 'N/D' : `${m.deltaPct}%`} | ${m.ratio == null ? 'N/D' : m.ratio} | ${m.verdict} | ${String(reason).replace(/\|/g, '\\|')} |`);
  }
  lines.push('');
  lines.push('## Blockers / N-D');
  const blockers = [
    ...(baselineReport?.blockers ?? []).map((b) => `baseline: ${b}`),
    ...(currentReport?.blockers ?? []).map((b) => `current: ${b}`),
  ];
  if (blockers.length) for (const b of blockers) lines.push(`- ${b}`);
  else lines.push('- None.');
  lines.push('');
  lines.push('## Notes');
  lines.push('- Medians are the headline (baseline.mjs uses nearest-rank p95; see the baseline reports for p95/samples).');
  lines.push('- SKIP means that side was not measured (e.g. a section excluded via --sections, or the win32-only resource sampler on another platform); it never counts as a pass for that metric beyond not gating.');
  lines.push('- Tokens stay N/D with the fake model (no usage reported); nothing is estimated.');
  lines.push('');
  return `${lines.join('\n')}\n`;
}

// ---- CLI ---------------------------------------------------------------------
const HELP = `Usage: node evals/perf/compare.mjs [options]
  --baseline <path>            baseline report JSON (default: evals/perf/baseline-8ce52a4.json)
  --current <path>             reuse an existing baseline.mjs report instead of re-measuring
  --sections <a,b,...>         measured sections only (forwarded to baseline.mjs)
  --hub-reps=<n> --bridge-reps=<n> --supervisor-n=<n> --terminal-pairs=<n> --replay-pairs=<n>
  --skip-resources --skip-evals-smoke
  --regression-pct <n>         max gated latency regression % (default 25)
  --abs-floor-ms <n>           absolute floor ms, baseline <100 ms (default 10)
  --abs-floor-large-ms <n>     absolute floor ms, baseline >=100 ms (default 100)
  --resource-regression-pct <n>  max RAM/CPU regression % (default: --regression-pct)
  --output-dir <dir>           output directory (default: evals/perf)
  --help                       this text`;

const PASSTHROUGH = ['--hub-reps', '--bridge-reps', '--supervisor-n', '--terminal-pairs', '--replay-pairs'];

function parseCliArgs(argv) {
  const o = {
    baseline: path.join(here, 'baseline-8ce52a4.json'),
    current: null,
    sections: null,
    passthrough: [],
    thresholds: {},
    outputDir: here,
    help: false,
  };
  const value = (i, name) => {
    if (argv[i + 1] === undefined || argv[i + 1].startsWith('--')) throw new Error(`${name} requires a value`);
    return argv[i + 1];
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const inline = a.includes('=') ? a.slice(a.indexOf('=') + 1) : null;
    const base = inline != null ? a.slice(0, a.indexOf('=')) : a;
    switch (base) {
      case '--baseline': o.baseline = resolveArg(inline ?? value(i++, a)); break;
      case '--current': o.current = resolveArg(inline ?? value(i++, a)); break;
      case '--sections': o.sections = inline ?? value(i++, a); break;
      case '--output-dir': o.outputDir = resolveArg(inline ?? value(i++, a)); break;
      case '--regression-pct': o.thresholds.maxRegressionPct = Number(inline ?? value(i++, a)); break;
      case '--abs-floor-ms': o.thresholds.absFloorSmallMs = Number(inline ?? value(i++, a)); break;
      case '--abs-floor-large-ms': o.thresholds.absFloorLargeMs = Number(inline ?? value(i++, a)); break;
      case '--resource-regression-pct': o.thresholds.resourceMaxRegressionPct = Number(inline ?? value(i++, a)); break;
      case '--skip-resources': case '--skip-evals-smoke': o.passthrough.push(base); break;
      case '--help': case '-h': o.help = true; break;
      default:
        if (PASSTHROUGH.includes(base)) {
          o.passthrough.push(inline != null ? a : `${a}=${value(i++, a)}`);
        } else {
          throw new Error(`unknown option: ${a}`);
        }
    }
  }
  for (const [name, v] of Object.entries(o.thresholds)) {
    if (!Number.isFinite(v) || v < 0) throw new Error(`${name} must be a non-negative number`);
  }
  return o;
}

function resolveArg(p) {
  return path.isAbsolute(p) ? p : path.resolve(root, p);
}

function readJson(p, label) {
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch (err) {
    throw new Error(`cannot read ${label} JSON at ${p}: ${err?.message ?? err}`);
  }
}

function gitShortHead() {
  try {
    return execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: root, encoding: 'utf8', windowsHide: true }).trim();
  } catch { return null; }
}
function gitFullHead() {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8', windowsHide: true }).trim();
  } catch { return null; }
}

export async function main(argv = process.argv.slice(2)) {
  let o;
  try {
    o = parseCliArgs(argv);
  } catch (error) {
    process.stderr.write(`${error.message}\n${HELP}\n`);
    return 2;
  }
  if (o.help) {
    process.stdout.write(`${HELP}\n`);
    return 0;
  }
  try {
    const baselineReport = readJson(o.baseline, 'baseline');
    let currentReport;
    let currentPath = o.current;
    if (!currentPath) {
      const baselineScript = path.join(here, 'baseline.mjs');
      const args = [baselineScript, ...o.passthrough];
      if (o.sections) args.push(`--sections=${o.sections}`);
      process.stdout.write(`compare: measuring current HEAD via baseline.mjs${o.sections ? ` --sections=${o.sections}` : ''} (full run ~2 min)...\n`);
      const result = spawnSync(process.execPath, args, { cwd: root, stdio: 'inherit', env: process.env });
      if (result.error) throw new Error(`baseline.mjs failed to start: ${result.error.message}`);
      if (result.status !== 0) throw new Error(`baseline.mjs exited with ${result.status}`);
      const short = gitShortHead();
      if (!short) throw new Error('cannot determine HEAD short SHA from git');
      currentPath = path.join(here, `baseline-${short}.json`);
    }
    currentReport = readJson(currentPath, 'current');
    const headShort = String(currentReport.commit ?? currentReport.machine?.commitShort ?? gitShortHead() ?? 'unknown')
      .replace(/[^A-Za-z0-9.-]/g, '-');
    const gitSha = currentReport.commitFull ?? currentReport.machine?.commit ?? gitFullHead() ?? headShort;
    const baselineRef = String(baselineReport.commit ?? path.basename(o.baseline).replace(/^baseline-/, '').replace(/\.json$/, ''));
    const comparison = compareReports(baselineReport, currentReport, o.thresholds);
    const generatedAt = new Date().toISOString();
    const baselinePathLabel = path.relative(root, o.baseline).split(path.sep).join('/');
    const output = {
      schema: 1,
      generatedBy: 'evals/perf/compare.mjs',
      generatedAt,
      gitSha,
      commitShort: headShort,
      baseline: {
        ref: baselineRef,
        commitShort: baselineReport.commit ?? null,
        commitFull: baselineReport.commitFull ?? baselineReport.machine?.commit ?? null,
        path: baselinePathLabel,
        generatedAt: baselineReport.generatedAt ?? null,
        machine: baselineReport.machine ?? null,
        evalsSmoke: extractEvalsSmoke(baselineReport),
        blockers: baselineReport.blockers ?? [],
      },
      current: {
        commitShort: headShort,
        commitFull: gitSha,
        path: path.relative(root, currentPath).split(path.sep).join('/'),
        generatedAt: currentReport.generatedAt ?? null,
        machine: currentReport.machine ?? null,
        sections: currentReport.method?.sections ?? 'all (default)',
        scriptRuntimeMs: currentReport.scriptRuntimeMs ?? null,
        evalsSmoke: extractEvalsSmoke(currentReport),
        blockers: currentReport.blockers ?? [],
      },
      thresholds: comparison.thresholds,
      verdict: comparison.verdict,
      gatePassed: comparison.gatePassed,
      counts: comparison.counts,
      metrics: comparison.metrics,
    };
    const markdown = formatCompareMarkdown({
      baselineReport, currentReport, comparison, generatedAt, gitSha, headShort, baselineRef, baselinePathLabel,
    });
    fs.mkdirSync(o.outputDir, { recursive: true });
    const outJson = path.join(o.outputDir, `compare-${headShort}.json`);
    const outMd = path.join(o.outputDir, `compare-${headShort}.md`);
    fs.writeFileSync(outJson, `${JSON.stringify(output, null, 2)}\n`, 'utf8');
    fs.writeFileSync(outMd, markdown, 'utf8');
    process.stdout.write(`compare: ${comparison.verdict} (PASS=${comparison.counts.PASS} FAIL=${comparison.counts.FAIL} SKIP=${comparison.counts.SKIP} REPORT=${comparison.counts.REPORT})\n`);
    for (const m of comparison.metrics.filter((x) => x.verdict === 'FAIL')) {
      process.stdout.write(`  FAIL ${m.label}: baseline=${formatMetricValue(m.unit, m.baseline)} current=${formatMetricValue(m.unit, m.current)} (${m.reason})\n`);
    }
    process.stdout.write(`Wrote ${path.relative(root, outMd).split(path.sep).join('/')} and ${path.relative(root, outJson).split(path.sep).join('/')}\n`);
    return comparison.gatePassed ? 0 : 1;
  } catch (error) {
    process.stderr.write(`error: ${error.message}\n`);
    return 2;
  }
}

const isMain = process.argv[1]
  && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  main().then((exitCode) => { process.exitCode = exitCode; });
}
