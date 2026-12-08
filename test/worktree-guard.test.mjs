// BUG-06 and setup when creating worktree (docs/bugs/2026-11-21-registry-and-supervisor.md).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { silkaDataDir, worktreesBase } from '../src/silka/paths.mjs';
import { gitRun } from '../src/silka/tasks/git.mjs';
import { createTaskManager } from '../src/silka/tasks/manager.mjs';
import { lockfileHash } from '../src/silka/tasks/setup.mjs';
import { STATES } from '../src/silka/tasks/states.mjs';
import { isValidWorktree, worktreePath } from '../src/silka/tasks/worktree.mjs';
import { mutateTaskStore } from '../src/silka/tasks/store.mjs';

const mutate = (repo, id, fn) => mutateTaskStore(repo, (store) => { const row = store.tasks.find((t) => t.id === id); if (row) fn(row); return store; });

const OK = 'node -e "process.exit(0)"';
const FAIL = 'node -e "process.exit(1)"';
const norm = (p) => path.resolve(p).replaceAll('\\', '/').toLowerCase();

function initRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-wg-'));
  gitRun(dir, ['init', '-b', 'main']);
  gitRun(dir, ['config', 'user.email', 't@example.com']);
  gitRun(dir, ['config', 'user.name', 'test']);
  fs.writeFileSync(path.join(dir, 'README.md'), 'base\n');
  gitRun(dir, ['add', 'README.md']);
  gitRun(dir, ['commit', '-m', 'base']);
  return dir;
}

/** False Hub: records calls; `onCreate` allows simulating races. */
function fakeHub({ onCreate } = {}) {
  const calls = [];
  let n = 0;
  const callHub = async (name, payload) => {
    calls.push({ name, payload });
    if (name === 'agent_session_create') {
      n += 1;
      await onCreate?.(payload);
      return { content: [{ type: 'text', text: JSON.stringify({ sessionId: `s${n}`, status: 'running' }) }] };
    }
    return { content: [{ type: 'text', text: '{}' }] };
  };
  return { calls, callHub };
}

async function launchOne(repo, task, hub) {
  const mgr = createTaskManager(repo, { preferManual: false });
  await mgr.launch([{ title: 't', scope: 'src/', deliver: 'x', verify: OK, ...task }], { callHub: hub.callHub, manual: false });
  return mgr;
}

test('WG-01 el worktree of a task lives out of the repo, in the data folder of Silka', () => {
  const repo = initRepo();
  const wt = worktreePath(repo, 'tk-x');
  assert.ok(!norm(wt).startsWith(`${norm(repo)}/`), 'no cuelga del repo');
  assert.ok(norm(wt).startsWith(`${norm(silkaDataDir())}/`), 'cuelga de la carpeta de datos');
  assert.notEqual(worktreesBase(repo), worktreesBase(initRepo()), 'cada repo tiene su carpeta');
});

test('WG-02 isValidWorktree distinguishes a real worktree from a lost', async () => {
  const repo = initRepo();
  const hub = fakeHub();
  const mgr = await launchOne(repo, { id: 'tk-v' }, hub);
  const wt = mgr.list().find((t) => t.id === 'tk-v').worktreePath;
  assert.equal(isValidWorktree(wt), true);
  fs.rmSync(path.join(wt, '.git'));
  assert.equal(isValidWorktree(wt), false, 'sin .git');
  assert.equal(isValidWorktree(path.join(os.tmpdir(), 'no-existe-silka')), false);
});

test('WG-03 worktree lost: not verified, not touched the main repo and not resumed to the agent', async () => {
  const repo = initRepo();
  const hub = fakeHub();
  const mgr = await launchOne(repo, { id: 'tk-lost', verify: 'node -e "require(\'fs\').writeFileSync(\'ESCAPE.txt\',\'x\')"', maxRepairs: 1 }, hub);
  const task = mgr.list().find((t) => t.id === 'tk-lost');
  assert.equal(task.state, STATES.WORKING);
  fs.rmSync(path.join(task.worktreePath, '.git'));
  mgr.setSessionAlive('tk-lost', false);
  const card = mgr.verifyTask('tk-lost');
  assert.equal(card.gates, 'fail');
  assert.ok(card.evidence.some((e) => e.kind === 'setup' && !e.ok && /worktree missing/.test(e.detail)));
  assert.ok(!card.evidence.some((e) => e.kind === 'verify'), 'el verify no corrió');
  assert.equal(fs.existsSync(path.join(repo, 'ESCAPE.txt')), false, 'nada escrito en el repo principal');
  const sendsBefore = hub.calls.filter((c) => c.name === 'agent_session_send').length;
  await mgr.dispatchPendingRepairs({ callHub: hub.callHub });
  assert.equal(hub.calls.filter((c) => c.name === 'agent_session_send').length, sendsBefore, 'no se reanuda al agente');
  assert.equal(mgr.list().find((t) => t.id === 'tk-lost').state, STATES.BLOCKED);
});

test('WG-04 if the task is discarded while your session is created, that session is cancelled', async () => {
  const repo = initRepo();
  let mgr;
  const hub = fakeHub({
    onCreate: async () => { mgr.transition('tk-race', STATES.DISCARDED, 'descartada_en_carrera'); },
  });
  mgr = createTaskManager(repo, { preferManual: false });
  await mgr.launch([{ id: 'tk-race', title: 't', scope: 'src/', deliver: 'x', verify: OK }], { callHub: hub.callHub, manual: false });
  const cancels = hub.calls.filter((c) => c.name === 'agent_session_cancel');
  assert.equal(cancels.length, 1);
  assert.equal(cancels[0].payload.sessionId, 's1');
  const row = mgr.list().find((t) => t.id === 'tk-race');
  assert.equal(row.state, STATES.DISCARDED);
  assert.ok(!row.sessionId, 'la tarea descartada no queda con sesión');
});

test('WG-05 the setup runs when creating the worktree, before the agent, and is left in evidence', async () => {
  const repo = initRepo();
  const order = [];
  const hub = fakeHub({ onCreate: async (p) => { order.push(fs.existsSync(path.join(p.workspace, 'SETUP_HECHO')) ? 'agente-con-setup' : 'agente-sin-setup'); } });
  const mgr = await launchOne(repo, { id: 'tk-setup', setup: ['node -e "require(\'fs\').writeFileSync(\'SETUP_HECHO\',\'1\')"'] }, hub);
  assert.deepEqual(order, ['agente-con-setup']);
  const row = mgr.list().find((t) => t.id === 'tk-setup');
  assert.ok(row.setupDoneAt);
  assert.ok(row.setupEvidence.some((e) => e.kind === 'setup' && e.ok));
});

test('WG-06 if the setup fails when creating, the agent does not start and the tab brings the error', async () => {
  const repo = initRepo();
  const hub = fakeHub();
  const mgr = await launchOne(repo, { id: 'tk-setup-ko', setup: [FAIL] }, hub);
  assert.equal(hub.calls.filter((c) => c.name === 'agent_session_create').length, 0);
  const row = mgr.list().find((t) => t.id === 'tk-setup-ko');
  assert.equal(row.state, STATES.VERIFICATION_FAILED);
  assert.ok(row.card.evidence.some((e) => e.kind === 'setup' && !e.ok && e.cmd === FAIL));
});

test('WG-07 verify does not repeat the setup if the lockfile did not change, and yes if it changed', async () => {
  const repo = initRepo();
  const counter = (wt) => Number(fs.existsSync(path.join(wt, 'n.txt')) ? fs.readFileSync(path.join(wt, 'n.txt'), 'utf8') : 0);
  const bump = 'node -e "const f=require(\'fs\');const n=f.existsSync(\'n.txt\')?+f.readFileSync(\'n.txt\',\'utf8\'):0;f.writeFileSync(\'n.txt\',String(n+1))"';
  const hub = fakeHub();
  const mgr = await launchOne(repo, { id: 'tk-lock', setup: [bump] }, hub);
  const wt = mgr.list().find((t) => t.id === 'tk-lock').worktreePath;
  assert.equal(counter(wt), 1, 'setup al crear');
  mgr.setSessionAlive('tk-lock', false);
  const card = mgr.verifyTask('tk-lock');
  assert.equal(counter(wt), 1, 'sin cambios en el lockfile no se repite');
  assert.ok(card.evidence.some((e) => e.kind === 'setup' && /lockfile unchanged/.test(e.cmd)));
  assert.ok(card.evidence.some((e) => e.kind === 'verify'), 'la evidencia del verify se suma a la del setup');

  const before = lockfileHash(wt);
  fs.writeFileSync(path.join(wt, 'package-lock.json'), '{"lockfileVersion":3}');
  assert.notEqual(lockfileHash(wt), before);
  mgr.transition('tk-lock', STATES.REJECTED, 'prueba');
  mgr.transition('tk-lock', STATES.WORKING, 'prueba');
  mgr.setSessionAlive('tk-lock', false);
  mgr.verifyTask('tk-lock');
  assert.equal(counter(wt), 2, 'lockfile cambiado: se repite el setup');
});

test('WG-08 a newly created session is not taken for final in the same supervisor cycle', async () => {
  const { superviseTasksOnce } = await import('../src/silka/tasks/supervisor.mjs');
  const repo = initRepo();
  const sessions = new Map();
  const client = {
    async createSession(agent, prompt, workspace) {
      const sessionId = `ses-${sessions.size + 1}`;
      sessions.set(sessionId, { sessionId, status: 'running', workspace, agentId: agent });
      return { sessionId, status: 'running', agentId: agent };
    },
    async listSessions() { return [...sessions.values()]; },
    async getSessionStatus(id) { return sessions.get(id) || { sessionId: id, status: 'completed' }; },
    async close() {},
  };
  const mgr = createTaskManager(repo);
  await mgr.launch([{ id: 'tk-race2', title: 't', scope: 'src/', deliver: 'x', verify: OK }], { manual: true });
  mutate(repo, 'tk-race2', (row) => { row.awaitingHubSession = true; });
  await superviseTasksOnce(client, { repoRoots: [repo] });
  const row = mgr.list().find((t) => t.id === 'tk-race2');
  assert.equal(row.state, STATES.WORKING, 'el agente sigue trabajando; no se verifica todavía');
  assert.ok(!row.card, 'sin ficha prematura');
});

test('WG-09 a task trapped in checking can be ruled out', async () => {
  const repo = initRepo();
  const mgr = createTaskManager(repo);
  await mgr.launch([{ id: 'tk-stuck', title: 't', scope: 'src/', deliver: 'x', verify: OK }], { manual: true });
  mutate(repo, 'tk-stuck', (row) => { row.state = STATES.VERIFYING; });
  mgr.transition('tk-stuck', STATES.DISCARDED, 'verify_interrumpido');
  assert.equal(mgr.list().find((t) => t.id === 'tk-stuck').state, STATES.DISCARDED);
});
