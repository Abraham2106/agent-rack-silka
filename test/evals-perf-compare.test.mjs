// Perf-compare gate logic: pure functions on fixture report objects.
// Deterministic, no network, no timing dependence.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compareReports, evaluateMetric, METRIC_DEFS } from '../evals/perf/compare.mjs';

const byId = (id) => METRIC_DEFS.find((d) => d.id === id);

function fakeReport(overrides = {}) {
  const v = {
    hubStartup: 1000,
    bridgeStartup: 700,
    supervisorIdle: 4,
    supervisorBusy: 6,
    observeRuntime: 2.6,
    status: 420,
    replayFast: 0.26,
    replayLocked: 2.45,
    wsIdle: 100_000_000,
    wsLoad: 200_000_000,
    cpuIdle: 8,
    cpuLoad: 60,
    nodeModules: 100_000_000,
    tracked: 3_600_000,
    tokensPerCase: null,
    ...overrides,
  };
  return {
    commit: 'fixture',
    results: {
      hubStartup: v.hubStartup == null ? { status: 'ND', blocker: 'not measured' } : { median: v.hubStartup },
      bridgeStartup: v.bridgeStartup == null ? { status: 'ND', blocker: 'not measured' } : { median: v.bridgeStartup },
      supervisor: { idle: { median: v.supervisorIdle }, busy: { median: v.supervisorBusy } },
      terminal: { observeRuntime: { median: v.observeRuntime }, status: { median: v.status } },
      replay: { fast: { median: v.replayFast }, locked: { median: v.replayLocked } },
      resources: {
        idle: { workingSetBytes: { median: v.wsIdle }, cpuPercentOfOneLogicalCore: v.cpuIdle },
        load: { workingSetBytes: { median: v.wsLoad }, cpuPercentOfOneLogicalCore: v.cpuLoad },
      },
      installSize: { nodeModules: { bytes: v.nodeModules }, tracked: { bytes: v.tracked } },
      evalsSmoke: { tokensPerCase: v.tokensPerCase },
    },
  };
}

test('compare: regression within noise (10%) is not flagged', () => {
  const r = compareReports(fakeReport(), fakeReport({ hubStartup: 1100, supervisorIdle: 4.2 }));
  assert.equal(r.gatePassed, true);
  const hub = r.metrics.find((m) => m.id === 'hubStartupMedian');
  assert.equal(hub.verdict, 'PASS');
  assert.equal(hub.deltaPct, 10);
});

test('compare: startup regression beyond 25% and 100 ms floor is flagged', () => {
  const r = compareReports(fakeReport(), fakeReport({ hubStartup: 1300 }));
  assert.equal(r.gatePassed, false);
  assert.equal(r.verdict, 'FAIL');
  const hub = r.metrics.find((m) => m.id === 'hubStartupMedian');
  assert.equal(hub.verdict, 'FAIL');
  assert.equal(hub.deltaPct, 30);
});

test('compare: sub-100 ms regression beyond % but within 10 ms floor is not flagged', () => {
  // 4 ms -> 6 ms is +50%, but the absolute delta (2 ms) is scheduler noise.
  const r = compareReports(fakeReport(), fakeReport({ supervisorIdle: 6 }));
  const idle = r.metrics.find((m) => m.id === 'supervisorIdleMedian');
  assert.equal(idle.verdict, 'PASS');
  assert.match(idle.reason, /floor/);
  assert.equal(r.gatePassed, true);
});

test('compare: sub-100 ms regression beyond % and beyond the 10 ms floor is flagged', () => {
  const r = compareReports(fakeReport(), fakeReport({ supervisorIdle: 20 }));
  const idle = r.metrics.find((m) => m.id === 'supervisorIdleMedian');
  assert.equal(idle.verdict, 'FAIL');
  assert.equal(r.gatePassed, false);
});

test('compare: N/D metrics are skipped, never failed (tokens and missing sections)', () => {
  const r = compareReports(fakeReport(), fakeReport({ tokensPerCase: null, hubStartup: null }));
  const tokens = r.metrics.find((m) => m.id === 'tokensPerCase');
  assert.equal(tokens.verdict, 'SKIP');
  const hub = r.metrics.find((m) => m.id === 'hubStartupMedian');
  assert.equal(hub.verdict, 'SKIP');
  assert.match(hub.currentBlocker, /not measured/);
  assert.equal(r.gatePassed, true);
});

test('compare: RAM/CPU gate on relative regression only', () => {
  const fail = compareReports(fakeReport(), fakeReport({ wsIdle: 130_000_000 }));
  assert.equal(fail.metrics.find((m) => m.id === 'hubWorkingSetIdleBytes').verdict, 'FAIL');
  assert.equal(fail.gatePassed, false);
  const ok = compareReports(fakeReport(), fakeReport({ cpuIdle: 9.6, wsLoad: 210_000_000 }));
  assert.equal(ok.metrics.find((m) => m.id === 'hubCpuIdlePct').verdict, 'PASS');
  assert.equal(ok.gatePassed, true);
});

test('compare: install size is reported, not gated', () => {
  const r = compareReports(fakeReport(), fakeReport({ nodeModules: 200_000_000 }));
  const size = r.metrics.find((m) => m.id === 'nodeModulesBytes');
  assert.equal(size.verdict, 'REPORT');
  assert.equal(size.gated, false);
  assert.equal(r.gatePassed, true);
});

test('compare: evaluateMetric honours configurable thresholds', () => {
  const def = byId('hubStartupMedian');
  const relaxed = evaluateMetric(def, 1000, 1300, { maxRegressionPct: 40 });
  assert.equal(relaxed.verdict, 'PASS');
  const strict = evaluateMetric(def, 1000, 1150, { maxRegressionPct: 10 });
  assert.equal(strict.verdict, 'FAIL');
});
