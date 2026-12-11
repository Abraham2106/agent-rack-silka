import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { AblationPreconditionError, buildArmPrompt, loadFrozenTasks, runAblation } from '../evals/ablation-run.mjs';
import {
  FIXTURES_ROOT,
  checkManifest,
  digestTree,
  listTaskIds,
  loadManifest,
  tasksFromManifest,
} from '../evals/ablation-fixtures/manifest.mjs';

const REPO = dirname(dirname(fileURLToPath(import.meta.url)));
const GENERATOR = join(FIXTURES_ROOT, 'generate.mjs');
const MANIFEST = join(FIXTURES_ROOT, 'manifest.json');
const TASK_IDS = ['bug-01', 'bug-02', 'bug-03', 'bug-04', 'chg-01', 'chg-02', 'chg-03', 'chg-04', 'ref-01', 'ref-02', 'ref-03', 'ref-04'];

function tmpDir(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function runNode(args, cwd) {
  return spawnSync(process.execPath, args, { cwd, encoding: 'utf8', timeout: 120000 });
}

function runVerifier(taskId, cwd) {
  return runNode([join(FIXTURES_ROOT, taskId, 'verify.mjs')], cwd);
}

function materialize(taskId, out) {
  const r = runNode([GENERATOR, '--task', taskId, '--out', out], REPO);
  assert.equal(r.status, 0, `generator failed for ${taskId}: ${r.stdout} ${r.stderr}`);
}

// Golden application method (stated for the report): the test initializes
// a temp git repo in the materialized worktree and applies golden.patch
// with `git apply` via child_process.
function applyGolden(taskId, cwd) {
  const init = spawnSync('git', ['init', '-q'], { cwd, encoding: 'utf8' });
  assert.equal(init.status, 0, `git init failed: ${init.stderr}`);
  const applied = spawnSync('git', ['apply', join(FIXTURES_ROOT, taskId, 'golden.patch')], { cwd, encoding: 'utf8' });
  assert.equal(applied.status, 0, `git apply failed for ${taskId}: ${applied.stdout} ${applied.stderr}`);
}

test('frozen fixture set is exactly the 12 pre-registered tasks (4 per category)', () => {
  assert.deepEqual(listTaskIds(), TASK_IDS);
  const manifest = loadManifest(MANIFEST);
  assert.deepEqual(manifest.tasks.map((t) => t.id), TASK_IDS);
  for (const category of ['bug-functional', 'small-change', 'tests-refactor']) {
    assert.equal(manifest.tasks.filter((t) => t.category === category).length, 4, category);
  }
  assert.equal(manifest.protocolSourceSha, 'f3f021535d374f936e57899a3fa044938d135f3d');
  assert.equal(manifest.benchmarkHarnessFile, 'scripts/benchmark/run.mjs');
  assert.equal(
    manifest.benchmarkHarnessDigest,
    createHash('sha256').update(readFileSync(join(REPO, 'scripts', 'benchmark', 'run.mjs'))).digest('hex'),
    'benchmarkHarnessDigest must be the sha256 of the actual harness file',
  );
  assert.equal(manifest.plannedModelId, 'opencode/hy4-flash-free');
  assert.equal(manifest.runsPerArmPerTask, 2);
  assert.equal(manifest.orderSeed, 42);
  assert.equal(manifest.timeoutMs, 900000);
  for (const taskId of TASK_IDS) {
    assert.ok(existsSync(join(FIXTURES_ROOT, taskId, 'task.json')), `${taskId} task.json`);
    assert.ok(existsSync(join(FIXTURES_ROOT, taskId, 'verify.mjs')), `${taskId} verify.mjs`);
    assert.ok(existsSync(join(FIXTURES_ROOT, taskId, 'golden.patch')), `${taskId} golden.patch`);
    assert.ok(existsSync(join(FIXTURES_ROOT, taskId, 'seed')), `${taskId} seed/`);
  }
});

test('manifest prompt digests are rendered through the runner prompt builder', () => {
  const manifest = loadManifest(MANIFEST);
  const sha = (s) => createHash('sha256').update(s, 'utf8').digest('hex');
  for (const task of loadFrozenTasks()) {
    const entry = manifest.tasks.find((t) => t.id === task.id);
    assert.ok(entry, task.id);
    assert.equal(entry.mPromptDigest, sha(buildArmPrompt('M', task)), `${task.id} M prompt digest`);
    assert.equal(entry.gPromptDigest, sha(buildArmPrompt('G', task)), `${task.id} G prompt digest`);
    assert.notEqual(entry.mPromptDigest, entry.gPromptDigest, `${task.id} M/G prompts must differ`);
    assert.ok(buildArmPrompt('G', task).startsWith(buildArmPrompt('M', task)), `${task.id} G = M + appendix`);
  }
});

for (const taskId of TASK_IDS) {
  test(`${taskId}: seed fails verifier, golden patch passes verifier`, (t) => {
    const dir = tmpDir(t, `ablation-fixture-${taskId}-`);
    const work = join(dir, 'work');
    materialize(taskId, work);

    const seedRun = runVerifier(taskId, work);
    assert.notEqual(seedRun.status, 0, `${taskId} verifier must fail on the untouched seed`);

    applyGolden(taskId, work);
    const goldenRun = runVerifier(taskId, work);
    assert.equal(
      goldenRun.status,
      0,
      `${taskId} verifier must pass after golden patch:\n${goldenRun.stdout ?? ''}\n${goldenRun.stderr ?? ''}`,
    );
  });
}

test('generator determinism: two generations are byte-identical by content digest', (t) => {
  const dir = tmpDir(t, 'ablation-determinism-');
  const digests = [];
  for (const name of ['one', 'two']) {
    const out = join(dir, name);
    materialize('bug-04', out);
    digests.push(digestTree(out));
    // Raw byte comparison as well as the digest.
    const bytes = readFileSync(join(out, 'src', 'csv.mjs'));
    assert.ok(bytes.equals(readFileSync(join(dir, 'one', 'src', 'csv.mjs'))), `${name} seed bytes differ`);
  }
  assert.equal(digests[0], digests[1]);
});

test('generator --all materializes 12 task worktrees without evaluator files', (t) => {
  const dir = tmpDir(t, 'ablation-all-');
  const out = join(dir, 'all');
  const r = runNode([GENERATOR, '--all', '--out', out], REPO);
  assert.equal(r.status, 0, `${r.stdout} ${r.stderr}`);
  for (const taskId of TASK_IDS) {
    assert.ok(existsSync(join(out, taskId, 'assignment.json')), `${taskId} assignment.json`);
    assert.ok(!existsSync(join(out, taskId, 'golden.patch')), `${taskId} golden leaked`);
    assert.ok(!existsSync(join(out, taskId, 'verify.mjs')), `${taskId} verifier leaked`);
  }
});

test('manifest check passes on the committed manifest and fails on a tampered temp copy', (t) => {
  const okRun = runNode([GENERATOR, '--check'], REPO);
  assert.equal(okRun.status, 0, `${okRun.stdout} ${okRun.stderr}`);
  assert.equal(checkManifest({ promptBuilder: buildArmPrompt }).ok, true);

  const dir = tmpDir(t, 'ablation-tamper-');
  const tamperedPath = join(dir, 'manifest.json');
  const tampered = loadManifest(MANIFEST);
  tampered.tasks[0].seedDigest = '0'.repeat(64);
  tampered.timeoutMs = 123;
  tampered.benchmarkHarnessDigest = '0'.repeat(64);
  writeFileSync(tamperedPath, `${JSON.stringify(tampered, null, 2)}\n`, 'utf8');

  const badRun = runNode([GENERATOR, '--check', '--manifest', tamperedPath], REPO);
  assert.notEqual(badRun.status, 0, 'tampered manifest must fail --check');
  const result = checkManifest({ manifestPath: tamperedPath, promptBuilder: buildArmPrompt });
  assert.equal(result.ok, false);
  assert.ok(result.drifts.some((d) => d.includes('bug-01 seedDigest')), result.drifts.join('; '));
  assert.ok(result.drifts.some((d) => d.includes('timeoutMs')), result.drifts.join('; '));
  assert.ok(result.drifts.some((d) => d.includes('benchmarkHarnessDigest')), result.drifts.join('; '));
});

test('runner refuses a drifted manifest in real mode (precondition error, model never called)', async (t) => {
  const dir = tmpDir(t, 'ablation-drift-');
  const tamperedPath = join(dir, 'manifest.json');
  const tampered = loadManifest(MANIFEST);
  tampered.tasks.find((x) => x.id === 'chg-02').verifierDigest = 'f'.repeat(64);
  writeFileSync(tamperedPath, `${JSON.stringify(tampered, null, 2)}\n`, 'utf8');

  let modelCalled = false;
  await assert.rejects(
    runAblation({
      fake: false,
      tasks: tasksFromManifest(tampered),
      manifestPath: tamperedPath,
      runsPerArm: 1,
      arms: ['M'],
      model: 'opencode/hy4-flash-free',
      confirmSpend: true,
      cliCheck: () => true,
      runModel: async () => { modelCalled = true; return { stdout: '', code: 0, timedOut: false }; },
    }),
    (e) => e instanceof AblationPreconditionError && e.code === 'ablation-precondition' && /manifest drift/.test(e.message),
  );
  assert.equal(modelCalled, false, 'no model run may start on manifest drift');
});

function listFiles(root) {
  const out = [];
  const walk = (d, rel) => {
    for (const name of readdirSync(d)) {
      const childRel = rel ? `${rel}/${name}` : name;
      const full = join(d, name);
      if (statSync(full).isDirectory()) walk(full, childRel);
      else out.push(childRel);
    }
  };
  walk(root, '');
  return out.sort();
}

test('golden and verifier files never enter a run worktree (fake mode inspection)', async () => {
  const seen = [];
  const tasks = loadFrozenTasks().filter((x) => ['bug-01', 'ref-03'].includes(x.id));
  const result = await runAblation({
    fake: true,
    tasks,
    runsPerArm: 1,
    arms: ['M'],
    seed: 42,
    inspectWorktree: ({ dir, task }) => {
      seen.push({ taskId: task.id, files: listFiles(dir) });
    },
  });
  assert.equal(result.rows.length, 2);
  assert.equal(seen.length, 2);
  for (const entry of seen) {
    assert.ok(entry.files.includes('assignment.json'), `${entry.taskId} assignment missing`);
    assert.ok(!entry.files.some((f) => f.endsWith('golden.patch')), `${entry.taskId} golden leaked: ${entry.files}`);
    assert.ok(!entry.files.some((f) => f.endsWith('verify.mjs')), `${entry.taskId} verifier leaked: ${entry.files}`);
    assert.ok(!entry.files.some((f) => f.includes('manifest.json')), `${entry.taskId} manifest leaked`);
  }
  assert.ok(seen.find((s) => s.taskId === 'bug-01').files.includes('src/percent.mjs'));
  assert.ok(seen.find((s) => s.taskId === 'ref-03').files.includes('src/temperature.mjs'));
});
