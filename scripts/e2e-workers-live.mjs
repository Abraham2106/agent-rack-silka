// Explicit opt-in, with a real model: a coordinator splits one request between
// workers, the hub is killed once both have delivered, and the operator checks each
// commit with a pinned Node test. A few minutes and at most 12 turns.
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { harnessFreeEnv } from '../src/silka/hub-config.mjs';
import { writeDurableJson } from '../src/silka/lock.mjs';
import { createPersistentRuns } from '../src/silka/persistent-runs.mjs';
import { signalProcessTree } from '../src/silka/proc.mjs';
import { createProjectSessions } from '../src/silka/project-sessions.mjs';

const [, , live, target, ...claudeArgs] = process.argv;
if (live !== '--live' || !target) throw Error('Use --live <new isolated directory> [arguments for claude, such as --model <model>]');
const dir = path.resolve(target);
fs.mkdirSync(dir);
const root = path.resolve(import.meta.dirname, '..');
const cli = path.join(root, 'src/silka/cli.mjs');
const repo = path.join(dir, 'sample');
const started = Date.now();
const log = { started: new Date(started).toISOString(), claudeArgs, status: 'starting', restarts: 0, checks: [] };
const save = () => writeDurableJson(path.join(dir, 'report.json'), log);
const git = (...args) => execFileSync('git', ['-c', 'core.hooksPath=' + path.join(dir, 'empty'), '-c', 'commit.gpgsign=false', ...args],
  { cwd: repo, windowsHide: true, encoding: 'utf8' }).trim();
const parts = {
  limit: 'for (const n of [-4, 0, 3, 10, 14]) assert.equal(limit(n), Math.max(0, Math.min(n, 10)));',
  slug: "assert.equal(slug('  Hello, World!  '), 'hello-world'); assert.equal(slug('a -- b'), 'a-b'); assert.equal(slug('***'), '');",
};
let hub;
try {
  fs.mkdirSync(repo);
  git('init', '-q');
  // The workers commit here: a disposable identity, not the operator's.
  git('config', 'user.name', 'Silka Test');
  git('config', 'user.email', 'test@example.invalid');
  for (const [name, check] of Object.entries(parts)) {
    fs.writeFileSync(path.join(repo, name + '.test.mjs'), `import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { ${name} } from './${name}.mjs';\ntest('${name}', () => { ${check} });\n`);
  }
  git('add', '.');
  git('commit', '-qm', 'Tests');
  const projects = createProjectSessions({ directory: path.join(dir, 'delegation/shared'),
    roots: () => [{ alias: 'sample', root: repo }], resolveWorkspace: () => repo, ensureReady: async () => {} });
  const project = await projects.open({ workspace: 'sample', name: 'Workers' }, 'silka-ensemble');
  const runsDir = path.join(dir, 'persistent-runs');
  const runs = createPersistentRuns({ directory: runsDir, authorize: () => {}, actor: 'operator' });
  runs.setup({ projectSessionId: project.projectSessionId });
  const row = runs.openEnsemble(project, { workspace: 'sample', name: project.name,
    originalRequest: 'Write limit.mjs and slug.mjs so that limit.test.mjs and slug.test.mjs pass.',
    purpose: 'Two small independent modules, one delivery each.', doneWhen: 'Each module passes its own test in a commit that changes no test.',
    limits: 'Do not change the tests. No dependencies. No network.' });
  const socket = net.createServer();
  await new Promise(resolve => socket.listen(0, '127.0.0.1', resolve));
  const { port } = socket.address();
  await new Promise(resolve => socket.close(resolve));
  const config = path.join(dir, 'rack.json');
  const policy = path.join(dir, 'policy.json');
  writeDurableJson(config, { port, transport: 'sse', allowedWorkspaces: [repo],
    agents: { claude: { name: 'Claude Code', command: 'claude', transport: 'claude_stream_json', args: ['-p', '--output-format', 'json', '--strict-mcp-config',
      '--allowedTools', 'Bash(git add *)', 'Bash(git commit *)', 'Bash(node --test *)', ...claudeArgs] } },
    security: { executionPolicy: 'workspace-write', sanitizeEnv: true, requireSseAuth: true, maxConcurrentSessions: 3 } });
  writeDurableJson(policy, { grants: [{ id: row.id, project: row.projectSessionId, maxTurns: 12, agent: 'claude', mode: 'workspace-write',
    expiresAt: new Date(started + 1800000).toISOString(), coordinator: { maxAttempts: 2, timeoutMs: 180000,
      workers: { maxActive: 2, maxTotal: 3, timeoutMs: 300000, acceptUnsandboxedAgentWorkspaceWriteRisk: true } } }] });
  const env = { ...harnessFreeEnv(process.env), SILKA_CONFIG: config, SILKA_CONFIG_DIR: dir, SILKA_DATA_DIR: path.join(dir, 'data'),
    SILKA_AUTHORITY_POLICY: policy, SILKA_RUN_STORE: 'file' };
  const startHub = () => {
    const fd = fs.openSync(path.join(dir, 'hub.log'), 'a');
    hub = spawn(process.execPath, [cli, 'hub'], { cwd: root, env, stdio: ['ignore', fd, fd], windowsHide: true, detached: process.platform !== 'win32' });
    fs.closeSync(fd);
  };
  const look = () => {
    const db = JSON.parse(fs.readFileSync(path.join(runsDir, 'runs.json'), 'utf8'));
    const views = db.runs[row.rootRunId].events.map(id => db.events[id].view);
    const of = kind => views.filter(v => v.kind === kind);
    return { state: db.coordinators?.[row.id], submitted: of('verification-request').map(v => v.text),
      finished: of('worker-finished').map(v => JSON.parse(v.text)), verdicts: of('verdict').map(v => JSON.parse(v.text)) };
  };
  const waitFor = async (what, check) => {
    log.status = 'waiting for ' + what;
    save();
    for (const deadline = Date.now() + 360000; ; await delay(1000)) {
      const seen = look();
      if (check(seen)) return seen;
      assert.equal(hub.exitCode, null, 'the test hub stopped');
      if (seen.state?.blocked) throw Error('Coordinator blocked: ' + seen.state.blocked);
      if (Date.now() > deadline) throw Error('Timed out waiting for ' + what + ': ' + JSON.stringify(seen.state));
    }
  };
  startHub();
  runs.ensembleBoard(row, ['post', 'start', 'note', 'Get both modules done, one worker each. Submit every commit they deliver.'], { tree: [{ id: row.id }], remaining: 1 });
  const delivered = await waitFor('two submitted deliveries', ({ state, submitted, finished }) => !state?.active
    && finished.filter(d => d.commit && submitted.includes(d.commit)).length === 2);
  const gone = new Promise(resolve => hub.once('exit', resolve));
  signalProcessTree(hub.pid, { force: true });
  await gone;
  startHub();
  log.restarts++;
  await waitFor('the new hub', () => fs.readFileSync(path.join(dir, 'hub.log'), 'utf8').split('Silka Rack ready').length > 2);
  for (const { session, commit, files } of delivered.finished.filter(d => d.commit)) {
    const name = Object.keys(parts).find(part => files.includes(part + '.mjs'));
    assert.ok(name, 'an unexpected delivery: ' + files);
    const run = spawnSync(process.execPath, [cli, 'verify', row.projectSessionId, session, commit, name + '.test.mjs'], { cwd: root, env, windowsHide: true, encoding: 'utf8', timeout: 60000 });
    const { outcome, reason, testsRun } = JSON.parse(run.stdout || '{}');
    log.checks.push({ name, commit, files, outcome, reason, testsRun });
    save();
    assert.ok(['passed', 'failed'].includes(outcome), run.stdout + run.stderr);
  }
  const { state, verdicts, finished } = await waitFor('the wake that reads both verdicts', s => s.verdicts.length === 2 && !s.state.active
    && s.state.cursor >= JSON.parse(fs.readFileSync(path.join(runsDir, 'runs.json'), 'utf8')).runs[row.rootRunId].events.length - 1);
  await delay(1500);
  assert.deepEqual(verdicts.map(v => [v.commit, v.outcome]).sort(), log.checks.map(c => [c.commit, c.outcome]).sort());
  assert.ok(log.checks.every(c => c.outcome === 'passed'), 'both deliveries pass their test');
  const reservations = Object.keys(JSON.parse(fs.readFileSync(path.join(dir, 'authority/ledger.json'), 'utf8')).reservations).length;
  assert.equal(reservations, state.history.length + finished.length, 'one charge per process');
  assert.equal(fs.readdirSync(path.join(dir, 'launch-receipts/authority')).filter(f => f.endsWith('.json')).length, reservations);
  Object.assign(log, { status: 'passed', turns: { coordinator: state.history.map(h => h.result), workers: finished.map(d => d.status) },
    context: state.context, seconds: Math.round((Date.now() - started) / 1000) });
  save();
  console.log(JSON.stringify(log, null, 2));
} catch (error) {
  Object.assign(log, { status: 'failed', error: String(error?.message ?? error).slice(0, 2000) });
  save();
  throw error;
} finally {
  if (hub && hub.exitCode === null) signalProcessTree(hub.pid, { force: true });
}
