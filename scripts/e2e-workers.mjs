// One coordinator, two workers and the operator, over a real hub that is killed
// once while a worker runs (ADR-0035). The coordinator continues the worker that the
// hub lost and the one whose delivery failed its check (ADR-0036). One deterministic
// process plays both the coordinator and the workers, not a model. The last part reads
// the disk: what was asked, launched, continued, charged and reported has to agree.
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { harnessFreeEnv } from '../src/silka/hub-config.mjs';
import { hubOwnerAlive } from '../src/silka/hub-owner.mjs';
import { pidAlive } from '../src/silka/lock.mjs';
import { signalProcessTree } from '../src/silka/proc.mjs';
import { connectProjectClient } from '../src/silka/project-reconnect.mjs';
import { journalState } from '../test/journal-files.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const cliFile = path.join(root, 'src/silka/cli.mjs');
const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'silka-workers-')));
const workspace = path.join(dir, 'sample');
const config = path.join(dir, 'hub.json');
const profile = path.join(dir, 'profile.json');
const policy = path.join(dir, 'policy.json');
const agent = path.join(dir, 'agent.mjs');
const hubLog = path.join(dir, 'hub-output.log');
const configDir = path.join(dir, 'config');
const journal = path.join(configDir, 'persistent-runs');
// One line per process that really started, one per worker that finished, and a
// flag that keeps a worker running until the hub has been killed.
const files = { processes: path.join(dir, 'processes.jsonl'), ended: path.join(dir, 'ended.jsonl'), hold: path.join(dir, 'hold') };
const maxTurns = 20;
const env = {
  ...Object.fromEntries(Object.entries(harnessFreeEnv(process.env)).filter(([key]) => !/^SILKA_/i.test(key))),
  SILKA_CONFIG: config, SILKA_CONFIG_DIR: configDir, SILKA_DATA_DIR: path.join(dir, 'data'),
  HOME: dir, USERPROFILE: dir, CODEX_BIN: agent,
};

/**
 * The body of CODEX_BIN. It is written to a file with toString(), so it may use
 * only its argument, globals and the two imports added there.
 */
function play({ processes, ended, hold }) {
  const record = (file, row) => fs.appendFileSync(file, JSON.stringify(row) + '\n');
  const rows = file => fs.existsSync(file)
    ? fs.readFileSync(file, 'utf8').trim().split('\n').map(text => JSON.parse(text)) : [];
  const input = fs.readFileSync(0, 'utf8');
  const me = { pid: process.pid, ppid: process.ppid, start: Math.round(performance.timeOrigin) };
  const say = event => fs.writeSync(1, JSON.stringify(event) + '\n');
  const resumed = process.argv.find(arg => arg.startsWith('thread-'));
  // Like the real CLI, before any work: the hub may die at any moment after this.
  say({ type: 'thread.started', thread_id: resumed ?? 'thread-' + process.pid });
  const asked = input.split('\n').find(text => text.startsWith('{"epoch":'));
  let answer;
  if (asked) {
    const { epoch, context, messages, workers } = JSON.parse(asked);
    record(processes, { ...me, role: 'coordinator', epoch, workers, events: messages.map(m => m.eventId) });
    // The context is the only memory between turns.
    const memory = context ? JSON.parse(context) : { waiting: [], passed: [], failed: [] };
    const request = variant => ({ task: 'Write feature.mjs and commit it. [variant:' + variant + ']',
      ...(variant === 'correct' ? { doneWhen: 'accept.mjs passes.' } : {}) });
    const wanted = [];
    for (const { kind, text } of messages) {
      if (kind === 'note') wanted.push(request('correct'), request('unclamped'));
      if (kind === 'worker-finished') {
        const report = JSON.parse(text);
        if (report.status === 'completed' && report.commit) memory.waiting.push(report.commit);
        if (report.status === 'interrupted') {
          // Either request may have launched first. With one worker at a time,
          // the oldest one that never finished is the one the hub lost.
          const done = new Set(rows(ended).map(row => row.pid));
          wanted.push({ session: report.session, ...request(rows(processes).find(row => row.role === 'worker' && !done.has(row.pid)).variant) });
        }
      }
      if (kind === 'verdict') {
        const verdict = JSON.parse(text);
        (memory[verdict.outcome] ??= []).push(verdict.commit);
        if (verdict.outcome === 'failed') wanted.push({ session: verdict.session, ...request('correct') });
      }
    }
    // A decision carries one commit. Another one waits for the next wake.
    const submit = memory.waiting.shift();
    answer = { epoch, context: JSON.stringify(memory), ...(wanted.length ? { workers: wanted } : {}), ...(submit ? { submit } : {}),
      ...(wanted.length || submit ? {} : { note: 'Nothing is left to ask.' }) };
  } else {
    const run = (...args) => execFileSync('git', ['-c', 'user.name=Worker', '-c', 'user.email=worker@example.invalid',
      '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args], { encoding: 'utf8', windowsHide: true }).trim();
    const variant = /\[variant:(\w+)\]/.exec(input)?.[1];
    record(processes, { ...me, role: 'worker', variant, resumed, cwd: process.cwd(), base: run('rev-parse', 'HEAD') });
    if (!variant) throw Error('A worker prompt without its task.');
    const old = fs.existsSync('feature.mjs') ? fs.readFileSync('feature.mjs', 'utf8') : '';
    fs.writeFileSync('feature.mjs', 'export const limit = n => Math.min(10, '
      + (variant === 'correct' ? 'Math.max(0, n)' : 'n') + ');\n');
    if (resumed && !old) throw Error('A continued worker without its earlier work.');
    const age = () => Date.now() - me.start;
    do Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
    while (age() < 1000 || (fs.existsSync(hold) && age() < 40000));
    run('add', 'feature.mjs');
    run('commit', '-qm', 'deliver ' + variant);
    record(ended, { pid: me.pid, variant, commit: run('rev-parse', 'HEAD'), end: Date.now() });
    answer = { summary: 'delivered ' + variant, files: ['feature.mjs'], tests: [], blockers: [] };
  }
  say({ type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify(answer) } });
  say({ type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } });
}

const git = (...args) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid',
  '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args],
{ cwd: workspace, env, encoding: 'utf8', windowsHide: true }).trim();
const logged = file => fs.existsSync(file)
  ? fs.readFileSync(file, 'utf8').split('\n').slice(0, -1).map(line => JSON.parse(line)) : [];
const started = role => logged(files.processes).filter(row => row.role === role);
const sorted = list => [...list].sort();

/** The hub replaces these files while they are read, which can fail for a moment on Windows. */
function read(file) {
  for (let attempt = 0; ; attempt++) {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
    catch (error) {
      if (attempt >= 10) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
  }
}

let hub;
let rack;
let ensemble;
let port;
const dead = new Set();

/** One consistent look at the journal, in the order the events were written. */
function look() {
  const db = journalState(journal);
  const views = db.runs[ensemble.rootRunId].events.map(id => db.events[id].view);
  const reports = kind => views.filter(view => view.kind === kind)
    .map(({ text, ...view }) => ({ ...JSON.parse(text), ...view }));
  return { views, state: db.coordinators?.[ensemble.id], requests: views.filter(view => view.kind === 'worker-request'),
    finished: reports('worker-finished'), verdicts: reports('verdict'),
    submitted: views.filter(view => view.kind === 'verification-request').map(view => view.text) };
}

function describe() {
  const parts = [];
  try {
    const { state, views } = look();
    parts.push('Coordinator: ' + JSON.stringify(state, null, 1));
    parts.push('Journal:', ...views.map(v => [' ', v.source, v.kind, (v.text ?? '').slice(0, 300)].join(' ')));
  } catch (error) { parts.push('No coordinator state: ' + error.message); }
  parts.push('Processes:', ...[...logged(files.processes), ...logged(files.ended)].map(row => '  ' + JSON.stringify(row)));
  if (fs.existsSync(hubLog)) parts.push('Hub output:', ...fs.readFileSync(hubLog, 'utf8').trim().split('\n').slice(-15));
  return parts.join('\n');
}

const exited = () => hub.exitCode !== null || hub.signalCode !== null;
async function waitFor(what, check, seconds = 40) {
  const deadline = Date.now() + seconds * 1000;
  for (;;) {
    const found = check();
    if (found) return found;
    const problem = exited() ? 'The hub exited' : ensemble && look().state?.blocked ? 'The coordinator is blocked'
      : Date.now() > deadline ? 'Timed out after ' + seconds + ' s' : '';
    if (problem) throw Error(problem + ' while waiting for ' + what + '.\n' + describe());
    await delay(200);
  }
}

async function start() {
  const runtime = path.join(dir, '.config', 'agent-rack', 'runtime', 'sse-' + port + '.json');
  // A killed hub leaves its file behind, so the file alone does not mean ready.
  const published = () => fs.existsSync(runtime) ? read(runtime).pid : undefined;
  const before = published();
  const output = fs.openSync(hubLog, 'a');
  hub = spawn(process.execPath, [cliFile, 'hub'],
    { cwd: root, env, windowsHide: true, detached: process.platform !== 'win32', stdio: ['ignore', output, output] });
  fs.closeSync(output);
  rack = await waitFor('the hub to start', () => {
    const pid = published();
    return pid !== before && pidAlive(pid) && pid;
  });
}

/** Kill the hub with everything under it, and return only once all of it is gone. */
async function stop() {
  if (!hub?.pid) return;
  const done = new Set([...logged(files.ended).map(row => row.pid), ...dead]);
  const workers = started('worker').filter(row => !done.has(row.pid));
  // Rack detaches its agents on POSIX, so the group of the hub does not include them.
  const trees = [hub.pid, rack, ...workers.map(row => row.ppid)].filter(pid => pidAlive(pid));
  for (const pid of trees) signalProcessTree(pid, { force: true });
  const all = [...trees, ...workers.map(row => row.pid)];
  for (let i = 0; i < 100 && (!exited() || all.some(pid => pidAlive(pid))); i++) await delay(100);
  assert.deepEqual(all.filter(pid => pidAlive(pid)), [], 'processes of this test survived');
  for (const row of workers) dead.add(row.pid);
  hub = rack = undefined;
}

/** A connector starts a hub of its own when it finds none. Ours may have died just before a command. */
async function stopStray() {
  const file = path.join(configDir, 'hub-' + port + '.owner.json');
  const owner = fs.existsSync(file) ? read(file) : null;
  if (!hubOwnerAlive(owner)) return;
  signalProcessTree(owner.pid, { force: true });
  for (let i = 0; i < 50 && pidAlive(owner.pid); i++) await delay(100);
  throw Error('A command had started another hub (pid ' + owner.pid + ').');
}

function cli(...args) {
  assert.ok(!exited(), 'the hub is running');
  try {
    return JSON.parse(execFileSync(process.execPath, [cliFile, ...args],
      { cwd: root, env, windowsHide: true, encoding: 'utf8', timeout: 45000 }));
  } catch (error) {
    // A check that fails exits with 1 and still prints its record.
    if (error.stdout) return JSON.parse(error.stdout);
    throw error;
  }
}

try {
  const began = Date.now();
  fs.mkdirSync(workspace);
  fs.writeFileSync(path.join(workspace, 'accept.mjs'), [
    "import test from 'node:test';", "import assert from 'node:assert/strict';", "import { limit } from './feature.mjs';",
    "test('clamps both ends', () => assert.deepEqual([-1, 5, 11].map(limit), [0, 5, 10]));", ''].join('\n'));
  git('init', '-q');
  git('add', '.');
  git('commit', '-qm', 'acceptance test');
  const base = git('rev-parse', 'HEAD');
  assert.equal(spawnSync(process.execPath, ['--test', 'accept.mjs'], { cwd: workspace, env, windowsHide: true }).status, 1,
    'the base fails its own acceptance test');
  fs.writeFileSync(agent, ['import fs from "node:fs";', 'import { execFileSync } from "node:child_process";',
    play.toString(), 'play(' + JSON.stringify(files) + ');', ''].join('\n'));

  const server = net.createServer();
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  ({ port } = server.address());
  await new Promise(resolve => server.close(resolve));
  fs.writeFileSync(config, JSON.stringify({ transport: 'sse', port, allowedWorkspaces: [workspace],
    agents: { codex: { name: 'Deterministic agent', command: 'node', transport: 'codex_exec_json',
      args: [path.join(root, 'shims', 'agent-shim.mjs'), 'codex', 'exec', '--json'] } },
    security: { executionPolicy: 'workspace-write', sanitizeEnv: true, requireSseAuth: true } }));

  // A grant names a registered ensemble, so an ordinary hub registers it first.
  const settings = { persistentRuns: true, ensembles: true, workspaces: { sample: workspace } };
  fs.writeFileSync(profile, JSON.stringify(settings));
  await start();
  const client = await connectProjectClient(profile, { env });
  try {
    ensemble = await client.call('silka_ensemble_open', { workspace: 'sample', name: 'Workers',
      originalRequest: 'Add limit to feature.mjs.', purpose: 'Clamp a number to the range from 0 to 10.',
      doneWhen: 'The acceptance test passes.', limits: 'No network.' });
  } finally { await client.close(); }
  const project = ensemble.projectSessionId;
  assert.equal(ensemble.baseCommit, base);
  await stop();

  fs.writeFileSync(policy, JSON.stringify({ grants: [{ id: ensemble.id, project, agent: 'codex', mode: 'workspace-write',
    maxTurns, expiresAt: new Date(Date.now() + 600000).toISOString(),
    coordinator: { maxAttempts: 3, timeoutMs: 45000, workers: { maxActive: 1, maxTotal: 4 } } }] }));
  env.SILKA_AUTHORITY_POLICY = policy;
  fs.writeFileSync(files.hold, '');
  await start();
  fs.writeFileSync(profile, JSON.stringify({ ...settings,
    ensembleCredential: fs.readFileSync(path.join(configDir, 'authority', ensemble.id + '.key'), 'utf8'),
    runCompletion: { projectSessionId: project, repo: 'local/fixture', pr: 1 } }));

  const note = cli('post', 'start', 'note', 'Ask for two versions of feature.mjs.', '--config', profile).eventId;
  const [interrupted] = await waitFor('the first worker', () => !look().state?.active && started('worker')[0] && started('worker'));
  // The worker is held, so a hub that ignored maxActive would launch the other one now.
  await delay(1500);
  assert.equal(look().state.history.length, 1, 'one decision so far');
  assert.equal(look().requests.length, 2, 'one decision asked for two workers');
  assert.equal(started('worker').length, 1, 'maxActive keeps the second request waiting');
  await stop();
  const killedAt = Date.now();
  assert.deepEqual(logged(files.ended), [], 'the kill interrupted the first worker');
  fs.rmSync(files.hold);
  console.log('PASS: one decision asked for two workers, one ran, and the hub was killed under it');

  await start();
  await waitFor('the interruption to be reported', () => look().finished.some(report => report.status === 'interrupted'));
  await waitFor('the second request to launch', () => started('worker').length > 1);
  await waitFor('the lost worker to be continued', () => started('worker').some(row => row.resumed === 'thread-' + interrupted.pid));
  console.log('PASS: after the restart the loss was reported, the waiting request ran and the lost worker went on in its own copy');

  // The operator checks what the coordinator submits, with the shipped command.
  const outcomes = new Map();
  while (outcomes.size < 3) {
    const commit = await waitFor('submitted delivery ' + (outcomes.size + 1), () => look().submitted.find(id => !outcomes.has(id)));
    const delivery = look().finished.find(report => report.commit === commit);
    assert.ok(delivery, 'the submitted commit was reported by the hub');
    const record = cli('verify', project, delivery.session, commit, 'accept.mjs');
    assert.ok(['passed', 'failed'].includes(record.outcome), JSON.stringify(record));
    outcomes.set(commit, record.outcome);
  }
  const commitsOf = variant => sorted(logged(files.ended).filter(row => row.variant === variant).map(row => row.commit));
  const good = commitsOf('correct');
  const bad = commitsOf('unclamped');
  assert.deepEqual([good.length, bad.length], [2, 1]);
  assert.deepEqual(Object.fromEntries(outcomes), Object.fromEntries([...good.map(id => [id, 'passed']), ...bad.map(id => [id, 'failed'])]));
  await waitFor('the coordinator to learn every verdict', () => {
    const { state } = look();
    const { passed, failed } = JSON.parse(state.context);
    return !state.active && passed.length === 2 && failed.length === 1;
  });
  const turns = look().state.history.length;
  // A repeated launch, report or wake would show up here.
  await delay(2000);
  const budget = cli('budget', '--config', profile);
  await stop();

  const { views, state, requests, finished, verdicts, submitted } = look();
  const memory = JSON.parse(state.context);
  assert.deepEqual([sorted(memory.passed), memory.failed], [good, bad], 'the context names every result');
  assert.deepEqual(sorted(submitted), sorted([...good, ...bad]), 'each delivery was submitted once');
  console.log('PASS: the coordinator submitted every delivery, and the worker that failed its check corrected it');

  const entries = Object.values(read(path.join(configDir, 'delegation', 'shared', project + '.json')).entries);
  const [lost] = finished.filter(report => report.status === 'interrupted');
  const lostEntry = entries.find(entry => fs.realpathSync(entry.worktreePath) === fs.realpathSync(interrupted.cwd));
  const position = id => views.findIndex(view => view.eventId === id);
  assert.equal(requests.length, 4);
  assert.equal(entries.length, 2, 'two workers, however many turns');
  assert.deepEqual(sorted(finished.map(report => report.session + report.turn)), sorted(entries.flatMap(({ sessionId }) => [sessionId + 1, sessionId + 2])),
    'one report per worker turn');
  assert.deepEqual(sorted(finished.map(report => report.replyTo)), sorted(requests.map(view => view.eventId)),
    'each report answers its own request');
  assert.deepEqual(sorted(finished.map(report => report.status)), ['completed', 'completed', 'completed', 'interrupted']);
  assert.equal(lost.session, lostEntry.sessionId, 'the interruption names the session that was running');
  assert.ok(!lost.commit || lost.commit === base, 'the lost worker delivered no commit');
  assert.ok(position(requests[2].eventId) > position(lost.eventId), 'the first follow-up answers the interruption');
  for (const report of finished.filter(item => item !== lost)) assert.match(JSON.stringify(report.files), /feature\.mjs/);
  const sessionOf = commit => finished.find(report => report.commit === commit).session;
  assert.deepEqual(sorted(verdicts.map(verdict => [verdict.session, verdict.commit, verdict.outcome].join())),
    sorted([...outcomes].map(([commit, outcome]) => [sessionOf(commit), commit, outcome].join())), 'one verdict per check');
  assert.ok(finished.every(report => report.source === 'worker') && verdicts.every(verdict => verdict.source === 'verifier'));
  const coordinators = started('coordinator');
  const received = coordinators.flatMap(row => row.events);
  for (const id of [note, ...finished.map(report => report.eventId), ...verdicts.map(verdict => verdict.eventId)]) {
    assert.equal(received.filter(event => event === id).length, 1, 'the coordinator received each event once');
  }
  console.log('PASS: four requests, one report per turn and one verdict per check, across the restart');

  const workers = started('worker').sort((a, b) => a.start - b.start);
  const ends = new Map([[interrupted.pid, killedAt], ...logged(files.ended).map(row => [row.pid, row.end])]);
  assert.deepEqual(sorted(workers.map(row => row.variant)), sorted(['correct', 'unclamped', interrupted.variant, 'correct']));
  assert.equal(new Set(workers.map(row => row.cwd)).size, 2, 'one worktree each');
  assert.ok(workers.every(row => row.resumed || row.base === base), 'every worktree starts at the pinned base');
  for (const { cwd } of entries.map(entry => ({ cwd: fs.realpathSync(entry.worktreePath) }))) {
    const [first, second] = workers.filter(row => fs.realpathSync(row.cwd) === cwd);
    assert.deepEqual([first.resumed, second.resumed], [undefined, 'thread-' + first.pid], 'the second turn continues the first conversation');
  }
  for (const [i, row] of workers.entries()) {
    assert.ok(ends.get(row.pid) - row.start >= 1000, 'a worker lasts long enough to overlap another');
    if (i) assert.ok(row.start >= ends.get(workers[i - 1].pid), 'two workers ran at once');
  }
  const offers = coordinators.map(row => row.workers);
  assert.ok(offers[0].available >= 2, 'both workers were available to the first decision');
  assert.equal(offers.at(-1).available, 0, 'maxTotal is spent');
  const { open } = offers.at(-1);
  assert.equal(Array.isArray(open) ? open.length : open, 0, 'no request is left open');
  assert.equal(git('rev-parse', 'HEAD'), base, 'the base stays with the operator');
  console.log('PASS: two workers of two turns each, in their own worktrees, never two processes at once');

  assert.equal(state.active, undefined);
  assert.equal(state.history.length, turns, 'no wake without a new event');
  assert.ok(state.history.every(turn => turn.result === 'completed'), JSON.stringify(state.history));
  assert.deepEqual(coordinators.map(row => row.epoch), state.history.map(turn => turn.epoch), 'one process per coordinator turn');
  const receipts = path.join(configDir, 'launch-receipts', 'authority');
  const operations = [...state.history.map(turn => [turn.operation, turn.sessionId]),
    ...entries.map(entry => [entry.launchOperation, entry.sessionId]),
    ...state.requests.filter(request => request.session).map(request => [request.id, request.session])];
  const ids = sorted(operations.map(([operation]) => operation));
  assert.equal(new Set(ids).size, ids.length, 'an operation belongs to one turn');
  assert.deepEqual(sorted(Object.keys(read(path.join(configDir, 'authority', 'ledger.json')).reservations)), ids);
  assert.deepEqual(sorted(fs.readdirSync(receipts).filter(file => file.endsWith('.json')).map(file => file.slice(0, -5))), ids);
  for (const [operation, session] of operations) assert.equal(read(path.join(receipts, operation + '.json')).sessionId, session);
  const charged = coordinators.length + workers.length;
  assert.equal(ids.length, charged, 'one charge per process');
  assert.deepEqual([budget.tree[0].turns, budget.remaining, budget.state], [charged, maxTurns - charged, 'active']);
  // The ADR names what the budget lists, not the fields, and it may shorten a commit.
  for (const text of [...good.map(commit => commit.slice(0, 7)), 'passed']) {
    assert.ok(JSON.stringify(budget).includes(text), 'silka budget lists ' + text);
  }
  console.log('PASS:', coordinators.length, 'coordinator turns and', workers.length, 'workers agree with', ids.length,
    'receipts, reservations and charged turns, in', Math.round((Date.now() - began) / 1000), 's');
} finally {
  // A failed cleanup is reported, but it must not hide the failure of the test.
  for (const step of [stop, stopStray, () => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })]) {
    try { await step(); }
    catch (error) {
      console.error('Cleanup: ' + error.message);
      process.exitCode = 1;
    }
  }
}
