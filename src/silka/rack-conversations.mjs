// Rack 0.12.1 keeps the id that resumes a conversation only in memory, so a
// restart or the retention window made every worker impossible to continue
// (ADR-0036). Keep that id on disk and rebuild the session when a follow-up asks for it.
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { AgentSession, SessionManager } from 'agent-rack/dist/engine/session.js';
import { applyExecutionPolicy } from 'agent-rack/dist/security/policy.js';
import { validateWorkspacePath } from 'agent-rack/dist/security/workspace.js';
import { resolveExecution } from 'agent-rack/dist/tools/args.js';
import { pidAlive, readProcessStartMs, writeDurableJson } from './lock.mjs';
import { silkaConfigDir } from './paths.mjs';

/**
 * No prompt, output or environment, like a launch receipt. The workspace is here
 * because Rack has no other record of it. `pid` is present while a turn runs.
 * @typedef {{ version:1, agent:string, transport:string, conversation:string, workspace:string, mode?:string, model?:string, timeoutSeconds?:number, turn:number, createdAt:string, pid?:number }} Conversation
 * @typedef {import('agent-rack').AgentMCPConfig} RackConfig
 */

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
// Where each adapter keeps the id its CLI reported.
/** @type {Record<string, string>} */
const ID_FIELD = { claude_stream_json: 'conversationId', codex_exec_json: 'threadId' };
// Claude Code deletes its own transcripts after 30 days by default.
const KEEP_MS = 30 * 24 * 3600 * 1000;

/** @param {SessionManager} manager @returns {RackConfig} */
const configOf = manager => Reflect.get(manager, 'config');
/** Separated like launch receipts, so that two hubs never continue each other's sessions. @param {SessionManager} manager */
const directory = manager => path.join(silkaConfigDir(), 'conversations',
  process.env.SILKA_AUTHORITY_POLICY ? 'authority' : String(configOf(manager).port));
/** @param {SessionManager} manager @param {string} id */
const fileOf = (manager, id) => path.join(directory(manager), id + '.json');

/** @param {AgentSession} session @returns {unknown} absent until its CLI reported one */
const conversationOf = session => Reflect.get(session.controller.adapter, ID_FIELD[session.agentConfig.transport] ?? '');

/** @type {WeakMap<AgentSession, string>} what is already on disk */
const written = new WeakMap();
const pruned = new Set();

/** @param {string} dir */
function prune(dir) {
  if (pruned.has(dir)) return;
  pruned.add(dir);
  for (const name of fs.readdirSync(dir)) {
    const file = path.join(dir, name);
    if (Date.now() - (fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? Infinity) > KEEP_MS) fs.rmSync(file, { force: true });
  }
}

/** @param {SessionManager} manager @param {AgentSession} session @param {unknown} [conversation] */
function remember(manager, session, conversation = conversationOf(session)) {
  const { agentConfig, agentId: agent, baseRunOptions, controller } = session;
  // A review runs under a stricter policy than its record could restore.
  if (typeof conversation !== 'string' || !conversation || !baseRunOptions || session.kind !== 'task'
    || controller.adapter.capabilities.followUp !== 'resume' || session.status === 'cancelling' || session.status === 'cancelled') return;
  const { agents, security } = configOf(manager);
  const base = agents[agent];
  // Rack appends the model of a session to the arguments of its agent.
  const model = base && agentConfig.args.length > applyExecutionPolicy(base, security.executionPolicy).args.length
    ? agentConfig.args.at(-1) : undefined;
  const pid = controller.isProcessLive() ? Reflect.get(controller, 'execaSubprocess')?.pid : undefined;
  /** @type {Conversation} */
  const record = { version: 1, agent, transport: agentConfig.transport, conversation, workspace: baseRunOptions.workspace,
    mode: baseRunOptions.mode, model, timeoutSeconds: baseRunOptions.timeoutSeconds, turn: session.turnCount, createdAt: session.createdAt, pid };
  const text = JSON.stringify(record);
  if (written.get(session) === text) return;
  // This also runs inside the output stream of an agent: losing the record must not stop the hub.
  try {
    fs.mkdirSync(directory(manager), { recursive: true, mode: 0o700 });
    writeDurableJson(fileOf(manager, session.id), record);
    written.set(session, text);
    prune(directory(manager));
  } catch (e) { console.error('Conversation not recorded', session.id, e instanceof Error ? e.message.slice(0, 160) : 'error'); }
}

/**
 * The conversation of a session this hub no longer holds, when it can still go on.
 * @param {SessionManager} manager @param {string} id @returns {Conversation|undefined}
 */
function recall(manager, id) {
  if (!uuid.test(id) || manager.getSession(id)) return undefined;
  /** @type {Conversation} */
  let saved;
  let at;
  try {
    saved = JSON.parse(fs.readFileSync(fileOf(manager, id), 'utf8'));
    at = fs.statSync(fileOf(manager, id)).mtimeMs;
  } catch { return undefined; }
  if (saved?.version !== 1 || !saved.conversation || configOf(manager).agents[saved.agent]?.transport !== saved.transport
    || !fs.existsSync(saved.workspace)) return undefined;
  // Outside Windows an agent can outlive its hub, and two processes must not share a
  // conversation. A process born after the record only reuses the number.
  const alive = saved.pid && pidAlive(saved.pid) && (readProcessStartMs(saved.pid) ?? 0) <= at;
  return alive ? undefined : saved;
}

/**
 * Who would answer a follow-up sent now, and the turn it already finished.
 * @param {SessionManager} manager @param {string} id @returns {{agentId:string, turnCount:number}|undefined} undefined when none can be sent
 */
export function followUp(manager, id) {
  const session = manager.getSession(id);
  if (!session) {
    const saved = recall(manager, id);
    return saved && { agentId: saved.agent, turnCount: saved.turn };
  }
  const { agentId, turnCount, followUpMode, status } = session.getInfo();
  // Rack offers `resume` for every agent of the transport, also when its first turn died before it said an id.
  const ready = followUpMode === 'live' ? status === 'running'
    : followUpMode === 'resume' && (status === 'completed' || status === 'failed') && Boolean(conversationOf(session));
  return ready ? { agentId, turnCount } : undefined;
}

/** Today's configuration decides, not the one the session started with. @param {SessionManager} manager @param {string} id @param {Conversation} saved */
function restore(manager, id, saved) {
  const config = configOf(manager);
  const { canonicalPath: workspace } = validateWorkspacePath(saved.workspace, config.allowedWorkspaces);
  const { agentConfig, mode } = resolveExecution(config, saved.agent, { mode: saved.mode, model: saved.model });
  const session = new AgentSession(saved.agent, agentConfig, workspace, 'task', { maxBytes: config.security.maxSessionOutputBytes });
  Object.assign(session, { id, createdAt: saved.createdAt, turnCount: saved.turn,
    baseRunOptions: { workspace, mode, timeoutSeconds: saved.timeoutSeconds, sanitizeEnv: config.security.sanitizeEnv } });
  Reflect.set(session.controller.adapter, ID_FIELD[saved.transport] ?? '', saved.conversation);
  session.settle('failed');
  return session;
}

/**
 * Claude Code with `--output-format json` says its id only at the end, but it accepts one. Only the program itself:
 * the transport also serves wrappers, which would refuse the argument.
 * @param {AgentSession} session @returns {string|undefined}
 */
function nameConversation({ agentConfig, controller: { adapter } }) {
  if (agentConfig.transport !== 'claude_stream_json' || path.parse(agentConfig.command).name.toLowerCase() !== 'claude' || adapter.capabilities.followUp !== 'resume') return undefined;
  const id = randomUUID();
  adapter.getCLIArgs = (prompt, mode) => {
    const args = Object.getPrototypeOf(adapter).getCLIArgs.call(adapter, prompt, mode);
    return [...args.slice(0, -1), '--session-id', id, ...args.slice(-1)];
  };
  return id;
}

const { sendToSession, cancelSession, deleteSession } = SessionManager.prototype;
/** @type {(this: SessionManager, session: AgentSession, prompt: string, resume: boolean) => void} */
const trackRun = Reflect.get(SessionManager.prototype, 'trackRun');

Reflect.set(SessionManager.prototype, 'trackRun', /** @type {typeof trackRun} */ (function (session, prompt, resume) {
  const { adapter } = session.controller;
  const field = ID_FIELD[session.agentConfig.transport];
  const given = resume ? undefined : nameConversation(session);
  if (field && !resume) {
    // The id arrives with the first lines. Waiting for the end would lose the turn a crash interrupts.
    adapter.parseChunk = chunk => {
      const events = Object.getPrototypeOf(adapter).parseChunk.call(adapter, chunk);
      if (Reflect.get(adapter, field)) {
        Reflect.deleteProperty(adapter, 'parseChunk');
        remember(this, session);
      }
      return events;
    };
  }
  trackRun.call(this, session, prompt, resume);
  if (resume) remember(this, session);
  if (given) remember(this, session, given);
  void Reflect.get(this, 'runPromises').get(session.id)?.then(() => {
    // It ended without saying that id, so it never opened that conversation.
    if (given && !conversationOf(session)) forget(this, session.id);
    remember(this, session);
  });
}));

SessionManager.prototype.sendToSession = function (id, message) {
  const saved = recall(this, id);
  /** @type {Map<string, AgentSession>} */
  const sessions = Reflect.get(this, 'sessions');
  if (saved) sessions.set(id, restore(this, id, saved));
  try { sendToSession.call(this, id, message); }
  catch (e) {
    // Nothing ran, so the session stays as forgotten as it was.
    if (saved) sessions.delete(id);
    throw e;
  }
};

/** @param {SessionManager} manager @param {string} id */
const forget = (manager, id) => { if (uuid.test(id)) fs.rmSync(fileOf(manager, id), { force: true }); };

SessionManager.prototype.cancelSession = function (id) {
  const session = cancelSession.call(this, id);
  // Cancelling is a decision and Rack never resumes after it. A hub that shuts down also
  // cancels what it runs, but nobody decided that those conversations end.
  if (session.status !== 'completed' && session.status !== 'failed' && Reflect.get(this, 'acceptingSessions')) forget(this, id);
  return session;
};

SessionManager.prototype.deleteSession = function (id) {
  deleteSession.call(this, id);
  forget(this, id);
};
