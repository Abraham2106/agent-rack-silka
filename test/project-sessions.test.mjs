import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createDelegation } from '../src/silka/delegation.mjs';
import { createProjectSessions, prepareProjectWorktree, projectChanges, projectWorktreeExists } from '../src/silka/project-sessions.mjs';
import { removeTaskWorktree } from '../src/silka/tasks/worktree.mjs';
import { pathsEqual } from '../src/silka/paths.mjs';

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }).trim();
}

function makeRepo(t, name = 'RepoA') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-project-sessions-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const repo = path.join(dir, name);
  fs.mkdirSync(repo);
  git(repo, 'init', '-q');
  git(repo, 'config', 'user.email', 'fixture@example.invalid');
  git(repo, 'config', 'user.name', 'Fixture');
  fs.writeFileSync(path.join(repo, 'base.txt'), 'pinned-base');
  git(repo, 'add', 'base.txt');
  git(repo, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'initial');
  return { dir, repo };
}

function commitFile(repo, file, text) {
  fs.writeFileSync(path.join(repo, file), text);
  git(repo, 'add', file);
  git(repo, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', `add ${file}`);
}

function clientFor(directory, root) {
  return createProjectSessions({
    directory,
    roots: () => [{ alias: 'api', root }],
    resolveWorkspace: (alias) => {
      if (alias !== 'api') throw Object.assign(new Error('invalid alias'), { code: 'E_SCOPE' });
      return root;
    },
    ensureReady: async () => {},
  });
}

test('pathsEqual normalizes slashes and trailing separators, case only on win32', () => {
  assert.equal(pathsEqual('/a/b/', '/a/b'), true);
  assert.equal(pathsEqual('a\\b\\', 'a/b'), process.platform === 'win32');
  assert.equal(pathsEqual('/a/b', '/a/c'), false);
  if (process.platform === 'win32') {
    assert.equal(pathsEqual('C:\\RepoA\\', 'c:/repoa'), true);
  } else {
    assert.equal(pathsEqual('/Tmp/RepoA', '/tmp/repoa'), false);
  }
});

test('root case: reopening with a differently-cased root reuses the pinned project', async (t) => {
  if (process.platform !== 'win32') {
    t.skip('root grafía case only differs on win32');
    return;
  }
  const { dir, repo } = makeRepo(t, 'RepoA');
  const directory = path.join(dir, 'projects');
  const lowerRepo = path.join(path.dirname(repo), 'repoa');
  const first = clientFor(directory, repo);
  const opened = await first.open({ workspace: 'api', name: 'X' }, 'opencode');
  commitFile(repo, 'second.txt', 'second');
  const second = clientFor(directory, lowerRepo);
  const reopened = await second.open({ workspace: 'api', name: 'X' }, 'opencode');
  assert.equal(reopened.projectSessionId, opened.projectSessionId);
  assert.equal(reopened.baseCommit, opened.baseCommit);
  const found = second.find({ name: 'X', origin: 'opencode' });
  assert.equal(found.total, 1);
  assert.equal(found.ambiguous, false);
  assert.equal(found.matches[0].projectSessionId, opened.projectSessionId);
});

test('baseCommit is read after ensureReady, and reopening keeps the pin', async (t) => {
  const { dir, repo } = makeRepo(t, 'RepoB');
  const directory = path.join(dir, 'projects');
  let commitOnReady = true;
  const sessions = createProjectSessions({
    directory,
    roots: () => [{ alias: 'api', root: repo }],
    resolveWorkspace: () => repo,
    ensureReady: async () => {
      if (commitOnReady) commitFile(repo, 'during-ready.txt', 'advanced during wait');
    },
  });
  const opened = await sessions.open({ workspace: 'api', name: 'Y' }, 'opencode');
  assert.equal(opened.baseCommit, git(repo, 'rev-parse', 'HEAD'));
  commitOnReady = false;
  commitFile(repo, 'after-open.txt', 'advanced after open');
  const reopened = await sessions.open({ workspace: 'api', name: 'Y' }, 'opencode');
  assert.equal(reopened.projectSessionId, opened.projectSessionId);
  assert.equal(reopened.baseCommit, opened.baseCommit);
});

test('junctioned data dir: prepared worktree exists and reports changes; deleted worktree does not', async (t) => {
  const { dir, repo } = makeRepo(t, 'RepoC');
  const realData = path.join(dir, 'real-data');
  const junction = path.join(dir, 'data-link');
  fs.mkdirSync(realData);
  try {
    fs.symlinkSync(realData, junction, 'junction');
  } catch (err) {
    t.skip(`cannot create a junction in this environment (${err.code ?? err.message})`);
    return;
  }
  t.after(() => {
    try { fs.rmdirSync(junction); } catch { /* link already gone */ }
  });
  const previous = process.env.SILKA_DATA_DIR;
  process.env.SILKA_DATA_DIR = junction;
  try {
    const project = { root: repo, id: '11111111-2222-4333-8444-555555555555', baseCommit: git(repo, 'rev-parse', 'HEAD') };
    const task = prepareProjectWorktree(project, 'junctionkey1');
    assert.equal(projectWorktreeExists(project, task), true);
    assert.equal(projectChanges(project, task).available, true);
    fs.rmSync(task.worktreePath, { recursive: true, force: true });
    assert.equal(projectWorktreeExists(project, task), false);
  } finally {
    if (previous === undefined) delete process.env.SILKA_DATA_DIR;
    else process.env.SILKA_DATA_DIR = previous;
  }
});

test('switching branch inside the worktree makes projectWorktreeExists false', async (t) => {
  const { repo } = makeRepo(t, 'RepoD');
  const project = { root: repo, id: '22222222-3333-4444-8555-666666666666', baseCommit: git(repo, 'rev-parse', 'HEAD') };
  const task = prepareProjectWorktree(project, 'branchkey1');
  try {
    git(repo, 'branch', 'other-branch');
    git(task.worktreePath, 'checkout', 'other-branch');
    assert.equal(projectWorktreeExists(project, task), false);
    git(task.worktreePath, 'checkout', '--detach');
    assert.equal(projectWorktreeExists(project, task), false);
  } finally {
    try { removeTaskWorktree(project.root, task.taskId, task.worktreePath); } catch { /* temp cleanup handles it */ }
  }
});

test('prepareProjectWorktree is idempotent for the same key (item 1a)', async (t) => {
  const { repo } = makeRepo(t, 'RepoE');
  const project = { root: repo, id: '33333333-4444-4555-8666-777777777777', baseCommit: git(repo, 'rev-parse', 'HEAD') };
  const first = prepareProjectWorktree(project, 'idempotentkey1');
  try {
    const second = prepareProjectWorktree(project, 'idempotentkey1');
    assert.equal(second.taskId, first.taskId);
    assert.equal(second.worktreePath, first.worktreePath);
    assert.equal(second.branch, first.branch);
  } finally {
    try { removeTaskWorktree(project.root, first.taskId, first.worktreePath); } catch { /* temp cleanup handles it */ }
  }
});

test('project route: not-sent create retries on the same prepared worktree (item 1b)', async (t) => {
  const { dir, repo } = makeRepo(t, 'RepoF');
  const project = { root: repo, id: '44444444-5555-4666-8777-888888888888', baseCommit: git(repo, 'rev-parse', 'HEAD') };
  const projectSessionId = 'session-proj-123456';
  let attempts = 0;
  let successfulCreates = 0;
  const workspacesUsed = [];
  const api = createDelegation({
    file: path.join(dir, 'ledger.json'),
    resolveWorkspace: () => repo,
    selectAgent: () => ({ agent: 'codex' }),
    stamp: (prompt) => prompt,
    prepareTask: (key) => prepareProjectWorktree(project, key),
    validateTask: (entry) => projectWorktreeExists(project, entry),
    taskChanges: (entry) => projectChanges(project, entry),
    launchPollMs: 10,
    launchWaitMs: 250,
    async callHub(name, payload) {
      if (name === 'agent_session_create') {
        attempts += 1;
        workspacesUsed.push(payload.workspace);
        if (attempts === 1) throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'E_NOT_SENT' });
        successfulCreates += 1;
        return { status: 'running', sessionId: projectSessionId, agentId: 'codex' };
      }
      if (name === 'agent_session_status') {
        return { status: 'running', sessionId: projectSessionId, agentId: 'codex', supportsFollowUp: true };
      }
      throw new Error('unexpected tool');
    },
  });
  const spec = { workspace: 'shared-project', role: 'implement', access: 'workspace-write',
    task: 'Tarea de proyecto.', acceptance: 'Hecho.', idempotencyKey: 'proj-retry-1' };
  try {
    await assert.rejects(api.delegate(spec), { code: 'E_NOT_SENT' });
    const retried = await api.delegate(spec);
    assert.equal(retried.sessionId, projectSessionId);
    assert.equal(retried.reused, false);
    assert.equal(attempts, 2);
    assert.equal(successfulCreates, 1);
    assert.equal(workspacesUsed[1], workspacesUsed[0]);
    assert.equal(projectWorktreeExists(project, {
      taskId: path.basename(workspacesUsed[0]), worktreePath: workspacesUsed[0],
      branch: `silka/${path.basename(workspacesUsed[0])}`,
    }), true);
  } finally {
    try {
      removeTaskWorktree(project.root, path.basename(workspacesUsed[0] ?? ''), workspacesUsed[0]);
    } catch { /* temp cleanup handles it */ }
  }
});

test('prepareProjectWorktree does not reuse a worktree whose HEAD moved off baseCommit (WP-C3)', async (t) => {
  const { repo } = makeRepo(t, 'RepoG');
  const project = { root: repo, id: '55555555-6666-4777-8888-999999999999', baseCommit: git(repo, 'rev-parse', 'HEAD') };
  const first = prepareProjectWorktree(project, 'movedheadkey1');
  try {
    // A new commit inside the prepared worktree moves its HEAD off the pin:
    // reusing it would silently base a new task on the wrong commit.
    fs.writeFileSync(path.join(first.worktreePath, 'moved.txt'), 'moved');
    git(first.worktreePath, 'add', 'moved.txt');
    git(first.worktreePath, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'moved head');
    assert.throws(() => prepareProjectWorktree(project, 'movedheadkey1'), /ya existe/);
  } finally {
    try { removeTaskWorktree(project.root, first.taskId, first.worktreePath); } catch { /* temp cleanup handles it */ }
  }
});
