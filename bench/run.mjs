// Compares three forms of doing the same task with the same models and the same time. It spends real quota.
//   node bench/run.mjs <results.jsonl> <new or existing folder> [--tasks a,b] [--forms solo,sub,silka] [--times 3] [--minutes 20]
// It goes on where it stopped: what has a valid result is not repeated. Without quota it waits.
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createHash } from 'node:crypto';
import { journalState } from '../test/journal-files.mjs';
import { harnessFreeEnv } from '../src/silka/hub-config.mjs';
import { writeDurableJson } from '../src/silka/lock.mjs';
import { createPersistentRuns } from '../src/silka/persistent-runs.mjs';
import { signalProcessTree } from '../src/silka/proc.mjs';
import { createProjectSessions } from '../src/silka/project-sessions.mjs';
import { score } from './score.mjs';
import { covered, quota, sessions } from './usage.mjs';

const here = import.meta.dirname, root = path.dirname(here), [, , out, dir, ...rest] = process.argv;
const option = (name, value) => { const i = rest.indexOf('--' + name); return i < 0 ? value : rest[i + 1]; };
if (!out || !dir) throw Error('Use: node bench/run.mjs <results.jsonl> <folder> [--tasks a,b] [--forms solo,sub,silka] [--times 3] [--minutes 20]');
const every = fs.readdirSync(path.join(here, 'tasks')).sort();
const tasks = option('tasks', every.join(',')).split(',').map(t => every.find(e => e.startsWith(t)) ?? t);
const forms = option('forms', 'solo,sub,silka').split(','), times = Number(option('times', 3)), MINUTES = Number(option('minutes', 20));
const DIRECTOR = 'gpt-6.3-astra', WRITER = 'gpt-6-luna', CODEX = path.join(path.dirname(execFileSync('where', ['codex'], { encoding: 'utf8' }).split(/\r?\n/)[0]), 'node_modules/@openai/codex/bin/codex.js');
const REQUEST = 'Build everything that SPEC.md describes, in src/. The tests of accept/ are only a few examples. The work is judged with other tests of the same text, which nobody shows you. Change only src/.';
const home = os.homedir(), withoutHome = text => [home.replaceAll('\\', '\\\\'), home.replaceAll('\\', '/'), home].reduce((t, h) => t.replaceAll(h, '~'), text);
const say = text => console.log(new Date().toTimeString().slice(0, 8) + '  ' + text);
const git = (cwd, ...args) => execFileSync('git', args, { cwd, windowsHide: true, encoding: 'utf8' }).trim();
const DRY = /usage limit|rate limit|quota|too many requests/i;

/** The files of the text that an example needs: a commit without them cannot pass it. */
function plan(task) {
  const from = path.join(here, 'tasks', task), spec = new Set([...fs.readFileSync(path.join(from, 'SPEC.md'), 'utf8').matchAll(/^## (src\/\S+)/gm)].map(m => m[1]));
  const visit = (file, seen) => { for (const [, f] of fs.readFileSync(file, 'utf8').matchAll(/from '(\.[^']+)'/g)) { const name = path.posix.join('src', path.basename(f)); if (!seen.has(name)) { seen.add(name); visit(path.join(from, 'reference', name), seen); } } return seen; };
  return fs.readdirSync(path.join(from, 'accept')).sort().map(f => ({ file: 'accept/' + f, needs: [...visit(path.join(from, 'accept', f), new Set())].filter(n => spec.has(n)) }));
}
function prepare(task, place) {
  const repo = path.join(place, 'repo'), from = path.join(here, 'tasks', task);
  fs.mkdirSync(repo, { recursive: true });
  fs.cpSync(path.join(from, 'accept'), path.join(repo, 'accept'), { recursive: true });
  fs.copyFileSync(path.join(from, 'SPEC.md'), path.join(repo, 'SPEC.md'));
  fs.writeFileSync(path.join(repo, 'package.json'), '{\n  "type": "module",\n  "scripts": { "test": "node --test \\"accept/*.test.mjs\\"" }\n}\n');
  git(repo, 'init', '-q', '-b', 'main'); git(repo, 'config', 'core.autocrlf', 'false'); git(repo, 'config', 'user.name', 'bench'); git(repo, 'config', 'user.email', 'bench@localhost');
  git(repo, 'add', '.'); git(repo, 'commit', '-q', '-m', 'Task');
  return repo;
}
const clean = () => Object.fromEntries(Object.entries(harnessFreeEnv(process.env)).filter(([key]) => !/^SILKA_/i.test(key)));

/** Codex by itself, with or without subagents of its own. */
async function codex(repo, place, sub) {
  const prompt = REQUEST + (sub ? ` You can give parts of it to subagents (spawn_agent) with the model ${WRITER}. How to divide and do the work is yours to decide.` : ' How to do the work is yours to decide.') + ' Time matters.';
  const log = fs.openSync(path.join(place, 'codex.log'), 'a');
  const child = spawn(process.execPath, [CODEX, 'exec', '--json', '--skip-git-repo-check', sub ? '--enable' : '--disable', 'multi_agent_v2', '-s', 'workspace-write', '-m', DIRECTOR, prompt], { cwd: repo, env: clean(), stdio: ['ignore', log, log], windowsHide: true });
  const ended = new Promise(resolve => { child.on('exit', resolve); }), late = delay(MINUTES * 60000, 'late', { ref: false });
  const how = await Promise.race([ended, late]);
  if (how === 'late') { signalProcessTree(child.pid, { force: true }); await ended; }
  fs.closeSync(log);
  return { end: how === 'late' ? 'time' : how === 0 ? 'done' : 'failed', dry: how !== 0 && DRY.test(fs.readFileSync(path.join(place, 'codex.log'), 'utf8').slice(-4000)), folder: repo };
}

async function silka(repo, place, task) {
  const started = Date.now(), conf = path.join(place, 'conf'), data = path.join(place, 'wt');
  fs.mkdirSync(path.join(conf, 'AppData', 'Local'), { recursive: true });
  const projects = createProjectSessions({ directory: path.join(conf, 'delegation/shared'), roots: () => [{ alias: 'bench', root: repo }], resolveWorkspace: () => repo, ensureReady: async () => {} });
  const project = await projects.open({ workspace: 'bench', name: task }, 'silka-ensemble');
  const runs = createPersistentRuns({ directory: path.join(conf, 'persistent-runs'), authorize: () => {}, actor: 'operator' });
  runs.setup({ projectSessionId: project.projectSessionId });
  const row = runs.openEnsemble(project, { workspace: 'bench', name: project.name, originalRequest: REQUEST, purpose: 'How to divide and do the work is yours to decide. Time matters.',
    doneWhen: 'Everything of SPEC.md is in one commit.', limits: 'Change only src/.' });
  const socket = net.createServer(); await new Promise(resolve => { socket.listen(0, '127.0.0.1', resolve); }); const { port } = socket.address(); await new Promise(resolve => { socket.close(resolve); });
  const home = { HOME: process.env.USERPROFILE, USERPROFILE: process.env.USERPROFILE }, args = [path.join(root, 'shims/agent-shim.mjs'), 'codex', 'exec', '--json', '--skip-git-repo-check'];
  const agent = (name, model) => ({ command: 'node', transport: 'codex_exec_json', env: home, name, model, args });
  const config = path.join(conf, 'rack.json'), policy = path.join(conf, 'policy.json');
  writeDurableJson(config, { port, transport: 'sse', allowedWorkspaces: [repo], agents: { astra: agent('Astra', DIRECTOR), codex: agent('Luna', WRITER) }, security: { executionPolicy: 'workspace-write', sanitizeEnv: true, requireSseAuth: true, maxConcurrentSessions: 8 } });
  writeDurableJson(policy, { grants: [{ id: row.id, project: row.projectSessionId, maxTurns: 100, agent: 'codex', mode: 'workspace-write', allowCodexCommits: true, expiresAt: new Date(started + (MINUTES + 10) * 60000).toISOString(),
    coordinator: { agent: 'astra', persist: true, timeoutMs: 600000, workers: { maxActive: 6, timeoutMs: MINUTES * 60000, check: { protect: ['accept', 'SPEC.md', 'package.json'], minutes: 2, tests: plan(task) } } } }] });
  runs.ensembleBoard(row, ['post', 'request-' + started, 'note', 'Request: ' + REQUEST], { tree: [{ id: row.id }], remaining: 1 });
  const log = fs.openSync(path.join(place, 'hub.log'), 'a');
  const hub = spawn(process.execPath, [path.join(root, 'src/silka/cli.mjs'), 'hub'], { cwd: root, stdio: ['ignore', log, log], windowsHide: true,
    env: { ...clean(), HOME: conf, USERPROFILE: conf, SILKA_CONFIG: config, SILKA_CONFIG_DIR: conf, SILKA_DATA_DIR: data, SILKA_AUTHORITY_POLICY: policy } });
  let end = 'time', state, views = [], dry = false;
  for (; Date.now() - started < MINUTES * 60000; await delay(300)) {
    if (hub.exitCode !== null) { end = 'failed'; break; }
    let db; try { db = journalState(path.join(conf, 'persistent-runs')); } catch { continue; }
    state = db.coordinators?.[row.id]; views = db.runs[row.rootRunId].events.map(id => db.events[id].view); dry ||= Boolean(state?.dry);
    if (state?.reached) { end = 'done'; break; }
    if (state?.blocked) { end = 'failed'; break; }
  }
  if (hub.exitCode === null) { const gone = new Promise(resolve => { hub.on('exit', resolve); }); signalProcessTree(hub.pid, { force: true }); await gone; }
  fs.closeSync(log);
  const passed = views.filter(v => v.kind === 'verdict').map(v => JSON.parse(v.text)).filter(v => v.outcome === 'passed').at(-1)?.commit;
  const commit = state?.reached || passed || Object.values(state?.workers ?? {}).findLast(w => w.commit)?.commit, folder = path.join(place, 'result');
  fs.mkdirSync(folder, { recursive: true });
  if (commit) { git(repo, 'worktree', 'add', '-q', '--detach', '--force', path.join(folder, 'tree'), commit); }
  return { end, dry, folder: path.join(folder, 'tree'), workers: Object.keys(state?.workers ?? {}).length, wakes: state?.epoch ?? 0 };
}

const read = () => fs.existsSync(out) ? fs.readFileSync(out, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)) : [];
// The order mixes the forms, and is the same each time: what changes in the server during the day reaches all of them.
const order = tasks.flatMap(task => Array.from({ length: times }, (_, i) => forms.map(form => ({ task, form, n: i + 1 }))).flat())
  .map(r => ({ ...r, key: createHash('sha256').update(r.n + r.task + r.form).digest('hex') })).sort((a, b) => a.n - b.n || (a.key < b.key ? -1 : 1));
fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
for (const { task, form, n } of order) {
  for (;;) {
    if (read().some(r => r.task === task && r.form === form && r.n === n && r.valid)) break;
    const q = quota(), full = [q.primary?.used >= 90 && q.primary, q.secondary?.used >= 97 && q.secondary].filter(Boolean).sort((a, b) => b.until - a.until)[0];
    if (full) { say(`no quota (${q.primary?.used} % and ${q.secondary?.used} %): waiting until ${new Date(full.until).toLocaleString()}`); await delay(Math.max(60000, Math.min(full.until - Date.now() + 60000, 2 ** 31 - 1))); continue; }
    const attempt = read().filter(r => r.task === task && r.form === form && r.n === n).length + 1, place = path.resolve(dir, `${task}-${form}-${n}-${attempt}`), repo = prepare(task, place), started = Date.now();
    say(`${task} ${form} ${n}`);
    const r = form === 'silka' ? await silka(repo, place, task) : await codex(repo, place, form === 'sub'), seconds = (Date.now() - started) / 1000;
    await delay(2000);
    const own = sessions(place, started), sum = list => list.reduce((a, s) => ({ input: a.input + s.input, cached: a.cached + s.cached, output: a.output + s.output }), { input: 0, cached: 0, output: 0 });
    const row = { task, form, n, attempt, at: new Date(started).toISOString(), revision: git(root, 'rev-parse', 'HEAD'), minutes: MINUTES, end: r.end, seconds: Math.round(seconds * 10) / 10, valid: !r.dry, agents: own.length,
      tokens: { [DIRECTOR]: sum(own.filter(s => s.model === DIRECTOR)), [WRITER]: sum(own.filter(s => s.model !== DIRECTOR)) }, outsideAgents: Math.round(seconds - covered(own.flatMap(s => s.turns)) / 1000), looked: own.some(s => s.foreign),
      ...(form === 'silka' ? { workers: r.workers, wakes: r.wakes } : {}), accept: await score(task, r.folder, 'accept'), hidden: await score(task, r.folder), quota: quota() };
    // These results are published with the code, so the folder of who ran them stays out.
    fs.appendFileSync(out, withoutHome(JSON.stringify(row)) + '\n');
    say(`  ${row.end} ${row.seconds} s, examples ${row.accept.passed}/${row.accept.total}, hidden ${row.hidden.passed}/${row.hidden.total}, ${row.agents} agents, quota ${row.quota.primary?.used} % and ${row.quota.secondary?.used} %${row.valid ? '' : ', without quota: it will be repeated'}`);
  }
}
say('all done');
