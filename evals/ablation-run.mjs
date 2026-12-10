#!/usr/bin/env node
// Worker-guidance ablation runner (TRIAGE-D-ABLATION-SETUP).
//
// Protocol: docs/experiments/worker-guidance-ablation.md (copied verbatim from
// origin/docs/silka-ablation-protocol). Arms: M (minimum) vs G (M + the fixed
// guided appendix, verbatim from the protocol). 12 tasks x 2 pairs = 48 runs
// is the protocol design; --runs-per-arm and --tasks override it for smoke
// runs only.
//
// Honesty rules (mirroring evals/ and scripts/benchmark/):
// - Fake mode is deterministic, zero network, and its numbers are plumbing
//   evidence only, never results.
// - Real mode refuses to start (typed AblationPreconditionError) without
//   --confirm-spend, without the model CLI present, or when a task has no
//   verify command to judge it by. It never invents token/cost numbers:
//   usage is read only through scripts/benchmark/usage.mjs parsers, and a
//   missing report stays null.
// - Real runs execute in a fresh temp workspace per run and are cleaned up.

import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { managerUsageFromClaudeJson, opencodeUsageFromJsonl } from '../scripts/benchmark/usage.mjs';
import { isolatedOpencodeConfig, opencodeInvocation, runProcess } from '../scripts/benchmark/run.mjs';
import { redactSecrets } from '../src/silka/redact.mjs';
import {
  DEFAULT_MANIFEST_PATH,
  checkManifest,
  loadFrozenTasks,
  materializeTask,
} from './ablation-fixtures/manifest.mjs';

export { DEFAULT_MANIFEST_PATH, loadFrozenTasks };

const HERE = dirname(fileURLToPath(import.meta.url));
const round2 = (v) => Math.round(v * 100) / 100;

/** Fixed guided appendix for arm G, verbatim from the protocol. */
export const GUIDED_APPENDIX = [
  'Antes de editar, escribí un plan de hasta tres pasos.',
  'Localizá el archivo de implementación y la prueba más cercana.',
  'Hacé el cambio mínimo que satisfaga el encargo.',
  'Corré primero las pruebas focalizadas y después las del módulo si están disponibles.',
  'Revisá el diff y cerrá con el formato indicado.',
].join('\n');

/**
 * Protocol task ids/categories (PROTOCOL GAP: the protocol requires 12
 * frozen tasks — 4 functional bug, 4 small change, 4 tests/refactor — but
 * names no ids or fixtures). The ids and categories below are the
 * pre-registered proposal. TRIAGE-D2-FIXTURE-FREEZE froze the fixtures,
 * verifiers and golden patches under evals/ablation-fixtures/ with a
 * digest manifest: real and CLI runs load tasks from that manifest (see
 * loadFrozenTasks), never from this bare list. This export stays as the
 * id/category catalogue for callers that only need the task set shape.
 */
export const DEFAULT_TASKS = [
  ...['bug-01', 'bug-02', 'bug-03', 'bug-04'].map((id) => ({ id, category: 'bug-functional', title: `Functional bug fix ${id} (fixture frozen pre-run)` })),
  ...['chg-01', 'chg-02', 'chg-03', 'chg-04'].map((id) => ({ id, category: 'small-change', title: `Small change ${id} (fixture frozen pre-run)` })),
  ...['ref-01', 'ref-02', 'ref-03', 'ref-04'].map((id) => ({ id, category: 'tests-refactor', title: `Tests/refactor ${id} (fixture frozen pre-run)` })),
];

export const DEFAULT_MODEL = 'opencode/hy4-flash-free';
export const DEFAULT_TIMEOUT_MS = 15 * 60 * 1000;
const Z_95 = 1.959963984540054;

const ARM_ALIASES = new Map([
  ['m', 'M'], ['plain', 'M'], ['minimum', 'M'], ['minimo', 'M'],
  ['g', 'G'], ['guided', 'G'], ['guiado', 'G'],
  ['goals', 'GOALS'], ['silka', 'SILKA'],
]);

export function canonicalArm(input) {
  const arm = ARM_ALIASES.get(String(input ?? '').trim().toLowerCase());
  if (!arm) throw new Error(`unknown arm: ${input}. Options: M (plain), G (guided), GOALS, SILKA`);
  return arm;
}

/** Typed refusal: real mode never starts on a missing precondition. */
export class AblationPreconditionError extends Error {
  constructor(message) {
    super(redactSecrets(String(message ?? 'ablation precondition failed')).slice(0, 500));
    this.name = 'AblationPreconditionError';
    this.code = 'ablation-precondition';
    this.reason = 'ablation-precondition';
  }
}

/**
 * Arm prompt. M = assignment + acceptance criterion + factual environment
 * description + closing format (protocol). G = exactly M + GUIDED_APPENDIX.
 * GOALS/SILKA have no prompt definition in the protocol: typed refusal.
 */
export function buildArmPrompt(armInput, task) {
  const arm = canonicalArm(armInput);
  if (arm === 'GOALS' || arm === 'SILKA') {
    throw new AblationPreconditionError(
      `arm ${arm} is not defined by the protocol (it defines only M and G); refusing to invent its prompt`,
    );
  }
  if (!task?.id) throw new TypeError('task id is required');
  // Frozen fixtures (TRIAGE-D2) supply goal / acceptanceCriterion /
  // environment / closingFormat via task.json; absence keeps the exact
  // pre-freeze defaults so injected test tasks render unchanged.
  const base = [
    `Encargo: ${task.goal ?? task.title ?? task.id}`,
    `Criterio de aceptación: ${task.acceptanceCriterion ?? 'el verificador de la tarea pasa y el cambio queda dentro del alcance indicado.'}`,
    `Entorno: ${task.environment ?? 'workspace temporal desechable con datos ficticios, sin secretos; el checkout original no se modifica.'}`,
    `Formato de cierre: ${task.closingFormat ?? 'resumí el cambio, los archivos tocados y la evidencia de verificación.'}`,
  ].join('\n');
  return arm === 'G' ? `${base}\n\n${GUIDED_APPENDIX}` : base;
}

/** Wilson score interval for a binomial proportion. n=0 -> [0, 1]. */
export function wilsonInterval(successes, n, z = Z_95) {
  if (!Number.isFinite(n) || n <= 0) return [0, 1];
  const k = Math.max(0, Math.min(n, successes));
  const p = k / n;
  const z2 = z * z;
  const denom = 1 + z2 / n;
  const centre = (p + z2 / (2 * n)) / denom;
  const half = (z * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n))) / denom;
  return [Math.max(0, centre - half), Math.min(1, centre + half)];
}

export function median(values) {
  const sorted = (values ?? []).filter((v) => typeof v === 'number' && Number.isFinite(v)).sort((a, b) => a - b);
  if (sorted.length === 0) return null;
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function sumOrNull(values) {
  return values.length ? values.reduce((a, b) => a + b, 0) : null;
}

/**
 * Pre-registered per-arm aggregates. Excluded rows (crash before first model
 * output) stay out of every denominator but remain in the row list.
 * Tokens/time/cost statistics use reported values only; null stays null.
 */
export function aggregateRuns(rows, arms) {
  return arms.map((armInput) => {
    const arm = canonicalArm(armInput);
    const armRows = (rows ?? []).filter((r) => r.arm === arm);
    const included = armRows.filter((r) => !r.excluded);
    const successes = included.filter((r) => r.success === true).length;
    const tokens = included.map((r) => r.tokensReported).filter((v) => typeof v === 'number');
    const walls = included.map((r) => r.wallMs).filter((v) => typeof v === 'number');
    const costs = included.map((r) => r.costUsd).filter((v) => typeof v === 'number');
    return {
      arm,
      runs: included.length,
      excluded: armRows.length - included.length,
      successes,
      proportion: included.length ? successes / included.length : null,
      wilson95: wilsonInterval(successes, included.length),
      medianTokensReported: median(tokens),
      nTokensReported: tokens.length,
      tokensReportedSum: sumOrNull(tokens),
      medianWallMs: median(walls),
      nWallReported: walls.length,
      costUsdSumReported: sumOrNull(costs),
      nCostReported: costs.length,
      costCoverage: included.length ? costs.length / included.length : null,
    };
  });
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function percentile(sorted, q) {
  if (!sorted.length) return null;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor(q * sorted.length)));
  return sorted[idx];
}

/**
 * Paired M-vs-G summary with the protocol's cluster bootstrap: resample
 * tasks (clusters) with replacement, keeping both repetitions of each task.
 * PROTOCOL GAP: the protocol names the method but no seed/resamples; the
 * pre-registered default here is seed 42, 10000 resamples, percentile 95%.
 */
export function pairedSummary(rows, { seed = 42, resamples = 10000 } = {}) {
  const byPair = new Map();
  for (const r of rows ?? []) {
    if (r.excluded || typeof r.success !== 'boolean') continue;
    const key = `${r.taskId}\0${r.runIndex}`;
    if (!byPair.has(key)) byPair.set(key, {});
    byPair.get(key)[r.arm] = r;
  }
  const pairs = [];
  for (const [key, both] of byPair) {
    if (both.M && both.G) {
      const [taskId, runIndex] = key.split('\0');
      pairs.push({ taskId, runIndex: Number(runIndex), diff: Number(both.G.success) - Number(both.M.success) });
    }
  }
  const summary = {
    pairs: pairs.length,
    gWins: pairs.filter((p) => p.diff > 0).length,
    mWins: pairs.filter((p) => p.diff < 0).length,
    ties: pairs.filter((p) => p.diff === 0).length,
    netVerifiedGminusM: pairs.reduce((a, p) => a + p.diff, 0),
    meanDiff: pairs.length ? pairs.reduce((a, p) => a + p.diff, 0) / pairs.length : null,
    bootstrap95: null,
    bootstrap: { seed, resamples, cluster: 'task' },
  };
  if (!pairs.length) return summary;
  const byTask = new Map();
  for (const p of pairs) {
    if (!byTask.has(p.taskId)) byTask.set(p.taskId, []);
    byTask.get(p.taskId).push(p.diff);
  }
  const taskIds = [...byTask.keys()];
  const rng = mulberry32(seed);
  const means = [];
  for (let i = 0; i < resamples; i++) {
    const pool = [];
    for (let j = 0; j < taskIds.length; j++) pool.push(...byTask.get(taskIds[Math.floor(rng() * taskIds.length)]));
    means.push(pool.reduce((a, b) => a + b, 0) / pool.length);
  }
  means.sort((a, b) => a - b);
  summary.bootstrap95 = [percentile(means, 0.025), percentile(means, 0.975)];
  return summary;
}

/** `opencode --version` / `claude --version` presence check (shell for Windows shims). */
export function cliPresent(cli) {
  try {
    const r = spawnSync(String(cli), ['--version'], { shell: true, encoding: 'utf8', timeout: 15_000, windowsHide: true });
    return r.status === 0;
  } catch {
    return false;
  }
}

export function assertRealPreconditions({ arms, model, confirmSpend, tasks, timeoutMs, cliCheck = cliPresent } = {}) {
  const canonical = (arms ?? []).map(canonicalArm);
  for (const arm of canonical) {
    if (arm === 'GOALS' || arm === 'SILKA') {
      throw new AblationPreconditionError(
        `arm ${arm} cannot run here: it is not defined by the protocol; the Silka comparison rides scripts/benchmark/run.mjs and needs a live hub (operator gate). No provider was called.`,
      );
    }
  }
  if (!confirmSpend) {
    throw new AblationPreconditionError('real mode requires --confirm-spend (spend gate, as in scripts/benchmark/run.mjs). No provider was called.');
  }
  const cli = String(model ?? '').startsWith('opencode/') ? 'opencode' : 'claude';
  if (!cliCheck(cli)) {
    throw new AblationPreconditionError(`model CLI "${cli}" is not available (version check failed); install it or use --fake. No provider was called.`);
  }
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new AblationPreconditionError('--timeout-ms must be a positive number of milliseconds.');
  }
  for (const task of tasks ?? []) {
    if (!task?.verify) {
      throw new AblationPreconditionError(
        `task ${task?.id ?? '(no id)'} has no verify command; real mode refuses to invent a success verdict (freeze task fixtures in the manifest first).`,
      );
    }
  }
  return true;
}

function failureReason(prefix, error) {
  return `${prefix}: ${redactSecrets(String(error?.message ?? error)).slice(0, 300)}`;
}

const EMPTY_USAGE = { tokensReported: null, costUsd: null };
function usageFromStdout(stdout, model) {
  try {
    const usage = String(model ?? '').startsWith('opencode/') ? opencodeUsageFromJsonl(stdout) : managerUsageFromClaudeJson(stdout);
    return {
      tokensReported: usage.tokensIn != null && usage.tokensOut != null ? usage.tokensIn + usage.tokensOut : null,
      costUsd: usage.costUsd != null ? usage.costUsd : null,
    };
  } catch {
    return { ...EMPTY_USAGE };
  }
}

async function defaultOpencodeRun({ prompt, model, cwd, timeoutMs }) {
  const configDir = isolatedOpencodeConfig();
  try {
    const inv = opencodeInvocation({ model, silka: false, title: 'silka-ablation', prompt, configDir });
    const run = await runProcess(inv.cmd, { cwd, env: inv.env, timeoutMs });
    return { stdout: run.stdout || '', code: run.status, timedOut: Boolean(run.timedOut) };
  } finally {
    rmSync(configDir, { recursive: true, force: true });
  }
}

async function defaultClaudeRun({ prompt, model, cwd, timeoutMs }) {
  const args = ['-p', '--output-format', 'json'];
  if (model && model !== 'claude') args.push('--model', model);
  const r = spawnSync('claude', args, { cwd, input: prompt, encoding: 'utf8', shell: true, timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024, windowsHide: true });
  return { stdout: r.stdout || '', code: r.status, timedOut: r.error?.code === 'ETIMEDOUT' };
}

function materializeInto(task, dir) {
  // Frozen tasks materialize seed + assignment.json only; golden patches
  // and verifier scripts are evaluator material and never enter a run
  // worktree. Tasks without fixture metadata (injected test tasks) keep
  // the historical empty-workspace behaviour.
  if (task?.fixtureId || task?.seedDir) {
    materializeTask(task.fixtureId ?? task, dir);
  }
}

async function executeOne({ arm, task, runIndex, orderIndex, pairOrder, fake, model, timeoutMs, runModel, inspectWorktree }) {
  const started = performance.now();
  const base = { arm, taskId: task.id, category: task.category ?? null, runIndex, orderIndex, pairOrder, excluded: false };
  const done = (extra) => ({ ...base, wallMs: round2(performance.now() - started), ...extra });

  if (fake) {
    let promptError = null;
    try {
      buildArmPrompt(arm, task);
    } catch (error) {
      promptError = error;
    }
    if (promptError) return done({ success: false, tokensReported: null, costUsd: null, failureReason: failureReason('prompt-undefined', promptError) });
    // Materialize like a real run so tests can inspect the run worktree
    // (e.g. prove golden/verifier files never enter it), then clean up.
    const dir = mkdtempSync(join(tmpdir(), 'silka-ablation-'));
    try {
      materializeInto(task, dir);
      if (inspectWorktree) await inspectWorktree({ dir, task, arm, runIndex });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    // Scripted fake: always "passes" its (absent) verifier. Plumbing only.
    return done({ success: true, tokensReported: null, costUsd: null, failureReason: null });
  }

  let prompt;
  try {
    prompt = buildArmPrompt(arm, task);
  } catch (error) {
    return done({ success: false, ...EMPTY_USAGE, failureReason: failureReason('prompt-undefined', error) });
  }
  const dir = mkdtempSync(join(tmpdir(), 'silka-ablation-'));
  try {
    materializeInto(task, dir);
    if (inspectWorktree) await inspectWorktree({ dir, task, arm, runIndex });
    const exec = runModel ?? (String(model).startsWith('opencode/') ? defaultOpencodeRun : defaultClaudeRun);
    let result;
    try {
      result = await exec({ prompt, model, cwd: dir, timeoutMs, arm, task });
    } catch (error) {
      // Crash before first model output: the only excluded case.
      return done({ success: false, ...EMPTY_USAGE, excluded: true, failureReason: failureReason('pre-first-output', error) });
    }
    const usage = usageFromStdout(result?.stdout ?? '', model);
    if (result?.timedOut) return done({ success: false, ...usage, failureReason: `timeout after ${timeoutMs} ms` });
    if (result?.code !== 0 && result?.code != null) {
      return done({ success: false, ...usage, failureReason: `model exited with code ${result.code}` });
    }
    const check = spawnSync(task.verify, { cwd: dir, encoding: 'utf8', shell: true, timeout: timeoutMs, windowsHide: true });
    const verifyTimedOut = check.error?.code === 'ETIMEDOUT';
    const success = check.status === 0;
    return done({ success, ...usage, failureReason: success ? null : verifyTimedOut ? 'verify-timeout' : 'verify-failed' });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Run the ablation. Injected seams (runModel, cliCheck) exist for tests;
 * production defaults spawn the real CLIs. Fake mode never touches network.
 */
export async function runAblation({
  arms = ['M', 'G'],
  runsPerArm = 2,
  tasks = undefined,
  fake = false,
  model = DEFAULT_MODEL,
  confirmSpend = false,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  seed = 42,
  manifestPath = undefined,
  runModel,
  cliCheck,
  inspectWorktree,
  now,
} = {}) {
  const canonicalArms = [...new Set((arms ?? []).map(canonicalArm))];
  if (!canonicalArms.length) throw new Error('--arms must name at least one arm');
  if (!Number.isInteger(runsPerArm) || runsPerArm < 1) throw new Error('--runs-per-arm must be a positive integer');
  // Default task set comes from the frozen manifest, not the bare
  // DEFAULT_TASKS catalogue: frozen tasks carry seed, assignment text and
  // the verifier command. Injected tasks (tests) pass through untouched.
  const effectiveTasks = tasks ?? loadFrozenTasks(manifestPath ? { manifestPath } : {});
  if (!Array.isArray(effectiveTasks) || !effectiveTasks.length) throw new Error('--tasks must name at least one task');
  for (const t of effectiveTasks) if (!t?.id) throw new Error('every task needs an id');
  if (!fake) assertRealPreconditions({ arms: canonicalArms, model, confirmSpend, tasks: effectiveTasks, timeoutMs, cliCheck });
  if (!fake && (manifestPath !== undefined || effectiveTasks.some((t) => t?.frozen))) {
    // Real run path refuses to start on any freeze drift (seed, verifier,
    // golden, prompt, runner or top-level field mismatch). Custom
    // injected tasks without frozen metadata skip this check, as before.
    const { ok, drifts } = checkManifest({
      manifestPath: manifestPath ?? DEFAULT_MANIFEST_PATH,
      promptBuilder: buildArmPrompt,
    });
    if (!ok) {
      throw new AblationPreconditionError(
        `ablation manifest drift detected; refusing to start. Recompute with: node evals/ablation-fixtures/generate.mjs --check. Drift: ${drifts.join('; ')}`,
      );
    }
  }

  const rng = mulberry32(seed);
  const rows = [];
  let orderIndex = 0;
  for (const task of effectiveTasks) {
    for (let runIndex = 1; runIndex <= runsPerArm; runIndex++) {
      const order = [...canonicalArms];
      for (let i = order.length - 1; i > 0; i--) {
        const j = Math.floor(rng() * (i + 1));
        [order[i], order[j]] = [order[j], order[i]];
      }
      const pairOrder = order.join('>');
      for (const arm of order) {
        rows.push(await executeOne({ arm, task, runIndex, orderIndex: ++orderIndex, pairOrder, fake, model, timeoutMs, runModel, inspectWorktree }));
      }
    }
  }
  return {
    generatedAt: (now ? now() : new Date()).toISOString(),
    mode: fake ? 'fake' : 'real',
    ...(fake ? { label: 'FAKE — plumbing smoke only, not evidence' } : {}),
    model: fake ? 'fake' : model,
    seed,
    timeoutMs,
    runsPerArm,
    arms: canonicalArms,
    tasks: effectiveTasks.map((t) => ({ id: t.id, category: t.category ?? null })),
    rows,
    aggregates: aggregateRuns(rows, canonicalArms),
    paired: pairedSummary(rows, { seed }),
  };
}

export function formatMarkdown(result) {
  const cell = (v) => (v === null || v === undefined ? 'null' : String(v));
  const lines = [
    `# Worker-guidance ablation run (${result.mode})`,
    '',
    ...((result.label) ? [`**${result.label}**`, ''] : []),
    `- model: \`${result.model}\``,
    `- seed: ${result.seed} · timeoutMs: ${result.timeoutMs} · runsPerArm: ${result.runsPerArm}`,
    `- arms: ${result.arms.join(', ')} · tasks: ${result.tasks.map((t) => t.id).join(', ')}`,
    '',
    '## Rows (one per run)',
    '',
    '| arm | task | run | success | tokensReported | wallMs | costUsd | failureReason |',
    '| --- | --- | --- | --- | --- | --- | --- | --- |',
  ];
  for (const r of result.rows) {
    lines.push(`| ${r.arm} | ${r.taskId} | ${r.runIndex} | ${cell(r.success)} | ${cell(r.tokensReported)} | ${cell(r.wallMs)} | ${cell(r.costUsd)} | ${cell(r.failureReason)} |`);
  }
  lines.push('', '## Pre-registered aggregates', '', '| arm | runs | successes | proportion | Wilson 95% | medianTokensReported (n) | medianWallMs | costUsdSumReported (n, coverage) |', '| --- | --- | --- | --- | --- | --- | --- | --- |');
  for (const a of result.aggregates) {
    lines.push(`| ${a.arm} | ${a.runs} | ${a.successes} | ${cell(a.proportion)} | [${a.wilson95[0].toFixed(4)}, ${a.wilson95[1].toFixed(4)}] | ${cell(a.medianTokensReported)} (${a.nTokensReported}) | ${cell(a.medianWallMs)} | ${cell(a.costUsdSumReported)} (${a.nCostReported}, ${cell(a.costCoverage)}) |`);
  }
  const p = result.paired;
  lines.push(
    '',
    '## Paired (G - M)',
    '',
    `- pairs: ${p.pairs} · G wins: ${p.gWins} · M wins: ${p.mWins} · ties: ${p.ties} · net verified (G-M): ${p.netVerifiedGminusM}`,
    `- cluster-bootstrap 95% for mean paired diff: ${p.bootstrap95 ? `[${p.bootstrap95[0].toFixed(4)}, ${p.bootstrap95[1].toFixed(4)}]` : 'null'} (seed ${p.bootstrap.seed}, ${p.bootstrap.resamples} resamples, cluster=task)`,
    '',
  );
  return `${lines.join('\n')}\n`;
}

export const HELP = `Usage: node evals/ablation-run.mjs [options]
  --fake                    deterministic fake model, zero network (plumbing smoke only)
  --arms m,g                arms to run (protocol default: m,g; aliases plain/guided)
  --runs-per-arm <n>        runs per arm per task (protocol default: 2)
  --tasks bug-01,chg-01     task ids (default: all 12 protocol task ids)
  --model <id>              real model id (default: ${DEFAULT_MODEL})
  --confirm-spend           required for real mode (spend gate)
  --timeout-ms <n>          per-run wall timeout (default: ${DEFAULT_TIMEOUT_MS})
  --seed <n>                pair-order / bootstrap seed (default: 42)
  --output-dir <dir>        report directory (default: evals/reports)
  --output-name <name>      output base name (default: ablation; fake smoke: fake-smoke)
  --manifest <path>         frozen fixture manifest (default: evals/ablation-fixtures/manifest.json)`;

export function parseCliArgs(argv) {
  const o = {
    fake: false, arms: ['M', 'G'], runsPerArm: 2, taskIds: undefined,
    model: DEFAULT_MODEL, confirmSpend: false, timeoutMs: DEFAULT_TIMEOUT_MS, seed: 42,
    manifestPath: DEFAULT_MANIFEST_PATH,
    outputDir: resolve(join(HERE, 'reports')), outputName: undefined,
  };
  const value = (i, name) => {
    if (argv[i + 1] === undefined || argv[i + 1].startsWith('--')) throw new Error(`${name} requires a value`);
    return argv[i + 1];
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    switch (a) {
      case '--fake': o.fake = true; break;
      case '--arms': o.arms = value(i++, a).split(',').map((s) => s.trim()).filter(Boolean); break;
      case '--runs-per-arm': o.runsPerArm = Number(value(i++, a)); break;
      case '--tasks': o.taskIds = value(i++, a).split(',').map((s) => s.trim()).filter(Boolean); break;
      case '--model': o.model = value(i++, a); break;
      case '--confirm-spend': o.confirmSpend = true; break;
      case '--timeout-ms': o.timeoutMs = Number(value(i++, a)); break;
      case '--seed': o.seed = Number(value(i++, a)); break;
      case '--output-dir': o.outputDir = resolve(value(i++, a)); break;
      case '--output-name': o.outputName = value(i++, a); break;
      case '--manifest': o.manifestPath = resolve(value(i++, a)); break;
      case '--help': case '-h': o.help = true; break;
      default: throw new Error(`unknown option: ${a}`);
    }
  }
  o.arms = [...new Set(o.arms.map(canonicalArm))];
  if (!o.arms.length) throw new Error('--arms must name at least one arm');
  if (!Number.isInteger(o.runsPerArm) || o.runsPerArm < 1) throw new Error('--runs-per-arm must be a positive integer');
  if (!Number.isFinite(o.timeoutMs) || o.timeoutMs <= 0) throw new Error('--timeout-ms must be a positive number');
  if (!Number.isFinite(o.seed)) throw new Error('--seed must be a number');
  // Tasks come from the frozen manifest (seed, assignment variables and
  // verifier command included), not the bare DEFAULT_TASKS catalogue.
  let frozenTasks;
  try {
    frozenTasks = loadFrozenTasks({ manifestPath: o.manifestPath });
  } catch (error) {
    throw new Error(`cannot load frozen ablation tasks from manifest ${o.manifestPath}: ${error.message}. Run: node evals/ablation-fixtures/generate.mjs --check`);
  }
  o.taskIds = o.taskIds ?? frozenTasks.map((t) => t.id);
  const byId = new Map(frozenTasks.map((t) => [t.id, t]));
  o.tasks = o.taskIds.map((id) => {
    const task = byId.get(id);
    if (!task) throw new Error(`unknown task id: ${id}. Known: ${[...byId.keys()].join(', ')}`);
    return { ...task };
  });
  if (!o.tasks.length) throw new Error('--tasks must name at least one task');
  o.outputName = o.outputName ?? (o.fake ? 'fake-smoke' : 'ablation');
  return o;
}

async function main(argv) {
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
  let result;
  try {
    result = await runAblation({
      arms: o.arms, runsPerArm: o.runsPerArm, tasks: o.tasks, fake: o.fake,
      model: o.model, confirmSpend: o.confirmSpend, timeoutMs: o.timeoutMs, seed: o.seed,
      manifestPath: o.manifestPath,
    });
  } catch (error) {
    if (error instanceof AblationPreconditionError) {
      process.stderr.write(`error[${error.code}]: ${error.message}\n`);
      return 2;
    }
    process.stderr.write(`error: ${error.message}\n`);
    return 2;
  }
  mkdirSync(o.outputDir, { recursive: true });
  const jsonPath = join(o.outputDir, `${o.outputName}.json`);
  const mdPath = join(o.outputDir, `${o.outputName}.md`);
  writeFileSync(jsonPath, `${JSON.stringify(result, null, 2)}\n`, 'utf8');
  writeFileSync(mdPath, formatMarkdown(result), 'utf8');
  const modeLabel = result.fake ? 'fake' : result.mode;
  process.stdout.write(`ablation (${modeLabel}) · rows ${result.rows.length} · ${result.arms.map((a) => `${a} ${result.aggregates.find((x) => x.arm === a)?.successes ?? 0}/${result.aggregates.find((x) => x.arm === a)?.runs ?? 0}`).join(' ')}\nJSON: ${jsonPath}\nMarkdown: ${mdPath}\n`);
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (err) => { process.stderr.write(`${err.message}\n`); process.exitCode = 2; });
}
