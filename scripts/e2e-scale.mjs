// Many ensembles with many agents each in one hub, over a real journal, ledgers, receipts and Git worktrees.
// Only the agents are simulated: they cost no quota. Run: npm run e2e:scale -- [ensembles] [agents of each] [--restart]
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { startEnsembleSupervisor } from '../src/silka/ensemble-supervisor.mjs';
import { installAuthority } from '../src/silka/hub-authority.mjs';
import { createPersistentRuns } from '../src/silka/persistent-runs.mjs';
import { installLaunchReceipts } from '../src/silka/rack-launch-receipts.mjs';
import { journalState } from '../test/journal-files.mjs';

const numbers = process.argv.slice(2).filter(a => /^\d+$/.test(a)).map(Number);
const [ensembles = 20, agents = 15] = numbers;
const workersEach = agents - 1; // The coordinator is one of them.
const restart = process.argv.includes('--restart');
const LIMIT_MS = 270000;
// Agents work for minutes, so they do not all end in the same second.
const SPREAD_MS = 60000;

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-scale-'));
process.env.SILKA_CONFIG_DIR = path.join(dir, 'config');
process.env.SILKA_DATA_DIR = path.join(dir, 'data');
const base = process.env.SILKA_CONFIG_DIR;
const shim = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../shims/agent-shim.mjs');
const rackAgents = { claude: { transport: 'claude_stream_json' },
  codex: { transport: 'codex_exec_json', command: 'node', args: [shim, 'codex', 'exec', '--json', '--skip-git-repo-check'] } };
const write = (file, data) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(data)); };
const identity = ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=' + path.join(dir, 'none')];
const git = (cwd, ...args) => execFileSync('git', [...identity, ...args], { cwd, windowsHide: true, encoding: 'utf8' }).trim();
// The agents are other programs, so what they do must not take time from the hub.
const crew = Array.from({ length: 6 }, () => new Worker(`const { parentPort } = require('node:worker_threads'); const { execFileSync } = require('node:child_process'); const fs = require('node:fs'); const path = require('node:path');
  parentPort.on('message', ({ id, cwd, part, identity }) => { const git = (...a) => execFileSync('git', [...identity, ...a], { cwd, windowsHide: true, encoding: 'utf8' }).trim();
    fs.writeFileSync(path.join(cwd, part), 'done\\n'); git('add', part); git('commit', '-qm', part); parentPort.postMessage({ id, commit: git('rev-parse', 'HEAD') }); });`, { eval: true }));
const waiting = new Map();
for (const w of crew) { w.unref(); w.on('message', ({ id, commit }) => { waiting.get(id)(commit); }); }
const work = (id, cwd, part) => new Promise(resolve => { waiting.set(id, resolve); crew[waiting.size % crew.length].postMessage({ id, cwd, part, identity }); });
const sleep = ms => new Promise(resolve => { setTimeout(resolve, ms); });

// One repository for each ensemble, as real ones have.
const setup = createPersistentRuns({ directory: path.join(base, 'persistent-runs'), authorize: () => {}, actor: 'owner' });
const projects = [];
const grants = [];
const rows = [];
for (let i = 0; i < ensembles; i++) {
  const root = path.join(dir, 'repo-' + i);
  fs.mkdirSync(root);
  git(root, 'init', '-q');
  git(root, 'config', 'core.autocrlf', 'false');
  for (let n = 0; n < 40; n++) fs.writeFileSync(path.join(root, `file-${n}.txt`), `content ${n}\n`.repeat(50));
  git(root, 'add', '.');
  git(root, 'commit', '-qm', 'initial');
  const id = randomUUID();
  setup.setup({ projectSessionId: id });
  const row = setup.openEnsemble({ projectSessionId: id, name: 'Scale ' + i }, { name: 'Scale ' + i, workspace: 'test', purpose: 'scale',
    originalRequest: 'every worker writes its file', doneWhen: 'all files exist', limits: 'local' });
  rows.push(row);
  projects.push({ id, origin: 'silka-ensemble', name: 'Scale ' + i, root, baseCommit: git(root, 'rev-parse', 'HEAD') });
  grants.push({ id: row.id, project: id, agent: 'claude', mode: 'workspace-write', maxTurns: 500, expiresAt: new Date(Date.now() + 86400000).toISOString(),
    coordinator: { workers: { acceptUnsandboxedAgentWorkspaceWriteRisk: true, maxActive: workersEach } } });
}
write(path.join(base, 'delegation', 'shared', 'projects.json'), { version: 1, projects });
const policy = path.join(dir, 'policy.json');
write(policy, { grants });

/** What outlives the hub: every process that ever started. */
const launches = [];
const commits = new Map();
const partsDone = new Set();
const noticed = new Set();
const times = { noticed: [], reported: [], decided: [], launched: [] };
const ended = new Map();
let mostAtOnce = 0;

/** A Rack that starts simulated agents, with the receipts of the real one. */
function hub() {
  const sessions = new Map();
  const running = () => [...sessions.values()].filter(s => s.status === 'running').length;
  const manager = {
    config: { port: 1, agents: rackAgents }, runPromises: new Map(),
    listSessions: () => [...sessions.values()], getSession: id => sessions.get(id),
    cancelSession(id) { Object.assign(sessions.get(id), { status: 'cancelled', live: false }); },
    trackRun(session, prompt) {
      manager.runPromises.set(session.id, act(session, prompt).then(() => { ended.set(session.id, performance.now()); }));
    },
  };
  let alive = true;
  /** @returns the end of the turn */
  async function act(session, prompt) {
    const line = prompt.split('\n').find(l => l.startsWith('{"epoch":'));
    if (line) {
      await sleep(20);
      const { epoch, workers } = JSON.parse(line);
      // What died with the hub is asked for again, once nothing else is open.
      const missing = Array.from({ length: workersEach }, (_, n) => n).filter(n => !partsDone.has(session.workspace + '#' + n));
      const answer = { epoch, context: 'noted', ...(missing.length && !workers.open.length ? { workers: missing.map(n => ({ task: `write part-${n}.txt of ${session.workspace}` })) } : { note: 'seen' }) };
      session.decidedAt = performance.now();
      if (alive) Object.assign(session, { summary: JSON.stringify(answer), status: 'completed', live: false, result: { exitCode: 0 } });
      return;
    }
    const [, part, n, root] = /write (part-(\d+)\.txt) of (.+)/.exec(prompt);
    // Everybody works at the same time before the first one ends.
    while (alive && mostAtOnce < ensembles * workersEach) await sleep(50);
    await sleep(Math.random() * SPREAD_MS);
    if (!alive) return;
    const commit = await work(session.id, session.workspace, part);
    // The process of the agent dies with its hub.
    if (!alive) return;
    commits.set(session.id, commit);
    partsDone.add(root + '#' + n);
    if (alive) Object.assign(session, { summary: 'done', status: 'completed', live: false, result: { exitCode: 0 } });
  }
  const ctx = { config: { agents: rackAgents, security: { maxConcurrentSessions: ensembles * (agents + 1) } }, sessionManager: manager,
    toolMap: new Map([['agent_session_create', { handler: async args => {
      const session = { id: randomUUID(), agentId: args.agent, status: 'running', turnCount: 0, live: true, workspace: args.workspace,
        agentConfig: rackAgents[args.agent], controller: { isProcessLive: () => session.live, adapter: {} },
        getInfo: () => ({ sessionId: session.id, agentId: args.agent, status: session.status, turnCount: session.turnCount, summary: session.summary, exitCode: session.result?.exitCode }) };
      sessions.set(session.id, session);
      manager.trackRun(session, args.prompt);
      session.turnCount = 1;
      launches.push({ id: session.id, workspace: args.workspace, mode: args.mode, at: performance.now() });
      mostAtOnce = Math.max(mostAtOnce, [...sessions.values()].filter(s => s.status === 'running' && s.workspace.includes('shared-')).length);
      return { content: [{ type: 'text', text: JSON.stringify({ sessionId: session.id, agentId: args.agent, status: 'running' }) }] };
    } }]]) };
  installLaunchReceipts(ctx, path.join(base, 'launch-receipts', 'authority'));
  const authority = installAuthority(ctx, policy);
  const seen = new Set();
  // The journal says when the hub had reacted to each end.
  authority.runs.subscribe(() => {
    const now = performance.now();
    const { coordinators } = authority.runs.peek();
    for (const [id, at] of ended) {
      if (seen.has(id)) continue;
      for (const row of rows) {
        const worker = coordinators[row.id]?.workers?.[id];
        if (worker?.done) { seen.add(id); times.reported.push(now - at); break; }
        if (coordinators[row.id]?.active?.sessionId === id && coordinators[row.id].active.decision) { seen.add(id); times.decided.push(now - at); break; }
      }
    }
  });
  const stop = startEnsembleSupervisor(ctx, authority, (point, id) => {
    if (point === 'worker-ended' && ended.has(id) && !noticed.has(id)) { noticed.add(id); times.noticed.push(performance.now() - ended.get(id)); }
  });
  return { running, authority, kill() { alive = false; stop(); } };
}

const lag = monitorEventLoopDelay({ resolution: 5 });
let one = hub();
lag.enable();
const began = performance.now();
for (const row of rows) one.authority.runs.send({ runId: row.rootRunId, text: 'begin' });
const count = () => {
  const { coordinators } = one.authority.runs.peek();
  return rows.reduce((sum, row) => sum + Object.values(coordinators[row.id]?.workers ?? {}).filter(w => w.done && w.commit).length, 0);
};
const allRead = () => rows.every(row => Object.values(one.authority.runs.peek().coordinators[row.id]?.workers ?? {}).every(w => w.done));
const total = ensembles * workersEach;
let everybody;
let told = 0;
while (performance.now() - began < LIMIT_MS) {
  await sleep(250);
  if (!everybody && mostAtOnce >= total) everybody = performance.now() - began;
  if (restart && everybody && one && commits.size > total / 2 && !one.second) {
    one.kill();
    await sleep(1500);
    one = hub();
    one.second = true;
  }
  if (performance.now() - told > 5000) {
    told = performance.now();
    console.error(`${Math.round((told - began) / 1000)} s: ${launches.length} launched, ${commits.size} worked, ${count()} delivered, ${one.running()} running`);
  }
  if (partsDone.size >= total && !one.running() && allRead()) break;
}
lag.disable();
const took = performance.now() - began;
const last = () => journalState(path.join(base, 'persistent-runs'));
const { coordinators } = last();
one.kill();

const q = (list, p) => { const s = [...list].sort((a, b) => a - b); return s.length ? Number(s[Math.min(s.length - 1, Math.floor(p * s.length))].toFixed(1)) : null; };
const both = list => ({ n: list.length, median: q(list, 0.5), p95: q(list, 0.95), max: q(list, 1) });
const inJournal = new Map(rows.flatMap(row => Object.entries(coordinators[row.id]?.workers ?? {})));
const lost = [...commits].filter(([id, commit]) => inJournal.get(id)?.commit !== commit);
const places = launches.filter(l => l.workspace.includes('shared-')).map(l => l.workspace);
for (const [id, commit] of lost) console.log('lost', id, commit, JSON.stringify(inJournal.get(id)));
console.log(JSON.stringify({ ensembles, agents: ensembles * agents, workersAtOnce: mostAtOnce, seconds: Number((took / 1000).toFixed(1)), secondsToLaunchAll: everybody && Number((everybody / 1000).toFixed(1)),
  delivered: count(), lost: lost.length, launchedTwice: places.length - new Set(places).size,
  msFromEndOfWorkerToNotice: both(times.noticed), msFromEndOfWorkerToJournal: both(times.reported), msFromAnswerToDecision: both(times.decided),
  loopDelayMs: { median: Number((lag.percentile(50) / 1e6).toFixed(1)), p95: Number((lag.percentile(95) / 1e6).toFixed(1)), max: Number((lag.max / 1e6).toFixed(1)) } }, null, 1));
await sleep(1200);
try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); } catch { console.error('Left behind:', dir); }
assert.equal(partsDone.size, total, 'every part was made');
if (!restart) assert.equal(inJournal.size, total, 'every worker is in the journal');
assert.equal(mostAtOnce, total, 'all the agents worked at the same time');
assert.equal(lost.length, 0, 'work lost');
assert.equal(places.length, new Set(places).size, 'a worker started twice');
process.exit(0);
