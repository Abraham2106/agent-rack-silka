// BUG-08: agent-rack refused to create the session in the worktree task because the folder of
// worktrees of Silka was not in allowedWorkspaces. The hub passes an effective config that the
// adds (and nothing else). The actual test against agent-rack is in scripts/e2e-worktree-session.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { effectiveAgentRackConfig, silkaWorktreesRoot, writeEffectiveAgentRackConfig } from '../src/silka/hub.mjs';
import { worktreePath } from '../src/silka/tasks/worktree.mjs';

const user = { port: 8987, allowedWorkspaces: ['C:/Users/x/Documents/Development'], agents: { codex: { command: 'node' } } };

test('AW-01 the effective config adds only worktrees folder from Silka', () => {
  const eff = effectiveAgentRackConfig(user);
  assert.deepEqual(eff.allowedWorkspaces, [...user.allowedWorkspaces, silkaWorktreesRoot()]);
  assert.deepEqual(eff.agents, user.agents, 'el resto de la config no cambia');
  assert.deepEqual(user.allowedWorkspaces, ['C:/Users/x/Documents/Development'], 'la config del usuario no se muta');
});

test('AW-02 if the folder is already covered by an allowed route, nothing is added', () => {
  const covered = { ...user, allowedWorkspaces: [path.dirname(silkaWorktreesRoot())] };
  assert.equal(effectiveAgentRackConfig(covered), covered);
});

test('AW-03 the worktree of any task is within an allowed route of effective config', () => {
  const eff = effectiveAgentRackConfig(user);
  const wt = path.resolve(worktreePath(process.cwd(), 'tk-cualquiera'));
  const norm = (p) => path.resolve(p).replaceAll('\\', '/').toLowerCase();
  assert.ok(eff.allowedWorkspaces.some((w) => norm(wt).startsWith(`${norm(w)}/`)), `${wt} no está permitido`);
});

test('AW-04 the effective config is written separately, without touching the user file', () => {
  const file = writeEffectiveAgentRackConfig(user, 18997);
  assert.ok(fs.existsSync(file));
  assert.ok(!file.endsWith('agent-rack.config.json'));
  assert.ok(JSON.parse(fs.readFileSync(file, 'utf8')).allowedWorkspaces.includes(silkaWorktreesRoot()));
});
