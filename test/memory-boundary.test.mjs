import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createApiDispatcher } from '../src/silka/codemode/api-dispatch.mjs';
import { addMemory, confirmMemory, expireMemory, listMemory } from '../src/silka/memory.mjs';
import { appendNote, managerNotes } from '../src/silka/notes.mjs';
import { appendDecision, formatBlock, readDecisions } from '../src/silka/state.mjs';
import { gitRun } from '../src/silka/tasks/git.mjs';
import { createHubCallAdapter } from '../src/silka/tasks/hub-call.mjs';
import { createTaskManager } from '../src/silka/tasks/manager.mjs';
import { STATES } from '../src/silka/tasks/states.mjs';
import { superviseTasksOnce } from '../src/silka/tasks/supervisor.mjs';

function repoFixture(t) {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-memory-boundary-'));
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-memory-worktrees-'));
  const config = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-memory-config-'));
  const previous = { SILKA_DATA_DIR: process.env.SILKA_DATA_DIR, SILKA_CONFIG_DIR: process.env.SILKA_CONFIG_DIR };
  process.env.SILKA_DATA_DIR = data;
  process.env.SILKA_CONFIG_DIR = config;
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(config, { recursive: true, force: true });
    fs.rmSync(data, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  });
  gitRun(repo, ['init', '-b', 'main']);
  gitRun(repo, ['config', 'user.email', 'fixture@example.invalid']);
  gitRun(repo, ['config', 'user.name', 'Fixture']);
  fs.writeFileSync(path.join(repo, 'README.md'), 'base\n');
  gitRun(repo, ['add', 'README.md']);
  gitRun(repo, ['commit', '-m', 'base']);
  return repo;
}

function parkLedger(repo) {
  // Directory at the exact file path makes reads and append fail on Windows
  // and Linux without changing permissions or mocking unrelated disk I/O.
  const ledger = path.join(repo, '.silka', 'decisions.jsonl');
  const parked = ledger + '.parked';
  const before = fs.readFileSync(ledger);
  fs.renameSync(ledger, parked);
  fs.mkdirSync(ledger);
  return {
    restore() {
      assert.deepEqual(fs.readdirSync(ledger), []);
      assert.deepEqual(fs.readFileSync(parked), before);
      fs.rmdirSync(ledger);
      fs.renameSync(parked, ledger);
      assert.deepEqual(fs.readFileSync(ledger), before);
    },
  };
}

test('an unavailable memory ledger does not prevent a task, a scoped skill or verification', async (t) => {
  const repo = repoFixture(t);
  addMemory(repo, { type: 'aprendizaje', text: 'PRIVATE-MEMORY-FIXTURE', tags: ['src/'] });
  const ledger = parkLedger(repo);
  const dir = path.join(repo, '.silka', 'skills', 'implementador');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'fixture.md'), '---\nrol: implementador\nalcance: src/\n---\nSCOPED-SKILL-FIXTURE\n');
  let observed;
  let phase = 'running';
  const client = {
    async createSession(agent, prompt, workspace) {
      observed = { agentId: agent, prompt, workspace, sessionId: 'memory-boundary-session' };
      fs.mkdirSync(path.join(workspace, 'src'), { recursive: true });
      fs.writeFileSync(path.join(workspace, 'src', 'result.txt'), 'ok');
      return { ...observed, status: phase };
    },
    async listSessions() { return observed ? [{ ...observed, status: phase }] : []; },
    async getSessionStatus() { return { ...observed, status: phase }; },
  };
  const mgr = createTaskManager(repo);
  await mgr.launch([{
    id: 'tk-memory-offline', title: 'write a fixture', role: 'implementar', scope: 'src/',
    deliver: 'a fixture file', verify: 'node -e "process.exit(0)"',
  }], { callHub: createHubCallAdapter(client), manual: false });
  assert.ok(observed, 'a worktree agent was launched');
  assert.notEqual(observed.workspace, repo);
  assert.match(observed.prompt, /SCOPED-SKILL-FIXTURE/);
  assert.match(observed.prompt, /a fixture file/);
  assert.doesNotMatch(observed.prompt, /PRIVATE-MEMORY-FIXTURE|Memoria del proyecto/);
  phase = 'completed';
  await superviseTasksOnce(client, { repoRoots: [repo] });
  assert.equal(mgr.card('tk-memory-offline').gates, 'pass');
  assert.deepEqual(mgr.card('tk-memory-offline').files, ['src/result.txt']);
  const dispatch = createApiDispatcher({ workspace: repo });
  const inbox = await dispatch(['review', 'inbox'], []);
  assert.ok(JSON.stringify(inbox).includes('tk-memory-offline'), 'the verified task still appears in review');
  assert.ok(mgr.list().some((task) => task.id === 'tk-memory-offline' && task.state === STATES.LISTA));
  ledger.restore();
});

test('state and notes remain usable; explicit writes never report success against a broken ledger', async (t) => {
  const repo = repoFixture(t);
  const { text } = appendDecision({ workspace: repo, text: 'Keep checkout independent', author: 'fixture' });
  const pending = addMemory(repo, { type: 'aprendizaje', text: 'Unconfirmed', status: 'pendiente' });
  const confirmed = addMemory(repo, { type: 'preferencia', text: 'Old preference' });
  expireMemory(repo, confirmed.id);
  const ledger = parkLedger(repo);
  const dispatch = createApiDispatcher({ workspace: repo });
  assert.deepEqual(await dispatch(['memory', 'list'], [{}]), []);
  assert.deepEqual(readDecisions(repo), []);
  assert.match(formatBlock(repo), /Estado del proyecto/);
  assert.doesNotMatch(formatBlock(repo), /Keep checkout independent/);
  const sessionId = 'notes-memory-boundary-' + path.basename(repo);
  appendNote({ sessionId, text: 'Deliverable is ready', workspace: repo });
  assert.equal(managerNotes({ sessionId }).notes[0].text, 'Deliverable is ready');

  const rejectsWrite = (err) => Boolean(err && /EISDIR|EACCES|EPERM/.test(err.code ?? err.message));
  await assert.rejects(dispatch(['memory', 'add'], [{ type: 'preferencia', text: 'not saved' }]), rejectsWrite);
  assert.throws(() => appendDecision({ workspace: repo, text: 'Not saved either' }), rejectsWrite);
  ledger.restore();
  assert.equal(readDecisions(repo)[0].text, text);
  const recovered = listMemory(repo, { all: true });
  assert.equal(recovered.find(({ id }) => id === pending.id).status, 'pendiente');
  assert.equal(recovered.find(({ id }) => id === confirmed.id).status, 'vencida');
  assert.equal(confirmMemory(repo, pending.id).status, 'vigente');
});

test('an unavailable learning store does not hide a failed verification', async (t) => {
  const repo = repoFixture(t);
  appendDecision({ workspace: repo, text: 'Keep the verifier authoritative' });
  const ledger = parkLedger(repo);
  const mgr = createTaskManager(repo);
  await mgr.launch([{
    id: 'tk-memory-failure', title: 'verify a fixture', scope: 'src/', deliver: 'failed case',
    verify: 'node -e "process.exit(3)"', maxRepairs: 0,
  }]);
  await mgr.runAgentTurn('tk-memory-failure', (worktree) => {
    fs.mkdirSync(path.join(worktree, 'src'), { recursive: true });
    fs.writeFileSync(path.join(worktree, 'src', 'failure.txt'), 'expected rejection');
  });
  const row = mgr.list().find(({ id }) => id === 'tk-memory-failure');
  assert.equal(row.state, STATES.VERIFICACION_FALLIDA);
  assert.notEqual(mgr.card(row.id).gates, 'pass');
  ledger.restore();
});
