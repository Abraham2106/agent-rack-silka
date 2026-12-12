import fs from 'node:fs';
import path from 'node:path';
import { writeAtomic } from './lock.mjs';
import { originLabel } from './origin.mjs';
import { silkaConfigDir } from './paths.mjs';
import { readStore, samePath } from './state.mjs';

/**
 * @typedef {import('./state.mjs').TaskRecord} TaskRecord
 * @typedef {{ sessionId?: unknown, workspace?: unknown, agentId?: unknown, [key: string]: unknown }} InterruptSession
 * @typedef {{ sessionId: string, turnId: string, workspace: string, at: string }} SessionTurnLink
 * @typedef {{ turnId?: unknown, id?: unknown, pid?: unknown, sessionId?: unknown, messageId?: unknown, text?: unknown, author?: unknown, [key: string]: unknown }} InterruptOrder
 * @typedef {{ turnId: string, pid: number, sessionId: string, messageId: string, text: string, author: string, at: string }} InterruptBody
 * @typedef {{ id: string, phase: 'start', mutating: boolean } | { id: string, phase: 'end', mutating?: boolean }} ToolPhase
 * @typedef {{ observe: (phase: ToolPhase | null | undefined) => void, busy: () => boolean, wait: (ms?: number) => Promise<string> }} ToolGate
 * @typedef {{ type?: unknown, call_id?: unknown, callId?: unknown, tool_call_id?: unknown, subtype?: unknown, tool_call?: unknown, [key: string]: unknown }} CursorEvent
 * @typedef {{ type?: unknown, part?: unknown, [key: string]: unknown }} OpencodeEventLike
 * @typedef {{ id?: unknown, callID?: unknown, callId?: unknown, state?: { status?: unknown } | null, tool?: unknown, [key: string]: unknown }} OpencodePartLike
 * @typedef {{ type?: unknown, item?: { type?: unknown, id?: unknown, call_id?: unknown, [key: string]: unknown } | null, [key: string]: unknown }} CodexDataLike
 */

/** Tope not to cut a tool that writes or runs something. */
export const TOOL_WAIT_MS = 5_000;

const READ_ONLY = /read|grep|glob|list|^ls$|search|find|view|fetch|web|todo|reasoning|think/i;
/** We only expect tools that write or run; a reading can be cut without risk. Unknown = wait. */
/**
 * @param {unknown} kind
 * @returns {boolean}
 */
export function isMutatingTool(kind) {
  const name = String(kind || '');
  if (!name) return true;
  return !READ_ONLY.test(name);
}

/**
 * @returns {string}
 */
export function interruptDir() {
  return path.join(silkaConfigDir(), 'interrupt');
}

/**
 * @param {unknown} turnId
 * @returns {string}
 */
function safeTurnId(turnId) {
  return String(turnId || '').replace(/[^a-zA-Z0-9._-]+/g, '_').slice(0, 120);
}

/**
 * The orders are indexed by turn id (C-05), not by PID.
 * @param {unknown} turnId
 * @returns {string}
 */
export function interruptPath(turnId) {
  const id = String(turnId || '').trim();
  if (!id) throw new Error('Invalid turn ID.');
  return path.join(interruptDir(), `${safeTurnId(id)}.json`);
}

/**
 * @returns {string}
 */
export function sessionTurnDir() {
  return path.join(silkaConfigDir(), 'session-turn');
}

/**
 * @param {unknown} sessionId
 * @returns {string}
 */
function safeSessionId(sessionId) {
  return String(sessionId || '').replace(/[^a-zA-Z0-9._-]+/g, '_').slice(0, 120);
}

/**
 * @param {unknown} sessionId
 * @returns {string}
 */
export function sessionTurnPath(sessionId) {
  const id = String(sessionId || '').trim();
  if (!id) throw new Error('sessionId invalid.');
  return path.join(sessionTurnDir(), `${safeSessionId(id)}.json`);
}

/**
 * Express link session ↔ turn (C-06).
 * @param {{ sessionId?: unknown, turnId?: unknown, workspace?: unknown }} [options]
 * @returns {SessionTurnLink | null}
 */
export function writeSessionTurnLink({ sessionId, turnId, workspace = '' } = {}) {
  if (!sessionId || !turnId) return null;
  fs.mkdirSync(sessionTurnDir(), { recursive: true });
  const body = {
    sessionId: String(sessionId),
    turnId: String(turnId),
    workspace: workspace ? String(workspace) : '',
    at: new Date().toISOString(),
  };
  writeAtomic(sessionTurnPath(sessionId), `${JSON.stringify(body)}\n`);
  return body;
}

/**
 * @param {unknown} sessionId
 * @returns {SessionTurnLink | null}
 */
export function readSessionTurnLink(sessionId) {
  try {
    const parsed = JSON.parse(fs.readFileSync(sessionTurnPath(sessionId), 'utf8'));
    return parsed && typeof parsed === 'object' ? /** @type {SessionTurnLink} */ (parsed) : null;
  } catch {
    return null;
  }
}

/**
 * @param {unknown} sessionId
 * @returns {void}
 */
export function clearSessionTurnLink(sessionId) {
  try { fs.rmSync(sessionTurnPath(sessionId), { force: true }); } catch { /* It's gone. */ }
}

/**
 * @param {InterruptSession | null | undefined} session
 * @param {unknown} tasks
 * @returns {TaskRecord[]}
 */
function tasksFor(session, tasks) {
  if (Array.isArray(tasks)) return tasks;
  if (session?.workspace) return readStore(/** @type {string} */ (session.workspace)).tasks;
  return [];
}

/**
 * Active session time: explicit link or task with sessionId (without temporary heuristics).
 * @param {InterruptSession | null | undefined} session
 * @param {unknown} [tasks]
 * @returns {string}
 */
export function turnForSession(session, tasks) {
  if (!session?.sessionId) return '';
  const link = readSessionTurnLink(session.sessionId);
  if (link?.turnId) return String(link.turnId);
  const list = tasksFor(session, tasks);
  const running = list.filter((task) => task?.status === 'running' && task.sessionId === session.sessionId);
  if (running.length === 1) return String(/** @type {TaskRecord} */ (running[0]).id);
  return '';
}

/**
 * @param {InterruptOrder | null | undefined} order
 * @returns {InterruptBody}
 */
export function writeInterrupt(order) {
  const turnId = String(order?.turnId || order?.id || '').trim();
  if (!turnId) throw new Error('The interrupt request requires turnId.');
  const file = interruptPath(turnId);
  const ord = /** @type {InterruptOrder} */ (order);
  const body = {
    turnId,
    pid: Number(ord.pid) || 0,
    sessionId: String(ord.sessionId || ''),
    messageId: String(ord.messageId || ''),
    text: String(ord.text || ''),
    author: originLabel(ord.author || 'tú'),
    at: new Date().toISOString(),
  };
  writeAtomic(file, `${JSON.stringify(body)}\n`);
  return body;
}

/**
 * @param {unknown} turnId
 * @returns {InterruptOrder | null}
 */
export function readInterrupt(turnId) {
  try {
    const parsed = JSON.parse(fs.readFileSync(interruptPath(turnId), 'utf8'));
    return parsed && typeof parsed === 'object' ? /** @type {InterruptOrder} */ (parsed) : null;
  } catch {
    return null;
  }
}

/**
 * @param {unknown} turnId
 * @returns {void}
 */
export function clearInterrupt(turnId) {
  try { fs.rmSync(interruptPath(turnId), { force: true }); } catch { /* It's gone. */ }
}

/**
 * Compatibility: the shim pid of the turn linked to the session.
 * @param {InterruptSession | null | undefined} session
 * @param {unknown} [tasks]
 * @returns {number}
 */
export function shimPidForSession(session, tasks) {
  const turnId = turnForSession(session, tasks);
  if (!turnId) return 0;
  const task = tasksFor(session, tasks).find((item) => String(item?.id) === turnId);
  const pid = Number(task?.pid);
  return Number.isInteger(pid) && pid > 0 ? pid : 0;
}

/**
 * When creating a session in the hub, link it to the current turn without sessionId in
 * the same workspace and agent (minimum bridge C-06).
 */
/**
 * @param {unknown} sessionId
 * @param {{ workspace?: unknown, agentId?: unknown, tasks?: unknown }} [options]
 * @returns {boolean}
 */
export function linkSessionToStartingTurn(sessionId, { workspace, agentId, tasks } = {}) {
  if (!sessionId || !workspace) return false;
  const list = /** @type {TaskRecord[]} */ (Array.isArray(tasks) ? tasks : readStore(/** @type {string} */ (workspace)).tasks);
  const agent = originLabel(agentId);
  const open = list.filter((task) => task?.status === 'running' && !task.sessionId && samePath(task.workspace, workspace)
    && originLabel(task.agent) === agent);
  if (open.length !== 1) return false;
  writeSessionTurnLink({ sessionId, turnId: /** @type {TaskRecord} */ (open[0]).id, workspace });
  return true;
}

/**
 * @param {unknown} ev
 * @returns {ToolPhase | null}
 */
export function cursorToolPhase(ev) {
  const event = /** @type {CursorEvent} */ (ev);
  if (!ev || String(event.type || '') !== 'tool_call') return null;
  const id = String(event.call_id || event.callId || event.tool_call_id || '');
  if (!id) return null;
  const sub = String(event.subtype || '');
  const mutating = isMutatingTool(Object.keys(/** @type {Record<string, unknown>} */ (event.tool_call || {}))[0]);
  if (sub === 'completed' || sub === 'error') return { id, phase: 'end' };
  if (sub === 'started') return { id, phase: 'start', mutating };
  return null;
}

/**
 * @param {unknown} ev
 * @returns {ToolPhase | null}
 */
export function opencodeToolPhase(ev) {
  const event = /** @type {OpencodeEventLike} */ (ev);
  if (!ev || (event.type !== 'tool_use' && event.type !== 'tool')) return null;
  const part = /** @type {OpencodePartLike} */ (event.part || event);
  const id = String(part.id || part.callID || part.callId || '');
  if (!id) return null;
  const status = String(part.state?.status || '');
  if (status === 'running') return { id, phase: 'start', mutating: isMutatingTool(part.tool) };
  if (status === 'completed' || status === 'error') return { id, phase: 'end' };
  return null;
}

/**
 * @param {unknown} data
 * @returns {ToolPhase | null}
 */
export function codexToolPhase(data) {
  const datum = /** @type {CodexDataLike} */ (data);
  const type = String(datum?.type || '');
  if (type !== 'item.started' && type !== 'item.completed') return null;
  const item = datum.item || {};
  if (String(item.type || '') === 'agent_message') return null;
  const id = String(item.id || item.call_id || '');
  if (!id) return null;
  return { id, phase: type === 'item.started' ? 'start' : 'end', mutating: isMutatingTool(item.type) };
}

/**
 * Open tools. `wait` continues until closed, or to the top.
 * @returns {ToolGate}
 */
export function createToolGate() {
  /** @type {Set<string>} */
  const open = new Set();
  /** @type {Array<() => void>} */
  let waiting = [];
  const release = () => {
    if (open.size) return;
    const list = waiting;
    waiting = [];
    for (const done of list) done();
  };
  return {
    /**
     * @param {ToolPhase | null | undefined} phase
     * @returns {void}
     */
    observe(phase) {
      if (!phase?.id) return;
      if (phase.phase === 'start' && phase.mutating !== false) open.add(phase.id);
      else if (phase.phase === 'end') open.delete(phase.id);
      release();
    },
    busy() {
      return open.size > 0;
    },
    wait(ms = TOOL_WAIT_MS) {
      if (!open.size) return Promise.resolve('idle');
      return new Promise((resolve) => {
        const timer = setTimeout(() => {
          waiting = waiting.filter((done) => done !== finish);
          resolve('timeout');
        }, ms);
        const finish = () => {
          clearTimeout(timer);
          resolve('idle');
        };
        waiting.push(finish);
      });
    },
  };
}

/**
 * @param {ToolGate} gate
 * @param {number} [timeoutMs]
 * @returns {Promise<string>}
 */
export function holdForCurrentTool(gate, timeoutMs = TOOL_WAIT_MS) {
  return gate.wait(timeoutMs);
}