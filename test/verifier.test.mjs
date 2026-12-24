import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { verifySession } from '../src/silka/verifier.mjs';
import { branchName, worktreePath } from '../src/silka/tasks/worktree.mjs';
import { criterionDigest, delegationEvidence, readTrustedVerification } from '../src/silka/evidence.mjs';
import { projectArtifactIdentity } from '../src/silka/project-sessions.mjs';
import { defaultMissionVerify } from '../src/silka/mission-supervisor.mjs';

test('local checks bind a real Git delivery to the completed turn and mission gate', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-verifier-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  for (const key of ['SILKA_DATA_DIR', 'SILKA_CONFIG_DIR']) {
    const old = process.env[key];
    process.env[key] = path.join(dir, key);
    t.after(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old; });
  }
  const root = path.join(dir, 'repo');
  fs.mkdirSync(root);
  const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=test@example.com',
    '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=' + path.join(dir, 'empty-hooks'), ...args],
  { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git(root, 'init');
  fs.writeFileSync(path.join(root, 'good.mjs'), "import test from 'node:test'; import './delivery.mjs'; test('works', () => {});");
  fs.writeFileSync(path.join(root, 'bad.mjs'), "import test from 'node:test'; test('broken', () => {throw Error()});");
  fs.writeFileSync(path.join(root, 'empty.mjs'), '// no tests');
  fs.writeFileSync(path.join(root, 'skip.mjs'), "import test from 'node:test'; test.skip('skip', () => {});");
  git(root, 'add', '.');
  git(root, 'commit', '-m', 'baseline');
  const id = 'project-1234', sessionId = 'session-1234', taskId = 'task-1234';
  const project = { id, root, baseCommit: git(root, 'rev-parse', 'HEAD') };
  const cwd = worktreePath(root, taskId);
  const entry = { taskId, branch: branchName(taskId), worktreePath: cwd, sessionId, criterionDigest: criterionDigest('works') };
  git(root, 'worktree', 'add', '-b', entry.branch, cwd);
  fs.writeFileSync(path.join(cwd, 'delivery.mjs'), 'export default 42;');
  git(cwd, 'add', '.');
  git(cwd, 'commit', '-m', 'delivery');
  fs.writeFileSync(path.join(dir, 'projects.json'), JSON.stringify({ version: 1, projects: [project] }));
  fs.writeFileSync(path.join(dir, id + '.json'), JSON.stringify({ version: 1, entries: { task: entry } }));
  const info = { status: 'completed', turnCount: 1, exitCode: 0 };
  const check = (file, status = async () => info) =>
    verifySession(dir, [id, sessionId, git(cwd, 'rev-parse', 'HEAD'), file], status);
  const gate = () => defaultMissionVerify({ evidence: { execution: info }, statusEvidence: {
    evidence: delegationEvidence({ info, entry, changes: { available: true }, result: null,
      readVerification: sid => readTrustedVerification(path.join(dir, id, 'verification'), sid),
      artifactIdentity: () => projectArtifactIdentity(project, entry) }),
  } }).passed;
  assert.equal((await check('good.mjs')).outcome, 'passed');
  assert.equal(gate(), true);
  assert.equal((await check('missing.mjs')).outcome, 'not_run');
  assert.equal(gate(), false);
  assert.equal((await check('good.mjs')).outcome, 'passed');
  info.turnCount++;
  assert.equal(gate(), false);
  assert.equal((await check('bad.mjs')).outcome, 'failed');
  assert.equal(gate(), false);
  for (const file of ['empty.mjs', 'skip.mjs', 'missing.mjs']) {
    assert.equal((await check(file)).outcome, 'not_run');
    assert.equal(gate(), false);
  }
  assert.equal((await check('good.mjs', async () => ({ ...info, status: 'running' }))).outcome, 'stale');
  let turnCount = 1;
  assert.equal((await check('good.mjs', async () => ({ ...info, turnCount: turnCount++ }))).outcome, 'stale');
  fs.appendFileSync(path.join(cwd, 'good.mjs'), ' // changed');
  assert.equal((await check('good.mjs')).outcome, 'stale');
  git(cwd, 'commit', '-am', 'change check');
  assert.equal((await check('good.mjs')).reason, 'needs-human-review');
  assert.equal(gate(), false);
});
