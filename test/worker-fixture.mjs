// A coordinator with workers over a real journal, ledgers, receipts and git worktrees. Only Rack is simulated.
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { reportWorkers, startWorkers } from '../src/silka/ensemble-workers.mjs';
import { wakeOnce } from '../src/silka/ensemble-supervisor.mjs';
import { installAuthority } from '../src/silka/hub-authority.mjs';
import { createPersistentRuns } from '../src/silka/persistent-runs.mjs';
import { continueTool, conversationTool, launchTool } from '../src/silka/rack-launch-receipts.mjs';
import { verifySession } from '../src/silka/verifier.mjs';

export const write = (file, data) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, typeof data === 'string' ? data : JSON.stringify(data)); };
const text = value => ({ content: [{ type: 'text', text: JSON.stringify(value) }] });
const shim = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../shims/agent-shim.mjs');
const agents = { claude: { transport: 'claude_stream_json' },
  codex: { transport: 'codex_exec_json', command: 'node', args: [shim, 'codex', 'exec', '--json', '--skip-git-repo-check'] } };
const accept = { acceptUnsandboxedAgentWorkspaceWriteRisk: true };

/** @param {import('node:test').TestContext} t */
export function fixture(t, { workers = {}, spec = {}, coordinator = {}, max = 5, before = () => {} } = {}) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-workers-'));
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
  const root = path.join(dir, 'repo');
  fs.mkdirSync(root);
  const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false',
    '-c', 'core.hooksPath=' + path.join(dir, 'empty'), ...args], { cwd, windowsHide: true, encoding: 'utf8' }).trim();
  git(root, 'init', '-q');
  write(path.join(root, 'accept.mjs'), "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { limit } from './feature.mjs';\ntest('limit', () => assert.equal(limit(-1), 0));\n");
  git(root, 'add', '.');
  git(root, 'commit', '-qm', 'initial');

  const projectSessionId = randomUUID();
  const setup = createPersistentRuns({ directory: path.join(base, 'persistent-runs'), authorize: () => {}, actor: 'owner' });
  setup.setup({ projectSessionId });
  const row = setup.openEnsemble({ projectSessionId, name: 'Workers' }, { name: 'Workers', workspace: 'test', purpose: 'check',
    originalRequest: 'check', doneWhen: 'charter acceptance', limits: 'local' });
  write(path.join(shared, 'projects.json'), { version: 1, projects: [{ id: projectSessionId, origin: 'silka-ensemble', name: 'Workers', root, baseCommit: git(root, 'rev-parse', 'HEAD') }] });
  const policy = path.join(dir, 'policy.json');
  write(policy, { grants: [{ id: row.id, project: projectSessionId, agent: 'claude', mode: 'workspace-write', maxTurns: 20,
    expiresAt: new Date(Date.now() + 86400000).toISOString(),
    coordinator: { maxAttempts: 3, timeoutMs: 60000, ...coordinator, ...(workers && { workers: { ...accept, ...workers } }) }, ...spec }] });
  before({ root, git });

  const f = { dir, shared, row, git, launches: [], sends: [], sessions: new Map(), rackError: null, afterReceipt: () => {}, beforeProcess: () => {} };
  const port = 1;
  const conversation = id => path.join(base, 'conversations', String(port), id + '.json');
  /** One process of an agent: its first turn, or a later one of the same conversation. */
  const start = (args, id, turnCount) => {
    const session = { id, agentId: args.agent, status: 'running', turnCount, live: true, args,
      agentConfig: agents[args.agent], controller: { isProcessLive: () => session.live, adapter: { conversationId: 'c-' + id, threadId: 'c-' + id } },
      getInfo: () => ({ sessionId: id, agentId: session.agentId, status: session.status, turnCount: session.turnCount,
        summary: session.summary, exitCode: session.result?.exitCode, supportsFollowUp: true, followUpMode: 'resume' }) };
    write(conversation(id), { version: 1, agent: args.agent, transport: agents[args.agent].transport, conversation: 'c-' + id, workspace: args.workspace, turn: turnCount });
    f.sessions.set(id, session);
    f.ctx.sessionManager.trackRun(session);
    return session;
  };
  /** A new hub process over the same disk. Sessions only survive when the test says so. */
  f.restart = ({ keep = false } = {}) => {
    if (!keep) f.sessions.clear();
    const handler = async args => {
      const file = path.join(receipts, args.operation + '.json');
      if (fs.existsSync(file)) {
        const { sessionId } = JSON.parse(fs.readFileSync(file, 'utf8'));
        return text({ sessionId, agentId: args.agent, status: f.sessions.get(sessionId)?.status ?? 'interrupted', reused: true });
      }
      if (f.rackError) return text({ code: 'E_LAUNCH_UNKNOWN' });
      const id = randomUUID();
      write(file, { version: 1, binding: 'x', sessionId: id });
      f.launches.push(args);
      start(args, id, 1);
      f.afterReceipt();
      return text({ sessionId: id, agentId: args.agent, status: 'running' });
    };
    const send = async args => {
      const file = path.join(receipts, args.operation + '.json');
      const { sessionId } = args;
      if (fs.existsSync(file)) return text({ ...JSON.parse(fs.readFileSync(file, 'utf8')), reused: true });
      if (f.rackError) throw f.rackError;
      const turn = JSON.parse(fs.readFileSync(conversation(sessionId), 'utf8')).turn + 1;
      write(file, { version: 1, binding: 'x', sessionId, turn });
      f.beforeProcess();
      f.sends.push(args);
      start(f.launches.find(l => l.workspace === JSON.parse(fs.readFileSync(conversation(sessionId), 'utf8')).workspace), sessionId, turn);
      f.afterReceipt();
      return text({ sessionId, turn, status: 'running' });
    };
    const tool = (name, run) => [name, { name, description: '', inputSchema: {}, handler: run }];
    f.ctx = {
      config: { agents, security: { maxConcurrentSessions: max } },
      sessionManager: {
        config: { port, agents },
        trackRun() {},
        listSessions: () => [...f.sessions.values()],
        getSession: id => f.sessions.get(id),
        cancelSession(id) {
          Object.assign(f.sessions.get(id), { status: 'cancelled', live: false });
          fs.rmSync(conversation(id), { force: true });
        },
      },
      toolMap: new Map([tool(launchTool, handler), tool(continueTool, send), tool(conversationTool, async () => text({}))]),
    };
    f.auth = installAuthority(f.ctx, policy);
    f.grant = f.auth.grants[0];
  };
  f.restart();
  const isWorker = args => args.mode === 'workspace-write';
  const store = () => f.auth.runs.wakes;
  return Object.assign(f, {
    /** The hub can no longer continue it. */
    lose: id => fs.rmSync(conversation(id), { force: true }),
    async pass(boundary = () => {}) {
      for (const step of [reportWorkers, wakeOnce, startWorkers]) await step(f.ctx, f.auth, f.grant, boundary);
    },
    post: message => f.auth.runs.send({ runId: row.rootRunId, text: message }),
    events: kind => f.auth.runs.inbox({ runId: row.rootRunId, limit: 100 }).items.filter(e => e.kind === kind),
    state: () => store().workers.view(row),
    turns: () => f.auth.guard.budget(f.grant).tree[0].turns,
    workers: () => f.launches.filter(isWorker),
    running: () => [...f.sessions.values()].filter(s => s.status === 'running' && isWorker(s.args)),
    /** The data line of the wake in progress, answered with this decision. */
    async answer(decision) {
      const data = await f.settle(decision);
      await f.pass();
      await f.pass();
      return data;
    },
    async settle(decision) {
      await f.pass();
      const { active } = f.state();
      Object.assign(f.sessions.get(active.sessionId), { status: 'completed', live: false, result: { exitCode: 0 },
        summary: JSON.stringify({ epoch: active.epoch, context: 'noted', ...decision }) });
      return JSON.parse(f.launches.findLast(a => a.operation === active.operation).prompt.split('\n').find(line => line.startsWith('{"epoch":')));
    },
    /** Ends a worker turn, with a commit when files are given. */
    deliver(session, files, summary = 'all tests pass') {
      const cwd = session.args.workspace;
      for (const [name, content] of Object.entries(files ?? {})) write(path.join(cwd, name), content);
      if (files) { git(cwd, 'add', '.'); git(cwd, 'commit', '-qm', 'work'); }
      Object.assign(session, { status: 'completed', live: false, result: { exitCode: 0 }, summary });
      return git(cwd, 'rev-parse', 'HEAD');
    },
    verify: (session, commit) => verifySession(shared, [projectSessionId, session.id, commit, 'accept.mjs'], async id => f.sessions.get(id).getInfo()),
    delivery: event => JSON.parse(event.text),
  });
}
export const good = { 'feature.mjs': 'export const limit = n => Math.min(10, Math.max(0, n));\n' };
export const bad = { 'feature.mjs': 'export const limit = n => Math.min(10, n);\n' };
