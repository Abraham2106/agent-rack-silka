import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createAuthority } from '../src/silka/hub-authority.mjs';
import { harnessFreeEnv, agentEnv } from '../src/silka/hub-config.mjs';
import { spawnShellCommand } from '../src/silka/tasks/verify.mjs';

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-authority-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const grant = () => ({ id: randomUUID(), project: randomUUID(), agent: 'codex', mode: 'workspace-write',
    maxTurns: 3, expiresAt: new Date(Date.now() + 60000).toISOString() });
  const parent = grant();
  const child = { ...grant(), parentId: parent.id };
  const sibling = { ...grant(), parentId: parent.id };
  return { dir, parent, child, sibling };
}

test('reservations survive restarts, consume ancestor capacity and cannot be replayed for another action', t => {
  const { dir, parent, child, sibling } = fixture(t);
  const grants = [parent, child, sibling];
  const a = createAuthority(dir, grants);
  const key = fs.readFileSync(path.join(dir, child.id + '.key'), 'utf8');
  assert.equal(a.authenticate(key, parent.project), null);
  assert.equal(a.authenticate(key, child.project).id, child.id);
  assert.equal(a.authenticate('worker', child.project), null);
  const op = randomUUID();
  assert.equal(a.reserve(child, op, 'one', true), null);
  assert.equal(a.reserve(child, op, 'one', true), null);
  assert.equal(a.reserve(child, op, 'two', true).code, 'E_CONFLICT');
  assert.equal(a.reserve(sibling, op, 'one', true).code, 'E_CONFLICT');
  assert.equal(a.reserve(parent, randomUUID(), 'two', false), null);
  const b = createAuthority(dir, grants);
  assert.equal(b.budget(sibling).remaining, 1);
  assert.equal(b.reserve(sibling, randomUUID(), 'three', false), null);
  assert.equal(a.budget(child).remaining, 0);
  assert.equal(a.budget(parent).tree[0].children, 2);
  assert.equal(a.reserve(child, randomUUID(), 'four', true).code, 'E_BUDGET_EXHAUSTED');
  assert.equal(createAuthority(dir, [parent]).budget(parent).remaining, 0);
  assert.throws(() => createAuthority(dir, [parent, { ...child, parentId: undefined }]));
  assert.ok(!fs.readFileSync(path.join(dir, 'audit.jsonl'), 'utf8').includes(key));
});

test('expired ancestors and invalid trees', t => {
  const { dir, parent, child } = fixture(t);
  parent.expiresAt = new Date(0).toISOString();
  const guard = createAuthority(dir, [parent, child]);
  assert.equal(guard.reserve(child, randomUUID(), 'expired', true).code, 'E_BUDGET_EXHAUSTED');
  assert.throws(() => createAuthority(dir, [child]));
});

test('a reserved operation cannot start after expiry, but a started one stays recoverable', t => {
  const { dir, parent, child } = fixture(t);
  const started = new Set();
  const open = () => createAuthority(dir, [parent, child], operation => started.has(operation));
  const guard = open();
  const [never, launched] = [randomUUID(), randomUUID()];
  assert.equal(guard.reserve(child, never, 'one', true), null);
  assert.equal(guard.reserve(child, launched, 'two', true), null);
  started.add(launched);
  parent.expiresAt = new Date(0).toISOString();
  const later = open();
  assert.equal(later.reserve(child, never, 'one', true)?.code, 'E_BUDGET_EXHAUSTED');
  assert.equal(later.reserve(child, launched, 'two', true), null);
  assert.equal(later.reserve(child, launched, 'other', true).code, 'E_CONFLICT');
  assert.equal(later.budget(parent).tree[0].turns, 2);
});

test('a budget names the access its grant allows', t => {
  const { dir, parent, child } = fixture(t);
  child.mode = 'read-only';
  const guard = createAuthority(dir, [parent, child]);
  assert.equal(guard.budget(parent).mode, 'workspace-write');
  assert.equal(guard.budget(child).mode, 'read-only');
});

test('only one generation of children is admitted', t => {
  const { dir, parent, child, sibling } = fixture(t);
  assert.ok(createAuthority(dir, [parent, child, sibling]));
  assert.throws(() => createAuthority(dir, [parent, child, { ...sibling, id: randomUUID(), parentId: child.id }]),
    /one generation/);
});

test('publication credentials stay with the operator and never reach a launched agent', () => {
  const publication = { GH_TOKEN: 'x', GitHub_Token: 'x', NPM_TOKEN: 'x', GITLAB_TOKEN: 'x', SSH_AUTH_SOCK: 'x', GIT_ASKPASS: 'x' };
  const authority = { SILKA_ENSEMBLE_PROFILE: 'x', SILKA_AUTHORITY_POLICY: 'x', SILKA_ENSEMBLE_KEY: 'x' };
  const env = { ...publication, ...authority, CI: '1', PATH: 'ok' };
  assert.deepEqual(harnessFreeEnv(env), { ...publication, PATH: 'ok' });
  assert.deepEqual(agentEnv(env), { PATH: 'ok' });
});

test('a task check sees the operator credential and the agent shim withholds it', t => {
  const { dir } = fixture(t);
  const probe = path.join(dir, 'probe.mjs');
  const seen = path.join(dir, 'seen');
  const name = 'NPM_TOKEN';
  fs.writeFileSync(probe, 'import fs from "node:fs"; fs.writeFileSync(' + JSON.stringify(seen) + ', process.env.' + name + ' ?? "absent");');
  const previous = process.env[name];
  process.env[name] = 'fixture';
  try {
    spawnShellCommand(dir, `node "${probe}"`);
    assert.equal(fs.readFileSync(seen, 'utf8'), 'fixture');
    spawnSync(process.execPath, [path.resolve('shims/agent-shim.mjs'), 'codex', 'exec', '--json', 'Fixture'],
      { cwd: dir, env: { ...process.env, CODEX_BIN: probe }, windowsHide: true, timeout: 30000 });
    assert.equal(fs.readFileSync(seen, 'utf8'), 'absent');
  } finally {
    if (previous === undefined) delete process.env[name]; else process.env[name] = previous;
  }
});
