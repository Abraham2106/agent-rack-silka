import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { createAuthority } from '../src/silka/hub-authority.mjs';
import { harnessFreeEnv } from '../src/silka/hub-config.mjs';

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-authority-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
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

test('expired ancestors, invalid trees and publication environment', t => {
  const { dir, parent, child } = fixture(t);
  parent.expiresAt = new Date(0).toISOString();
  const guard = createAuthority(dir, [parent, child]);
  assert.equal(guard.reserve(child, randomUUID(), 'expired', true).code, 'E_BUDGET_EXHAUSTED');
  assert.throws(() => createAuthority(dir, [child]));
  assert.deepEqual(harnessFreeEnv({ GH_TOKEN: 'x', GitHub_Token: 'x', NPM_TOKEN: 'x',
    GITLAB_TOKEN: 'x', SSH_AUTH_SOCK: 'x', PATH: 'ok' }), { PATH: 'ok' });
});
