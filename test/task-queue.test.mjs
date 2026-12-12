// Found with real agent-rack (e2e: cycle with 6 tasks and top of 4): tasks pending quota
// they did not advance when another was going to review, and the merge (separate process, preferManual) would have
// passed to work without an agent session.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { gitRun } from '../src/silka/tasks/git.mjs';
import { createHubCallAdapter } from '../src/silka/tasks/hub-call.mjs';
import { createTaskManager } from '../src/silka/tasks/manager.mjs';
import { STATES } from '../src/silka/tasks/states.mjs';
import { superviseTasksOnce } from '../src/silka/tasks/supervisor.mjs';

function initTempRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-q-'));
  gitRun(dir, ['init', '-b', 'main']);
  gitRun(dir, ['config', 'user.email', 't@example.com']);
  gitRun(dir, ['config', 'user.name', 'test']);
  fs.writeFileSync(path.join(dir, 'README.md'), 'base\n');
  gitRun(dir, ['add', 'README.md']);
  gitRun(dir, ['commit', '-m', 'base']);
  return dir;
}

function fakeHub() {
  const sessions = new Map();
  let n = 0;
  return {
    sessions,
    client: {
      async createSession(_agent, _prompt, workspace) {
        n += 1;
        const sessionId = `sq-${n}`;
        fs.writeFileSync(path.join(workspace, 'f.txt'), String(n));
        sessions.set(sessionId, { sessionId, status: 'running', workspace });
        return { sessionId, status: 'running' };
      },
      async listSessions() { return [...sessions.values()]; },
      async close() {},
    },
  };
}

const spec = (id) => ({ id, title: id, scope: 'f.txt', deliver: 'f', verify: 'node -e "0"', maxRepairs: 0 });

test('a task that goes on to review releases quota and the next one on hold starts with your agent', async () => {
  const repo = initTempRepo();
  const hub = fakeHub();
  const mgr = createTaskManager(repo, { preferManual: false, maxConcurrentTasks: 1 });
  await mgr.launch([spec('q-1'), spec('q-2')], { callHub: createHubCallAdapter(hub.client), manual: false });
  const state = (id) => mgr.list().find((t) => t.id === id);
  assert.equal(state('q-1').state, STATES.WORKING);
  assert.equal(state('q-2').state, STATES.PLANNED);
  assert.equal(state('q-2').worktreePath, null);
  for (const s of hub.sessions.values()) s.status = 'completed';
  await superviseTasksOnce(hub.client, { repoRoots: [repo] }); // q-1 → lista
  await superviseTasksOnce(hub.client, { repoRoots: [repo] }); // q-2 toma el cupo
  assert.equal(state('q-1').state, STATES.READY_FOR_REVIEW);
  assert.equal(state('q-2').state, STATES.WORKING);
  assert.ok(state('q-2').sessionId, 'it started with an agent session');
});

test('a task of the hub never goes to work without agent, the program who program it', async () => {
  const repo = initTempRepo();
  const mgr = createTaskManager(repo, { preferManual: false, maxConcurrentTasks: 1 });
  await mgr.launch([spec('q-a'), spec('q-b')], { manual: false });
  // Like merge: a manager with preferManual schedules the queue.
  const mergeMgr = createTaskManager(repo, { preferManual: true });
  mergeMgr.requestDiscard('q-a');
  mergeMgr.schedule({ manual: true });
  const b = mgr.list().find((t) => t.id === 'q-b');
  assert.ok(b.worktreePath);
  assert.equal(b.state, STATES.PLANNED);
  assert.equal(b.awaitingHubSession, true, 'it waits for the hub supervisor to create the session');
});
