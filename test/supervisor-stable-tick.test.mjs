import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { gitRun } from '../src/silka/tasks/git.mjs';
import { createTaskManager } from '../src/silka/tasks/manager.mjs';
import { STATES } from '../src/silka/tasks/states.mjs';
import { mutateTaskStore, tasksRoot, writeTaskStore } from '../src/silka/tasks/store.mjs';
import { superviseTasksOnce } from '../src/silka/tasks/supervisor.mjs';

test('stable supervisor ticks do not replace the ledger or rescan disk twice', async (t) => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-stable-tick-'));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  gitRun(repo, ['init', '-b', 'main']);
  const worktreePath = path.join(repo, 'worker');
  fs.mkdirSync(worktreePath);
  const storeFile = path.join(tasksRoot(repo), 'tasks.json');
  // Fixture in canonical readTaskStore key order (version, tasks, plans,
  // maxConcurrentTasks): byte-identical to what a normalize-check writes,
  // so stable ticks stay write-free (see manager normalization triage test
  // for the legacy-file case that does write once).
  writeTaskStore(repo, { version: 1, tasks: [
    { id: 'worker', state: STATES.WORKING, worktreePath, sessionId: 's1', sessionAlive: true },
    { id: 'discarded', state: STATES.DISCARDED },
  ], plans: [], maxConcurrentTasks: 5 });
  let writes = 0;
  let diskChecks = 0;
  const renameSync = fs.renameSync;
  const existsSync = fs.existsSync;
  t.mock.method(fs, 'renameSync', (src, dest) => {
    if (dest === storeFile) writes += 1;
    return renameSync(src, dest);
  });
  t.mock.method(fs, 'existsSync', (p) => {
    if (p === worktreePath) diskChecks += 1;
    return existsSync(p);
  });
  const busy = { async listSessions() { return [{ sessionId: 's1', status: 'running' }]; } };
  assert.equal(await superviseTasksOnce(busy, { repoRoots: [repo] }), 0);
  assert.equal(writes, 0);
  assert.equal(diskChecks, 1);

  const manager = createTaskManager(repo);
  manager.setSessionAlive('worker', false);
  assert.equal(writes, 1);
  assert.equal(manager.list()[0].sessionAlive, false);
  manager.setSessionAlive('worker', false);
  assert.equal(writes, 1);
  await superviseTasksOnce(busy, { repoRoots: [repo] });
  assert.equal(writes, 2);
  assert.equal(manager.list()[0].sessionAlive, true);

  mutateTaskStore(repo, (store) => {
    store.tasks.push({ id: 'waiting', state: STATES.WAITING_FOR_DEPENDENCIES, dependsOn: ['discarded'], transitions: [] });
  });
  assert.equal(writes, 3);
  assert.deepEqual(manager.schedule(), []);
  assert.equal(writes, 4);
  const waiting = manager.list().find((task) => task.id === 'waiting');
  assert.equal(waiting.state, STATES.BLOCKED);
  assert.equal(waiting.transitions.length, 1);
  assert.deepEqual(manager.schedule(), []);
  assert.equal(writes, 4);
});
