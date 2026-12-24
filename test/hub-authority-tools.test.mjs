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
import { continueTool, conversationTool, launchTool } from '../src/silka/rack-launch-receipts.mjs';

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
      tool(continueTool, async ({ sessionId }) => text(JSON.stringify({ sessionId, turn: 2 }))),
      tool(conversationTool, async () => text('{}')),
      tool('agent_session_cancel', async ({ sessionId }) => { ctx.sessionManager.cancelSession(sessionId); return text('cancelled'); }),
    ]),
  };
  const tools = new Map(ctx.toolMap);
  const auth = installAuthority(ctx, policy);
  const key = name => fs.readFileSync(path.join(base, 'authority', grants[name].id + '.key'), 'utf8');
  const call = async (toolName, name, args = {}) => JSON.parse((await ctx.toolMap.get(toolName)
    .handler({ project: grants[name].project, credential: key(name), ...args })).content[0].text);
  const live = name => auth.grants.find(g => g.id === grants[name].id);
  const reinstall = () => installAuthority({ ...ctx, toolMap: tools }, policy);
  return { dir, shared, receipts, grants, sessions, launches, auth, call, live, ctx, reinstall,
    reservations: () => Object.keys(JSON.parse(fs.readFileSync(path.join(base, 'authority', 'ledger.json'), 'utf8')).reservations).length };
}

const session = (f, id, status = 'running') => { f.sessions.set(id, { id, status }); return id; };
const cancel = 'silka_internal_cancel';
const resumeTool = 'silka_internal_resume';

test('the operator stops what a grant and its descendants run, after expiry and without a turn', async t => {
  const f = fixture(t, { parent: {}, child: { parent: 'parent' }, other: {} });
  const [worker, done, childWorker, foreign, coordinator, unacknowledged] = ['worker', 'done', 'child-worker', 'foreign', 'coordinator', 'unacknowledged']
    .map(id => session(f, id, id === 'done' ? 'completed' : 'running'));
  const ledger = (name, ...ids) => write(path.join(f.shared, f.grants[name].project + '.json'),
    { version: 1, entries: Object.fromEntries([...ids.map(id => [id, { sessionId: id }]), ['pending', { status: 'launch-unknown' }]]) });
  ledger('parent', worker, done, 'forgotten-by-the-hub');
  ledger('child', childWorker);
  ledger('other', foreign);
  // Known only by their receipt: a coordinator turn, and a child worker whose acknowledgement was lost.
  for (const [name, sessionId] of [['parent', coordinator], ['child', unacknowledged]]) {
    const operation = randomUUID();
    assert.equal(f.auth.guard.reserve(f.live(name), operation, 'digest'), null);
    write(path.join(f.receipts, operation + '.json'), { version: 1, binding: 'x', sessionId });
  }
  const running = () => [...f.sessions.values()].filter(s => s.status === 'running').map(s => s.id).sort();
  const before = running();

  assert.equal((await f.call('agent_session_cancel', 'parent', { sessionId: worker })).code, 'E_POLICY');
  assert.equal((await f.call(cancel, 'parent', { credential: 'worker' })).code, 'E_POLICY');
  assert.equal((await f.call(cancel, 'child', { sessionId: worker })).code, 'E_POLICY');
  assert.equal((await f.call(cancel, 'parent', { sessionId: foreign })).code, 'E_POLICY');
  // An unset shell variable must not turn "stop this one" into "stop everything".
  assert.equal((await f.call(cancel, 'parent', { sessionId: '' })).code, 'E_POLICY');
  assert.equal((await f.call(cancel, 'parent', { sessionId: null })).code, 'E_INPUT');
  assert.deepEqual(running(), before);

  for (const name of ['parent', 'child']) f.live(name).expiresAt = new Date(0).toISOString();
  assert.deepEqual(await f.call(cancel, 'parent', { sessionId: childWorker }), { cancelling: [childWorker] });
  assert.deepEqual(await f.call(cancel, 'parent', { sessionId: done }), { cancelling: [] });
  assert.deepEqual((await f.call(cancel, 'parent')).cancelling.sort(), [coordinator, unacknowledged, worker].sort());
  assert.deepEqual(running(), [foreign]);
  assert.equal(f.reservations(), 2);
});

test('stopping an ensemble pauses it until the operator resumes', async t => {
  const f = fixture(t, { parent: { coordinator: { maxAttempts: 1 } }, child: { parent: 'parent' } });
  const { runs } = f.auth;
  const row = runs.findEnsemble(f.grants.parent.project);
  const child = runs.findEnsemble(f.grants.child.project);
  const state = async name => (await f.call('silka_internal_budget', name)).state;
  runs.ensembleBoard(row, ['post', 'one', 'note', 'work'], { tree: [{ id: row.id }], remaining: 1 });
  assert.equal(await state('parent'), 'active');
  assert.equal((await f.call(cancel, 'parent', { sessionId: 'foreign' })).code, 'E_POLICY');
  assert.equal(await state('parent'), 'active', 'stopping one session pauses nothing');
  assert.deepEqual(await f.call(cancel, 'parent'), { cancelling: [], paused: true });
  assert.deepEqual([await state('parent'), await state('child')], ['paused', 'paused']);
  assert.equal(runs.wakes.prepare(row).active, undefined, 'a paused coordinator starts no turn');
  assert.equal(runs.haltState({ runId: row.rootRunId }).halted, true, 'missions and views read the halt of the run');
  assert.deepEqual(await f.call(resumeTool, 'parent'), { state: 'active' });
  assert.equal(runs.wakes.halted(child), false);
  assert.equal(runs.haltState({ runId: row.rootRunId }).halted, false);
  runs.wakes.step(row, runs.wakes.prepare(row).active, { fail: 'timeout' }, 1);
  assert.equal(await state('parent'), 'blocked: timeout');
  assert.equal((await f.call(resumeTool, 'parent', { credential: 'worker' })).code, 'E_POLICY');
  await f.call(resumeTool, 'parent');
  assert.equal(runs.wakes.prepare(row).active.messages[0].text, 'work');
});

test('a pause needs no role in the run, and only its own resume lifts it', async t => {
  const f = fixture(t, { parent: {}, child: { parent: 'parent' } });
  const { runs } = f.auth;
  const [row, child] = ['parent', 'child'].map(name => runs.findEnsemble(f.grants[name].project));
  const agent = createPersistentRuns({ directory: path.join(process.env.SILKA_CONFIG_DIR, 'persistent-runs'), authorize: () => {}, actor: 'dot' });
  agent.grantRun({ runId: row.rootRunId, participantId: 'dot', role: 'owner' });
  assert.equal((await f.call(cancel, 'parent')).paused, true, 'roles in the run do not matter');
  // Any agent of the project may use the run tool. It does not reach the hub's own pause.
  for (const { rootRunId } of [row, child]) agent.setHalted({ runId: rootRunId, halted: false });
  assert.deepEqual([runs.wakes.halted(row), runs.wakes.halted(child)], [true, true]);
  await f.call(cancel, 'child');
  await f.call(resumeTool, 'parent');
  assert.deepEqual([runs.wakes.halted(row), runs.wakes.halted(child)], [false, true], 'the child was also stopped on its own');
  assert.deepEqual(await f.call(resumeTool, 'child'), { state: 'active' });
  agent.setHalted({ runId: row.rootRunId, halted: true, reason: 'the mission waits' });
  assert.deepEqual(await f.call(resumeTool, 'parent'), { state: 'halted' }, 'a halt of the run is not a pause to undo');
});

test('a pause written as a halt of the run is still lifted', async t => {
  const f = fixture(t, { parent: {} });
  const { runs } = f.auth;
  runs.setHalted({ runId: runs.findEnsemble(f.grants.parent.project).rootRunId, halted: true, reason: 'silka stop' });
  assert.deepEqual(await f.call(resumeTool, 'parent'), { state: 'active' });
});

test('a child that joins a paused family starts paused', async t => {
  const f = fixture(t, { parent: {}, child: { parent: 'parent' } });
  const { wakes, findEnsemble } = f.auth.runs;
  const child = findEnsemble(f.grants.child.project);
  await f.call(cancel, 'parent');
  wakes.pause(child, f.grants.parent.id, false);
  f.reinstall();
  assert.equal(wakes.halted(child), true);
});

test('a coordinator agent that cannot enforce read-only stops the hub at startup', t => {
  assert.throws(() => fixture(t, { parent: { agent: 'pty', coordinator: {} } }), /cannot enforce read-only/);
});

test('a grant that never delegated has nothing to stop', async t => {
  const f = fixture(t, { parent: {} });
  assert.deepEqual(await f.call(cancel, 'parent'), { cancelling: [], paused: true });
});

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

test('a paused ensemble launches nothing and is not charged', async t => {
  const f = preparedLaunch(t, {});
  await f.call(cancel, 'parent');
  assert.deepEqual(await f.launch(), { code: 'E_HALTED' });
  assert.equal(f.launches.length + f.reservations(), 0);
  await f.call(resumeTool, 'parent');
  assert.equal((await f.launch()).sessionId, 'started');
});

test('a read-only launch its agent cannot enforce is refused before it costs a turn', async t => {
  const f = preparedLaunch(t, { agent: 'pty', mode: 'read-only' });
  assert.deepEqual(await f.launch(), { code: 'E_POLICY' });
  assert.equal(f.launches.length, 0);
  assert.equal(f.reservations(), 0);
});
