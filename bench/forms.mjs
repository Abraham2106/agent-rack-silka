// The two ways of putting agents on a task: Codex by itself and a Silka ensemble. Both spend real quota.
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { journalState } from '../test/journal-files.mjs';
import { harnessFreeEnv } from '../src/silka/hub-config.mjs';
import { writeDurableJson } from '../src/silka/lock.mjs';
import { createPersistentRuns } from '../src/silka/persistent-runs.mjs';
import { signalProcessTree } from '../src/silka/proc.mjs';
import { createProjectSessions } from '../src/silka/project-sessions.mjs';

export const DIRECTOR = 'gpt-6.3-astra', WRITER = 'gpt-6-luna';
const root = path.dirname(import.meta.dirname);
/** The Codex of this machine. BENCH_CODEX puts another program in its place, to rehearse without quota. */
export const CODEX = process.env.BENCH_CODEX ?? path.join(path.dirname(execFileSync('where', ['codex'], { encoding: 'utf8' }).split(/\r?\n/)[0]), 'node_modules/@openai/codex/bin/codex.js');
if (process.env.BENCH_CODEX && process.argv.some(a => /bench[\\/]+results/.test(a))) throw Error('A rehearsal is not a result: write it somewhere else.');
const DRY = /usage limit|rate limit|quota|too many requests/i;
export const git = (cwd, ...args) => execFileSync('git', args, { cwd, windowsHide: true, encoding: 'utf8' }).trim();
const clean = () => Object.fromEntries(Object.entries(harnessFreeEnv(process.env)).filter(([key]) => !/^SILKA_/i.test(key)));

/** A repository of its own with these files in one commit. */
export function repository(place, fill) {
  const repo = path.join(place, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  fill(repo);
  git(repo, 'init', '-q', '-b', 'main'); git(repo, 'config', 'core.autocrlf', 'false'); git(repo, 'config', 'user.name', 'bench'); git(repo, 'config', 'user.email', 'bench@localhost');
  git(repo, 'add', '.'); git(repo, 'commit', '-q', '-m', 'Task');
  return repo;
}

/** Codex in one process, with or without subagents. `resume` goes on with its last conversation of this folder. */
export async function codex({ repo, place, prompt, minutes, sub = false, resume = false }) {
  const log = fs.openSync(path.join(place, 'codex.log'), 'a');
  const args = ['exec', ...(resume ? ['resume', '--last'] : ['-s', 'workspace-write']), '--json', '--skip-git-repo-check', ...(sub ? ['--enable', 'multi_agent_v2'] : ['--disable', 'multi_agent_v2', '--disable', 'multi_agent']), '-m', DIRECTOR, ...(resume ? ['-c', 'sandbox_mode="workspace-write"'] : []), prompt];
  const child = spawn(process.execPath, [CODEX, ...args], { cwd: repo, env: clean(), stdio: ['ignore', log, log], windowsHide: true });
  const ended = new Promise(resolve => { child.on('exit', resolve); }), late = delay(minutes * 60000, 'late', { ref: false });
  const how = await Promise.race([ended, late]);
  if (how === 'late') { signalProcessTree(child.pid, { force: true }); await ended; }
  fs.closeSync(log);
  return { end: how === 'late' ? 'time' : how === 0 ? 'done' : 'failed', dry: how !== 0 && DRY.test(fs.readFileSync(path.join(place, 'codex.log'), 'utf8').slice(-4000)), folder: repo };
}

/**
 * An ensemble where Astra directs and Luna writes, in a hub of its own. With `check` it goes on until one commit passes
 * and its coordinator wants nothing else. Without it, until the coordinator asks for nothing. `codexBin` stands before the real Codex.
 */
export async function ensemble({ repo, place, name, request, purpose, doneWhen, limits, minutes, check, agents = 6, turns = 100, children, workerMinutes = minutes, codexBin = process.env.BENCH_CODEX }) {
  const started = Date.now(), until = started + minutes * 60000, conf = path.join(place, 'conf'), data = path.join(place, 'wt');
  fs.mkdirSync(path.join(conf, 'AppData', 'Local'), { recursive: true });
  const projects = createProjectSessions({ directory: path.join(conf, 'delegation/shared'), roots: () => [{ alias: 'bench', root: repo }], resolveWorkspace: () => repo, ensureReady: async () => {} });
  const project = await projects.open({ workspace: 'bench', name }, 'silka-ensemble');
  const runs = createPersistentRuns({ directory: path.join(conf, 'persistent-runs'), authorize: () => {}, actor: 'operator' });
  runs.setup({ projectSessionId: project.projectSessionId });
  const row = runs.openEnsemble(project, { workspace: 'bench', name: project.name, originalRequest: request, purpose, doneWhen, limits });
  const socket = net.createServer(); await new Promise(resolve => { socket.listen(0, '127.0.0.1', resolve); }); const { port } = socket.address(); await new Promise(resolve => { socket.close(resolve); });
  const home = { HOME: process.env.USERPROFILE, USERPROFILE: process.env.USERPROFILE, ...(codexBin ? { CODEX_BIN: codexBin } : {}) }, args = [path.join(root, 'shims/agent-shim.mjs'), 'codex', 'exec', '--json', '--skip-git-repo-check'];
  const agent = (title, model) => ({ command: 'node', transport: 'codex_exec_json', env: home, name: title, model, args });
  const config = path.join(conf, 'rack.json'), policy = path.join(conf, 'policy.json');
  writeDurableJson(config, { port, transport: 'sse', allowedWorkspaces: [repo], agents: { astra: agent('Astra', DIRECTOR), codex: agent('Luna', WRITER) }, security: { executionPolicy: 'workspace-write', sanitizeEnv: true, requireSseAuth: true, maxConcurrentSessions: agents + 2 + (children ? agents : 0) } });
  writeDurableJson(policy, { grants: [{ id: row.id, project: row.projectSessionId, maxTurns: turns, agent: 'codex', mode: 'workspace-write', allowCodexCommits: true, expiresAt: new Date(until + 10 * 60000).toISOString(),
    coordinator: { agent: 'astra', persist: Boolean(check), timeoutMs: 600000, ...(children ? { children: { generations: 1 } } : {}), workers: { maxActive: agents, timeoutMs: workerMinutes * 60000, ...(check ? { check } : {}) } } }] });
  const post = text => runs.ensembleBoard(row, ['post', 'request-' + Date.now(), 'note', text], { tree: [{ id: row.id }], remaining: 1 });
  post('Request: ' + request);
  const log = fs.openSync(path.join(place, 'hub.log'), 'a');
  const start = () => spawn(process.execPath, [path.join(root, 'src/silka/cli.mjs'), 'hub'], { cwd: root, stdio: ['ignore', log, log], windowsHide: true,
    env: { ...clean(), HOME: conf, USERPROFILE: conf, SILKA_CONFIG: config, SILKA_CONFIG_DIR: conf, SILKA_DATA_DIR: data, SILKA_AUTHORITY_POLICY: policy } });
  let hub = start();
  let state, events = [], views = [], dry = false;
  const look = () => {
    const db = journalState(path.join(conf, 'persistent-runs'));
    state = db.coordinators?.[row.id]; events = db.runs[row.rootRunId].events.map(id => db.events[id]); views = events.map(e => e.view); dry ||= Boolean(state?.dry);
    return db;
  };
  const idle = () => state?.epoch > 0 && !state.active && !state.wakeAt && !state.requests?.some(r => ['waiting', 'launching'].includes(r.state)) && Object.values(state.workers ?? {}).every(w => w.done)
    && events.slice(state.cursor).every(({ view }) => ['coordinator', 'hub'].includes(view.source));
  return { post, row, conf, data,
    /** The hub dies without a warning, with everything it runs or alone, and another one starts. */
    async crash(all) {
      const gone = new Promise(resolve => { hub.once('exit', resolve); });
      if (all) signalProcessTree(hub.pid, { force: true }); else hub.kill('SIGKILL');
      await gone;
      hub = start();
    },
    /** Until it ends, its time does or it cannot go on. @param {(db:object, state:object)=>Promise<void>|void} [each] on each look at the journal */
    async wait(each) {
      for (; Date.now() < until; await delay(300)) {
        if (hub.exitCode !== null) return 'failed';
        let db; try { db = look(); } catch { continue; }
        await each?.(db, state);
        if (check ? state?.settled : idle()) return 'done';
        if (state?.blocked) return state.reached ? 'done' : 'failed';
      }
      return 'time';
    },
    /** The files of its best commit, in a folder of their own. */
    result(folder) {
      // What was decided after the last look counts too.
      for (let i = 0; i < 20; i++) try { look(); break; } catch { /* The hub is writing it. */ }
      const passed = views.filter(v => v.kind === 'verdict').map(v => JSON.parse(v.text)).filter(v => v.outcome === 'passed').at(-1)?.commit;
      const delivered = views.filter(v => v.kind === 'worker-finished').map(v => JSON.parse(v.text)).filter(v => v.commit && !v.checkOf).at(-1)?.commit;
      const commit = state?.reached || passed || delivered, tree = path.join(folder, 'tree');
      fs.mkdirSync(folder, { recursive: true });
      if (commit) git(repo, 'worktree', 'add', '-q', '--detach', '--force', tree, commit);
      return { dry, folder: tree, workers: Object.keys(state?.workers ?? {}).length, wakes: state?.epoch ?? 0 };
    },
    async stop() {
      if (hub.exitCode === null) { const gone = new Promise(resolve => { hub.on('exit', resolve); }); signalProcessTree(hub.pid, { force: true }); await gone; }
      fs.closeSync(log);
    } };
}
