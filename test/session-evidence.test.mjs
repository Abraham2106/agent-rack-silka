// BUG-09: the tab never gives "pass" with the agent's session falling or no change.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { buildDeliveryCard } from '../src/silka/tasks/card.mjs';
import { gitRun } from '../src/silka/tasks/git.mjs';
import { createHubCallAdapter } from '../src/silka/tasks/hub-call.mjs';
import { createTaskManager } from '../src/silka/tasks/manager.mjs';
import { STATES } from '../src/silka/tasks/states.mjs';
import { superviseTasksOnce } from '../src/silka/tasks/supervisor.mjs';

// The check leaves a mark, so it's proven that it didn't run.
const VERIFY_MARK = 'node -e "require(\'fs\').writeFileSync(\'verify-corrio.txt\', \'1\')"';

function initTempRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-se-'));
  gitRun(dir, ['init', '-b', 'main']);
  gitRun(dir, ['config', 'user.email', 't@example.com']);
  gitRun(dir, ['config', 'user.name', 'test']);
  fs.writeFileSync(path.join(dir, 'README.md'), 'base\n');
  gitRun(dir, ['add', 'README.md']);
  gitRun(dir, ['commit', '-m', 'base']);
  return dir;
}

/** False Hub: The session writes (or does not) a file and ends with the indicated state. */
function fakeHub({ writes = true, sessionId = 'sess-se' } = {}) {
  const sessions = new Map();
  const client = {
    async createSession(agent, prompt, workspace) {
      if (writes) fs.writeFileSync(path.join(workspace, 'entrega.txt'), 'ok');
      sessions.set(sessionId, { sessionId, status: 'running', workspace, agentId: agent });
      return { sessionId, status: 'running' };
    },
    async listSessions() { return [...sessions.values()]; },
    async getSessionStatus(id) { return sessions.get(id) || { sessionId: id, status: 'completed' }; },
    async sendInput() { return {}; },
    async close() {},
  };
  return { client, sessions, sessionId };
}

async function launchWith(hub, overrides = {}) {
  const repo = initTempRepo();
  const mgr = createTaskManager(repo, { preferManual: false });
  const id = overrides.id || 'tk-se';
  await mgr.launch([{ id, title: 'tarea', scope: 'entrega.txt', deliver: 'archivo', verify: VERIFY_MARK, ...overrides }], {
    callHub: createHubCallAdapter(hub.client),
    manual: false,
  });
  return { repo, mgr, id };
}

const verifyRan = (task) => fs.existsSync(path.join(task.worktreePath, 'verify-corrio.txt'));

for (const outcome of ['failed', 'cancelled']) {
  test(`BUG-09: session completed in ${outcome} → tab, unchecked and without automatic repair`, async () => {
    const hub = fakeHub();
    const { mgr, id } = await launchWith(hub);
    hub.sessions.get(hub.sessionId).status = outcome;
    await superviseTasksOnce(hub.client, { repoRoots: [mgr.repoRoot] });
    const task = mgr.list().find((t) => t.id === id);
    assert.equal(task.sessionOutcome, outcome);
    assert.equal(task.card.gates, 'fail');
    assert.equal(task.card.risk, 'alto');
    const session = task.card.evidence.find((e) => e.kind === 'session');
    assert.equal(session.ok, false);
    assert.match(session.detail, new RegExp(outcome));
    assert.equal(task.card.evidence.some((e) => e.kind === 'verify'), false, 'el verify no se corre');
    assert.equal(verifyRan(task), false);
    assert.equal(task.state, STATES.VERIFICATION_FAILED);
  });
}

test('BUG-09: agent-rack says completed but the result of the agent is an error → failed', async () => {
  // Seen with real agent-rack: a non-existent model gives "completed" status and a result event
  // con is_error: true ("Model unavailable").
  const hub = fakeHub({ writes: true });
  hub.client.getSessionLogTail = async () => ({
    events: [
      { type: 'status', content: '✗ Model unavailable: x' },
      { type: 'text', content: 'Model unavailable: x', metadata: { type: 'result', is_error: true, result: 'Model unavailable: x' } },
    ],
  });
  const { mgr, id } = await launchWith(hub);
  hub.sessions.get(hub.sessionId).status = 'completed';
  await superviseTasksOnce(hub.client, { repoRoots: [mgr.repoRoot] });
  const task = mgr.list().find((t) => t.id === id);
  assert.equal(task.sessionOutcome, 'failed');
  const session = task.card.evidence.find((e) => e.kind === 'session');
  assert.equal(session.ok, false);
  assert.match(session.detail, /Model unavailable/);
  assert.equal(task.card.gates, 'fail');
  assert.equal(verifyRan(task), false);
});

test('BUG-09: session that is no longer in the missing hub →, tab', async () => {
  const hub = fakeHub();
  const { mgr, id } = await launchWith(hub);
  hub.sessions.clear();
  await superviseTasksOnce(hub.client, { repoRoots: [mgr.repoRoot] });
  const task = mgr.list().find((t) => t.id === id);
  assert.equal(task.sessionOutcome, 'desaparecida');
  assert.equal(task.card.gates, 'fail');
  assert.equal(task.state, STATES.VERIFICATION_FAILED);
});

test('BUG-09: session completed without change → tab fail per diff and the check does not run', async () => {
  const hub = fakeHub({ writes: false });
  const { mgr, id } = await launchWith(hub, { maxRepairs: 0 });
  hub.sessions.get(hub.sessionId).status = 'completed';
  await superviseTasksOnce(hub.client, { repoRoots: [mgr.repoRoot] });
  const task = mgr.list().find((t) => t.id === id);
  assert.equal(task.card.gates, 'fail');
  const diff = task.card.evidence.find((e) => e.kind === 'diff');
  assert.equal(diff.ok, false);
  assert.match(diff.detail, /did not change any files/);
  assert.equal(task.card.evidence.find((e) => e.kind === 'session').ok, true);
  assert.equal(verifyRan(task), false);
  assert.equal(task.state, STATES.VERIFICATION_FAILED);
});

test('BUG-09: no change and with available repairs → the agent is asked to deliver', async () => {
  const hub = fakeHub({ writes: false });
  const { mgr, id } = await launchWith(hub, { maxRepairs: 1 });
  hub.sessions.get(hub.sessionId).status = 'completed';
  await superviseTasksOnce(hub.client, { repoRoots: [mgr.repoRoot] });
  const task = mgr.list().find((t) => t.id === id);
  // The repair is carried out in the same cycle: it reworks without an old outcome.
  assert.equal(task.state, STATES.WORKING);
  assert.equal(task.sessionOutcome, undefined);
  assert.equal(task.repairCount, 1);
});

test('BUG-09: what the shim writes in .silka / worktree does not count as delivery', async () => {
  // Found with real agent-rack: the agent's shim leaves .silka/tasks.json in its cwd and, in a repo
  // which does not ignore .silka /, the empty task was "pass" with a changed file.
  const hub = fakeHub({ writes: false });
  hub.client.createSession = async (agent, prompt, workspace) => {
    fs.mkdirSync(path.join(workspace, '.silka'), { recursive: true });
    fs.writeFileSync(path.join(workspace, '.silka', 'tasks.json'), '{"tasks":[]}');
    hub.sessions.set(hub.sessionId, { sessionId: hub.sessionId, status: 'running', workspace });
    return { sessionId: hub.sessionId, status: 'running' };
  };
  const { mgr, id } = await launchWith(hub, { maxRepairs: 0 });
  hub.sessions.get(hub.sessionId).status = 'completed';
  await superviseTasksOnce(hub.client, { repoRoots: [mgr.repoRoot] });
  const task = mgr.list().find((t) => t.id === id);
  assert.deepEqual(task.card.filesAll, []);
  assert.equal(task.card.evidence.find((e) => e.kind === 'diff').ok, false);
  assert.equal(task.card.gates, 'fail');
});

test('BUG-09: allowEmptyDiff allows a no-change task', async () => {
  const hub = fakeHub({ writes: false });
  const { mgr, id } = await launchWith(hub, { allowEmptyDiff: true });
  hub.sessions.get(hub.sessionId).status = 'completed';
  await superviseTasksOnce(hub.client, { repoRoots: [mgr.repoRoot] });
  const task = mgr.list().find((t) => t.id === id);
  assert.equal(task.card.gates, 'pass');
  assert.equal(task.card.evidence.find((e) => e.kind === 'diff').ok, true);
  assert.equal(task.state, STATES.READY_FOR_REVIEW);
});

test('BUG-09: session completed with changes → pass with session evidence, diff and verify', async () => {
  const hub = fakeHub();
  const { mgr, id } = await launchWith(hub);
  hub.sessions.get(hub.sessionId).status = 'completed';
  await superviseTasksOnce(hub.client, { repoRoots: [mgr.repoRoot] });
  const task = mgr.list().find((t) => t.id === id);
  assert.equal(task.card.gates, 'pass');
  assert.deepEqual(task.card.evidence.map((e) => e.kind).filter((k) => k !== 'setup'), ['session', 'diff', 'verify']);
  assert.equal(task.state, STATES.READY_FOR_REVIEW);
});

test('BUG-09: card.mjs - allOk requires all evidence items to be ok', () => {
  const task = { id: 't', title: 't', scope: ['a'], version: 1 };
  const diff = { files: ['a/x.txt'], added: 1, removed: 0 };
  const pass = buildDeliveryCard(task, { diff, evidence: [{ kind: 'verify', ok: true }] });
  assert.equal(pass.gates, 'pass');
  for (const kind of ['session', 'diff', 'setup', 'otro']) {
    const card = buildDeliveryCard(task, { diff, evidence: [{ kind: 'verify', ok: true }, { kind, ok: false }] });
    assert.equal(card.gates, 'fail', `un ${kind} fallido reprueba`);
    assert.equal(card.verify.ok, false);
  }
});
