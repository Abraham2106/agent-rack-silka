import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import {
  isolatedOpencodeConfig,
  killTreeArgs,
  opencodeInvocation,
  repoTouched,
  restoreRepo,
  runBenchmark,
  runLimits,
  runProcess,
  OPENCODE_TIMEOUT_MS,
} from '../scripts/benchmark/run.mjs';
import { writeReport } from '../scripts/benchmark/report.mjs';

function tmp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/** Temporary repo git with a commit: the "main repo" of the test. */
function tempRepo() {
  const dir = tmp('silka-bench-test-repo-');
  const git = (...args) => spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
  git('init', '-q');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'user.name', 'test');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'uno\n');
  git('add', '.');
  git('commit', '-q', '-m', 'inicio');
  return { dir, commit: git('rev-parse', 'HEAD').stdout.trim() };
}

test('processes: taskkill closes the full tree of the Node PID', () => {
  assert.deepEqual(killTreeArgs(4321), ['/PID', '4321', '/T', '/F']);
});

/** Fake child mirroring opencode 1.19.6 `run`: emits output only after stdin EOF. */
function writeEofGatedFake(dir) {
  const script = path.join(dir, 'eof-gated-fake.mjs');
  fs.writeFileSync(script, [
    'const chunks = [];',
    "process.stdin.on('data', (d) => chunks.push(d));",
    "process.stdin.on('end', () => {",
    "  process.stdout.write(JSON.stringify({ argv: process.argv.slice(2), stdin: Buffer.concat(chunks).toString('utf8') }));",
    '});',
    '',
  ].join('\n'), 'utf8');
  return script;
}

test('processes: runProcess ends stdin after writing input so an EOF-gated child completes', async () => {
  const dir = tmp('silka-bench-test-eof-');
  try {
    const script = writeEofGatedFake(dir);
    const payload = 'payload-ñ-123\nsecond line';
    const run = await runProcess(`node "${script}" gated-arg`, { timeoutMs: 3000, input: payload });
    assert.equal(run.timedOut, false, 'EOF-gated child must not hit the timeout');
    assert.equal(run.status, 0);
    const seen = JSON.parse(run.stdout);
    assert.equal(seen.stdin, payload, 'stdin received byte-identical content');
    assert.deepEqual(seen.argv, ['gated-arg'], 'argv intact');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('processes: runProcess with no stdin input still ends stdin cleanly', async () => {
  const dir = tmp('silka-bench-test-eof-');
  try {
    const script = writeEofGatedFake(dir);
    const run = await runProcess(`node "${script}"`, { timeoutMs: 3000 });
    assert.equal(run.timedOut, false);
    assert.equal(run.status, 0);
    assert.equal(JSON.parse(run.stdout).stdin, '');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('processes: runProcess ending stdin for an already-exited child does not throw', async () => {
  const dir = tmp('silka-bench-test-eof-');
  try {
    const script = path.join(dir, 'exit-now-fake.mjs');
    fs.writeFileSync(script, 'process.exit(0);\n', 'utf8');
    const run = await runProcess(`node "${script}"`, { timeoutMs: 3000, input: 'x'.repeat(100000) });
    assert.equal(run.timedOut, false);
    assert.equal(run.status, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('processes: runProcess timeout kill still works when the child ignores EOF and hangs', async () => {
  const dir = tmp('silka-bench-test-eof-');
  try {
    const script = path.join(dir, 'hang-fake.mjs');
    fs.writeFileSync(script, [
      "process.stdin.on('end', () => {});",
      'setInterval(() => {}, 1000);',
      '',
    ].join('\n'), 'utf8');
    const run = await runProcess(`node "${script}"`, { timeoutMs: 900, input: 'ignored' });
    assert.equal(run.timedOut, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('OpenCode: solo path includes --standalone only when the CLI help advertises it', () => {
  const withoutFlag = opencodeInvocation({
    model: 'opencode/hy4-flash-free', silka: false, title: 'bench-T1-solo', prompt: 'Hola "mundo"', configDir: '/cfg',
    helpRunner: () => 'opencode run [message..]\nOptions:\n  -m, --model  model to use\n',
  });
  assert.doesNotMatch(withoutFlag.cmd, /--standalone/);
  assert.equal(
    withoutFlag.cmd,
    'opencode run --format json --auto --title "bench-T1-solo" -m opencode/hy4-flash-free "Hola \\"mundo\\""',
  );

  const withFlag = opencodeInvocation({
    model: 'opencode/hy4-flash-free', silka: false, title: 'bench-T1-solo', prompt: 'Hola "mundo"', configDir: '/cfg',
    helpRunner: () => 'Options:\n      --standalone  run without the background service\n',
  });
  assert.equal(
    withFlag.cmd,
    'opencode run --format json --auto --standalone --title "bench-T1-solo" -m opencode/hy4-flash-free "Hola \\"mundo\\""',
    '--standalone stays in its historical position when supported',
  );
  for (const inv of [withoutFlag, withFlag]) {
    assert.match(inv.cmd, /-m opencode\/hy4-flash-free/);
    assert.match(inv.cmd, /"Hola \\"mundo\\""/, 'las comillas del prompt se escapan');
    assert.equal(inv.env.XDG_CONFIG_HOME, '/cfg');
    assert.equal(inv.mode, 'standalone-config-aislada');
  }
});

test('OpenCode: --standalone detection runs at most once per help runner (cached per process)', () => {
  let calls = 0;
  const helpRunner = () => { calls += 1; return '--standalone\n'; };
  const base = { model: 'opencode/hy4-flash-free', silka: false, title: 'bench-T1-solo', prompt: 'x', configDir: '/cfg', helpRunner };
  opencodeInvocation(base);
  opencodeInvocation(base);
  opencodeInvocation({ ...base, title: 'bench-T2-solo' });
  assert.equal(calls, 1);
});

test('OpenCode: detection failure (help unobtainable or throwing) omits --standalone', () => {
  const throwing = opencodeInvocation({
    model: 'opencode/hy4-flash-free', silka: false, title: 'bench-T1-solo', prompt: 'x', configDir: '/cfg',
    helpRunner: () => { throw new Error('spawn failed'); },
  });
  assert.doesNotMatch(throwing.cmd, /--standalone/);
  const empty = opencodeInvocation({
    model: 'opencode/hy4-flash-free', silka: false, title: 'bench-T1-solo', prompt: 'x', configDir: '/cfg',
    helpRunner: () => '',
  });
  assert.doesNotMatch(empty.cmd, /--standalone/);
});

test('OpenCode: the Silka path uses the global service (without --standalone, without an isolated config)', () => {
  let calls = 0;
  const helpRunner = () => { calls += 1; return '--standalone\n'; };
  const inv = opencodeInvocation({ model: 'opencode/hy4-flash-free', silka: true, title: 'bench-T1-silka', prompt: 'x', helpRunner });
  assert.doesNotMatch(inv.cmd, /--standalone/);
  assert.equal(calls, 0, 'the Silka path must not probe for --standalone');
  assert.equal(inv.env.XDG_CONFIG_HOME, process.env.XDG_CONFIG_HOME);
  assert.equal(inv.mode, 'servicio-global');
});

test('OpenCode: the isolated config does not have MCP and lives outside the user config', () => {
  const root = isolatedOpencodeConfig();
  try {
    const file = path.join(root, 'opencode', 'opencode.json');
    const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.deepEqual(cfg.mcp, {});
    assert.equal(fs.existsSync(path.join(root, 'opencode', 'AGENTS.md')), false, 'there is no global AGENTS.md');
    assert.ok(path.basename(root).startsWith('silka-bench-cfg-'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('save: a unchanged repo is not touched; with a new file yes, and restoreRepo leaves it clean with patch', () => {
  const { dir } = tempRepo();
  try {
    assert.equal(repoTouched(dir), false);
    fs.writeFileSync(path.join(dir, 'nuevo.txt'), 'agente\n');
    assert.equal(repoTouched(dir), true);
    const patch = path.join(tmp('silka-bench-test-patch-'), 'p.patch');
    restoreRepo(dir, patch);
    assert.equal(repoTouched(dir), false);
    assert.equal(fs.existsSync(path.join(dir, 'nuevo.txt')), false);
    assert.match(fs.readFileSync(patch, 'utf8'), /nuevo\.txt/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('guard: if the agent writes on the main repo, the task is invalid and without quality', async () => {
  const { dir: repo, commit } = tempRepo();
  const work = tmp('silka-bench-test-work-');
  const task = { id: 'TX', title: 't', alcance: 'a', entregable: 'e', permitidos: ['a.txt'], verify: 'exit 0' };
  try {
    const runners = {
      // It simulates an agent who writes on the main repo instead of on his worktree.
      solo: async () => { fs.writeFileSync(path.join(repo, 'fuera.txt'), 'x\n'); return { stdout: '', verify: true, changedFiles: [] }; },
      silka: async () => ({ stdout: '', verify: true, changedFiles: [] }),
    };
    const r = await runBenchmark({
      commit, tasks: [task], tasksHash: 'h', runners,
      workdirFor: async () => ({ dir: work, cleanup: async () => {} }),
      now: new Date('2026-11-22T12:00:00Z'), repo,
    });
    const inv = r.solo[0];
    assert.match(inv.invalid, /main repo was left with changes/);
    assert.equal(inv.quality.verify, null, 'quality of an invalid task does not count');
    assert.equal(repoTouched(repo), false, 'the main repo stays clean');
    assert.equal(r.silka[0].invalid, undefined, 'the other task stays valid');
    assert.equal(r.silka[0].quality.verify, true);
    const patch = inv.invalid.match(/guardado en (.+)\)$/)?.[1];
    if (patch && fs.existsSync(patch)) fs.rmSync(patch, { force: true });
    assert.match(r.markdown, /Invalid tasks/);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(work, { recursive: true, force: true });
  }
});

test('limits: invalid tasks and time limits are stated in the report', () => {
  const lines = runLimits([
    { taskId: 'T1', path: 'solo', invalid: 'x' },
    { taskId: 'T2', path: 'silka', timedOut: true },
    { taskId: 'T3', path: 'solo' },
  ]);
  assert.equal(lines.length, 2);
  assert.match(lines[0], /T1 \(solo\)/);
  assert.match(lines[1], new RegExp(`${OPENCODE_TIMEOUT_MS / 60000}-minute timeout`));
  assert.deepEqual(runLimits([{ taskId: 'T1', path: 'solo' }]), []);
});

test('report: never overwrite a report of the same day', () => {
  const dir = tmp('silka-bench-test-reports-');
  try {
    const a = writeReport(dir, '2026-11-22', 'primero');
    const b = writeReport(dir, '2026-11-22', 'segundo');
    assert.equal(path.basename(a), '2026-11-22.md');
    assert.equal(path.basename(b), '2026-11-22-2.md');
    assert.equal(fs.readFileSync(a, 'utf8'), 'primero');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
