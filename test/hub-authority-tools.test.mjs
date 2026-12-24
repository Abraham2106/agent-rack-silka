// The strict hub's tools over real ledgers, receipts and one git worktree. Only Rack is simulated.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { installAuthority } from '../src/silka/hub-authority.mjs';
import { createPersistentRuns } from '../src/silka/persistent-runs.mjs';
import { prepareProjectWorktree } from '../src/silka/project-sessions.mjs';
import { launchTool } from '../src/silka/rack-launch-receipts.mjs';

const hour = 3600000;
const write = (file, data) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(data)); };

function fixture(t, specs) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-hub-tools-'));
  const previous = { SILKA_CONFIG_DIR: process.env.SILKA_CONFIG_DIR, SILKA_DATA_DIR: process.env.SILKA_DATA_DIR };
  process.env.SILKA_CONFIG_DIR = path.join(dir, 'config');
  process.env.SILKA_DATA_DIR = path.join(dir, 'data');
  t.after(() => {
    Object.assign(process.env, previous);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  const base = process.env.SILKA_CONFIG_DIR;
  const shared = path.join(base, 'delegation', 'shared');
  const receipts = path.join(base, 'launch-receipts', 'authority');
  const runs = createPersistentRuns({ directory: path.join(base, 'persistent-runs'), authorize: () => {}, actor: 'owner' });
  const grants = {};
  for (const [name, { parent, ...spec }] of Object.entries(specs)) {
    const projectSessionId = randomUUID();
    runs.setup({ projectSessionId });
    const row = runs.openEnsemble({ projectSessionId, name }, { name, workspace: 'test', purpose: 'check',
      originalRequest: 'check', doneWhen: 'verified', limits: 'local' });
    grants[name] = { id: row.id, project: projectSessionId, agent: 'codex', mode: 'workspace-write', maxTurns: 5,
      expiresAt: new Date(Date.now() + hour).toISOString(), ...(parent ? { parentId: grants[parent].id } : {}), ...spec };
  }
  const policy = path.join(dir, 'policy.json');
  write(policy, { grants: Object.values(grants) });
  const sessions = new Map();
  const launches = [];
  const text = value => ({ content: [{ type: 'text', text: value }] });
  const tool = (name, handler) => [name, { name, description: '', inputSchema: {}, handler }];
  const ctx = {
    config: { agents: { codex: { transport: 'codex_exec_json' }, pty: { transport: 'pty_interactive' } } },
    sessionManager: {
      getSession: id => sessions.get(id),
      cancelSession(id) { sessions.get(id).status = 'cancelling'; },
    },
    toolMap: new Map([
      tool(launchTool, async args => { launches.push(args.operation); return text('{"sessionId":"started"}'); }),
      tool('agent_session_send', async () => text('Successfully sent message to session.')),
      tool('agent_session_cancel', async ({ sessionId }) => { ctx.sessionManager.cancelSession(sessionId); return text('cancelled'); }),
    ]),
  };
  const auth = installAuthority(ctx, policy);
  const key = name => fs.readFileSync(path.join(base, 'authority', grants[name].id + '.key'), 'utf8');
  const call = async (toolName, name, args = {}) => JSON.parse((await ctx.toolMap.get(toolName)
    .handler({ project: grants[name].project, credential: key(name), ...args })).content[0].text);
  const live = name => auth.grants.find(g => g.id === grants[name].id);
  return { dir, shared, receipts, grants, sessions, launches, auth, call, live, ctx,
    reservations: () => Object.keys(JSON.parse(fs.readFileSync(path.join(base, 'authority', 'ledger.json'), 'utf8')).reservations).length };
}

function preparedLaunch(t, spec) {
  const f = fixture(t, { parent: spec });
  const root = path.join(f.dir, 'repo');
  fs.mkdirSync(root);
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false',
    '-c', 'core.hooksPath=' + path.join(f.dir, 'empty'), ...args], { cwd: root, windowsHide: true, encoding: 'utf8' }).trim();
  git('init', '-q');
  git('commit', '--allow-empty', '-qm', 'initial');
  const grant = f.grants.parent;
  const project = { id: grant.project, root, baseCommit: git('rev-parse', 'HEAD') };
  const operation = randomUUID();
  const entry = { ...prepareProjectWorktree(project, 'launch-key'), launchOperation: operation, agent: grant.agent, access: grant.mode };
  write(path.join(f.shared, 'projects.json'), { version: 1, projects: [project] });
  write(path.join(f.shared, grant.project + '.json'), { version: 1, entries: { launch: entry } });
  const launch = () => f.call(launchTool, 'parent', { operation, agent: grant.agent, mode: grant.mode,
    workspace: entry.worktreePath, prompt: 'Work' });
  return { ...f, operation, launch };
}

test('an operation reserved before expiry starts nothing afterwards unless its receipt exists', async t => {
  const f = preparedLaunch(t, {});
  assert.equal((await f.launch()).sessionId, 'started');
  f.live('parent').expiresAt = new Date(0).toISOString();
  assert.equal((await f.launch()).code, 'E_BUDGET_EXHAUSTED');
  assert.equal(f.launches.length, 1);
  write(path.join(f.receipts, f.operation + '.json'), { version: 1, binding: 'x', sessionId: 'started' });
  assert.equal((await f.launch()).sessionId, 'started');
  assert.equal(f.reservations(), 1);
});

test('a read-only launch its agent cannot enforce is refused before it costs a turn', async t => {
  const f = preparedLaunch(t, { agent: 'pty', mode: 'read-only' });
  assert.deepEqual(await f.launch(), { code: 'E_POLICY' });
  assert.equal(f.launches.length, 0);
  assert.equal(f.reservations(), 0);
});

test('a coordinator agent that cannot enforce read-only stops the hub at startup', t => {
  assert.throws(() => fixture(t, { parent: { agent: 'pty', coordinator: {} } }), /cannot enforce read-only/);
});
