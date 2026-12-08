// BUG-10: before agent-rack's "Maximum concurrent sessions," wait 30 s and call once.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { gitRun } from '../src/silka/tasks/git.mjs';
import {
  createTaskManager,
  resetSessionLimitBackoff,
  SESSION_LIMIT_BACKOFF_MS,
  sessionLimit,
} from '../src/silka/tasks/manager.mjs';
import { STATES } from '../src/silka/tasks/states.mjs';
import { superviseTasksOnce } from '../src/silka/tasks/supervisor.mjs';

const LIMIT = "Error executing tool 'agent_session_create': Maximum concurrent sessions limit (5) reached.";

function initTempRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-limit-'));
  gitRun(dir, ['init', '-b', 'main']);
  gitRun(dir, ['config', 'user.email', 't@example.com']);
  gitRun(dir, ['config', 'user.name', 'test']);
  fs.writeFileSync(path.join(dir, 'README.md'), 'base\n');
  gitRun(dir, ['add', 'README.md']);
  gitRun(dir, ['commit', '-m', 'base']);
  return dir;
}

test('BUG-10: with the full agent-rack cap is expected 30 s and is seen only once', async () => {
  resetSessionLimitBackoff();
  const repo = initTempRepo();
  const otherRepo = initTempRepo();
  let full = true;
  let creates = 0;
  const sessions = new Map();
  const client = {
    async createSession(agent, prompt, workspace) {
      creates += 1;
      if (full) throw new Error(LIMIT);
      const sessionId = `s-${creates}`;
      sessions.set(sessionId, { sessionId, status: 'running', workspace });
      return { sessionId, status: 'running' };
    },
    async listSessions() { return [...sessions.values()]; },
    async getSessionStatus(id) { return sessions.get(id); },
    async close() {},
  };
  const mgr = createTaskManager(repo, { preferManual: false, maxConcurrentTasks: 4 });
  const ids = ['tk-l1', 'tk-l2', 'tk-l3'];
  await mgr.launch(ids.map((id) => ({ id, title: id, scope: 'x', deliver: 'x', verify: 'node -e "0"' })), { manual: false });
  const otherMgr = createTaskManager(otherRepo, { preferManual: false });
  await otherMgr.launch([{ id: 'tk-l4', title: 'otra tarea', scope: 'x', deliver: 'x', verify: 'node --version' }], { manual: false });
  const logs = [];
  // Quote without depending on the load: the wait is fixed when rejecting (between `before` and now), so
  // the remaining period falls in [30 s, 30 s + what takes the cycles].
  // final failed when 10 cycles with real git took more than 5 s under load.
  const before = Date.now();
  for (let i = 0; i < 10; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    await superviseTasksOnce(client, { repoRoots: [repo, otherRepo], log: (m) => logs.push(m) });
  }
  assert.equal(creates, 1, 'the first rejection also pauses the second workspace');
  const limitLines = logs.filter((m) => /Maximum concurrent sessions|has reached its session limit/.test(m));
  assert.equal(limitLines.length, 1, logs.join('\n'));
  assert.match(limitLines[0], /30 s/);
  assert.ok(sessionLimit.until >= before + SESSION_LIMIT_BACKOFF_MS, 'la espera dura al menos 30 s');
  assert.ok(sessionLimit.until <= Date.now() + SESSION_LIMIT_BACKOFF_MS, 'and no more than 30 s from when it was set');
  assert.ok([...mgr.list(), ...otherMgr.list()].every((t) => t.state === STATES.PLANNED));

  // The 30 s pass (it simulates) and it is still full: it is retried once and it is not warned again.
  sessionLimit.until = 0;
  await superviseTasksOnce(client, { repoRoots: [repo, otherRepo], log: (m) => logs.push(m) });
  assert.equal(creates, 2);
  assert.equal(logs.filter((m) => /has reached its session limit/.test(m)).length, 1);

  // There is a quota: they all start and it is announced that he came back.
  full = false;
  sessionLimit.until = 0;
  await superviseTasksOnce(client, { repoRoots: [repo, otherRepo], log: (m) => logs.push(m) });
  assert.ok([...mgr.list(), ...otherMgr.list()].every((t) => t.state === STATES.WORKING));
  assert.equal(logs.filter((m) => /is accepting sessions again/.test(m)).length, 1);
  resetSessionLimitBackoff();
});

test('BUG-10: another boot error is recorded once per task, not in each cycle', async () => {
  resetSessionLimitBackoff();
  const repo = initTempRepo();
  const client = {
    async createSession() { throw new Error('agente no disponible'); },
    async listSessions() { return []; },
    async close() {},
  };
  const mgr = createTaskManager(repo, { preferManual: false });
  await mgr.launch([{ id: 'tk-e1', title: 't', scope: 'x', deliver: 'x', verify: 'node -e "0"' }], { manual: false });
  const logs = [];
  for (let i = 0; i < 5; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    await superviseTasksOnce(client, { repoRoots: [repo], log: (m) => logs.push(m) });
  }
  assert.equal(logs.filter((m) => /did not start tk-e1/.test(m)).length, 1);
  assert.match(mgr.list()[0].startError, /agente no disponible/);
});
