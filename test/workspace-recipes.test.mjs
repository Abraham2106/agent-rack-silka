// Escenarios de openspec/changes/workspace-recipes/specs/isolated-tasks/spec.md (WR-01 a WR-05).
// Windows's live server (WR-04) use real processes and only run in win32.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createTaskManager } from '../src/silka/tasks/manager.mjs';
import { createTaskWorktree, removeTaskWorktree, } from '../src/silka/tasks/worktree.mjs';
import { allocatePorts, portsAreFree, releasePorts } from '../src/silka/tasks/ports.mjs';
import {
  commandsFor,
  expandCommand,
  pickVariant,
  readRecipe,
  shellInvocation,
  validateRecipe,
  workspaceEnv,
} from '../src/silka/tasks/recipe.mjs';
import { copyWorkspaceFiles, startWorkspaceRun, stopWorkspaceRun, isPidAlive } from '../src/silka/tasks/workspace.mjs';
import { spawnShellCommand } from '../src/silka/tasks/verify.mjs';

const WIN = process.platform === 'win32';
const OK = 'node -e "process.exit(0)"';

function initRepo(gitignore = '') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-wr-'));
  const git = (...args) => spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
  git('init', '-b', 'main');
  git('config', 'user.email', 't@example.com');
  git('config', 'user.name', 'test');
  fs.writeFileSync(path.join(dir, 'README.md'), 'base\n');
  if (gitignore) fs.writeFileSync(path.join(dir, '.gitignore'), gitignore);
  git('add', '-A');
  git('commit', '-m', 'base');
  return dir;
}

function headCommit(repo) {
  return spawnSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).stdout.trim();
}

function baseTask(overrides = {}) {
  return { title: 't', scope: 'src/', deliver: 'x', verify: OK, ...overrides };
}

function writeRecipe(repo, recipe) {
  fs.writeFileSync(path.join(repo, 'silka.json'), `${JSON.stringify(recipe, null, 2)}\n`);
}

// Wait for condition; the time limit is slit because it only runs out if something really doesn't happen.
// (under load, a node server takes several seconds to listen).
async function waitFor(fn, ms = 60_000) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (fn()) return true;
    await new Promise((r) => setTimeout(r, 150));
  }
  return false;
}

/** System-free ephemeral port: No fixed ranges that another suite may be using. */
function ephemeralPort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

// --- WR-01: recipe scheme and variants ------------------------------------------------

test('WR-01: the valid recipe is normalized and the scheme rejects what does not fit', () => {
  const ok = validateRecipe({
    setup: { win: 'npm ci', posix: ['npm ci', 'npm run build'] },
    run: { dev: 'npm run dev' },
    archive: 'node scripts/cleanup.mjs',
    copy: ['.env*'],
    ports: 4,
    runMode: 'exclusive',
    shell: 'bash',
  });
  assert.deepEqual(ok.errors, []);
  assert.equal(ok.recipe.ports, 4);
  assert.equal(ok.recipe.runMode, 'exclusive');

  const defaults = validateRecipe({});
  assert.equal(defaults.recipe.ports, 10, 'por defecto 10 puertos por tarea');
  assert.equal(defaults.recipe.runMode, 'concurrent');

  const bad = validateRecipe({ runmode: 'exclusive', ports: 0, shell: 'zsh', run: { 'mal nombre': 'x' }, setup: { mac: 'x' } });
  assert.ok(bad.errors.some((e) => /unknown key: runmode/.test(e)));
  assert.ok(bad.errors.some((e) => /ports/.test(e)));
  assert.ok(bad.errors.some((e) => /shell/.test(e)));
  assert.ok(bad.errors.some((e) => /invalid name/.test(e)));
  assert.ok(bad.errors.some((e) => /variantes desconocidas/.test(e)));
  assert.equal(bad.recipe, null);
});

test('automaticMemory is a strict optional boolean and preserves the existing default', () => {
  assert.equal(validateRecipe({}).recipe.automaticMemory, true);
  assert.equal(validateRecipe({ automaticMemory: false }).recipe.automaticMemory, false);
  assert.equal(validateRecipe({ automaticMemory: true }).recipe.automaticMemory, true);
  for (const value of ['false', 0, null]) {
    const result = validateRecipe({ automaticMemory: value });
    assert.equal(result.recipe, null);
    assert.match(result.errors.join(' '), /automaticMemory/);
  }
});

test('WR-01: a non-stop silka.json is not ignored in silence', () => {
  const repo = initRepo();
  fs.writeFileSync(path.join(repo, 'silka.json'), '{ no es json');
  const r = readRecipe(repo);
  assert.equal(r.present, true);
  assert.equal(r.recipe, null);
  assert.match(r.errors[0], /is not valid JSON/);
  assert.equal(readRecipe(initRepo()).present, false, 'sin archivo, comportamiento de antes');
});

test('WR-01: variants are chosen by platform and expandCommand replaces ${NAME}', () => {
  assert.equal(pickVariant({ win: 'a', posix: 'b' }, 'win32'), 'a');
  assert.equal(pickVariant({ win: 'a', posix: 'b' }, 'linux'), 'b');
  assert.equal(pickVariant({ win: 'a' }, 'linux'), null, 'sin variante posix no hay comando');
  assert.deepEqual(commandsFor(['x', ' ', 'y'], 'linux'), ['x', 'y']);
  assert.equal(expandCommand('echo ${SILKA_PORT} ${OTRO}', { SILKA_PORT: '19000' }), 'echo 19000 ${OTRO}');
});

test('WR-01: each declared shell is built with its executable', () => {
  assert.equal(shellInvocation('cmd', 'echo hola', 'win32').file, 'cmd.exe');
  assert.equal(shellInvocation('cmd', 'echo hola', 'win32').verbatim, true);
  assert.throws(() => shellInvocation('cmd', 'echo', 'linux'), /solo existe en Windows/);
  assert.equal(shellInvocation('bash', 'echo', 'linux').file, 'bash');
});

test('WR-01: the same command with ${SILKA_PORT} gives the same output in each shell', { skip: !WIN && 'shells de Windows' }, async () => {
  const repo = initRepo();
  const env = { SILKA_PORT: '19123' };
  const shells = ['cmd', 'pwsh'];
  const bashFound = spawnSync('where.exe', ['git'], { encoding: 'utf8' }).stdout.includes('Git');
  if (bashFound) shells.push('bash');
  for (const shell of shells) {
    // Node and not `echo`: in pwsh, `echo a b` prints two lines; with no output is the same in the three.
    const r = spawnShellCommand(repo, `node -e "console.log('puerto \${SILKA_PORT}')"`, { shell, env, timeoutMs: 30_000 });
    assert.equal(r.status, 0, `${shell}: ${r.stderr}`);
    assert.match(String(r.stdout), /puerto 19123/, `${shell} expande la variable`);
  }
});

// --- WR-02: copy respecting ------------------------------------------------- denial

test('WR-02: copy includes the .env.local and not the .enV.production denied', () => {
  const repo = initRepo('.env*\n');
  fs.writeFileSync(path.join(repo, '.env.local'), 'LOCAL=1\n');
  fs.writeFileSync(path.join(repo, '.env.production'), 'PROD=1\n');
  const wt = createTaskWorktree(repo, 'wr-copy', headCommit(repo), { denylist: [] }).worktreePath;
  try {
    const r = copyWorkspaceFiles(repo, wt, { copy: ['.env*'] }, { denylist: ['.env.production'] });
    assert.ok(r.copied.includes('.env.local'));
    assert.ok(!r.copied.includes('.env.production'));
    assert.ok(fs.existsSync(path.join(wt, '.env.local')));
    assert.ok(!fs.existsSync(path.join(wt, '.env.production')));
    assert.ok(r.skipped.some((s) => s.file === '.env.production' && /secrets/.test(s.reason)));
  } finally {
    removeTaskWorktree(repo, 'wr-copy', wt);
  }
});

test('WR-02: with the default list, .env * is denied and .worktreeinclude lists literal paths', () => {
  const repo = initRepo('.env*\nconfig/local.json\n');
  fs.writeFileSync(path.join(repo, '.env.local'), 'LOCAL=1\n');
  fs.mkdirSync(path.join(repo, 'config'));
  fs.writeFileSync(path.join(repo, 'config', 'local.json'), '{}');
  fs.writeFileSync(path.join(repo, '.worktreeinclude'), '# notas\nconfig/local.json\n');
  const wt = createTaskWorktree(repo, 'wr-inc', headCommit(repo), { denylist: [] }).worktreePath;
  try {
    const r = copyWorkspaceFiles(repo, wt, { copy: ['.env*'] }, { denylist: ['.env*'] });
    assert.deepEqual(r.copied, ['config/local.json']);
    assert.ok(fs.existsSync(path.join(wt, 'config', 'local.json')));
    assert.ok(r.skipped.some((s) => s.file === '.env.local'));
  } finally {
    removeTaskWorktree(repo, 'wr-inc', wt);
  }
});

// --- WR-02: explicit .env allowlist * -----------------------------------------------------

function wtFor(repo, id) {
  return createTaskWorktree(repo, id, headCommit(repo), { denylist: [] }).worktreePath;
}

test('WR-02: an explicitly stated .env.local is copied with the default list', () => {
  const repo = initRepo('.env*\n');
  fs.writeFileSync(path.join(repo, '.env.local'), 'LOCAL=1\n');
  const wt = wtFor(repo, 'wr-al1');
  try {
    const r = copyWorkspaceFiles(repo, wt, { copy: ['.env.local'] });
    assert.deepEqual(r.copied, ['.env.local']);
    assert.ok(fs.existsSync(path.join(wt, '.env.local')));
  } finally {
    removeTaskWorktree(repo, 'wr-al1', wt);
  }
});

test('WR-02: without explicit input no .env *', () => {
  const repo = initRepo('.env*\n');
  fs.writeFileSync(path.join(repo, '.env.local'), 'LOCAL=1\n');
  const wt = wtFor(repo, 'wr-al2');
  try {
    const r = copyWorkspaceFiles(repo, wt, { copy: [] });
    assert.deepEqual(r.copied, []);
    assert.ok(!fs.existsSync(path.join(wt, '.env.local')));
  } finally {
    removeTaskWorktree(repo, 'wr-al2', wt);
  }
});

test('WR-02: .env.production, keys and denylisted paths are never copied even if declared', () => {
  const repo = initRepo('.env*\n*.pem\n*.key\nid_*\n');
  for (const f of ['.env.production', '.env.eu.production', 'server.pem', 'api.key', 'id_rsa']) {
    fs.writeFileSync(path.join(repo, f), 'SECRETO\n');
  }
  const wt = wtFor(repo, 'wr-al3');
  try {
    const declared = ['.env.production', '.env.eu.production', 'server.pem', 'api.key', 'id_rsa', '../fuera.txt'];
    const r = copyWorkspaceFiles(repo, wt, { copy: declared });
    assert.deepEqual(r.copied, []);
    assert.equal(r.skipped.length, declared.length);
    for (const f of declared.slice(0, 5)) assert.ok(!fs.existsSync(path.join(wt, f)), f);
  } finally {
    removeTaskWorktree(repo, 'wr-al3', wt);
  }
});

test('WR-02: the .env * wide glob in copy does not open secrets with the default list', () => {
  const repo = initRepo('.env*\n');
  fs.writeFileSync(path.join(repo, '.env.local'), 'LOCAL=1\n');
  fs.writeFileSync(path.join(repo, '.env.production'), 'PROD=1\n');
  const wt = wtFor(repo, 'wr-al4');
  try {
    const r = copyWorkspaceFiles(repo, wt, { copy: ['.env*'] });
    assert.deepEqual(r.copied, []);
    assert.ok(!fs.existsSync(path.join(wt, '.env.local')));
    assert.ok(!fs.existsSync(path.join(wt, '.env.production')));
  } finally {
    removeTaskWorktree(repo, 'wr-al4', wt);
  }
});

// --- WR-03: ports and variables per -------------------------------------------------- task

test('WR-03: two tasks that ask for ports at the same time receive contiguous ranges without overlap', () => {
  const repo = initRepo();
  const a = allocatePorts(repo, 'wr-a', 10);
  const b = allocatePorts(repo, 'wr-b', 10);
  assert.equal(a.length, 10);
  assert.equal(b.length, 10);
  for (let i = 1; i < a.length; i += 1) assert.equal(a[i], a[i - 1] + 1, 'rango contiguo');
  assert.ok(a.every((p) => !b.includes(p)), 'sin solapamiento');
  releasePorts(repo, 'wr-a');
  releasePorts(repo, 'wr-b');
});

test('WR-03: a port occupied by a foreign server is skipped', async () => {
  const repo = initRepo();
  const blocker = net.createServer();
  await new Promise((resolve, reject) => {
    blocker.once('error', reject);
    blocker.listen(19000, '127.0.0.1', resolve);
  }).catch(() => {});
  try {
    const block = allocatePorts(repo, 'wr-busy', 5);
    assert.ok(!block.includes(19000), 'el bloque evita el puerto ocupado');
    assert.ok(portsAreFree(block));
  } finally {
    await new Promise((r) => blocker.close(r));
    releasePorts(repo, 'wr-busy');
  }
});

test('WR-03: the task environment includes SILKA_PORT and standard variables', () => {
  const env = workspaceEnv({
    taskId: 'tk-1',
    worktreePath: path.join(os.tmpdir(), 'wt'),
    rootPath: path.join(os.tmpdir(), 'repo'),
    workspaceName: 'repo',
    defaultBranch: 'main',
    ports: [19010, 19011],
  });
  assert.equal(env.SILKA_PORT, '19010');
  assert.equal(env.SILKA_PORT_2, '19011');
  assert.equal(env.SILKA_TASK_ID, 'tk-1');
  assert.equal(env.SILKA_WORKSPACE_NAME, 'repo');
  assert.equal(env.SILKA_DEFAULT_BRANCH, 'main');
  assert.ok(env.SILKA_WORKSPACE_PATH && env.SILKA_ROOT_PATH);
});

test('WR-03: with a recipe, the manager copies what is not secret and assigns the range of ports', async () => {
  const repo = initRepo('.env*\n');
  writeRecipe(repo, {
    copy: ['.env.local', '.env.example', '.env.production'],
    ports: 3,
    setup: `node -e "require('fs').writeFileSync('setup-env.txt', process.env.SILKA_TASK_ID + ' ' + process.env.SILKA_PORT)"`,
  });
  spawnSync('git', ['add', 'silka.json'], { cwd: repo });
  spawnSync('git', ['commit', '-m', 'receta'], { cwd: repo });
  fs.writeFileSync(path.join(repo, '.env.local'), 'LOCAL=1\n');
  fs.writeFileSync(path.join(repo, '.env.example'), 'EXAMPLE=1\n');
  const mgr = createTaskManager(repo, { maxConcurrentTasks: 2 });
  await mgr.launch([baseTask({ id: 'wr-m1', title: 'uno' })]);
  const row = mgr.list().find((t) => t.id === 'wr-m1');
  try {
    assert.equal(row.allocatedPorts.length, 3, 'rango de la receta');
    // explicit allowlist: the declared .env.local arrives; the declared .inv.production never.
    assert.ok(fs.existsSync(path.join(row.worktreePath, '.env.local')), '.env.local declarado se copia');
    assert.ok(fs.existsSync(path.join(row.worktreePath, '.env.example')), 'the non-secret file is copied');
    assert.ok(!fs.existsSync(path.join(row.worktreePath, '.env.production')), '.env.production never');
    assert.ok(mgr.envFor(row).SILKA_PORT, 'SILKA_PORT expuesto');
    assert.equal(mgr.envFor(row).SILKA_TASK_ID, 'wr-m1');
  } finally {
    mgr.cleanupTask('wr-m1');
  }
});

// --- WR-04: run, stop y archive con procesos reales -----------------------------------------

for (const shell of ['cmd', 'pwsh']) {
  test(`WR-04: run with live server (${shell}) and stop close the tree and release the port`, { skip: !WIN && 'tree closing tested on Windows' }, async () => {
    const repo = initRepo();
    const id = `wr-run-${shell}`;
    const wt = createTaskWorktree(repo, id, headCommit(repo), { denylist: [] }).worktreePath;
    // Own ephemeral port: the range of allocatePorts is shared between suites and two tests
    // they could receive the same port.
    const ports = [await ephemeralPort()];
    try {
      // shell - > node: the server is a grandchild of the shell, so the closure has to reach it by the tree.
      // pwsh is tested separately: with `detached` in Windows, powershell.exe dies when it is released (already corrected).
      startWorkspaceRun({
        repoRoot: repo,
        wt,
        name: 'dev',
        command: 'node -e "require(\'http\').createServer(() => {}).listen(${SILKA_PORT})"',
        shell,
        env: { SILKA_PORT: String(ports[0]) },
      });
      const up = await waitFor(() => !portsAreFree(ports));
      assert.ok(up, 'el servidor escucha en su puerto');
      const pid = JSON.parse(fs.readFileSync(path.join(wt, '.silka', 'runs', 'dev.json'), 'utf8')).pid;

      const stopped = stopWorkspaceRun(wt, 'dev', { ports });
      assert.equal(stopped.stopped, true);
      assert.equal(isPidAlive(pid), false, 'el proceso del run ya no vive');
      // The tree dies instantly, but the socket of the server closes a little later:
      // port is free by condition, not in the immediate reading of stopWorkspaceRun.
      assert.ok(await waitFor(() => portsAreFree(ports)), 'el puerto queda libre tras el cierre');
    } finally {
      stopWorkspaceRun(wt, 'dev', { ports });
      releasePorts(repo, id);
      removeTaskWorktree(repo, id, wt);
    }
  });
}

test('WR-04: archive stops the run, runs the archive command, removes the worktree and leaves node_modules intact', { skip: !WIN && 'Windows' }, async () => {
  const repo = initRepo();
  fs.mkdirSync(path.join(repo, 'node_modules', 'pkg'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'node_modules', 'pkg', 'index.js'), 'module.exports = 1;\n');
  const marker = path.join(repo, 'archive-ran.txt');
  writeRecipe(repo, {
    ports: 1,
    run: { dev: 'node -e "setInterval(() => {}, 1000)"' },
    archive: `node -e "require('fs').writeFileSync(process.env.SILKA_ROOT_PATH + '/archive-ran.txt', 'ok')"`,
  });
  spawnSync('git', ['add', 'silka.json'], { cwd: repo });
  spawnSync('git', ['commit', '-m', 'receta'], { cwd: repo });
  const mgr = createTaskManager(repo, { maxConcurrentTasks: 2 });
  await mgr.launch([baseTask({ id: 'wr-arch', title: 'arch' })]);
  const row = mgr.list().find((t) => t.id === 'wr-arch');
  const wt = row.worktreePath;
  mgr.startTaskRun('wr-arch', 'dev');
  try {
    assert.equal(mgr.listTaskRuns('wr-arch').filter((r) => r.alive).length, 1);
    const res = mgr.archiveTaskWorkspace('wr-arch');
    assert.equal(res.stops[0].stopped, true);
    assert.equal(res.archive[0].ok, true, 'comando archive ejecutado');
    assert.ok(fs.existsSync(marker), 'el archive vio SILKA_ROOT_PATH');
    assert.equal(res.worktreeRemoved, true, 'worktree quitado sin EBUSY');
    assert.ok(fs.existsSync(path.join(repo, 'node_modules', 'pkg', 'index.js')), 'node_modules del repo intacto');
  } finally {
    if (fs.existsSync(wt)) removeTaskWorktree(repo, 'wr-arch', wt);
  }
});

// --- 3.3: silka.workspace.* en Code Mode -----------------------------------------------------

test('3.3: silka.workspace. * validates your arguments and a task only uses them on itself', async () => {
  const { validateApiArgs } = await import('../src/silka/codemode/api-schema.mjs');
  const { taskScopeViolation } = await import('../src/silka/containment.mjs');
  assert.deepEqual(validateApiArgs(['workspace', 'run'], ['tk-1', 'dev']), ['tk-1', 'dev']);
  assert.deepEqual(validateApiArgs(['workspace', 'stop'], ['tk-1']), ['tk-1', undefined]);
  assert.throws(() => validateApiArgs(['workspace', 'run'], ['tk-1']));
  assert.equal(taskScopeViolation('workspace.run', ['tk-1', 'dev'], 'tk-1'), null);
  assert.match(taskScopeViolation('workspace.archive', ['tk-2'], 'tk-1'), /cannot use workspace\.archive over tk-2/);
  assert.equal(taskScopeViolation('workspace.runs', ['tk-1'], undefined), null, 'el manager no tiene tarea propia');
});

test('a run that is stopped while it starts leaves no process behind', { skip: !WIN && 'Windows' }, () => {
  const repo = initRepo();
  const mark = `silka-left-${process.pid}`;
  for (const [i, wait] of [1, 60, 120, 180].entries()) {
    const wt = path.join(repo, 'wt' + i);
    fs.mkdirSync(wt);
    startWorkspaceRun({ repoRoot: repo, wt, name: 'dev', command: `node -e "setInterval(() => {}, 1000); '${mark}'"` });
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, wait);
    assert.equal(stopWorkspaceRun(wt, 'dev').stopped, true);
  }
  const left = spawnSync('powershell.exe', ['-NoProfile', '-Command',
    `(Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -like '*${mark}*' }).ProcessId`], { encoding: 'utf8', windowsHide: true });
  assert.equal(left.status, 0);
  assert.equal(left.stdout.trim(), '');
});

// --- WR-05: runMode exclusive --------------------------------------------------------------

test('WR-05: with runMode exclusive a second run is rejected with the motive', async () => {
  const repo = initRepo();
  writeRecipe(repo, { runMode: 'exclusive', run: { dev: 'node -e "setInterval(() => {}, 1000)"' } });
  const wtA = createTaskWorktree(repo, 'wr-ex-a', headCommit(repo), { denylist: [] }).worktreePath;
  const wtB = createTaskWorktree(repo, 'wr-ex-b', headCommit(repo), { denylist: [] }).worktreePath;
  try {
    startWorkspaceRun({ repoRoot: repo, wt: wtA, name: 'dev', command: 'node -e "setInterval(() => {}, 1000)"', runMode: 'exclusive' });
    assert.throws(
      () => startWorkspaceRun({ repoRoot: repo, wt: wtB, name: 'dev', command: 'node -e "setInterval(() => {}, 1000)"', runMode: 'exclusive' }),
      /runMode exclusive: dev is already running from the wr-ex-a task/,
    );
    const again = startWorkspaceRun({ repoRoot: repo, wt: wtB, name: 'otro', command: 'node -e "0"', runMode: 'concurrent' });
    assert.ok(again.pid, 'concurrent no bloquea');
  } finally {
    stopWorkspaceRun(wtA, 'dev');
    stopWorkspaceRun(wtB, 'dev');
    stopWorkspaceRun(wtB, 'otro');
    removeTaskWorktree(repo, 'wr-ex-a', wtA);
    removeTaskWorktree(repo, 'wr-ex-b', wtB);
  }
});
