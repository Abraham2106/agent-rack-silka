import assert from 'node:assert/strict';
import { projectToolTransportError } from '../src/silka/project-reconnect.mjs';
import { test } from 'node:test';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createProjectSessions } from '../src/silka/project-sessions.mjs';

const cli = fileURLToPath(new URL('../src/silka/cli.mjs', import.meta.url));
const bench = fileURLToPath(new URL('../scripts/benchmark/project-reconnect.mjs', import.meta.url));

test('real stdio project reconnect uses an existing profile; no launch or worktree', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-reconnect-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const root = path.join(dir, 'repo with spaces');
  const other = path.join(dir, 'other');
  for (const p of [root, other]) fs.mkdirSync(p);
  const canonical = fs.realpathSync(root);
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' });
  git('init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(root, 'proof.txt'), 'before\n');
  git('add', 'proof.txt');
  git('-c', 'user.name=Silka test', '-c', 'user.email=test@example.invalid', '-c', 'core.hooksPath=' + path.join(dir, 'no-hooks'), 'commit', '-qm', 'fixture');
  const head = git('rev-parse', 'HEAD').trim();
  const beforeGit = [git('status', '--porcelain'), git('worktree', 'list', '--porcelain')];
  const configDir = path.join(dir, 'config');
  const directory = path.join(configDir, 'delegation', 'shared');
  const projects = createProjectSessions({ directory, ensureReady: async () => {},
    roots: () => [{ alias: 'proof', root: canonical }], resolveWorkspace: () => canonical });
  const original = await projects.open({ workspace: 'proof', name: 'Trial' }, 'test-opener');
  const ambiguous = await projects.open({ workspace: 'proof', name: 'Trial', sourceSessionId: 'different' }, 'test-opener');
  const unique = await projects.open({ workspace: 'proof', name: 'Perf' }, 'test-opener');
  const projectsFile = path.join(directory, 'projects.json');
  const before = fs.readFileSync(projectsFile, 'utf8');
  const write = (name, json) => {
    const target = path.join(dir, name);
    fs.writeFileSync(target, JSON.stringify(json));
    return target;
  };
  const env = { ...process.env, SILKA_CONFIG: write('hub.json', {
    allowedWorkspaces: [root, other],
    agents: {},
    security: { executionPolicy: 'read-only', requireSseAuth: true, sanitizeEnv: true },
  }), SILKA_CONFIG_DIR: configDir, SILKA_DATA_DIR: path.join(dir, 'data') };
  for (const k of ['SILKA_AGENT', 'SILKA_TASK_ID', 'SILKA_DEPTH']) delete env[k];
  const profile = write('own profile.json', { workspaces: { friendly: root } });
  const denied = write('other profile.json', { workspaces: { other } });
  const run = (script, ...args) => spawnSync(process.execPath, [script, ...args], {
    cwd: other, env, encoding: 'utf8', timeout: 30_000, windowsHide: true,
  });
  const reconnect = (id, profilePath) => run(cli, 'project', 'reconnect', id, '--config', profilePath);
  const ok = reconnect(original.projectSessionId, profile);
  assert.equal(ok.status, 0, ok.stderr);
  assert.deepEqual(JSON.parse(ok.stdout), { ...original, workspace: 'friendly', baseCommit: head, tasks: [], total: 0 });
  const distinct = reconnect(ambiguous.projectSessionId, profile);
  assert.equal(distinct.status, 0, distinct.stderr);
  assert.equal(JSON.parse(distinct.stdout).projectSessionId, ambiguous.projectSessionId);
  const blocked = reconnect(original.projectSessionId, denied);
  const missing = reconnect('00000000-0000-0000-0000-000000000000', denied);
  assert.equal(blocked.status, 1);
  assert.equal(missing.status, 1);
  assert.equal(blocked.stdout, '');
  assert.match(blocked.stderr, /E_NOT_FOUND/);
  assert.equal(blocked.stderr, missing.stderr);
  const invalid = reconnect('not-an-id', path.join(dir, 'missing-profile.json'));
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /E_INPUT/);

  if (process.env.SILKA_RUN_RECONNECT_BENCHMARK === '1') {
    const measured = run(bench, profile, unique.projectSessionId, unique.name, unique.origin);
    assert.equal(measured.status, 0, measured.stderr);
    const data = JSON.parse(measured.stdout);
    for (const arm of [data.cold, data.warm]) {
      assert.equal(arm.pairs, 10);
      assert.equal(arm.find.calls, 2);
      assert.equal(arm.direct.calls, 1);
    }
    t.diagnostic(JSON.stringify(data));
  }

  assert.equal(fs.readFileSync(projectsFile, 'utf8'), before);
  assert.deepEqual(fs.readdirSync(directory), ['projects.json']);
  assert.deepEqual([git('status', '--porcelain'), git('worktree', 'list', '--porcelain')], beforeGit);
  assert.equal(fs.existsSync(env.SILKA_DATA_DIR), false);
});

test('a lost delegation response stays ambiguous instead of becoming a generic connector error', () => {
  const timeout = { code: -32001, message: 'private details must not escape' };
  const error = projectToolTransportError('silka_delegate', timeout);
  assert.equal(error.code, 'E_LAUNCH_UNKNOWN');
  assert.match(error.message, /same idempotency key/);
  assert.doesNotMatch(error.message, /private details/);
  assert.equal(projectToolTransportError('silka_project_status', timeout).code, 'E_CONNECTOR');
  assert.equal(projectToolTransportError('silka_delegate', { code: -32601 }).code, 'E_CONNECTOR');
});
