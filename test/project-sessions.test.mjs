import assert from 'node:assert/strict';
import { execFileSync, } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createDelegation } from '../src/silka/delegation.mjs';
import { createProjectSessions, prepareProjectWorktree, projectChanges, projectWorktreeExists } from '../src/silka/project-sessions.mjs';
import { branchName, removeTaskWorktree, worktreePath } from '../src/silka/tasks/worktree.mjs';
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
    t.skip('root spelling differs only on win32');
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

test('project path: not-sent create retries on the same prepared worktree (item 1b)', async (t) => {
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

/** A project with a tracked secret, and the plain `git worktree add` its first launch would run. */
function interruptedProject(t, key) {
  const { repo } = makeRepo(t, 'RepoH');
  fs.writeFileSync(path.join(repo, '.env'), 'TOKEN=fixture');
  git(repo, 'add', '.env');
  commitFile(repo, 'second.txt', 'second file, whole');
  const project = { root: repo, id: '66666666-7777-4888-8999-aaaaaaaaaaaa', baseCommit: git(repo, 'rev-parse', 'HEAD') };
  const taskId = `shared-666666667777-${key}`;
  const wt = worktreePath(repo, taskId);
  const branch = branchName(taskId);
  t.after(() => fs.rmSync(wt, { recursive: true, force: true }));
  return { project, repo, wt, branch, add: () => {
    fs.mkdirSync(path.dirname(wt), { recursive: true });
    git(repo, 'worktree', 'add', '-q', '-b', branch, wt, project.baseCommit);
    return git(wt, 'rev-parse', '--absolute-git-dir');
  } };
}

/** What killing a real `git worktree add` mid-checkout leaves: no index, only its lock, and Git's own worktree lock. */
function killMidCheckout(gitDir) {
  fs.rmSync(path.join(gitDir, 'index'));
  fs.writeFileSync(path.join(gitDir, 'index.lock'), '');
  fs.writeFileSync(path.join(gitDir, 'locked'), 'initializing\n');
}

function assertComplete({ project, repo, wt, branch }, prepared) {
  assert.equal(prepared.worktreePath, wt);
  assert.equal(projectWorktreeExists(project, prepared), true);
  assert.equal(git(wt, 'rev-parse', 'HEAD'), project.baseCommit);
  assert.equal(git(wt, 'symbolic-ref', '--short', 'HEAD'), branch);
  assert.equal(fs.readFileSync(path.join(wt, 'base.txt'), 'utf8'), 'pinned-base');
  assert.equal(fs.readFileSync(path.join(wt, 'second.txt'), 'utf8'), 'second file, whole');
  assert.equal(fs.existsSync(path.join(wt, '.env')), false, 'the tracked secret is hidden');
  assert.equal(git(wt, 'ls-files', '-v', '.env'), 'S .env');
  assert.equal(git(wt, 'status', '--porcelain'), '');
  assert.equal(fs.existsSync(path.join(git(wt, 'rev-parse', '--absolute-git-dir'), 'index.lock')), false);
  assert.doesNotMatch(git(repo, 'worktree', 'list', '--porcelain'), /^locked/m);
}

test('interrupted add: a partial checkout is completed', (t) => {
  const fixture = interruptedProject(t, 'partialkey1');
  killMidCheckout(fixture.add());
  fs.rmSync(path.join(fixture.wt, 'second.txt'));
  assertComplete(fixture, prepareProjectWorktree(fixture.project, 'partialkey1'));
});

test('interrupted add: a half-written file is restored, with or without index.lock', (t) => {
  const fixture = interruptedProject(t, 'halfkey1');
  killMidCheckout(fixture.add());
  fs.writeFileSync(path.join(fixture.wt, 'second.txt'), 'second f');
  assertComplete(fixture, prepareProjectWorktree(fixture.project, 'halfkey1'));
  fs.writeFileSync(path.join(fixture.wt, 'second.txt'), 'second f');
  assertComplete(fixture, prepareProjectWorktree(fixture.project, 'halfkey1'));
});

test('interrupted add: a tracked secret is hidden when the kill landed before the hiding', (t) => {
  const fixture = interruptedProject(t, 'secretkey1');
  fixture.add();
  assert.equal(fs.existsSync(path.join(fixture.wt, '.env')), true);
  assertComplete(fixture, prepareProjectWorktree(fixture.project, 'secretkey1'));
});

test('interrupted add: a leftover branch on the base does not block the retry', (t) => {
  const fixture = interruptedProject(t, 'branchonly1');
  git(fixture.repo, 'branch', fixture.branch, fixture.project.baseCommit);
  assertComplete(fixture, prepareProjectWorktree(fixture.project, 'branchonly1'));
});

test('interrupted add: a registration locked as initializing does not block the retry', (t) => {
  // The directory can be missing, empty or hold only Git's link file.
  for (const [key, leave] of [
    ['lockednodir', () => {}],
    ['lockedempty', (wt) => fs.mkdirSync(wt)],
    ['lockedlink', (wt, gitDir) => { fs.mkdirSync(wt); fs.writeFileSync(path.join(wt, '.git'), `gitdir: ${gitDir}\n`); fs.rmSync(path.join(gitDir, 'HEAD')); }],
  ]) {
    const fixture = interruptedProject(t, key);
    const gitDir = fixture.add();
    killMidCheckout(gitDir);
    fs.rmSync(fixture.wt, { recursive: true, force: true });
    leave(fixture.wt, gitDir);
    assertComplete(fixture, prepareProjectWorktree(fixture.project, key));
  }
});

test('a leftover branch with a commit beyond the base is never recreated', (t) => {
  const fixture = interruptedProject(t, 'workkey1');
  const gitDir = fixture.add();
  commitFile(fixture.wt, 'work.txt', 'work');
  const work = git(fixture.wt, 'rev-parse', 'HEAD');
  fs.writeFileSync(path.join(gitDir, 'locked'), 'initializing\n');
  assert.throws(() => prepareProjectWorktree(fixture.project, 'workkey1'), /ya existe/);
  assert.equal(fs.readFileSync(path.join(fixture.wt, 'work.txt'), 'utf8'), 'work');
  fs.rmSync(fixture.wt, { recursive: true, force: true });
  assert.throws(() => prepareProjectWorktree(fixture.project, 'workkey1'), /already exists/);
  assert.equal(git(fixture.repo, 'rev-parse', fixture.branch), work);
});

test('a healthy worktree with untracked files is reused untouched', (t) => {
  const fixture = interruptedProject(t, 'healthykey1');
  const first = prepareProjectWorktree(fixture.project, 'healthykey1');
  fs.mkdirSync(path.join(first.worktreePath, '.silka'));
  fs.writeFileSync(path.join(first.worktreePath, '.silka', 'state.json'), '{}');
  fs.writeFileSync(path.join(first.worktreePath, 'draft.txt'), 'untracked');
  git(fixture.repo, 'worktree', 'lock', '--reason', 'kept by a person', first.worktreePath);
  const before = fs.statSync(path.join(first.worktreePath, 'base.txt'), { bigint: true });
  const second = prepareProjectWorktree(fixture.project, 'healthykey1');
  assert.equal(second.worktreePath, first.worktreePath);
  const after = fs.statSync(path.join(first.worktreePath, 'base.txt'), { bigint: true });
  assert.deepEqual([after.ino, after.mtimeNs], [before.ino, before.mtimeNs]);
  assert.equal(fs.readFileSync(path.join(first.worktreePath, '.silka', 'state.json'), 'utf8'), '{}');
  assert.equal(fs.readFileSync(path.join(first.worktreePath, 'draft.txt'), 'utf8'), 'untracked');
  assert.equal(fs.existsSync(path.join(first.worktreePath, '.env')), false);
  assert.match(git(fixture.repo, 'worktree', 'list', '--porcelain'), /^locked kept by a person$/m);
});
