// Explicit opt-in. Three live read-only wakes across a window: eight hours by
// default, or --minutes for a short run. The hub is killed once in between.
// The operator independently runs a pinned Node test against each Git object.
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import assert from 'node:assert/strict';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { createProjectSessions } from '../src/silka/project-sessions.mjs';
import { createPersistentRuns } from '../src/silka/persistent-runs.mjs';
import { signalProcessTree } from '../src/silka/proc.mjs';
import { writeDurableJson } from '../src/silka/lock.mjs';
import { harnessFreeEnv } from '../src/silka/hub-config.mjs';

const usage = 'Use --live <new isolated directory> [--agent codex|claude] [--model <model>] [--minutes <1-480>]';
if (process.argv[2] !== '--live' || !process.argv[3]) throw Error(usage);
const options = new Map();
for (let i = 4; i < process.argv.length; i += 2) options.set(process.argv[i], process.argv[i + 1]);
const agent = options.get('--agent') ?? 'codex';
const minutes = Number(options.get('--minutes') ?? 480);
if (!['codex','claude'].includes(agent) || !(minutes >= 1 && minutes <= 480)
  || [...options].some(([k, v]) => !['--agent','--model','--minutes'].includes(k) || !v)) throw Error(usage);
const dir = path.resolve(process.argv[3]);
fs.mkdirSync(dir);
const root = path.resolve(import.meta.dirname, '..');
const repo = path.join(dir, 'sample');
const config = path.join(dir, 'rack.json');
const policy = path.join(dir, 'policy.json');
const report = path.join(dir, 'report.json');
const started = Date.now();
const span = minutes * 60000;
const log = { started: new Date(started).toISOString(), agent, windowMinutes: minutes, pid: process.pid, status: 'starting', restarts: 0, checks: [] };
const save = () => writeDurableJson(report, { ...log, heartbeat: new Date().toISOString() });
save();
const git = (...args) => execFileSync('git', ['-c','core.hooksPath=' + path.join(dir, 'empty'), '-c','user.name=Silka Test',
  '-c','user.email=test@example.invalid','-c','commit.gpgsign=false', ...args], { cwd: repo, windowsHide: true, encoding: 'utf8' }).trim();
let hub;
try {
  fs.mkdirSync(repo);
  git('init', '-q');
  fs.writeFileSync(path.join(repo, 'check.mjs'), "import test from 'node:test'; import assert from 'node:assert/strict'; import {limit} from './limit.mjs'; test('clamp',()=>{ for(const n of [-4,0,3,10,14]) assert.equal(limit(n),Math.max(0,Math.min(n,10))) });");
  const revisions = ['Math.min(n,10)', 'Math.min(10,Math.max(0,n))', 'Math.max(0,n)'].map((expr, i) => {
    fs.writeFileSync(path.join(repo, 'limit.mjs'), 'export const limit = n => ' + expr + ';');
    git('add','.');
    git('commit','-qm','Candidate ' + (i + 1));
    return git('rev-parse','HEAD');
  });
  const projects = createProjectSessions({ directory: path.join(dir, 'delegation/shared'),
    roots: () => [{ alias: 'sample', root: repo }], resolveWorkspace: () => repo, ensureReady: async () => {} });
  const project = await projects.open({ workspace: 'sample', name: 'Overnight' }, 'silka-ensemble');
  const runsDir = path.join(dir, 'persistent-runs');
  const runs = createPersistentRuns({ directory: runsDir, authorize: () => {}, actor: 'operator' });
  runs.setup({ projectSessionId: project.projectSessionId });
  const row = runs.openEnsemble(project, { workspace: 'sample', name: project.name,
    originalRequest: 'Review each candidate implementation for clamping numbers to [0,10].',
    purpose: 'Classify the candidate in the incoming note. A correct implementation preserves in-range values, caps above 10 and floors negatives at 0.',
    doneWhen: 'Set note to exactly PASS or FAIL. Set context to the previous context followed by that letter P or F, no spaces. Return epoch, context and note only.',
    limits: 'Reason from the supplied source only. Do not use tools, modify files or delegate.' });
  log.ensemble = row.id;
  const socket = net.createServer();
  await new Promise(resolve => socket.listen(0,'127.0.0.1',resolve));
  const port = socket.address().port;
  await new Promise(resolve => socket.close(resolve));
  writeDurableJson(config, { port, transport: 'sse', allowedWorkspaces: [repo],
    agents: { [agent]: agent === 'codex' ? { name: 'Codex', command: 'node', transport: 'codex_exec_json',
      args: [path.join(root, 'shims/agent-shim.mjs'), 'codex','exec','--json','--skip-git-repo-check'] }
      : { name: 'Claude Code', command: 'claude', transport: 'claude_stream_json',
        args: ['-p','--output-format','json','--strict-mcp-config', ...(options.has('--model') ? ['--model', options.get('--model')] : [])] } },
    security: { executionPolicy: 'read-only', sanitizeEnv: true, requireSseAuth: true, maxConcurrentSessions: 1 } });
  writeDurableJson(policy, { grants: [{ id: row.id, project: row.projectSessionId, maxTurns: 5,
    expiresAt: new Date(started + span + 1800000).toISOString(), mode: 'read-only', agent,
    coordinator: { maxAttempts: 2, timeoutMs: 300000 } }] });
  const env = { ...harnessFreeEnv(process.env), SILKA_CONFIG: config, SILKA_CONFIG_DIR: dir, SILKA_DATA_DIR: path.join(dir, 'data'),
    SILKA_AUTHORITY_POLICY: policy, SILKA_RUN_STORE: 'file' };
  const startHub = () => {
    const fd = fs.openSync(path.join(dir,'hub.log'),'a');
    hub = spawn(process.execPath, [path.join(root,'src/silka/cli.mjs'), 'hub'], { cwd: root, env, stdio: ['ignore',fd,fd],
      windowsHide: true, detached: process.platform !== 'win32' });
    fs.closeSync(fd);
    log.hub = hub.pid;
  };
  startHub();
  const read = () => JSON.parse(fs.readFileSync(path.join(runsDir, 'runs.json'), 'utf8'));
  let expected = '';
  let last = Date.now();
  const check = () => {
    assert.equal(hub.exitCode, null, 'Test hub stopped');
    assert.ok(Date.now() - last < 180000, 'Machine suspended or missed heartbeat');
    last = Date.now();
    save();
  };
  for (const [index, commit] of revisions.entries()) {
    const due = started + index * span / 2;
    while (Date.now() < due) { await delay(Math.min(30000, due - Date.now())); check(); }
    if (index === 1) {
      const gone = new Promise(resolve => hub.once('exit', resolve));
      signalProcessTree(hub.pid, { force: true });
      await gone;
      startHub();
      log.restarts++;
    }
    log.status = 'checking ' + (index + 1);
    check();
    const source = git('show', commit + ':limit.mjs');
    runs.ensembleBoard(row, ['post','candidate-' + index,'note',commit + ' ' + source], { tree: [{ id: row.id }], remaining: 1 });
    const deadline = Date.now() + 12 * 60000;
    let state;
    do {
      await delay(3000);
      check();
      state = read().coordinators[row.id];
      if (state?.blocked) throw Error('Coordinator blocked: ' + state.blocked);
      assert.ok(Date.now() < deadline, 'No successful turn before deadline');
    } while (!state || state.active || state.history.filter(h => h.result === 'completed').length <= index);
    const notes = Object.values(read().events).filter(e => e.view.source === 'coordinator');
    assert.equal(notes.length, index + 1);
    const answer = notes[index].view.text;
    const snapshot = path.join(dir, 'verification-' + index);
    git('clone','-q','--no-local','--no-checkout',repo,snapshot);
    git('-C',snapshot,'checkout','-q','--detach',commit);
    assert.equal(git('-C',snapshot,'rev-parse','HEAD'),commit);
    assert.equal(git('diff', revisions[0], commit, '--','check.mjs'), '');
    const test = spawnSync(process.execPath,['--test','--test-reporter=tap','check.mjs'], { cwd: snapshot, windowsHide: true, encoding: 'utf8', timeout: 60000 });
    fs.writeFileSync(path.join(dir, 'test-' + index + '.tap'),test.stdout);
    assert.match(test.stdout, /# tests 1\b/);
    const verdict = test.status === 0 && test.stdout.includes('# pass 1') ? 'PASS' :
      test.status === 1 && test.stdout.includes('ERR_ASSERTION') ? 'FAIL' : 'INVALID';
    assert.notEqual(verdict, 'INVALID');
    expected += verdict[0];
    const h = state.history.at(-1);
    log.checks.push({ commit, at: new Date().toISOString(), answer, verdict, epoch: h.epoch,
      operation: h.operation, session: h.sessionId, context: state.context });
    save();
    assert.equal(answer, verdict);
    assert.equal(state.context, expected);
    log.status = 'waiting';
    save();
  }
  const history = read().coordinators[row.id].history;
  assert.equal(new Set(history.map(h => h.operation)).size, history.length);
  assert.equal(new Set(history.map(h => h.sessionId)).size, history.length);
  assert.equal(history.filter(h => h.result === 'completed').length, 3);
  assert.ok(Date.now() - started >= span);
  assert.equal(log.restarts, 1);
  log.status = 'passed';
} catch (e) {
  log.status = 'failed';
  log.error = e.message;
  process.exitCode = 1;
} finally {
  if (hub?.pid && hub.exitCode === null && hub.signalCode === null) signalProcessTree(hub.pid, { force: true });
  save();
}
