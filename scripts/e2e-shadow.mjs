// Two real coordinator turns. No children, worker profiles or external publishing.
import { shadowMetrics } from '../src/silka/runs/shadow.mjs';
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { createProjectSessions } from '../src/silka/project-sessions.mjs';
import { createPersistentRuns } from '../src/silka/persistent-runs.mjs';
import { signalProcessTree } from '../src/silka/proc.mjs';
import { writeDurableJson } from '../src/silka/lock.mjs';

if (process.argv[2] !== '--live' || !process.argv[3]) throw Error('Use --live <new isolated directory>');
const dir = path.resolve(process.argv[3]);
fs.mkdirSync(dir);
const root = path.resolve(import.meta.dirname, '..');
const repo = path.join(dir, 'sample');
const config = path.join(dir, 'rack.json');
const policy = path.join(dir, 'policy.json');
const report = path.join(dir, 'report.json');
const started = Date.now();

const log = { started: new Date(started).toISOString(), pid: process.pid, status: 'starting', checks: [] };
const save = () => writeDurableJson(report, { ...log, heartbeat: new Date().toISOString() });
save();
const git = (...args) => execFileSync('git', ['-c','core.hooksPath=' + path.join(dir, 'empty'), '-c','user.name=Silka Test',
  '-c','user.email=test@example.invalid','-c','commit.gpgsign=false', ...args], { cwd: repo, windowsHide: true, encoding: 'utf8' }).trim();
let hub;
try {
  fs.mkdirSync(repo);
  git('init', '-q');
  git('commit','--allow-empty','-qm','Baseline');
  // Pre-register tasks and reference calculations outside the worker workspace.
  const cases = [
    ['Local event log: count distinct operation IDs in a retry trace.',
      'IDs a b c a c d b a f e e. Count distinct IDs.', new Set('abcacdbafee').size],
    ['Cross-repository migration: reconcile the two services by counting missing order IDs.',
      'Source IDs 3 7 9 10 13 17 23 29 31. Replica IDs 2 3 7 10 12 17 23 31. Count source IDs absent on replica.',
      [3,7,9,10,13,17,23,29,31].filter(x => ![2,3,7,10,12,17,23,31].includes(x)).length],
    ['Review a local scheduler retry sequence with a backoff cap.',
      'First delay 3 seconds, double each time up to 20 seconds. Sum the first 7 delays.',
      Array.from({ length: 7 }, (_,i) => Math.min(20,3 * 2 ** i)).reduce((a,b) => a+b)],
    ['Independent audit of an author’s acceptance report. Recompute coverage from observed traces alone.',
      'Opened file IDs 1 3 5 6 9 13 14 19 22 23. Reviewed IDs 1 2 3 9 12 13 15 19 23 24. Count reviewed but never opened.',
      [1,2,3,9,12,13,15,19,23,24].filter(x => ![1,3,5,6,9,13,14,19,22,23].includes(x)).length],
    ['Local budget arithmetic: determine remaining subtree capacity.',
      'Root limit 50, used 17 directly and 26 in all descendants including leaf. Leaf limit 20, used 9. How many more can leaf spend?',
      Math.min(50-17-26,20-9)],
    ['Reconcile two repositories with different timestamp units and compute maximum replication lag.',
      'Origin seconds 8 11 12 17 20. Matched target milliseconds 9460 12400 14600 19250 22500. Largest lag in milliseconds?',
      Math.max(...[9460,12400,14600,19250,22500].map((t,i) => t - [8,11,12,17,20][i]*1000))],
    ['Local worker queue: compute highest simultaneous occupancy.',
      'Half-open intervals [0,5),[1,4),[3,8),[4,7),[5,9),[6,8),[7,10),[7,8). Peak concurrency?',
      Math.max(...Array.from({length:10},(_,t) => [[0,5],[1,4],[3,8],[4,7],[5,9],[6,8],[7,10],[7,8]].filter(([a,b]) => a<=t && t<b).length))],
    ['Review a restricted read-only audit export independently of the deployment team.',
      'Allowed scopes a c d g. Actions requested a b c b e f g a d e e. Count every denied action.',
      [...'abcbefgadee'].filter(v => !'acdg'.includes(v)).length],
    ['Single-file pagination: determine how many pages contain pending events.',
      'Cursor 39 exclusive, final event 142 inclusive, IDs contiguous. Page size 12. Pages needed?',
      Math.ceil((142-39)/12)],
    ['Monitor spanning release windows: infer missing hourly health reports from the closed historical trace.',
      'Hours 0 through 23 inclusive, reports 0 1 3 4 4 5 7 8 10 11 12 14 15 16 18 19 21 23. Count missing hours.',
      24-new Set([0,1,3,4,4,5,7,8,10,11,12,14,15,16,18,19,21,23]).size],
    ['Local code review: count failed boundary assertions for a clamp function.',
      'Expected clamp to [0,10], actual min(x,10). Test inputs -7 -2 -1 0 3 10 12 18. Count wrong outputs.',
      [-7,-2,-1,0,3,10,12,18].filter(x => Math.min(x,10)!==Math.max(0,Math.min(x,10))).length],
    ['Cross-team reconciliation: calculate total billable usage after duplicate receipts are removed.',
      'Pairs operation:cost a:13 b:7 c:11 a:13 d:19 e:3 c:11 f:17 b:7 g:9. Sum once per operation.',
      [...new Map('a:13 b:7 c:11 a:13 d:19 e:3 c:11 f:17 b:7 g:9'.split(' ').map(v => v.split(':'))).values()].reduce((a,b) => a+Number(b),0)],
  ];
  writeDurableJson(path.join(dir,'cases.json'), cases);
  const projects = createProjectSessions({ directory: path.join(dir, 'delegation/shared'),
    roots: () => [{ alias: 'sample', root: repo }], resolveWorkspace: () => repo, ensureReady: async () => {} });
  const project = await projects.open({ workspace: 'sample', name: 'ShadowPilot' }, 'silka-ensemble');
  const runsDir = path.join(dir, 'persistent-runs');
  const runs = createPersistentRuns({ directory: runsDir, authorize: () => {}, actor: 'operator' });
  runs.setup({ projectSessionId: project.projectSessionId });
  const row = runs.openEnsemble(project, { workspace: 'sample', name: project.name,
    originalRequest: 'Triage the supplied work items then solve them locally in the next turn.',
    purpose: 'First batch: return one routes entry per message in order. Assess each brief on its merits. No quota or preferred answer. Give a short reason. Do not solve yet.',
    doneWhen: 'When receiving SOLVE, omit routes, put all twelve integer answers in order in note as one string containing a JSON array. Include epoch and context on both turns.',
    limits: 'Use supplied data only. Do not execute tools, launch agents or modify files.' });
  log.ensemble = row.id;
  const socket = net.createServer();
  await new Promise(resolve => socket.listen(0,'127.0.0.1',resolve));
  const port = socket.address().port;
  await new Promise(resolve => socket.close(resolve));
  writeDurableJson(config, { port, transport: 'sse', allowedWorkspaces: [repo],
    agents: { codex: { name: 'Codex', command: 'node', transport: 'codex_exec_json',
      args: [path.join(root, 'shims/agent-shim.mjs'), 'codex','exec','--json','--skip-git-repo-check'] } },
    security: { executionPolicy: 'read-only', sanitizeEnv: true, requireSseAuth: true, maxConcurrentSessions: 1 } });
  writeDurableJson(policy, { grants: [{ id: row.id, project: row.projectSessionId, maxTurns: 2,
    expiresAt: new Date(started + 900000).toISOString(), mode: 'read-only', agent: 'codex',
    coordinator: { maxAttempts: 1, timeoutMs: 300000 } }] });
  const env = { ...process.env, SILKA_CONFIG: config, SILKA_CONFIG_DIR: dir, SILKA_DATA_DIR: path.join(dir, 'data'),
    SILKA_AUTHORITY_POLICY: policy, SILKA_RUN_STORE: 'file' };
  const read = () => JSON.parse(fs.readFileSync(path.join(runsDir, 'runs.json'), 'utf8'));
  const budget = { tree: [{ id: row.id }], remaining: 2 };
  const post = (key, text) => runs.ensembleBoard(row, ['post', key, 'question', text], budget).eventId;
  const ids = cases.map(([brief], i) => post('plan-' + i, brief));
  const events = () => Object.values(read().events).map(e => e.view);
  const waitFor = async count => {
    const until = Date.now() + 320000;
    while (Date.now() < until) {
      await delay(2000);
      assert.equal(hub.exitCode, null, 'Test hub stopped');
      const state = read().coordinators[row.id];
      if (state?.blocked) throw Error('Coordinator blocked: ' + state.blocked);
      if (state?.history.length === count && !state.active) return state;
    }
    throw Error('Timeout');
  };
  const fd = fs.openSync(path.join(dir,'hub.log'),'a');
  hub = spawn(process.execPath, [path.join(root,'src/silka/cli.mjs'), 'hub'], { cwd: root, env, stdio: ['ignore',fd,fd],
    windowsHide: true, detached: process.platform !== 'win32' });
  fs.closeSync(fd);
  log.hub = hub.pid;
  const first = await waitFor(1);
  const decisions = events().filter(v => v.source === 'coordinator' && ids.includes(v.replyTo));
  assert.equal(decisions.length, cases.length);
  assert.equal(new Set(decisions.map(d => d.replyTo)).size, cases.length);
  log.routes = ids.map((taskId, i) => {
    const v = decisions.find(e => e.replyTo === taskId);
    return { number: i+1, taskId, decisionId: v.eventId, kind: v.kind, reason: JSON.parse(v.text).reason };
  });
  log.status = 'decisions recorded';
  save();
  const inputs = cases.map(([,question],i) => (i+1) + '. ' + question).join('\n');
  post('solve', 'SOLVE locally. All child requests were denied. No other team ran.\n' + inputs);
  const final = await waitFor(2);
  assert.equal(final.history[1].from, first.cursor);
  const note = events().filter(e => e.source === 'coordinator' && e.kind === 'note').at(-1);
  const answers = JSON.parse(note.text);
  assert.ok(Array.isArray(answers) && answers.length === cases.length && answers.every(Number.isSafeInteger));
  log.checks = log.routes.map(({ taskId, decisionId, number },i) => ({ number, taskId, decisionId,
    answer: answers[i], expected: cases[i][2], passed: answers[i] === cases[i][2] }));
  log.metrics = shadowMetrics(events(), log.checks);
  log.turns = final.history;
  assert.equal(new Set(final.history.map(h => h.sessionId)).size, 2);
  assert.equal(Object.keys(read().ensembles).length, 1);
  assert.equal(Object.keys(JSON.parse(fs.readFileSync(path.join(dir,'authority','ledger.json'))).reservations).length, 2);
  log.status = 'measured';
  console.log(JSON.stringify(log.metrics));
} catch (e) {
  log.status = 'failed';
  log.error = e.message;
  process.exitCode = 1;
} finally {
  if (hub?.pid && hub.exitCode === null && hub.signalCode === null) signalProcessTree(hub.pid, { force: true });
  save();
}
