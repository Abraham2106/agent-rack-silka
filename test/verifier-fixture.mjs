import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { approveSession, verifySession } from '../src/silka/verifier.mjs';
import { branchName, worktreePath } from '../src/silka/tasks/worktree.mjs';
import { criterionDigest, delegationEvidence, readTrustedVerification } from '../src/silka/evidence.mjs';
import { projectArtifactIdentity } from '../src/silka/project-sessions.mjs';

// A real repository with one completed worker session in its own worktree.
// `base` and `delivery` map paths to file bodies; no delivery means no commit.
// `links` maps paths to symlink targets in the base commit, whatever the system allows.
export function deliveredSession(t, { base = {}, links = {}, delivery, access } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-verifier-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  for (const key of ['SILKA_DATA_DIR', 'SILKA_CONFIG_DIR']) {
    const old = process.env[key];
    process.env[key] = path.join(dir, key);
    t.after(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old; });
  }
  const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=test@example.com',
    '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', '-c', 'core.hooksPath=' + path.join(dir, 'empty-hooks'), ...args],
  { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const write = (cwd, files) => {
    for (const [name, body] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(cwd, name)), { recursive: true });
      fs.writeFileSync(path.join(cwd, name), body);
    }
  };
  const root = path.join(dir, 'repo');
  fs.mkdirSync(root);
  git(root, 'init', '-q');
  write(root, { 'test/good.test.mjs': "import test from 'node:test'; test('works', () => {});", ...base });
  git(root, 'add', '.');
  for (const [name, target] of Object.entries(links)) {
    fs.writeFileSync(path.join(dir, 'link'), target);
    git(root, 'update-index', '--add', '--cacheinfo', '120000,' + git(root, 'hash-object', '-w', path.join(dir, 'link')) + ',' + name);
  }
  git(root, 'commit', '-qm', 'baseline');

  const id = 'project-1234', sessionId = 'session-1234', taskId = 'task-1234';
  const project = { id, root, baseCommit: git(root, 'rev-parse', 'HEAD') };
  const cwd = worktreePath(root, taskId);
  const entry = { taskId, branch: branchName(taskId), worktreePath: cwd, sessionId,
    criterionDigest: criterionDigest('works'), ...(access ? { access } : {}) };
  git(root, 'worktree', 'add', '-q', '-b', entry.branch, cwd);
  if (delivery) {
    write(cwd, delivery);
    git(cwd, 'add', '.');
    git(cwd, 'commit', '-qm', 'delivery');
  }
  fs.writeFileSync(path.join(dir, 'projects.json'), JSON.stringify({ version: 1, projects: [project] }));
  fs.writeFileSync(path.join(dir, id + '.json'), JSON.stringify({ version: 1, entries: { task: entry } }));

  const info = { status: 'completed', turnCount: 1, exitCode: 0 };
  const verificationDir = path.join(dir, id, 'verification');
  return {
    cwd, entry, git, info, sessionId, verificationDir,
    check: (...args) => verifySession(dir, [id, sessionId, git(cwd, 'rev-parse', 'HEAD'), ...args], async () => info),
    approve: (...why) => approveSession(dir, [id, sessionId, git(cwd, 'rev-parse', 'HEAD'), ...why], async () => info),
    // What silka_delegation_status would report about the stored record.
    verification: () => delegationEvidence({ info, entry, changes: { available: true }, result: null,
      readVerification: sid => readTrustedVerification(verificationDir, sid),
      artifactIdentity: () => projectArtifactIdentity(project, entry) }).verification.outcome,
    stored: () => JSON.parse(fs.readFileSync(path.join(verificationDir, sessionId + '.json'), 'utf8')),
    attempt: ref => JSON.parse(fs.readFileSync(path.join(verificationDir, 'attempts', ref + '.json'), 'utf8')),
  };
}
