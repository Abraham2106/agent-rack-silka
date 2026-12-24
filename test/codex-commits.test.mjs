// What a Codex worker may write in the Git folder, and which session gets it. The sandbox itself
// is Codex's: only scripts/e2e-ensemble-night.mjs --agent codex shows that a commit goes through.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { commitAccess, installCommitAccess } from '../src/silka/codex-commits.mjs';
import { createAuthority } from '../src/silka/hub-authority.mjs';
import { fixture, write } from './worker-fixture.mjs';

const codex = { agent: 'codex', allowCodexCommits: true };
const roots = args => { const at = args.indexOf('-c'); return at < 0 ? undefined : JSON.parse(args[at + 1].split('=')[1]); };

function repository(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'silka-commits-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const root = path.join(dir, 'repo');
  fs.mkdirSync(root);
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args],
    { cwd: root, windowsHide: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  git('init', '-q');
  git('commit', '-qm', 'initial', '--allow-empty');
  const worktree = path.join(dir, 'copy');
  git('worktree', 'add', '-q', '-b', 'silka/one', worktree);
  const common = git('rev-parse', '--path-format=absolute', '--git-common-dir');
  return { dir, root, git, worktree, common, access: (branch = 'silka/one') => commitAccess(root, worktree, branch) };
}

test('only what a commit on a silka branch writes is opened, also after the branches were packed', t => {
  const { git, worktree, common, access } = repository(t);
  const expected = { worktree, writable: ['worktrees/copy', 'objects', 'refs/heads/silka', 'logs/refs/heads/silka'].map(name => common + '/' + name) };
  assert.deepEqual(access(), expected);
  git('pack-refs', '--all', '--prune');
  fs.rmSync(path.join(common, 'refs/heads/silka'), { recursive: true, force: true });
  assert.deepEqual(access(), expected);
  assert.ok(expected.writable.every(folder => fs.statSync(folder).isDirectory()));
  assert.equal(access('main'), undefined);
});

test('nothing is opened where the hub could run a setting of the worker, or for a folder of another repository', t => {
  const { dir, git, worktree, access } = repository(t);
  git('config', 'extensions.worktreeConfig', 'true');
  assert.equal(access(), undefined);
  git('config', '--unset', 'extensions.worktreeConfig');
  assert.ok(access());
  execFileSync('git', ['init', '-q', path.join(dir, 'other')], { windowsHide: true });
  // Hidden on Windows, where a hidden file cannot be overwritten.
  fs.rmSync(path.join(worktree, '.git'));
  fs.writeFileSync(path.join(worktree, '.git'), 'gitdir: ' + path.join(dir, 'other', '.git'));
  assert.equal(access(), undefined);
});

test('one session gets the access, again on its next turn, and its configuration stays as it was', () => {
  const started = [];
  const manager = { trackRun(session, prompt) { started.push({ prompt, args: session.controller.adapter.defaultArgs, env: session.controller.agentConfig.env }); } };
  const run = installCommitAccess(manager);
  const agentConfig = { args: ['shim', 'codex', 'exec', '--json'], env: { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'a.b', GIT_CONFIG_VALUE_0: 'c' } };
  const session = () => ({ agentConfig, controller: { agentConfig, adapter: { defaultArgs: agentConfig.args } } });
  const before = JSON.parse(JSON.stringify(agentConfig));
  const mine = session();
  const access = { worktree: 'C:\\work tree', writable: ['C:/repo/.git/objects', 'C:/repo/.git/ñ "x"'] };
  for (const prompt of ['first', 'next']) run(access, () => manager.trackRun(mine, prompt));
  run(undefined, () => manager.trackRun(session(), 'refused'));
  manager.trackRun(session(), 'outside');
  for (const { args, env } of started.slice(0, 2)) {
    assert.deepEqual(args, ['shim', 'codex', 'exec', '-c', 'sandbox_workspace_write.writable_roots=["C:/repo/.git/objects","C:/repo/.git/ñ \\"x\\""]', '--json']);
    assert.deepEqual(env, { SILKA_CODEX_ESCALATION: '0', ...before.env, GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_1: 'safe.directory', GIT_CONFIG_VALUE_1: 'C:/work tree' });
  }
  for (const { args, env } of started.slice(2)) assert.deepEqual({ args, env }, before);
  assert.deepEqual(agentConfig, before);
  assert.equal(started.length, 4);
});

test('the hub gives it to the workers of a grant that asks, on both turns, and never to the coordinator', async t => {
  const f = fixture(t, { spec: codex });
  f.post('Write the limit');
  await f.answer({ workers: [{ task: 'write feature.mjs' }] });
  const [worker] = f.running();
  const given = session => roots(session.controller.adapter.defaultArgs ?? []);
  assert.equal(given(worker).length, 5, 'four for the commit and its mailbox');
  assert.match(given(worker)[0], /\/\.git\/worktrees\/shared-/);
  assert.match(given(worker)[4], /\/worker-mail\/shared-/);
  const coordinator = [...f.sessions.values()].filter(s => s.args.mode === 'read-only');
  assert.ok(coordinator.length && coordinator.every(s => !given(s)));
  f.deliver(worker, { 'feature.mjs': 'export const limit = n => n;\n' });
  await f.pass();
  await f.answer({ workers: [{ session: worker.id, task: 'negative numbers' }] });
  assert.equal(f.sends.length, 1);
  assert.deepEqual(given(f.sessions.get(worker.id)), given(worker));
});

test('without the option a worker starts exactly as configured', async t => {
  const f = fixture(t, { spec: { agent: 'codex' } });
  f.post('Write the limit');
  await f.answer({ workers: [{ task: 'write feature.mjs' }] });
  const [worker] = f.running();
  assert.equal(worker.controller.adapter.defaultArgs, undefined);
});

test('a copy that the worker pointed somewhere else runs nothing and delivers nothing', async t => {
  const f = fixture(t, { spec: codex });
  f.post('Write the limit');
  await f.answer({ workers: [{ task: 'write feature.mjs' }] });
  const [worker] = f.running();
  f.deliver(worker, { 'feature.mjs': 'export const limit = n => n;\n' });
  const copy = worker.args.workspace;
  const own = f.git(copy, 'rev-parse', '--absolute-git-dir');
  const branch = f.git(copy, 'symbolic-ref', 'HEAD');
  // Its own Git folder, whose settings name a program that Git runs for `git status`.
  const fake = path.join(f.dir, 'fake');
  const ran = path.join(f.dir, 'ran');
  const program = path.join(f.dir, 'program.sh');
  fs.cpSync(path.resolve(own, '../..'), fake, { recursive: true });
  write(program, '#!/bin/sh\necho ran > "' + ran.replaceAll('\\', '/') + '"\nexit 1\n');
  fs.chmodSync(program, 0o755);
  write(path.join(fake, 'config'), '[core]\n\trepositoryformatversion = 0\n\tfsmonitor = ' + program.replaceAll('\\', '/') + '\n');
  write(path.join(own, 'commondir'), fake);
  // The trap works, so that what follows proves something.
  try { execFileSync('git', ['status', '--porcelain'], { cwd: copy, stdio: 'ignore', windowsHide: true }); } catch { /* only the marker matters */ }
  assert.ok(fs.existsSync(ran), branch);
  fs.rmSync(ran);
  await f.pass();
  const [delivery] = f.events('worker-finished').map(f.delivery);
  assert.equal(delivery.commit, null);
  assert.ok(!fs.existsSync(ran));
});

test('the hub refuses to start when the option cannot be given safely', t => {
  const refuses = (options, message) => {
    assert.throws(() => fixture(t, options), message);
    t.mock.timers.reset();
  };
  refuses({ spec: { ...codex, agent: 'claude' } }, /only for Codex/);
  refuses({ spec: { ...codex, mode: 'read-only' } }, /only for Codex/);
  refuses({ spec: { ...codex, allowCodexCommits: 'yes' } }, /Invalid or reparented/);
  refuses({ spec: codex, before: ({ root, git }) => git(root, 'config', 'extensions.worktreeConfig', 'true') }, /extensions\.worktreeConfig/);
});

test('a child cannot have what its parent does not', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-commits-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const grant = more => ({ id: randomUUID(), project: randomUUID(), agent: 'codex', mode: 'workspace-write', maxTurns: 1, expiresAt: '2100-01-01T00:00:00Z', ...more });
  const tree = (parent, child) => { const top = grant(parent); return [top, grant({ parentId: top.id, ...child })]; };
  assert.throws(() => createAuthority(path.join(dir, 'a'), tree({}, codex)), /exceeds parent/);
  assert.ok(createAuthority(path.join(dir, 'b'), tree(codex, codex)));
  assert.ok(createAuthority(path.join(dir, 'c'), tree(codex, {})));
});
