import assert from 'node:assert/strict';
import test from 'node:test';
import {
  AblationPreconditionError,
  DEFAULT_TASKS,
  GUIDED_APPENDIX,
  aggregateRuns,
  buildArmPrompt,
  formatMarkdown,
  median,
  pairedSummary,
  parseCliArgs,
  runAblation,
  wilsonInterval,
} from '../evals/ablation-run.mjs';

const row = (over) => ({
  arm: 'M', taskId: 'bug-01', runIndex: 1, success: true,
  tokensReported: null, wallMs: 10, costUsd: null, failureReason: null, excluded: false,
  ...over,
});

test('wilsonInterval matches known values and clamps to [0,1]', () => {
  const [lo, hi] = wilsonInterval(5, 10);
  assert.ok(Math.abs(lo - 0.236593) < 1e-6, `lo=${lo}`);
  assert.ok(Math.abs(hi - 0.763407) < 1e-6, `hi=${hi}`);
  assert.equal(wilsonInterval(0, 10)[0], 0);
  assert.ok(Math.abs(wilsonInterval(0, 10)[1] - 0.277533) < 1e-6);
  assert.equal(wilsonInterval(12, 12)[1], 1);
  assert.ok(Math.abs(wilsonInterval(12, 12)[0] - 0.757506) < 1e-6);
  assert.deepEqual(wilsonInterval(0, 0), [0, 1]);
});

test('median handles odd/even/empty and ignores nulls', () => {
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([4, 1, 3, 2]), 2.5);
  assert.equal(median([]), null);
  assert.equal(median([null, 5, undefined]), 5);
});

test('aggregateRuns: null tokens/cost stay null, statistics use reported values only', () => {
  const rows = [
    row({ tokensReported: 100, costUsd: 0.5 }),
    row({ runIndex: 2, success: false, tokensReported: 300, costUsd: null, failureReason: 'verify-failed' }),
    row({ runIndex: 3, success: false, tokensReported: null, costUsd: null, failureReason: 'timeout' }),
    row({ runIndex: 4, success: false, tokensReported: 99999, costUsd: 99, excluded: true, failureReason: 'pre-first-output: launch' }),
    row({ arm: 'G', tokensReported: null, costUsd: null }),
  ];
  const [m, g] = aggregateRuns(rows, ['M', 'G']);
  assert.equal(m.runs, 3);
  assert.equal(m.excluded, 1);
  assert.equal(m.successes, 1);
  assert.ok(Math.abs(m.proportion - 1 / 3) < 1e-12);
  assert.equal(m.medianTokensReported, 200);
  assert.equal(m.nTokensReported, 2);
  assert.equal(m.tokensReportedSum, 400);
  assert.equal(m.costUsdSumReported, 0.5);
  assert.equal(m.nCostReported, 1);
  assert.ok(Math.abs(m.costCoverage - 1 / 3) < 1e-12);
  assert.equal(g.medianTokensReported, null);
  assert.equal(g.nTokensReported, 0);
  assert.equal(g.costUsdSumReported, null);
  assert.equal(g.nCostReported, 0);
});

test('buildArmPrompt: G is exactly M plus the verbatim guided appendix', () => {
  const task = { id: 'bug-01', title: 'Fix the thing' };
  const m = buildArmPrompt('M', task);
  const g = buildArmPrompt('guided', task);
  assert.equal(g, `${m}\n\n${GUIDED_APPENDIX}`);
  assert.ok(!m.includes('Localizá el archivo'));
  for (const line of GUIDED_APPENDIX.split('\n')) assert.ok(g.includes(line), line);
  assert.throws(() => buildArmPrompt('silka', task), AblationPreconditionError);
  assert.throws(() => buildArmPrompt('goals', task), (e) => e.code === 'ablation-precondition');
});

test('parseCliArgs defaults to the protocol design and rejects unknown tasks/arms', () => {
  const o = parseCliArgs([]);
  assert.deepEqual(o.arms, ['M', 'G']);
  assert.equal(o.runsPerArm, 2);
  assert.equal(o.tasks.length, 12);
  assert.equal(o.outputName, 'ablation');
  assert.equal(parseCliArgs(['--fake']).outputName, 'fake-smoke');
  assert.deepEqual(parseCliArgs(['--tasks', 'bug-01,ref-02']).tasks.map((t) => t.id), ['bug-01', 'ref-02']);
  assert.throws(() => parseCliArgs(['--tasks', 'nope-99']), /unknown task id/);
  assert.throws(() => parseCliArgs(['--arms', 'bogus']), /unknown arm/);
});

test('DEFAULT_TASKS is the frozen 12-task protocol set (4 per category)', () => {
  assert.equal(DEFAULT_TASKS.length, 12);
  for (const category of ['bug-functional', 'small-change', 'tests-refactor']) {
    assert.equal(DEFAULT_TASKS.filter((t) => t.category === category).length, 4, category);
  }
  assert.equal(new Set(DEFAULT_TASKS.map((t) => t.id)).size, 12);
});

test('fake mode plumbing: deterministic rows, null usage, aggregates and paired summary compute', async () => {
  const tasks = DEFAULT_TASKS.slice(0, 2);
  const result = await runAblation({ fake: true, runsPerArm: 1, tasks, seed: 42, now: () => new Date('2026-12-10T00:00:00Z') });
  assert.equal(result.mode, 'fake');
  assert.equal(result.rows.length, 4);
  for (const r of result.rows) {
    assert.equal(r.success, true);
    assert.equal(r.tokensReported, null);
    assert.equal(r.costUsd, null);
    assert.equal(r.excluded, false);
  }
  for (const a of result.aggregates) {
    assert.equal(a.runs, 2);
    assert.equal(a.successes, 2);
    assert.equal(a.proportion, 1);
    assert.equal(a.wilson95[1], 1);
    assert.equal(a.medianTokensReported, null);
    assert.equal(a.nTokensReported, 0);
    assert.equal(a.costUsdSumReported, null);
    assert.ok(typeof a.medianWallMs === 'number' && a.medianWallMs >= 0);
  }
  assert.equal(result.paired.pairs, 2);
  assert.equal(result.paired.netVerifiedGminusM, 0);
  assert.deepEqual(result.paired.bootstrap95, [0, 0]);
  assert.match(formatMarkdown(result), /FAKE/);
  assert.match(formatMarkdown(result), /\| M \|/);
});

test('real mode refuses without --confirm-spend, CLI, or a verify command (typed error, no rows)', async () => {
  const taskWithVerify = { id: 'bug-01', category: 'bug-functional', verify: 'node --version' };
  const isPrecondition = (e) => e instanceof AblationPreconditionError && e.code === 'ablation-precondition';
  await assert.rejects(
    runAblation({ fake: false, tasks: [taskWithVerify], confirmSpend: false, cliCheck: () => true }),
    isPrecondition,
  );
  await assert.rejects(
    runAblation({ fake: false, tasks: [taskWithVerify], confirmSpend: true, cliCheck: () => false }),
    /not available/,
  );
  await assert.rejects(
    runAblation({ fake: false, tasks: [{ id: 'bug-01' }], confirmSpend: true, cliCheck: () => true }),
    /no verify command/,
  );
  await assert.rejects(
    runAblation({ fake: false, arms: ['M', 'SILKA'], tasks: [taskWithVerify], confirmSpend: true, cliCheck: () => true }),
    /not defined by the protocol/,
  );
});

const OPENCODE_JSONL = [
  JSON.stringify({ type: 'step_finish', part: { tokens: { input: 100, output: 40, reasoning: 10, cache: { read: 5, write: 5 } }, cost: 0.07 } }),
].join('\n');

test('real mode plumbing (injected exec, zero network): usage parsed via benchmark parsers, never invented', async () => {
  const tasks = [{ id: 'bug-01', category: 'bug-functional', title: 't', verify: 'node --version' }];
  const result = await runAblation({
    fake: false, tasks, runsPerArm: 1, model: 'opencode/hy4-flash-free', confirmSpend: true, cliCheck: () => true,
    runModel: async () => ({ stdout: OPENCODE_JSONL, code: 0, timedOut: false }),
  });
  assert.equal(result.rows.length, 2);
  for (const r of result.rows) {
    assert.equal(r.success, true, r.failureReason ?? '');
    // tokensIn (100+5+5) + tokensOut (40+10) via opencodeUsageFromJsonl
    assert.equal(r.tokensReported, 160);
    assert.equal(r.costUsd, 0.07);
  }
  assert.equal(result.aggregates[0].medianTokensReported, 160);
  assert.equal(result.aggregates[0].costUsdSumReported, 0.07);
});

test('real mode plumbing: stdout without usage leaves tokens/cost null; verify failure is a result, not excluded', async () => {
  const tasks = [{ id: 'bug-01', category: 'bug-functional', title: 't', verify: 'node -e "process.exit(3)"' }];
  const result = await runAblation({
    fake: false, tasks, runsPerArm: 1, model: 'opencode/hy4-flash-free', confirmSpend: true, cliCheck: () => true,
    runModel: async () => ({ stdout: '{"type":"text","part":{"text":"hi"}}', code: 0, timedOut: false }),
  });
  for (const r of result.rows) {
    assert.equal(r.success, false);
    assert.equal(r.failureReason, 'verify-failed');
    assert.equal(r.excluded, false);
    assert.equal(r.tokensReported, null);
    assert.equal(r.costUsd, null);
  }
});

test('pairedSummary reports wins/losses/net and a zero-width CI when all pairs tie', () => {
  const rows = [
    row({ arm: 'M', taskId: 'bug-01', success: true }),
    row({ arm: 'G', taskId: 'bug-01', success: true }),
    row({ arm: 'M', taskId: 'bug-02', success: false }),
    row({ arm: 'G', taskId: 'bug-02', success: true }),
  ];
  const p = pairedSummary(rows, { seed: 42, resamples: 200 });
  assert.equal(p.pairs, 2);
  assert.equal(p.gWins, 1);
  assert.equal(p.mWins, 0);
  assert.equal(p.ties, 1);
  assert.equal(p.netVerifiedGminusM, 1);
  assert.equal(p.meanDiff, 0.5);
  assert.ok(p.bootstrap95[0] <= 0.5 && p.bootstrap95[1] >= 0.5);
});
