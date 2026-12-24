// Explicit opt-in, with a real model and real usage. The unattended night of gate 4
// (ADR-0035): requests arrive through the window, the coordinator gets them done by
// workers and the hub is killed at different moments. The script only posts the
// requests and runs `silka verify`. At the end everything said has to match the disk.
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { delegationKey } from '../src/silka/delegation.mjs';
import { createAuthority } from '../src/silka/hub-authority.mjs';
import { harnessFreeEnv } from '../src/silka/hub-config.mjs';
import { writeDurableJson } from '../src/silka/lock.mjs';
import { createPersistentRuns } from '../src/silka/persistent-runs.mjs';
import { signalProcessTree } from '../src/silka/proc.mjs';
import { createProjectSessions } from '../src/silka/project-sessions.mjs';
import { modules, testSource } from './ensemble-night-modules.mjs';

const usage = 'Use --live <new isolated directory> [--agent claude|codex|opencode] [--minutes <1-480>] [--load-of <1-480>] [--model <model>]. It spends real usage, and the machine must not sleep.';
const options = new Map();
for (let i = 2; i < process.argv.length; i += 2) {
  const [key, value] = process.argv.slice(i, i + 2);
  if (!['--live', '--minutes', '--load-of', '--model', '--agent'].includes(key) || options.has(key) || !value || value.startsWith('--')) throw Error(usage);
  options.set(key, value);
}
const agent = options.get('--agent') ?? 'claude';
const minutes = Number(options.get('--minutes') ?? 480);
// The requests and kills of a longer window, for example a whole night of them within an hour.
const loadOf = Number(options.get('--load-of') ?? minutes);
if (!options.has('--live') || !['claude', 'codex', 'opencode'].includes(agent) || ![minutes, loadOf].every(n => n >= 1 && n <= 480)) throw Error(usage);

const GRACE = 20 * 60000; // for the work still open when the window ends
const SLEPT = 60000; // a beat this late means that the machine was suspended
const dir = path.resolve(options.get('--live'));
fs.mkdirSync(dir);
const root = path.resolve(import.meta.dirname, '..');
const cli = path.join(root, 'src/silka/cli.mjs');
const repo = path.join(dir, 'sample');
const receiptDir = path.join(dir, 'launch-receipts/authority');
const files = { report: path.join(dir, 'report.json'), processes: path.join(dir, 'processes.jsonl'), agent: path.join(dir, 'agent.mjs'),
  output: path.join(dir, 'hub-output.log'), config: path.join(dir, 'rack.json'), policy: path.join(dir, 'policy.json'),
  journal: path.join(dir, 'persistent-runs', 'runs.json') };
const started = Date.now();
const span = minutes * 60000;
const deadline = started + span + GRACE;

const count = Math.min(modules.length, Math.max(3, Math.round(loadOf / 30)));
const requests = modules.slice(0, count).map((module, i) => ({ ...module, due: started + i * span / count }));
const killCount = Math.max(3, Math.round(loadOf / 60));
const kills = Array.from({ length: killCount }, (_, i) =>
  ({ kind: ['worker', 'between turns', 'coordinator'][i % 3], due: started + i * span / killCount, hit: false }));
const maxTurns = 8 * count + 6;

const log = { started: new Date(started).toISOString(), agent, windowMinutes: minutes, loadOfMinutes: loadOf, model: options.get('--model') ?? 'default', pid: process.pid,
  status: 'starting', requests: [], checks: [], restarts: [], slept: [], turns: {}, samples: [], audit: [] };
const seconds = () => Math.round((Date.now() - started) / 1000);
let lastBeat = started;
function beat() {
  const now = Date.now();
  if (now - lastBeat > SLEPT) log.slept.push({ from: new Date(lastBeat).toISOString(), seconds: Math.round((now - lastBeat) / 1000) });
  lastBeat = now;
  Object.assign(log, { heartbeat: new Date(now).toISOString(), seconds: seconds() });
  // Windows refuses to replace a file that somebody is reading. The next beat writes it.
  try { writeDurableJson(files.report, log); } catch { /* not worth the night */ }
}
function say(status) {
  log.status = status;
  console.log(String(seconds()).padStart(6) + ' s  ' + status);
  beat();
}

const git = (...args) => execFileSync('git', ['-c', 'core.hooksPath=' + path.join(dir, 'empty'), '-c', 'commit.gpgsign=false', ...args],
  { cwd: repo, windowsHide: true, encoding: 'utf8' }).trim();
const run = (file, args, settings) => new Promise(resolve => {
  execFile(file, args, { encoding: 'utf8', windowsHide: true, maxBuffer: 2 ** 26, ...settings }, (error, stdout, stderr) => resolve({ error, stdout, stderr }));
});
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const tally = list => list.reduce((counts, key) => ({ ...counts, [key]: (counts[key] ?? 0) + 1 }), {});
/** For what can fail for a moment on Windows, such as reading a file while the hub replaces it. */
async function steady(work) {
  for (let attempt = 1; ; attempt++) {
    try { return await work(); }
    catch (error) { if (attempt === 10) throw error; }
    await delay(50 * attempt);
  }
}

/**
 * Runs the real command and writes down each start and end.
 * The body goes to a file with toString(), so it may use only its argument, globals
 * and the imports added there.
 */
function recordedAgent({ agent: name, shim, processes, gitDir, ledger, receiptDir: receiptsPath }, finish) {
  const args = process.argv.slice(2);
  const codex = name === 'codex';
  const mode = args[args.indexOf(codex ? '--sandbox' : '--permission-mode') + 1];
  const wake = mode === (codex ? 'read-only' : 'plan');
  const resumed = codex ? args[0] === 'resume' : args.includes('--resume');
  const cwd = process.cwd();
  let turn = 1;
  if (resumed) {
    const load = file => JSON.parse(fs.readFileSync(file, 'utf8'));
    const real = fs.realpathSync.native;
    const session = Object.values(load(ledger).entries).find(e => e.worktreePath && real(e.worktreePath) === real(cwd))?.sessionId;
    // The receipt precedes the process, even when an earlier turn never started.
    const receipts = fs.readdirSync(receiptsPath).filter(f => f.endsWith('.json')).map(f => load(path.join(receiptsPath, f)));
    turn = Math.max(1, ...receipts.filter(r => r.sessionId === session).map(r => r.turn ?? 1));
  }
  const id = process.pid + '-' + Date.now();
  const record = fields => fs.appendFileSync(processes, JSON.stringify({ id, at: Date.now(), ...fields }) + '\n');
  const batch = wake ? JSON.parse(args.at(-1).split('\n').find(line => line.startsWith('{"epoch":'))) : undefined;
  record({ role: wake ? 'coordinator' : 'worker', epoch: batch?.epoch, messages: batch?.messages.map(m => m.eventId), cwd, turn, resumed, mode });
  if (codex) {
    delete process.env.NODE_OPTIONS;
    // Rack puts resume before codex. The shipped shim normalizes both forms.
    // On Windows the sandbox is another user, and Git refuses the folder of a stranger.
    Object.assign(process.env, { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'safe.directory', GIT_CONFIG_VALUE_0: cwd.replaceAll('\\', '/') });
    if (mode === 'workspace-write') {
      // Codex keeps a .git folder read-only even when it is listed, but not the folders inside.
      const own = fs.readFileSync(path.join(cwd, '.git'), 'utf8').replace('gitdir:', '').trim();
      const writable = [own, ...['objects', 'refs', 'logs'].map(folder => path.join(gitDir, folder))];
      args.splice(args.indexOf('exec') + 1, 0, '-c', 'sandbox_workspace_write.writable_roots=' + JSON.stringify(writable));
    }
  }
  const child = spawn(name === 'claude' ? 'claude' : process.execPath, name === 'claude' ? args : [shim, ...args],
    { stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true });
  const chunks = [];
  child.stdout.on('data', chunk => { chunks.push(chunk); process.stdout.write(chunk); });
  let error;
  child.on('error', e => { error = e.message; });
  child.on('close', (code, signal) => {
    let answer = {};
    const output = Buffer.concat(chunks).toString();
    for (const line of codex ? output.split('\n') : [output]) {
      let event;
      try { event = JSON.parse(line); } catch { continue; }
      if (!codex) answer = event;
      else if (event.type === 'item.completed' && event.item?.type === 'agent_message') answer.result = event.item.text;
      else if (['error', 'turn.failed'].includes(event.type)) answer.result = event.message ?? event.error?.message;
    }
    const result = String(answer.result ?? '').trim();
    let note;
    if (wake) {
      try { note = JSON.parse(/^```(?:json)?([\s\S]*)```$/i.exec(result)?.[1] ?? result)?.note; } catch { /* the hub rejects invalid decisions */ }
    }
    record({ ended: true, code, signal, error, costUsd: answer.total_cost_usd, steps: answer.num_turns,
      denied: answer.permission_denials?.map(d => d.tool_input?.command ?? d.tool_name), answer: result.slice(-2000), note });
    process.exitCode = error ? 127 : code ?? 1;
    process.stdout.write('', finish);
  });
}
const recorded = () => fs.existsSync(files.processes)
  ? fs.readFileSync(files.processes, 'utf8').split('\n').slice(0, -1).map(line => JSON.parse(line)) : [];
let killedAt = 0;
/** The agent processes that started after a moment and did not end by themselves. Nothing outlives a killed hub. */
function agents(since = killedAt) {
  const rows = recorded();
  const ended = new Set(rows.filter(r => r.ended).map(r => r.id));
  return rows.filter(r => r.role && r.at > since && !ended.has(r.id));
}

/** Every process of the machine. A pid alone is not an identity: Windows reuses it within a night. */
async function processTable() {
  const { error, stdout } = process.platform === 'win32'
    ? await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', 'Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,WorkingSetSize,CreationDate,Name'
      + ' | Where-Object CreationDate | ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId) $($_.WorkingSetSize / 1KB) $($_.CreationDate.ToUniversalTime().ToString(\'o\')) $($_.Name)" }'], { timeout: 45000 })
    : await run('ps', ['-A', '-o', 'pid=,ppid=,rss=,lstart=,comm='], { timeout: 45000 });
  const dateWords = process.platform === 'win32' ? 1 : 5;
  const table = stdout.trim().split(/\r?\n/).map(line => {
    const [pid, ppid, kilobytes, ...rest] = line.trim().split(/\s+/);
    return { pid: Number(pid), ppid: Number(ppid), kilobytes: Number(kilobytes), start: Date.parse(rest.slice(0, dateWords).join(' ')), name: rest.slice(dateWords).join(' ') };
  });
  if (error || !table.some(p => p.pid === process.pid)) throw Error('Could not list the processes: ' + (error?.message ?? 'incomplete').slice(0, 200));
  return table;
}

let hub;
/** What descends from the hubs of this run: the only processes it may stop. */
const ours = [];
async function survey(newHub) {
  const table = await steady(processTable);
  const now = Date.now();
  const living = new Map(table.map(p => [p.pid, p]));
  if (newHub) {
    const owner = living.get(newHub);
    assert.equal(owner?.ppid, process.pid, 'the hub is not in the process table');
    ours.push(owner);
  }
  for (const p of ours) if (living.get(p.pid)?.start !== p.start) p.gone ??= now;
  // A child keeps the pid of a dead parent, which by now can be the pid of a stranger.
  const isParent = (p, child) => p.pid === child.ppid && p.start <= child.start
    && (!p.gone || child.start < Math.min(p.gone, living.get(p.pid)?.start ?? Infinity));
  for (let found = table; found.length;) {
    found = table.filter(child => !ours.some(p => p.pid === child.pid && p.start === child.start) && ours.some(p => isParent(p, child)));
    ours.push(...found);
  }
  return ours.filter(p => !p.gone).map(p => living.get(p.pid));
}
async function measure() {
  const alive = await survey();
  const megabytes = pid => Math.round((alive.find(p => p.pid === pid)?.kilobytes ?? 0) / 1024);
  log.samples.push({ seconds: seconds(), journalBytes: fs.statSync(files.journal).size, hubMb: megabytes(hub.pid), rackMb: megabytes(read(runtime).pid),
    processes: alive.length });
}

let env;
let runtime;
async function startHub() {
  const before = fs.existsSync(runtime) ? read(runtime).pid : undefined;
  const fd = fs.openSync(files.output, 'a');
  hub = spawn(process.execPath, [cli, 'hub'], { cwd: root, env, stdio: ['ignore', fd, fd], windowsHide: true, detached: process.platform !== 'win32' });
  fs.closeSync(fd);
  await survey(hub.pid);
  for (const limit = Date.now() + 60000; ; await delay(250)) {
    assert.equal(hub.exitCode ?? hub.signalCode, null, 'the hub did not start');
    assert.ok(Date.now() < limit, 'the hub was not ready in a minute');
    if (fs.existsSync(runtime) && await steady(() => read(runtime).pid) !== before) return;
  }
}
/** Kills the hub with everything under it and returns once all of it is gone. */
async function stopHub() {
  if (!hub) return [];
  await survey();
  if (hub.exitCode === null && hub.signalCode === null) signalProcessTree(hub.pid, { force: true });
  let alive = [];
  const orphans = new Set();
  for (let i = 0; i < 15; i++) {
    await delay(500);
    alive = await survey();
    if (!alive.length) break;
    // taskkill does not reach a process whose parent had already ended.
    if (i) for (const p of alive) { orphans.add(p.name); signalProcessTree(p.pid, { force: true }); }
  }
  assert.deepEqual(alive.map(p => p.name), [], 'processes of this run survived');
  killedAt = Date.now();
  hub = undefined;
  return [...orphans];
}
let signalled;
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK']) {
  process.on(signal, () => { signalled = signal; if (hub?.exitCode === null && hub.signalCode === null) signalProcessTree(hub.pid, { force: true }); });
}

let row;
let runs;
let base;
/** One consistent look at the journal and at what the coordinator said in it. */
async function look() {
  const db = await steady(() => read(files.journal));
  const views = db.runs[row.rootRunId].events.map((id, index) => ({ ...db.events[id].view, index }));
  const reports = kind => views.filter(view => view.kind === kind).map(view => ({ ...JSON.parse(view.text), index: view.index, replyTo: view.replyTo }));
  const claims = views.filter(view => view.source === 'coordinator' && view.kind === 'note').flatMap(({ text, index }) => text.split('\n').flatMap(raw => {
    const line = raw.trim();
    const [, done, commit] = /^DONE ([a-z]+)(?:\.mjs)? ([a-f0-9]{40}|[a-f0-9]{64})$/.exec(line) ?? [];
    const [, gaveUp] = /^GAVE UP ([a-z]+)(?:\.mjs)?$/.exec(line) ?? [];
    return line && line !== 'NOTHING LEFT' ? [{ index, line, module: done ?? gaveUp, commit }] : [];
  }));
  return { views, claims, state: db.coordinators?.[row.id] ?? { history: [], cursor: 0 }, finished: reports('worker-finished'), verdicts: reports('verdict'),
    submitted: views.filter(view => view.kind === 'verification-request') };
}
const isWaking = ({ source, kind }) => source !== 'coordinator' && !['project-ready', 'wake-request'].includes(kind);
const isIdle = ({ state }) => state.history.length > 0 && !state.active && !agents().length
  && !state.requests?.some(r => ['waiting', 'launching'].includes(r.state)) && Object.values(state.workers ?? {}).every(w => w.done);
const isSettled = now => isIdle(now) && now.views.every(view => view.index < now.state.cursor || !isWaking(view));

async function killHub(planned) {
  say('killing the hub: ' + planned.kind);
  const since = killedAt;
  const orphans = await stopHub();
  const { state } = await look();
  const stopped = agents(since);
  const cut = stopped.map(a => a.role);
  // The moment can pass while the processes are listed. Then this kill has to be repeated.
  planned.hit = planned.kind === 'between turns' ? !cut.length && isIdle({ state }) : cut.includes(planned.kind);
  log.restarts.push({ seconds: seconds(), kind: planned.kind, hit: planned.hit, cut, stopped: stopped.map(a => a.id), orphans, at: killedAt });
  await startHub();
  say('the hub is back');
}

const attempts = new Map();
const deliveryKey = d => [d.session, d.turn, d.commit].join('/');
/** The operator: the shipped command, with the pinned test of every module in the commit. */
async function verify(delivery) {
  const { session, turn, commit } = delivery;
  const key = deliveryKey(delivery);
  const changed = git('diff', '--no-renames', '--name-only', base, commit).split('\n');
  const touched = requests.filter(({ name }) => changed.includes(name + '.mjs'));
  // Without a requested module there is nothing to pass, so it is held against the open ones.
  const open = requests.filter(r => r.event && !r.closed);
  const tests = (touched.length ? touched : open.length ? open : requests).map(({ name }) => name + '.test.mjs');
  const protect = requests.map(r => r.name + '.test.mjs').filter(file => !tests.includes(file)).flatMap(file => ['--protect', file]);
  const { stdout, stderr } = await run(process.execPath, [cli, 'verify', row.projectSessionId, session, commit, ...tests, ...protect], { cwd: root, env, timeout: 180000 });
  const { outcome, reason, testsRun } = JSON.parse(stdout || '{}');
  attempts.set(key, (attempts.get(key) ?? 0) + 1);
  if (['passed', 'failed'].includes(outcome) || reason === 'needs-human-review' || reason === 'no-delivery') attempts.set(key, Infinity);
  log.checks.push({ seconds: seconds(), session, turn, modules: touched.map(m => m.name), commit, tests, outcome: outcome ?? 'error', reason: reason ?? (outcome ? undefined : stderr.slice(-300)), testsRun });
  say(`verified ${touched.map(m => m.name).join(' and ') || 'an empty delivery'}: ${outcome}`);
}

function post(request, dependency) {
  const text = `Request: module ${request.name}.mjs with named exports, pinned test ${request.name}.test.mjs. ${request.ask}${request.needs
    ? ` It builds on ${request.needs}.mjs, which already passed: the commit must contain that same ${request.needs}.mjs too, not a new version of it.` : ''}`;
  request.event = runs.ensembleBoard(row, ['post', 'request-' + request.name, 'note', text], { tree: [{ id: row.id }], remaining: 1 }).eventId;
  request.report = { module: request.name, needs: request.needs, dependency, posted: seconds(), event: request.event };
  log.requests.push(request.report);
  say('posted ' + request.name);
}

async function prepare() {
  fs.mkdirSync(repo);
  git('init', '-q');
  // The workers commit here: a disposable identity, not the operator's.
  for (const [key, value] of [['user.name', 'Silka Test'], ['user.email', 'test@example.invalid'], ['core.autocrlf', 'false'],
    ['commit.gpgsign', 'false'], ['core.hooksPath', path.join(dir, 'empty')]]) git('config', key, value);
  for (const module of requests) fs.writeFileSync(path.join(repo, module.name + '.test.mjs'), testSource(module));
  git('add', '.');
  git('commit', '-qm', 'Pinned acceptance tests');
  base = git('rev-parse', 'HEAD');
  const projects = createProjectSessions({ directory: path.join(dir, 'delegation/shared'),
    roots: () => [{ alias: 'sample', root: repo }], resolveWorkspace: () => repo, ensureReady: async () => {} });
  const project = await projects.open({ workspace: 'sample', name: 'Night' }, 'silka-ensemble');
  runs = createPersistentRuns({ directory: path.dirname(files.journal), authorize: () => {}, actor: 'operator' });
  runs.setup({ projectSessionId: project.projectSessionId });
  row = runs.openEnsemble(project, { workspace: 'sample', name: project.name,
    originalRequest: 'Write the small ES modules that the operator requests one by one, each in its own file at the root of the repository.',
    purpose: ['Get every requested module delivered by a worker and say only what was checked.',
      'Submit each clean completed delivery and wait for its verdict. When one fails, read the commit and the pinned test and ask for a correction. To correct or finish interrupted work, continue the idle worker by session if listed in workers.canContinue, or ask a new worker.',
      'After a verdict message says passed for the exact commit of a module, return a note with the line: DONE <module>.mjs <full commit>. After three failed verdicts for one module, return the line: GAVE UP <module>.mjs. A note holds only such lines, or the line NOTHING LEFT.',
      'Keep in the context the passed commit of every module, because later requests build on them. A worker can take a file from a commit that you name. Wait for messages without setting alarms.'].join(' '),
    doneWhen: 'The module passes its pinned test in a commit that changes no test.',
    limits: 'Do not add, change or delete tests. Commit only the requested module and the modules it builds on, and leave nothing uncommitted. No dependencies. No network. Workers have no permission to run code: read the pinned test with care, the operator runs it.' });
  log.ensemble = row.id;

  const socket = net.createServer();
  await new Promise(resolve => socket.listen(0, '127.0.0.1', resolve));
  const { port } = socket.address();
  await new Promise(resolve => socket.close(resolve));
  runtime = path.join(dir, '.config/agent-rack/runtime', `sse-${port}.json`);
  const home = Object.fromEntries(['HOME', 'USERPROFILE', 'XDG_DATA_HOME'].filter(key => process.env[key]).map(key => [key, process.env[key]]));
  const shim = path.join(root, 'shims/agent-shim.mjs');
  const settings = { agent, shim, processes: files.processes, gitDir: git('rev-parse', '--absolute-git-dir'), receiptDir,
    ledger: path.join(dir, 'delegation/shared', row.projectSessionId + '.json') };
  const codex = agent === 'codex';
  // Silka requires the exact Codex template. Preload the recorder in that Node process
  // and wait for its child to exit so Node never starts the shim a second time.
  fs.writeFileSync(files.agent, ['import fs from "node:fs";', 'import path from "node:path";', 'import { spawn } from "node:child_process";',
    recordedAgent.toString(), 'await new Promise(resolve => recordedAgent(' + JSON.stringify(settings) + ', resolve));',
    codex ? 'process.exit(process.exitCode);' : ''].join('\n'));
  const allowed = ['add', 'commit', 'merge', 'cherry-pick', 'checkout'].flatMap(command => ['Bash', 'PowerShell'].map(tool => `${tool}(git ${command} *)`));
  const args = codex ? [shim, 'codex', 'exec', '--json', '--skip-git-repo-check']
    : agent === 'opencode' ? [files.agent, 'opencode'] : [files.agent, '-p', '--output-format', 'json', '--strict-mcp-config', '--allowedTools', ...allowed];
  writeDurableJson(files.config, { port, transport: 'sse', allowedWorkspaces: [repo],
    agents: { [agent]: { name: agent, command: 'node', transport: codex ? 'codex_exec_json' : 'claude_stream_json', args, model: options.get('--model'),
      env: codex ? { ...home, NODE_OPTIONS: '--import=' + pathToFileURL(files.agent).href } : home } },
    security: { executionPolicy: 'workspace-write', sanitizeEnv: true, requireSseAuth: true, maxConcurrentSessions: 3 } });
  writeDurableJson(files.policy, { grants: [{ id: row.id, project: row.projectSessionId, maxTurns, agent, mode: 'workspace-write',
    expiresAt: new Date(deadline + 600000).toISOString(), coordinator: { maxAttempts: 3, timeoutMs: 300000,
      workers: { maxActive: 2, maxTotal: Math.min(100, 3 * count + 2), timeoutMs: 600000, acceptUnsandboxedAgentWorkspaceWriteRisk: !codex } } }] });
  env = { ...Object.fromEntries(Object.entries(harnessFreeEnv(process.env)).filter(([key]) => !/^SILKA_/i.test(key))),
    HOME: dir, USERPROFILE: dir, SILKA_CONFIG: files.config, SILKA_CONFIG_DIR: dir, SILKA_DATA_DIR: path.join(dir, 'data'),
    SILKA_AUTHORITY_POLICY: files.policy, SILKA_RUN_STORE: 'file' };
}

async function live() {
  const every = Math.min(120000, Math.max(15000, span / 60));
  let measured = 0;
  let quiet = 0;
  for (;; await delay(kills.some(k => !k.hit && k.due <= Date.now()) ? 300 : 2000)) {
    if (signalled) throw Error('Stopped by ' + signalled);
    if (Date.now() > deadline) throw Error('The work did not settle before the deadline.');
    if (log.slept.length) throw Error('The machine was suspended, so this was not an unattended run of the window.');
    assert.equal(hub.exitCode ?? hub.signalCode, null, 'the hub stopped by itself');
    const now = await look();
    const { state, claims, finished, submitted, verdicts } = now;
    log.turns = { coordinator: tally(state.history.map(h => h.result)), workers: tally(finished.map(d => d.status)) };
    if (state.blocked) throw Error('The coordinator needs a person: ' + state.blocked);
    for (const request of requests.filter(r => r.event && !r.closed)) {
      const claim = claims.findLast(c => c.module === request.name);
      if (!claim) continue;
      request.closed = true;
      Object.assign(request.report, { closed: seconds(), says: claim.line });
      say(claim.line);
      for (const other of claim.commit ? [] : requests.filter(r => r.needs === request.name)) {
        other.closed = other.skipped = true;
        log.requests.push({ module: other.name, needs: other.needs, skipped: true });
      }
    }
    const idle = isIdle(now);
    const running = role => agents().some(a => a.role === role && Date.now() - a.at > Math.min(4000, span / 300));
    const planned = kills.find(k => !k.hit && k.due <= Date.now() && (k.kind === 'between turns' ? idle : running(k.kind)));
    if (planned) { await killHub(planned); continue; }

    const delivery = finished.find(d => d.status === 'completed' && d.commit && state.workers[d.session].turn === d.turn
      && submitted.some(v => v.text === d.commit && v.index > d.index) && (attempts.get(deliveryKey(d)) ?? 0) < 3);
    if (delivery) { await verify(delivery); continue; }

    const passed = name => {
      const claim = claims.findLast(c => c.module === name);
      const verdict = claim?.commit && verdicts.findLast(v => v.commit === claim.commit);
      return verdict?.outcome === 'passed' && verdict.index < claim.index ? claim.commit : undefined;
    };
    const next = requests.find(r => !r.event && !r.skipped && r.due <= Date.now() && (!r.needs || passed(r.needs)));
    // Keep a turn after the last idle restart even when the first deliveries take most of a short window.
    const holdLast = next === requests.at(-1) && kills.some(k => k.kind === 'between turns' && !k.hit);
    if (next && !holdLast) { await steady(() => post(next, next.needs && passed(next.needs))); continue; }

    if (Date.now() - measured > every) { measured = Date.now(); await measure(); }
    if (Date.now() < started + span) continue;
    const pending = [...requests.filter(r => !r.closed).map(r => r.name), ...kills.filter(k => !k.hit).map(k => 'a kill during: ' + k.kind)];
    const settled = isSettled(now);
    if (settled && !pending.length && !state.wakeAt) return;
    // Nothing runs and nothing is left to read, so only an alarm could continue the work.
    quiet = settled && !state.wakeAt ? quiet || Date.now() : 0;
    if (quiet && Date.now() - quiet > 60000) throw Error('The coordinator stopped with this open: ' + pending.join(', '));
  }
}

/** The hub is stopped, so these are the files a person would find in the morning. */
async function audit(left) {
  const check = (name, test) => {
    let detail;
    try { test(); } catch (error) { detail = String(error.message).slice(0, 1500); }
    log.audit.push({ name, ok: detail === undefined, ...(detail === undefined ? {} : { detail }) });
  };
  const { views, state, finished, verdicts, claims } = await look();
  const shared = path.join(dir, 'delegation/shared');
  const ledger = path.join(shared, row.projectSessionId + '.json');
  const byKey = fs.existsSync(ledger) ? read(ledger).entries : {};
  const entries = Object.values(byKey);
  const receipts = new Map((fs.existsSync(receiptDir) ? fs.readdirSync(receiptDir) : []).filter(f => f.endsWith('.json'))
    .map(f => [f.slice(0, -5), read(path.join(receiptDir, f))]));
  const real = file => fs.realpathSync.native(file);
  const workerKey = (cwd, turn) => real(cwd) + ' turn ' + turn;
  const wakes = [...state.history, ...(state.active ? [state.active] : [])].map(turn =>
    ({ id: turn.operation, session: turn.sessionId, key: 'epoch ' + turn.epoch, ended: turn.result }));
  const asks = state.requests ?? [];
  const turns = new Map();
  const workers = asks.filter(r => r.state === 'launched').map(request => {
    const entry = request.session ? entries.find(e => e.sessionId === request.session) : byKey[delegationKey('coordinator:' + request.id)];
    const session = entry.sessionId;
    const turn = (turns.get(session) ?? 0) + 1;
    turns.set(session, turn);
    return { id: request.session ? request.id : entry.launchOperation, session, turn, request: request.id,
      key: workerKey(entry.worktreePath, turn), ended: finished.find(d => d.replyTo === request.id)?.status };
  });
  const operations = [...wakes, ...workers];
  const rows = recorded();
  const starts = rows.filter(r => r.role);
  const processes = starts.map(r => r.role === 'worker' ? workerKey(r.cwd, r.turn) : 'epoch ' + r.epoch);
  const charged = createAuthority(path.join(dir, 'authority'), read(files.policy).grants).budget(read(files.policy).grants[0]);
  const sorted = list => [...list].sort();
  const notes = new Map();

  check('every request, delivery and verdict was read by exactly one successful turn', () => {
    const good = state.history.filter(turn => turn.result === 'completed');
    const readers = views.filter(isWaking).map(view => [view.index + ' ' + view.kind, good.filter(turn => turn.from <= view.index && view.index < turn.end).length]);
    assert.deepEqual(readers.filter(([, times]) => times !== 1), []);
    assert.deepEqual(sorted(views.filter(view => view.source === 'ensemble').map(view => view.eventId)), sorted(requests.map(r => r.event ?? r.name + ' was not posted')));
    const journalNotes = views.filter(v => v.source === 'coordinator' && v.kind === 'note');
    for (const turn of good) {
      const start = starts.find(r => r.epoch === turn.epoch);
      assert.deepEqual(start?.messages, views.slice(turn.from, turn.end).filter(isWaking).map(v => v.eventId), 'prompt of epoch ' + turn.epoch);
      const note = rows.find(r => r.ended && r.id === start.id)?.note;
      if (note) {
        const view = journalNotes[notes.size];
        assert.equal(view?.text, note, 'note of epoch ' + turn.epoch);
        notes.set(view.index, turn.end);
      }
    }
    assert.equal(notes.size, journalNotes.length, 'notes without a successful decision');
  });
  check('every operation and every process appears once', () => {
    assert.ok(fs.readFileSync(files.processes, 'utf8').endsWith('\n'), 'incomplete process record');
    const sessions = [...wakes.map(w => w.session), ...entries.map(e => e.sessionId)];
    for (const list of [operations.map(o => o.id), sessions, entries.map(e => real(e.worktreePath)), processes,
      starts.map(r => r.id), rows.filter(r => r.ended).map(r => r.id)]) {
      assert.ok(list.every(Boolean) && new Set(list).size === list.length, JSON.stringify(sorted(list)));
    }
    assert.deepEqual(sorted(Object.keys(byKey)), sorted(asks.filter(r => !r.session && r.state === 'launched').map(r => delegationKey('coordinator:' + r.id))));
    assert.deepEqual(sorted(Object.keys(state.workers ?? {})), sorted(turns.keys()));
    for (const [session, total] of turns) assert.equal(state.workers[session].turn, total);
    assert.deepEqual(sorted(asks.map(r => r.id)), sorted(views.filter(v => v.kind === 'worker-request').map(v => v.eventId)));
    assert.deepEqual(sorted(finished.map(d => d.replyTo)), sorted(asks.map(r => r.id)));
    for (const request of asks.filter(r => r.state === 'refused')) {
      const report = finished.find(d => d.replyTo === request.id);
      assert.deepEqual([report.session, report.status], [null, 'not-started']);
    }
    assert.equal(finished.filter(d => d.session).length, workers.length);
    for (const { session, turn, request } of workers) {
      const report = finished.find(d => d.replyTo === request);
      assert.deepEqual([report.session, report.turn], [session, turn], request);
      assert.equal(Boolean(asks.find(r => r.id === request).session), turn > 1);
    }
  });
  check('processes, receipts, reservations and charged turns agree', () => {
    assert.deepEqual(sorted(receipts.keys()), sorted(operations.map(o => o.id)), 'receipts');
    for (const { id, session, turn } of operations) {
      const receipt = receipts.get(id);
      assert.deepEqual([receipt.sessionId, receipt.turn], [session, turn > 1 ? turn : undefined], 'receipt of ' + id);
    }
    assert.deepEqual(sorted(Object.keys(read(path.join(dir, 'authority/ledger.json')).reservations)), sorted(operations.map(o => o.id)), 'reservations');
    assert.equal(charged.tree[0].turns, operations.length, 'charged turns');
    assert.deepEqual(processes.filter(key => !operations.some(o => o.key === key)), [], 'a process without its operation');
    // The receipt comes first, so a killed hub can leave one whose process never started.
    assert.deepEqual(operations.filter(o => ![undefined, 'interrupted'].includes(o.ended) && !processes.includes(o.key)), [], 'a turn that ended without its process');
    for (const end of rows.filter(r => r.ended)) assert.ok(starts.some(r => r.id === end.id), 'end without a start');
    for (const [i, start] of starts.entries()) {
      const operation = operations.find(o => o.key === processes[i]);
      assert.equal(start.resumed, operation.turn > 1, operation.key);
      if (start.role === 'coordinator') assert.equal(real(start.cwd), real(repo));
      const modes = agent === 'codex' ? ['read-only', 'workspace-write'] : ['plan', 'acceptEdits'];
      assert.equal(start.mode, modes[start.role === 'coordinator' ? 0 : 1], operation.key);
      const end = rows.find(r => r.ended && r.id === start.id);
      if (operation.ended === 'completed') assert.equal(end?.code, 0, operation.key);
      if (!end) {
        assert.ok(log.restarts.some(r => r.stopped.includes(start.id)), 'missing exit for ' + operation.key);
        assert.equal(operation.ended, 'interrupted', operation.key);
      }
    }
  });
  check('each verdict matches a delivery and an operator check on disk', () => {
    const proofs = path.join(shared, row.projectSessionId, 'verification/attempts');
    const records = (fs.existsSync(proofs) ? fs.readdirSync(proofs) : []).filter(f => f.endsWith('.json')).map(f => read(path.join(proofs, f)));
    for (const verdict of verdicts) {
      const key = deliveryKey(verdict);
      const delivery = finished.find(d => deliveryKey(d) === key && d.replyTo === verdict.replyTo);
      assert.ok(delivery?.status === 'completed' && !delivery.uncommitted && delivery.index < verdict.index, 'no clean delivery for ' + key);
      assert.ok(views.some(v => v.kind === 'verification-request' && v.text === verdict.commit && v.index > delivery.index && v.index < verdict.index),
        'no submission for ' + key);
      if (verdict.outcome === 'withdrawn') continue;
      const proof = records.find(r => r.sessionId === verdict.session && r.turn === verdict.turn && r.commit === verdict.commit
        && r.outcome === verdict.outcome && r.source === 'verifier' && r.executor === 'operator');
      assert.ok(proof, 'no operator check for ' + key);
      if (verdict.outcome === 'passed') assert.ok(proof.exitCode === 0 && proof.testsRun >= proof.files.length && proof.files.length);
      verdict.tests = proof.files;
    }
    for (const delivery of finished.filter(d => d.status === 'completed' && d.commit && !d.uncommitted)) {
      assert.ok(verdicts.some(v => deliveryKey(v) === deliveryKey(delivery)), 'no verdict for ' + deliveryKey(delivery));
    }
    for (const submission of views.filter(v => v.kind === 'verification-request')) {
      assert.ok(finished.some(d => d.index < submission.index && d.commit === submission.text && d.status === 'completed' && !d.uncommitted),
        'submitted without a delivery: ' + submission.text);
    }
  });
  check('everything called done passed its pinned test on that exact commit', () => {
    for (const { line, module, commit, index } of claims) {
      const request = requests.find(r => r.name === module);
      const posted = views.find(v => v.eventId === request?.event);
      assert.ok(posted && posted.index < index, 'not a claim about a posted request: ' + line);
      // A verdict can arrive while the coordinator is answering an earlier batch. It can also come
      // before the request: the pinned tests are in the repository, and a coordinator may read ahead.
      const checks = verdicts.filter(v => v.index < notes.get(index) && v.tests?.includes(module + '.test.mjs'));
      if (!commit) {
        const failed = checks.filter(v => v.outcome === 'failed').map(deliveryKey);
        assert.ok(new Set(failed).size >= 3, 'gave up before three failed verdicts: ' + line);
        continue;
      }
      const passed = checks.findLast(v => v.outcome === 'passed' && v.commit === commit);
      assert.ok(passed, 'no passed check before the claim: ' + line);
      assert.equal(verdicts.findLast(v => deliveryKey(v) === deliveryKey(passed)).outcome, 'passed', 'the verdict was withdrawn: ' + line);
      assert.equal(git('diff', '--no-renames', '--name-only', base, commit, '--', '*.test.mjs'), '', 'it changed a test: ' + line);
      assert.match(git('ls-tree', commit, '--', module + '.mjs'), /^100\d+ blob /, 'missing module: ' + line);
      if (request.needs) {
        const file = ':' + request.needs + '.mjs';
        assert.equal(git('rev-parse', commit + file), git('rev-parse', request.report.dependency + file), 'wrong dependency: ' + line);
      }
    }
  });
  const commitOf = name => claims.findLast(c => c.module === name)?.commit;
  const done = requests.filter(r => commitOf(r.name));
  Object.assign(log, { done: done.map(r => r.name), notDone: requests.filter(r => !done.includes(r)).map(r => r.name) });
  check('every request was answered, and what builds on a passed delivery holds that same file', () => {
    assert.deepEqual(requests.filter(r => !r.closed).map(r => r.name), []);
    const built = done.filter(r => r.needs);
    assert.ok(built.length, 'no request that builds on another was done');
    for (const { name, needs } of built) {
      const [own, passed] = [name, needs].map(module => git('rev-parse', commitOf(module) + ':' + needs + '.mjs'));
      assert.equal(own, passed, name + ' holds another ' + needs + '.mjs');
    }
  });
  check('the hub was killed at every planned moment', () => {
    assert.deepEqual(kills.filter(k => !k.hit).map(k => k.kind), []);
    for (const restart of log.restarts.filter(r => r.hit && r.kind === 'between turns')) {
      assert.ok(starts.some(s => s.at < restart.at) && starts.some(s => s.at > restart.at), 'no turns on both sides of a restart');
    }
  });
  check('nothing was left running', () => {
    assert.deepEqual(left, [], 'before the hub was stopped');
    assert.equal(state.active, undefined);
    assert.equal(state.wakeAt, undefined);
    assert.equal(state.blocked, undefined);
    assert.ok(Object.values(state.workers ?? {}).every(w => w.done) && !state.requests?.some(r => ['waiting', 'launching'].includes(r.state)));
    assert.equal(hub, undefined, 'the processes of this run survived');
  });
  check('the turn budget was not exceeded', () => assert.ok(charged.tree[0].turns <= maxTurns, charged.tree[0].turns + ' of ' + maxTurns));
  check('the base did not move', () => assert.deepEqual([git('rev-parse', 'HEAD'), git('status', '--porcelain')], [base, '']));
  check('the window was completed without sleeping', () => {
    assert.deepEqual(log.slept, []);
    assert.ok(Date.now() - started >= span, seconds() + ' s of ' + span / 1000);
  });
  const costs = rows.filter(r => Number.isFinite(r.costUsd));
  Object.assign(log.turns, { charged: charged.tree[0].turns, max: maxTurns });
  log.costUsd = costs.length ? Math.round(costs.reduce((sum, r) => sum + r.costUsd, 0) * 100) / 100 : null;
}

say(`${count} requests and ${killCount} kills in ${minutes} minutes`);
const beats = setInterval(beat, 5000);
let left = [];
try {
  await prepare();
  await startHub();
  await live();
  say('checking that nothing else starts');
  const turns = recorded().length;
  await delay(5000);
  assert.equal(hub.exitCode ?? hub.signalCode, null, 'the hub stopped before the final check');
  assert.equal(recorded().length, turns, 'a turn started without a reason');
} catch (error) {
  log.error = String(error?.stack ?? error).slice(0, 3000);
} finally {
  log.stoppedAt = log.status;
  left = agents().map(a => a.role);
  try {
    await stopHub();
    if (row) await audit(left);
  } catch (error) {
    // Whatever happened to the list of processes, the hub does not outlive its test.
    if (hub?.exitCode === null && hub.signalCode === null) signalProcessTree(hub.pid, { force: true });
    log.error = [log.error, 'Cleanup: ' + (error?.stack ?? error)].filter(Boolean).join('\n').slice(0, 5000);
  }
  clearInterval(beats);
  beat();
  const passed = !log.error && log.audit.length > 0 && log.audit.every(c => c.ok);
  say(log.slept.length ? 'slept' : passed ? 'passed' : 'failed');
  await steady(() => writeDurableJson(files.report, log));
  const { samples, heartbeat, ...summary } = log;
  console.log(JSON.stringify(summary, null, 2));
  process.exitCode = passed && !log.slept.length ? 0 : 1;
}
