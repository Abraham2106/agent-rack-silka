// What the hub reads from the files of Git has to be what Git itself answers.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { branchTip, gitFolders, headBranch, headCommit } from '../src/silka/tasks/git-files.mjs';
import { createTaskWorktree } from '../src/silka/tasks/worktree.mjs';

function fixture(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'silka-git-files-')));
  const previous = process.env.SILKA_DATA_DIR;
  process.env.SILKA_DATA_DIR = path.join(dir, 'data');
  t.after(() => { process.env.SILKA_DATA_DIR = previous; if (previous === undefined) delete process.env.SILKA_DATA_DIR; fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); });
  const root = path.join(dir, 'repo');
  fs.mkdirSync(root);
  const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd, windowsHide: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  const commit = (cwd, name) => { fs.writeFileSync(path.join(cwd, name), name); git(cwd, 'add', '-f', '.'); git(cwd, 'commit', '-qm', name); return git(cwd, 'rev-parse', 'HEAD'); };
  git(root, 'init', '-q', '-b', 'main');
  return { dir, root, git, commit };
}

test('it agrees with Git in a main and in a linked checkout, with loose and packed branches', t => {
  const { dir, root, git, commit } = fixture(t);
  assert.equal(headCommit(root), undefined, 'no commit yet');
  const first = commit(root, 'a');
  const linked = path.join(dir, 'linked');
  git(root, 'worktree', 'add', '-q', '-b', 'silka/part', linked);
  const agree = () => {
    for (const at of [root, linked]) {
      assert.equal(headCommit(at), git(at, 'rev-parse', 'HEAD'));
      const folders = gitFolders(at);
      assert.equal(path.resolve(folders.common), path.resolve(git(at, 'rev-parse', '--path-format=absolute', '--git-common-dir')));
      assert.equal(path.resolve(folders.own), path.resolve(git(at, 'rev-parse', '--absolute-git-dir')));
    }
    assert.equal(headBranch(linked), 'refs/heads/silka/part');
    assert.equal(branchTip(root, 'refs/heads/silka/part'), git(root, 'rev-parse', 'silka/part'));
  };
  agree();
  git(root, 'pack-refs', '--all');
  agree();
  const second = commit(linked, 'b');
  agree();
  assert.notEqual(first, second);
  assert.equal(branchTip(root, 'refs/heads/other'), null);
  assert.equal(branchTip(root, 'refs/heads/silka'), undefined, 'a folder is not a branch');
  git(linked, 'checkout', '-q', '--detach');
  assert.deepEqual([headBranch(linked), headCommit(linked)], [undefined, second]);
});

test('it leaves to Git what it cannot read', t => {
  const { dir, root, commit } = fixture(t);
  commit(root, 'a');
  assert.equal(gitFolders(dir), undefined);
  assert.equal(branchTip(root, 'refs/heads/../../config'), undefined);
  fs.mkdirSync(path.join(root, '.git', 'reftable'));
  assert.deepEqual([gitFolders(root), headCommit(root)], [undefined, undefined]);
});

test('every copy hides its secrets, also when an earlier commit had none', t => {
  const { root, commit } = fixture(t);
  const without = commit(root, 'a');
  const withSecret = commit(root, '.env');
  for (const [i, [base, hidden]] of [[without, []], [without, []], [withSecret, ['.env']], [withSecret, ['.env']]].entries()) {
    const made = createTaskWorktree(root, 'copy-' + i, base, { excludeState: false });
    assert.deepEqual(made.hiddenSecrets, hidden);
    assert.equal(fs.existsSync(path.join(made.worktreePath, '.env')), false);
  }
});
