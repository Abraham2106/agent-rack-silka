// Contract: a task that reaches review is listed and approved through the
// `silka review` CLI; approving the same version twice is a no-op, and an
// old version is refused.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { gitRun } from '../../src/silka/tasks/git.mjs';
import { createTaskManager } from '../../src/silka/tasks/manager.mjs';
import { STATES } from '../../src/silka/tasks/states.mjs';

const cli = fileURLToPath(new URL('../../src/silka/cli.mjs', import.meta.url));
const silka = (args, cwd) => spawnSync(process.execPath, [cli, ...args], { cwd, encoding: 'utf8', timeout: 60_000, windowsHide: true });

test('contract: review ls shows the task; approve moves it to the merge queue once; stale version refused', async (t) => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-contract-review-'));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  gitRun(repo, ['init', '-b', 'main']);
  gitRun(repo, ['config', 'user.email', 't@example.com']);
  gitRun(repo, ['config', 'user.name', 'test']);
  fs.writeFileSync(path.join(repo, 'README.md'), 'base\n');
  gitRun(repo, ['add', 'README.md']);
  gitRun(repo, ['commit', '-m', 'base']);

  const mgr = createTaskManager(repo);
  await mgr.launch([{ id: 'tk-contract', title: 'tarea', scope: 'src/c/', deliver: 'cambio', verify: 'node -e "process.exit(0)"' }]);
  await mgr.runAgentTurn('tk-contract', async (cwd) => {
    fs.mkdirSync(path.join(cwd, 'src', 'c'), { recursive: true });
    fs.writeFileSync(path.join(cwd, 'src', 'c', 'f.txt'), 'ok');
  });
  const task = mgr.list().find((x) => x.id === 'tk-contract');
  assert.equal(task.state, STATES.READY_FOR_REVIEW);

  const ls = silka(['review', 'ls', repo], repo);
  assert.equal(ls.status, 0, ls.stderr);
  assert.match(ls.stdout, /tk-contract/);

  const first = silka(['review', 'approve', 'tk-contract', '--version', String(task.version), repo], repo);
  assert.equal(first.status, 0, first.stderr);
  assert.equal(createTaskManager(repo).list().find((x) => x.id === 'tk-contract').state, STATES.QUEUED_FOR_MERGE);
  const again = silka(['review', 'approve', 'tk-contract', '--version', String(task.version), repo], repo);
  assert.equal(again.status, 0, again.stderr);
  const stale = silka(['review', 'approve', 'tk-contract', '--version', String(task.version - 1), repo], repo);
  assert.notEqual(stale.status, 0, 'an old version must be refused');
});
