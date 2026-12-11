// Frozen fixture manifest utilities for the worker-guidance ablation
// (TRIAGE-D2-FIXTURE-FREEZE).
//
// Digest definition (stated here and frozen in manifest.json):
// - Tree/seed digest: sha256 hex over, for each file sorted ascending by
//   relative POSIX path, utf8(relativePath) || 0x00 || fileBytes || 0x00.
//   Directory entries and mtimes are excluded, so two generations with the
//   same content have the same digest regardless of write times.
// - Single-file digest: sha256 hex of the raw file bytes.
// - Prompt digest: sha256 hex of the utf8 bytes of the rendered prompt,
//   rendered through the runner's own buildArmPrompt (passed in by callers
//   so this module never imports the runner and stays cycle-free).
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const FIXTURES_ROOT = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_MANIFEST_PATH = join(FIXTURES_ROOT, 'manifest.json');
export const RUNNER_PATH = resolve(join(FIXTURES_ROOT, '..', 'ablation-run.mjs'));
export const BENCHMARK_HARNESS_PATH = resolve(join(FIXTURES_ROOT, '..', '..', 'scripts', 'benchmark', 'run.mjs'));

export const PROTOCOL_SOURCE_SHA = 'f3f021535d374f936e57899a3fa044938d135f3d';
export const PLANNED_MODEL_ID = 'opencode/hy4-flash-free';
export const RUNS_PER_ARM_PER_TASK = 2;
export const ORDER_SEED = 42;
export const TIMEOUT_MS = 900000;
export const FREEZE_DATE = '2026-12-10';

export const DIGEST_DEFINITION =
  'tree digest: sha256 hex over files sorted ascending by relative POSIX path, each contributing utf8(path) || 0x00 || fileBytes || 0x00 (directory entries and mtimes excluded); single-file digest: sha256 hex of raw bytes; prompt digest: sha256 hex of utf8 prompt bytes';

export function digestBytes(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

export function digestEntries(entries) {
  const sorted = [...entries].sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));
  const hash = createHash('sha256');
  for (const entry of sorted) {
    hash.update(entry.relPath, 'utf8');
    hash.update(Buffer.from([0]));
    hash.update(entry.bytes);
    hash.update(Buffer.from([0]));
  }
  return hash.digest('hex');
}

function toPosix(p) {
  return p.split('\\').join('/');
}

/** Recursively list files under rootDir as sorted relative POSIX paths. */
export function listTreeFiles(rootDir) {
  const out = [];
  const walk = (dir) => {
    const names = readdirSync(dir).sort();
    for (const name of names) {
      const full = join(dir, name);
      if (statSync(full).isDirectory()) walk(full);
      else out.push(toPosix(full.slice(rootDir.length).replace(/^[/\\]/, '')));
    }
  };
  if (existsSync(rootDir)) walk(rootDir);
  return out.sort();
}

export function readTreeEntries(rootDir) {
  return listTreeFiles(rootDir).map((relPath) => ({
    relPath,
    bytes: readFileSync(join(rootDir, ...relPath.split('/'))),
  }));
}

export function digestTree(rootDir) {
  return digestEntries(readTreeEntries(rootDir));
}

export function digestFile(filePath) {
  return digestBytes(readFileSync(filePath));
}

/** Task ids that have a frozen spec (task.json) under fixturesRoot, sorted. */
export function listTaskIds(fixturesRoot = FIXTURES_ROOT) {
  if (!existsSync(fixturesRoot)) return [];
  return readdirSync(fixturesRoot, { withFileTypes: true })
    .filter((d) => d.isDirectory() && existsSync(join(fixturesRoot, d.name, 'task.json')))
    .map((d) => d.name)
    .sort();
}

export function readTaskSpec(taskId, fixturesRoot = FIXTURES_ROOT) {
  const specPath = join(fixturesRoot, taskId, 'task.json');
  const spec = JSON.parse(readFileSync(specPath, 'utf8'));
  if (spec.id !== taskId) throw new Error(`task spec at ${specPath} has id ${spec.id}, expected ${taskId}`);
  for (const field of ['category', 'goal']) {
    if (!spec[field]) throw new Error(`task spec ${taskId} is missing ${field}`);
  }
  return spec;
}

/** Runner-shaped task object for one frozen spec. */
export function taskFromSpec(spec, { fixturesRoot = FIXTURES_ROOT, manifestEntry = null } = {}) {
  const verifierFile = manifestEntry?.verifierFile ?? 'verify.mjs';
  const verifierAbs = join(fixturesRoot, spec.id, verifierFile);
  return {
    id: spec.id,
    category: spec.category,
    title: spec.goal,
    goal: spec.goal,
    acceptanceCriterion: spec.acceptanceCriterion,
    environment: spec.environment,
    closingFormat: spec.closingFormat,
    verify: `node "${verifierAbs}"`,
    verifierPath: verifierAbs,
    seedDir: join(fixturesRoot, spec.id, 'seed'),
    fixtureId: spec.id,
    frozen: true,
  };
}

export function assignmentText(spec) {
  return {
    id: spec.id,
    category: spec.category,
    goal: spec.goal,
    acceptanceCriterion: spec.acceptanceCriterion ?? null,
    environment: spec.environment ?? null,
    closingFormat: spec.closingFormat ?? null,
  };
}

/**
 * Materialize a task worktree into outDir deterministically: seed files
 * (sorted) plus assignment.json. Golden patches and verifier scripts are
 * evaluator material and are never copied. Returns sorted relative paths
 * written.
 */
export function materializeTask(specOrId, outDir, { fixturesRoot = FIXTURES_ROOT } = {}) {
  const spec = typeof specOrId === 'string' ? readTaskSpec(specOrId, fixturesRoot) : specOrId;
  const seedDir = join(fixturesRoot, spec.id, 'seed');
  const entries = readTreeEntries(seedDir);
  const assignmentRel = 'assignment.json';
  if (entries.some((e) => e.relPath === assignmentRel)) {
    throw new Error(`task ${spec.id} seed already contains ${assignmentRel}; refusing to overwrite it`);
  }
  entries.push({
    relPath: assignmentRel,
    bytes: Buffer.from(`${JSON.stringify(assignmentText(spec), null, 2)}\n`, 'utf8'),
  });
  entries.sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));
  mkdirSync(outDir, { recursive: true });
  const written = [];
  for (const entry of entries) {
    const dest = join(outDir, ...entry.relPath.split('/'));
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, entry.bytes);
    written.push(entry.relPath);
  }
  return written;
}

export function loadManifest(manifestPath = DEFAULT_MANIFEST_PATH) {
  return JSON.parse(readFileSync(manifestPath, 'utf8'));
}

export function tasksFromManifest(manifest, { fixturesRoot = FIXTURES_ROOT } = {}) {
  const byId = new Map((manifest.tasks ?? []).map((t) => [t.id, t]));
  return listTaskIds(fixturesRoot).map((id) => taskFromSpec(readTaskSpec(id, fixturesRoot), {
    fixturesRoot,
    manifestEntry: byId.get(id) ?? null,
  }));
}

export function loadFrozenTasks({ manifestPath = DEFAULT_MANIFEST_PATH, fixturesRoot = FIXTURES_ROOT } = {}) {
  return tasksFromManifest(loadManifest(manifestPath), { fixturesRoot });
}

function computeTaskDigests(taskId, { fixturesRoot, promptBuilder }) {
  const spec = readTaskSpec(taskId, fixturesRoot);
  const task = taskFromSpec(spec, { fixturesRoot });
  const base = join(fixturesRoot, taskId);
  const entry = {
    id: taskId,
    category: spec.category,
    seedPath: 'seed',
    verifierFile: 'verify.mjs',
    goldenFile: 'golden.patch',
    seedDigest: digestTree(join(base, 'seed')),
    verifierDigest: digestFile(join(base, 'verify.mjs')),
    goldenDigest: digestFile(join(base, 'golden.patch')),
    mPromptDigest: null,
    gPromptDigest: null,
  };
  if (promptBuilder) {
    entry.mPromptDigest = digestBytes(Buffer.from(promptBuilder('M', task), 'utf8'));
    entry.gPromptDigest = digestBytes(Buffer.from(promptBuilder('G', task), 'utf8'));
  }
  return entry;
}

/**
 * Build the freeze manifest object from the fixture specs on disk.
 * promptBuilder must be the runner's buildArmPrompt so prompt digests are
 * digests of exactly what the runner renders.
 */
export function buildManifest({
  fixturesRoot = FIXTURES_ROOT,
  promptBuilder = null,
  runnerPath = RUNNER_PATH,
  benchmarkHarnessPath = BENCHMARK_HARNESS_PATH,
  freezeDate = FREEZE_DATE,
} = {}) {
  return {
    version: 1,
    freezeDate,
    protocolSourceSha: PROTOCOL_SOURCE_SHA,
    runnerFile: 'evals/ablation-run.mjs',
    runnerDigest: digestFile(runnerPath),
    benchmarkHarnessFile: 'scripts/benchmark/run.mjs',
    benchmarkHarnessDigest: digestFile(benchmarkHarnessPath),
    plannedModelId: PLANNED_MODEL_ID,
    runsPerArmPerTask: RUNS_PER_ARM_PER_TASK,
    orderSeed: ORDER_SEED,
    timeoutMs: TIMEOUT_MS,
    digestDefinition: DIGEST_DEFINITION,
    tasks: listTaskIds(fixturesRoot).map((id) => computeTaskDigests(id, { fixturesRoot, promptBuilder })),
  };
}

const TOP_LEVEL_FIELDS = [
  'version', 'freezeDate', 'protocolSourceSha', 'runnerFile', 'runnerDigest',
  'benchmarkHarnessFile', 'benchmarkHarnessDigest',
  'plannedModelId', 'runsPerArmPerTask', 'orderSeed', 'timeoutMs', 'digestDefinition',
];

/**
 * Recompute every frozen digest and compare against a manifest. Returns
 * { ok, drifts } where drifts names each mismatching field. fixturesRoot
 * defaults to the committed fixtures directory (not the manifest's own
 * directory) so a manifest copy tampered with in a temp dir is still
 * checked against the real fixture files.
 */
export function checkManifest({
  manifestPath = DEFAULT_MANIFEST_PATH,
  manifest = null,
  fixturesRoot = FIXTURES_ROOT,
  promptBuilder = null,
  runnerPath = RUNNER_PATH,
  benchmarkHarnessPath = BENCHMARK_HARNESS_PATH,
} = {}) {
  const drifts = [];
  let actual;
  try {
    actual = manifest ?? loadManifest(manifestPath);
  } catch (error) {
    return { ok: false, drifts: [`manifest unreadable: ${error.message}`] };
  }
  let expected;
  try {
    expected = buildManifest({ fixturesRoot, promptBuilder, runnerPath, benchmarkHarnessPath, freezeDate: actual.freezeDate ?? FREEZE_DATE });
  } catch (error) {
    return { ok: false, drifts: [`fixture recomputation failed: ${error.message}`] };
  }
  for (const field of TOP_LEVEL_FIELDS) {
    if (actual[field] !== expected[field]) {
      drifts.push(`top-level ${field}: manifest=${JSON.stringify(actual[field])} recomputed=${JSON.stringify(expected[field])}`);
    }
  }
  const actualById = new Map((actual.tasks ?? []).map((t) => [t.id, t]));
  const expectedById = new Map(expected.tasks.map((t) => [t.id, t]));
  for (const id of expectedById.keys()) {
    if (!actualById.has(id)) drifts.push(`task ${id}: missing from manifest`);
  }
  for (const id of actualById.keys()) {
    if (!expectedById.has(id)) drifts.push(`task ${id}: present in manifest but no frozen fixture on disk`);
  }
  for (const [id, exp] of expectedById) {
    const act = actualById.get(id);
    if (!act) continue;
    for (const field of Object.keys(exp)) {
      if (act[field] !== exp[field]) {
        drifts.push(`task ${id} ${field}: manifest=${JSON.stringify(act[field])} recomputed=${JSON.stringify(exp[field])}`);
      }
    }
    for (const field of Object.keys(act)) {
      if (!(field in exp)) drifts.push(`task ${id} ${field}: unexpected manifest field`);
    }
  }
  return { ok: drifts.length === 0, drifts, expected, actual };
}
