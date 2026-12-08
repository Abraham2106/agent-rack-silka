import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const cfg = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-reg-'));
process.env.SILKA_CONFIG_DIR = cfg;
const { listTaskRepos, registerTaskRepo } = await import('../src/silka/tasks/repo-registry.mjs');

test('RR-01 calls with tasks in other projects are registered for supervisors', () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-otro-'));
  fs.mkdirSync(path.join(repo, '.silka', 'tasks-v1'), { recursive: true });
  registerTaskRepo(repo);
  registerTaskRepo(repo.toUpperCase());
  assert.deepEqual(listTaskRepos(), [path.resolve(repo)], 'sin duplicados aunque cambie la capitalización');
});

test('RR-02 a deleted repo (e.g. temporary test) is not monitored', () => {
  const gone = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-borrado-'));
  fs.mkdirSync(path.join(gone, '.silka', 'tasks-v1'), { recursive: true });
  registerTaskRepo(gone);
  fs.rmSync(gone, { recursive: true, force: true });
  assert.ok(!listTaskRepos().includes(path.resolve(gone)));
});

test('RR-03 a discarded task never log in even if it remains marked as a slope', async () => {
  const { createTaskManager } = await import('../src/silka/tasks/manager.mjs');
  const { mutateTaskStore } = await import('../src/silka/tasks/store.mjs');
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-desc-'));
  fs.mkdirSync(path.join(repo, '.git'));
  const mgr = createTaskManager(repo);
  mutateTaskStore(repo, (store) => {
    store.tasks.push({ id: 'tk-viva', state: 'planificada', awaitingHubSession: true, worktreePath: repo, setupDoneAt: 'x', title: 'viva', prompt: 'x', transitions: [] });
    store.tasks.push({ id: 'tk-muerta', state: 'descartada', awaitingHubSession: true, worktreePath: repo, title: 'muerta', prompt: 'x', transitions: [] });
    return store;
  });
  const created = [];
  const callHub = async (_tool, payload) => { created.push(payload.prompt); return { content: [{ type: 'text', text: JSON.stringify({ sessionId: `s${created.length}` }) }] }; };
  const started = await mgr.startPendingSessions({ callHub });
  assert.deepEqual(started, ['tk-viva']);
  assert.equal(created.length, 1);
});
