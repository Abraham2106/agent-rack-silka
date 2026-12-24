// @ts-check
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { sseTransportInit } from 'agent-rack/dist/security/auth.js';
import { validateWorkspacePath } from 'agent-rack/dist/security/workspace.js';
import { isBusy } from './format.mjs';
import { effectiveAgentRackConfig, ensureHub, loadSilkaConfig } from './hub.mjs';
import { createHubLink } from './hub-link.mjs';
import { stampPrompt } from './mark.mjs';
import { managerNotes, notesSummary } from './notes.mjs';
import { matchSession, sendToSession } from './commands.mjs';
import { linkSessionToStartingTurn } from './interrupt.mjs';
import { originLabel, readOrigins, rememberOrigin } from './origin.mjs';
import { appendDecision, formatBlock, formatChanges, formatDecisions, samePath } from './state.mjs';
import {
  CODE_MODE_TOOLS,
  executeCodeMode,
  measureNfrTok01,
  searchSignatures,
} from './codemode/index.mjs';
import { createBridgeToolCaller, createHubCaller } from './codemode/bridge-context.mjs';
import { isSilkaError } from './codemode/errors.mjs';
import { auditBlocked, callerTaskId } from './containment.mjs';

const READ_ONLY_AT_MAX = new Set(['silka_state', 'silka_changes', 'silka_decisions']);

/**
 * @typedef {import('./codemode/bridge-context.mjs').SessionSummary} SessionSummary
 * @typedef {import('./codemode/bridge-context.mjs').HubToolResult} HubToolResult
 * @typedef {import('./codemode/bridge-context.mjs').HubTextContent} HubTextContent
 * @typedef {{content: Array<{type: 'text', text: string}>, isError?: boolean}} BridgeTextResult
 * @typedef {{from?: string, depth?: number, parentSessionId?: string, at?: string, [key: string]: unknown}} OriginEntry
 * @typedef {{status?: string, [key: string]: unknown}} SessionStatusInfo
 * @typedef {{transport?: string, args?: unknown, [key: string]: unknown}} AgentLike
 * @typedef {{callTool: (request: {name: string, arguments: Record<string, unknown>}, options?: unknown, callOptions?: {timeout: number}) => Promise<HubToolResult>, listTools: (options?: unknown, callOptions?: {timeout: number}) => Promise<{tools?: Array<{name: string, description?: string, inputSchema?: unknown, [key: string]: unknown}>}>, connect: () => Promise<void>, close: () => Promise<void>}} HubLink
 * @typedef {{value?: unknown, [key: string]: unknown}} CodeModeExecution
 * @typedef {{sessionId: string, timeoutSeconds: number}} WaitArgs
 */

// Client contract surfaced in the MCP initialize handshake (server instructions).
// Keep concise: this text lands in the client model context every session.
export const BRIDGE_INSTRUCTIONS = 'Silka agent-rack bridge. Synchronous run tools (agent_run, opencode_run, *_run) wait for the worker and their result text is the complete final answer up to a 40,000-character ceiling enforced by this bridge: below it the text is complete byte-for-byte; above it the text is truncated with a tail note naming agent_session_logs({sessionId:"<id>"}) and the original length, and structuredContent carries truncated:true, originalLength and sessionId. Only error diagnostics are length-bounded below that. The other ceilings are the hub session output buffer (default 5,000,000 bytes; if a status shows droppedEventCount>0 the oldest events were dropped — read agent_session_logs for the retained tail) and agent_review\'s 20,000-char raw fallback on parse failure. Async agent_session_create returns a sessionId and pushes NO completion notification: prefer agent_session_wait to block server-side until the session is terminal; otherwise check agent_session_status at coarse intervals (tens of seconds), never tight polling loops. followUpMode is fixed per transport, not per state: \'live\' (pty agents) accepts agent_session_send only while running; \'resume\' (codex/shim-opencode/cursor/unpinned claude) accepts it only after the turn finished — not while running and not if cancelled; \'none\' (agy and conversation-pinned claude) cannot continue, start a new session. Trust the session\'s own followUpMode. If a worker\'s result is marked incomplete (no final answer after its last tool call; a protocol-final result event counts as final by definition), the preserved last progress text and tool-call count ride in its result: send one follow-up asking for the complete final report instead of polling status, and check the worktree before assuming nothing was done.';

/** The stdio MCP server for this bridge; instructions ride the initialize handshake. */
export function createBridgeServer() {
  return new Server(
    { name: 'agent-rack', version: '0.1.0' },
    { capabilities: { tools: {} }, instructions: BRIDGE_INSTRUCTIONS },
  );
}

export const WAIT_TOOL = {
  name: 'agent_session_wait',
  description: 'Block until a background session reaches a terminal state (completed, failed, cancelled) or timeoutSeconds elapses (default 60, clamped 0-600), then return its status payload (terminal status, or still-running with elapsedMs and waitTimedOut:true). Prefer this over polling agent_session_status. An unknown sessionId returns E_NOT_FOUND quickly.',
  inputSchema: {
    type: 'object',
    properties: {
      sessionId: { type: 'string', description: 'Full session ID to wait for.' },
      timeoutSeconds: { type: 'number', description: 'Maximum seconds to block (default 60, clamped 0-600).' },
    },
    required: ['sessionId'],
  },
};

const SEND_TOOL = {
  name: 'silka_send',
  description: 'Queue a message for a session. Set now:true to interrupt and deliver it in the same conversation. The caller is recorded as the author.',
  inputSchema: {
    type: 'object',
    properties: {
      sessionId: { type: 'string', description: 'Session ID. A unique short prefix is accepted.' },
      text: { type: 'string', description: 'Message for the agent.' },
      now: { type: 'boolean', description: 'Set true to interrupt and resume immediately. Otherwise the message waits until the current turn ends.' },
    },
    required: ['sessionId', 'text'],
  },
};

const NOTES_TOOL = {
  name: 'silka_notes',
  description: 'Read unread user notes for the manager. Marks them as read by default.',
  inputSchema: {
    type: 'object',
    properties: {
      sessionId: {
        type: 'string',
        description: 'If set, return only this session\'s notes. A unique short prefix is accepted.',
      },
      markRead: {
        type: 'boolean',
        description: 'Mark returned notes as read (default: true).',
      },
    },
  },
};

const WORKSPACE = {
  type: 'string',
  description: 'Absolute workspace path.',
};

const STATE_TOOLS = [
  {
    name: 'silka_state',
    description: 'Get a compact project summary: branch, HEAD, other agents\' changes, active tasks, and recent decisions.',
    inputSchema: {
      type: 'object',
      properties: { workspace: WORKSPACE },
      required: ['workspace'],
    },
  },
  {
    name: 'silka_changes',
    description: 'Get files and summaries logged by agents since an ISO timestamp. Defaults to the last two hours.',
    inputSchema: {
      type: 'object',
      properties: {
        workspace: WORKSPACE,
        since: { type: 'string', description: 'ISO timestamp. Defaults to two hours ago.' },
      },
      required: ['workspace'],
    },
  },
  {
    name: 'silka_decide',
    description: 'Record a project decision with its author, timestamp, and session.',
    inputSchema: {
      type: 'object',
      properties: {
        workspace: WORKSPACE,
        text: { type: 'string', description: 'The decision in one sentence.' },
      },
      required: ['workspace', 'text'],
    },
  },
  {
    name: 'silka_decisions',
    description: 'Get recent decisions recorded for this workspace.',
    inputSchema: {
      type: 'object',
      properties: {
        workspace: WORKSPACE,
        limit: { type: 'number', description: 'Maximum number of decisions to return (default: 10).' },
      },
      required: ['workspace'],
    },
  },
];

/**
 * SEC-15: The attempt to delegate above the depth is rejected with E_POLICY and is audited.
 * @param {string} name @param {number} depth @param {{code?: boolean}} [options] @returns {BridgeTextResult}
 */
function depthBlocked(name, depth, { code = false } = {}) {
  const message = depthBlockMessage(depth);
  auditBlocked({ taskId: callerTaskId(), action: name, rule: 'SEC-15', message });
  const text = code ? JSON.stringify({ code: 'E_POLICY', message }) : message;
  return textResult(text, true);
}

/** @param {unknown} text @param {boolean} [isError] @returns {BridgeTextResult} */
function textResult(text, isError = false) {
  return { content: [{ type: 'text', text: String(text) }], ...(isError ? { isError: true } : {}) };
}

/** @param {Record<string, unknown> | null | undefined} args @returns {string} */
function workspaceOf(args) {
  const value = args?.workspace || args?.cwd || '';
  return value ? String(value) : '';
}

/**
 * @param {{envDepth?: number, from?: unknown, workspace?: string, sessions?: SessionSummary[], origins?: Record<string, OriginEntry>}} opts
 * @returns {{depth: number, parentSessionId: string}}
 */
export function resolveLineage({ envDepth = 0, from, workspace, sessions = [], origins = {} }) {
  const label = originLabel(from);
  const running = sessions.filter((session) => {
    if (!isBusy(session.status)) return false;
    if (originLabel(session.agentId) !== label || label === 'tú') return false;
    if (workspace && session.workspace && !samePath(session.workspace, workspace)) return false;
    return true;
  }).sort((a, b) => Date.parse(String(b.createdAt || 0)) - Date.parse(String(a.createdAt || 0)));
  const parent = running[0] || null;
  const parentDepth = parent ? Number(origins[parent.sessionId]?.depth ?? 0) : 0;
  const depth = envDepth > 0 ? envDepth : (parent ? parentDepth + 1 : 0);
  return { depth, parentSessionId: parent?.sessionId || '' };
}

export function currentDepth() {
  const value = Number(process.env.SILKA_DEPTH ?? 0);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

export function maxDepth() {
  const value = Number(process.env.SILKA_MAX_DEPTH ?? 1);
  return Number.isFinite(value) ? Math.floor(value) : 1;
}

/** @param {string} name @returns {boolean} */
export function isDelegatingTool(name) {
  return name === 'agent_run'
    || name === 'agent_session_create'
    || name === 'agent_review'
    || /_run$/.test(name);
}

/**
 * Tools whose result gains additive structuredContent session surfacing
 * (MCP-FIX3): the sync runs (agent_run, *_run) and agent_review. The review
 * tool creates a real hub session on both its paths (external
 * tools/review.js createSession before waiting), so the fresh-id diff sees
 * it exactly like a sync run's session. agent_session_create is excluded:
 * its result already carries the session info in-band.
 */
/** @param {string} name @returns {boolean} */
export function isSessionEnrichableTool(name) {
  return name === 'agent_run' || /_run$/.test(name) || name === 'agent_review';
}

/**
 * The manager talks to anyone, a subagent only with the sessions he opened.
 * @param {{from?: unknown, manager?: boolean, session?: SessionSummary | null, origins?: Record<string, OriginEntry>}} opts
 * @returns {boolean}
 */
export function canSilkaSend({ from, manager, session, origins = {} }) {
  if (!session?.sessionId) return false;
  if (manager && isManager(from)) return true;
  const caller = originLabel(from);
  if (!caller || caller === 'tú' || caller === 'claude') return false;
  const origin = origins[session.sessionId];
  return Boolean(origin && originLabel(origin.from) === caller);
}

/**
 * Stored creation origin for a session id (exact, or unique prefix as clients may send).
 * @param {string | null | undefined} sessionId @param {Record<string, OriginEntry>} [origins]
 * @returns {OriginEntry | null}
 */
export function originEntryFor(sessionId, origins = {}) {
  if (!sessionId) return null;
  if (origins[sessionId]) return origins[sessionId];
  const hits = Object.entries(origins).filter(([id]) => id.startsWith(String(sessionId)));
  if (hits.length !== 1) return null;
  const hit = hits[0];
  return hit ? hit[1] : null;
}

/**
 * Author for a follow-up turn: when this caller fell back to the anonymous
 * 'tú' label, the session's stored creation author wins so both turns
 * record the same `from`. A known caller is never rewritten.
 */
/**
 * @param {{from?: unknown, sessionId?: string | null, origins?: Record<string, OriginEntry>}} opts
 * @returns {string}
 */
export function resolveSendAuthor({ from, sessionId, origins = {} }) {
  const caller = originLabel(from);
  if (caller !== 'tú') return caller;
  const stored = originLabel(originEntryFor(sessionId, origins)?.from);
  return stored !== 'tú' ? stored : caller;
}

/**
 * @param {{from?: unknown, manager?: boolean, session: SessionSummary, origins?: Record<string, OriginEntry>, text: unknown, now?: boolean}} opts
 * @returns {ReturnType<typeof sendToSession>}
 */
export function performSilkaSend({ from, manager, session, origins, text, now }) {
  if (!canSilkaSend({ from, manager, session, origins })) {
    throw new Error('silka_send cannot be used on other people\'s sessions.');
  }
  const author = resolveSendAuthor({ from, sessionId: session.sessionId, origins });
  const sendArg = { text: /** @type {string | undefined} */ (text), author, now: now === true };
  return sendToSession(session, sendArg);
}

/** @param {unknown} from @returns {boolean} */
export function isManager(from) {
  const label = originLabel(from);
  return label === 'tú' || label === 'claude';
}

/**
 * At maximum depth only the readings of Silka remain. The notes, only the manager.
 * @param {string[]} names @param {{depth?: number, max?: number, manager?: boolean}} [options] @returns {string[]}
 */
export function visibleToolNames(names, { depth = 0, max = maxDepth(), manager = true } = {}) {
  return (names || []).filter((name) => {
    if (depth >= max) return READ_ONLY_AT_MAX.has(name);
    if (name === 'silka_notes' && !manager) return false;
    return true;
  });
}

/** @param {string} name @returns {boolean} */
export function createsSession(name) {
  return isDelegatingTool(name);
}

/**
 * Reject `..` and any path outside allowedWorkspaces, already in canonical form.
 * @param {unknown} workspace @param {string[] | undefined} allowedWorkspaces @returns {string}
 */
export function assertWorkspace(workspace, allowedWorkspaces) {
  const raw = String(workspace ?? '').trim();
  if (!raw) throw new Error('Workspace is required.');
  if (raw.split(/[\\/]+/).includes('..')) throw new Error(`Workspace rechazado: '${raw}' contiene '..'.`);
  try {
    return validateWorkspacePath(raw, allowedWorkspaces || []).canonicalPath;
  } catch (err) {
    throw new Error(err instanceof Error ? err.message : String(err));
  }
}

/** @param {unknown} err @returns {string | undefined} */
function codeOf(err) {
  if (!err || typeof err !== 'object' || !('code' in err)) return undefined;
  const code = /** @type {{code: unknown}} */ (err).code;
  return typeof code === 'string' ? code : undefined;
}

/**
 * Closed-shape validation for agent_session_wait: sessionId required, timeout clamped 0-600 (default 60).
 * @param {unknown} args @returns {WaitArgs}
 */
export function parseWaitArgs(args) {
  /** @type {(message: string) => Error & {code: string}} */
  const fail = (message) => Object.assign(new Error(message), { code: 'E_INPUT' });
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw fail('agent_session_wait requires an arguments object.');
  const rec = /** @type {Record<string, unknown>} */ (args);
  if (Object.keys(rec).some((key) => key !== 'sessionId' && key !== 'timeoutSeconds')) {
    throw fail('agent_session_wait accepts only sessionId and timeoutSeconds.');
  }
  const sessionId = typeof rec.sessionId === 'string' ? rec.sessionId.trim() : '';
  if (!sessionId || sessionId.length > 128) throw fail('agent_session_wait requires a sessionId.');
  const raw = Number(rec.timeoutSeconds);
  const timeoutSeconds = Number.isFinite(raw) ? Math.min(600, Math.max(0, raw)) : 60;
  return { sessionId, timeoutSeconds };
}

const TERMINAL_SESSION_STATUSES = new Set(['completed', 'failed', 'cancelled']);
const WAIT_POLL_MS = 250;

/** @param {number} ms @returns {Promise<void>} */
function sleepMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Block (server-side) until fetchStatus reports a terminal status or the
 * timeout elapses. Unknown sessions fail fast with a typed E_NOT_FOUND.
 * Stateless: concurrent waits on the same session each poll independently.
 * @param {{ sessionId?: string, timeoutSeconds?: number, fetchStatus?: (id: string | undefined) => Promise<SessionStatusInfo | null | undefined>, pollMs?: number, now?: () => number }} [options]
 * @returns {Promise<{outcome: 'terminal' | 'timeout', info: SessionStatusInfo | null | undefined, elapsedMs: number}>}
 */
export async function waitForSessionTerminal({ sessionId, timeoutSeconds = 60, fetchStatus, pollMs = WAIT_POLL_MS, now = Date.now } = {}) {
  if (typeof fetchStatus !== 'function') {
    throw Object.assign(new Error('waitForSessionTerminal requires fetchStatus.'), { code: 'E_INPUT' });
  }
  const rawTimeout = Number(timeoutSeconds) * 1000;
  const timeoutMs = Number.isFinite(rawTimeout) ? Math.max(0, rawTimeout) : 60_000;
  const started = now();
  for (;;) {
    let info;
    try {
      info = await fetchStatus(sessionId);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (/not found/i.test(message)) {
        throw Object.assign(new Error(`Session '${sessionId}' not found.`), { code: 'E_NOT_FOUND' });
      }
      throw err;
    }
    const elapsedMs = now() - started;
    if (info && info.status && TERMINAL_SESSION_STATUSES.has(info.status)) return { outcome: 'terminal', info, elapsedMs };
    if (elapsedMs >= timeoutMs) return { outcome: 'timeout', info, elapsedMs };
    await sleepMs(Math.min(Math.max(0, pollMs), timeoutMs - elapsedMs));
  }
}

/**
 * Mirror of the external claude adapter's pin detection
 * (agent-rack dist/adapters/claude.js claudeArgsPinConversation): flags that
 * already pin the conversation, so the adapter must not add its own resume.
 */
/** @param {unknown} args @returns {boolean} */
export function claudeArgsPinConversation(args) {
  if (!Array.isArray(args)) return false;
  return args.some((arg) => typeof arg === 'string' && (
    arg === '--session-id' || arg.startsWith('--session-id=')
    || arg === '--resume' || arg.startsWith('--resume=')
    || arg === '-r' || arg === '--continue' || arg === '-c'));
}

/**
 * Per-agent followUpMode from the same facts the external adapters use
 * (agent-rack dist/adapters): pty_interactive is 'live' (pty.js);
 * agy_stream is 'none' (agy.js — one-shot --print, no resumable id);
 * codex_exec_json is 'resume' (codex.js); claude_stream_json is 'resume'
 * unless its configured args pin the conversation, which the claude adapter
 * constructor turns into followUp 'none'. Unknown or missing transports are
 * 'none': no adapter supports follow-up for them, and refusing a follow-up
 * can never land in the wrong conversation.
 */
/** @param {AgentLike | null | undefined} agent @returns {string} */
export function followUpModeForAgent(agent) {
  switch (agent?.transport) {
    case 'pty_interactive': return 'live';
    case 'codex_exec_json': return 'resume';
    case 'claude_stream_json': return claudeArgsPinConversation(agent.args) ? 'none' : 'resume';
    default: return 'none';
  }
}

/**
 * Corrected agent_session_send guidance for tools/list. Agent names are
 * generated from the resolved Silka config when readable (or from the
 * explicit override), each under its true followUpMode, with a static
 * fallback naming the transports.
 */
/** @param {Record<string, AgentLike> | null | undefined} [agentsOverride] @returns {string} */
export function sendToolDescription(agentsOverride) {
  /** @type {string[]} */
  const live = [];
  /** @type {string[]} */
  const resume = [];
  /** @type {string[]} */
  const none = [];
  try {
    const agents = agentsOverride ?? loadSilkaConfig().config.agents ?? {};
    for (const [name, agent] of Object.entries(agents)) {
      const mode = followUpModeForAgent(agent);
      if (mode === 'live') live.push(name);
      else if (mode === 'resume') resume.push(name);
      else none.push(name);
    }
  } catch { /* static fallback below */ }
  const liveText = live.length ? live.join(', ') : 'pty_interactive agents';
  const resumeText = resume.length ? resume.join(', ') : 'codex/shim-opencode/cursor/unpinned claude';
  const noneText = none.length ? ` (${none.join(', ')})` : '';
  return 'Sends a follow-up turn to a background session, continuing the same conversation. '
    + `followUpMode is fixed per transport, not per state: 'live' (${liveText}) accepts delivery only while the session process is running; `
    + `'resume' (${resumeText}) accepts delivery only after the turn finished — not while running and not if cancelled — by starting a new process that resumes the conversation; `
    + `'none'${noneText} cannot continue, start a new session instead. `
    + 'opencode via the Silka shim (claude_stream_json) is resume-delivered. '
    + 'Trust the session\'s own followUpMode value over any tool description.';
}

/**
 * Session ids present in `sessions` but not in the `before` set.
 * @param {Set<string> | string[] | null | undefined} before @param {SessionSummary[]} [sessions]
 * @returns {string[]}
 */
export function newSessionIds(before, sessions = []) {
  const seen = before instanceof Set ? before : new Set(before || []);
  return (sessions || []).map((session) => session?.sessionId).filter((id) => Boolean(id && !seen.has(id))).map((id) => String(id));
}

/**
 * Additive sync-result enrichment: surface the hub sessionId without touching content text.
 * @param {HubToolResult} result @param {string} sessionId @returns {HubToolResult}
 */
export function withSessionIdResult(result, sessionId) {
  if (!result || typeof result !== 'object' || !sessionId) return result;
  const prior = result.structuredContent && typeof result.structuredContent === 'object' && !Array.isArray(result.structuredContent)
    ? result.structuredContent : {};
  return { ...result, structuredContent: { ...prior, sessionId } };
}

/**
 * Additive multi-id surfacing (MCP-FIX3): exactly one fresh id keeps the
 * singular FIX2 sessionId field (byte-identical); several fresh ids —
 * concurrent sessions created during a long call — surface sorted as
 * sessionIds with no singular guess. No ids: result unchanged.
 */
/** @param {HubToolResult} result @param {string[]} sessionIds @returns {HubToolResult} */
export function withSessionIdsResult(result, sessionIds) {
  if (!result || typeof result !== 'object') return result;
  const ids = [...new Set((sessionIds || []).filter((id) => typeof id === 'string' && id))].sort();
  if (!ids.length) return result;
  if (ids.length === 1) return withSessionIdResult(result, /** @type {string} */ (ids[0]));
  const prior = result.structuredContent && typeof result.structuredContent === 'object' && !Array.isArray(result.structuredContent)
    ? result.structuredContent : {};
  return { ...result, structuredContent: { ...prior, sessionIds: ids } };
}

/**
 * silka_execute (MCP-FIX3): codemode launch JSON already carries sessionId
 * in-band (execution.value), so mirror any ids actually present there into
 * structuredContent additively. Stored-ref outputs (out:<id> previews) have
 * no parsed in-band id and gain nothing — never fabricated.
 */
/** @param {HubToolResult} result @param {CodeModeExecution | null | undefined} execution @returns {HubToolResult} */
export function withExecutionSessionIds(result, execution) {
  return withSessionIdsResult(result, [...sessionIdsIn(execution?.value ?? execution)]);
}

// Honest sync ceiling. Clients (Claude Code, operator-reported) silently
// truncate very large MCP tool responses at ~25k tokens, so an uncapped
// "complete answer" promise breaks for huge outputs. At ~4 chars/token
// (typical English/code) 25k tokens is ~100k chars; even at a pessimistic
// 2 chars/token it is ~50k. 40,000 chars stays under the client limit with
// margin across that range (~10k tokens typical, ~20k pessimistic) while
// ordinary final reports remain complete byte-for-byte.
export const SYNC_RESULT_CEILING_CHARS = 40_000;

/**
 * Enforce the sync-result ceiling at the bridge seam (the one place that
 * knows the real hub sessionId). At or below the ceiling the result is
 * returned unchanged; above it the joined text is cut to a true prefix
 * (total text still fits the ceiling) plus a tail note naming the exact
 * retrieval call and the original length, and structuredContent gains
 * truncated:true and originalLength. Error results are never touched.
 */
/** @param {HubToolResult} result @param {string | null | undefined} sessionId @returns {HubToolResult} */
export function applySyncResultCeiling(result, sessionId) {
  if (!result || typeof result !== 'object' || result.isError) return result;
  const content = Array.isArray(result.content) ? result.content : [];
  /** @type {(item: HubTextContent) => boolean} */
  const isText = (item) => Boolean(item && item.type === 'text' && typeof item.text === 'string');
  if (!content.some(isText)) return result;
  const full = content.filter(isText).map((item) => item.text).join('\n');
  if (full.length <= SYNC_RESULT_CEILING_CHARS) return result;
  const via = sessionId
    ? `agent_session_logs({sessionId:"${sessionId}"})`
    : 'agent_session_logs for this session';
  const note = `\n\n[truncated at the ${SYNC_RESULT_CEILING_CHARS}-character ceiling; original length ${full.length} characters — full result via ${via}; structuredContent.truncated=true]`;
  const text = `${full.slice(0, Math.max(0, SYNC_RESULT_CEILING_CHARS - note.length))}${note}`;
  let replaced = false;
  /** @type {HubTextContent[]} */
  const nextContent = [];
  for (const item of content) {
    if (isText(item)) {
      if (!replaced) { nextContent.push({ ...item, text }); replaced = true; }
    } else {
      nextContent.push(item);
    }
  }
  const prior = result.structuredContent && typeof result.structuredContent === 'object' && !Array.isArray(result.structuredContent)
    ? result.structuredContent : {};
  return {
    ...result,
    content: nextContent,
    structuredContent: {
      ...prior,
      ...(sessionId ? { sessionId } : {}),
      truncated: true,
      originalLength: full.length,
    },
  };
}

/** @param {number} [depth] @returns {string} */
export function depthBlockMessage(depth = currentDepth()) {
  const max = maxDepth();
  return `It cannot be delegated: SILKA_DEPTH=${depth} already reached the maximum (${max}). Subagents cannot delegate again.`;
}

/** @param {{name?: unknown} | null | undefined} clientInfo @returns {string} */
export function callerFrom(clientInfo) {
  const name = String(clientInfo?.name ?? '').replace(/[\u0000-\u001f]/g, '').replace(/[\[\]]/g, '').trim();
  if (name) return originLabel(name);
  const agent = String(process.env.SILKA_AGENT ?? '').replace(/[\u0000-\u001f]/g, '').trim();
  if (agent) return originLabel(agent);
  return 'tú';
}

/**
 * @param {string} name @param {Record<string, unknown> | null | undefined} args @param {number} depth
 * @param {string} from @returns {Record<string, unknown>}
 */
function stampArgs(name, args, depth, from) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return args || {};
  if (typeof args.prompt !== 'string') return { ...args };
  if (name !== 'agent_run' && name !== 'agent_session_create' && !/_run$/.test(name)) return { ...args };
  return { ...args, prompt: stampPrompt(args.prompt, depth, from) };
}

/** Waits as long as the hub lets the agent work, up to an hour. @param {Record<string, unknown> | null | undefined} args @returns {number} */
function callTimeout(args) {
  const seconds = Number(args?.timeoutSeconds);
  let base = 2700;
  if (Number.isFinite(seconds) && seconds > 0) base = seconds;
  // Reading a status or cancelling must work while somebody edits the configuration.
  else try { base = Number(effectiveAgentRackConfig(loadSilkaConfig().config).security?.defaultTimeoutSeconds) || base; } catch { /* the default */ }
  return Math.min(base + 30, 3600) * 1000;
}

/** @param {unknown} value @returns {Set<string>} */
function sessionIdsIn(value) {
  /** @type {Set<string>} */
  const ids = new Set();
  /** @type {(node: unknown) => void} */
  const visit = (node) => {
    if (!node || typeof node !== 'object') return;
    const rec = /** @type {{sessionId?: unknown}} */ (node);
    if (typeof rec.sessionId === 'string' && rec.sessionId) ids.add(rec.sessionId);
    if (Array.isArray(node)) node.forEach(visit);
  };
  visit(value);
  return ids;
}

/** @param {string} text @returns {unknown} */
function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/**
 * @param {Set<string>} before @param {string[] | Set<string>} afterIds @param {string} resultText
 * @param {string} from @param {number} depth @param {string} parentSessionId @param {SessionSummary[]} [sessions]
 * @returns {void}
 */
function rememberNewSessions(before, afterIds, resultText, from, depth, parentSessionId, sessions = []) {
  const ids = new Set(afterIds);
  for (const id of sessionIdsIn(parseJson(resultText))) ids.add(id);
  const byId = new Map(sessions.map((session) => [session.sessionId, session]));
  for (const id of ids) {
    if (before.has(id)) continue;
    rememberOrigin(id, { from, depth, parentSessionId });
    const session = byId.get(id);
    if (session) {
      try {
        linkSessionToStartingTurn(id, {
          workspace: session.workspace,
          agentId: session.agentId,
        });
      } catch { /* el enlace es opcional */ }
    }
  }
}

/** @param {HubLink} hub @returns {Promise<SessionSummary[]>} */
async function hubSessions(hub) {
  const result = await hub.callTool({ name: 'agent_session_list', arguments: {} }, undefined, { timeout: 20_000 });
  const text = result.content?.find((item) => item.type === 'text')?.text ?? '[]';
  const parsed = parseJson(text);
  return Array.isArray(parsed) ? parsed : [];
}

/**
 * @param {string} name @param {Record<string, unknown>} args @param {string} from
 * @param {SessionSummary[]} sessions @returns {BridgeTextResult | null}
 */
function localTool(name, args, from, sessions) {
  if (!name.startsWith('silka_') || name === 'silka_notes') return null;
  let workspace;
  try {
    workspace = assertWorkspace(workspaceOf(args), loadSilkaConfig().config.allowedWorkspaces || []);
  } catch (err) {
    return textResult(err instanceof Error ? err.message : String(err), true);
  }
  if (name === 'silka_state') {
    // SEC-16: a task agent does not see the ongoing or completed tasks of others.
    return textResult(formatBlock(workspace, { excludeTasks: Boolean(callerTaskId()) }));
  }
  if (name === 'silka_changes') {
    try { return textResult(formatChanges(workspace, /** @type {string | undefined} */ (args.since))); }
    catch (err) { return textResult(err instanceof Error ? err.message : String(err), true); }
  }
  if (name === 'silka_decide') {
    try {
      const parent = resolveLineage({ envDepth: 0, from, workspace, sessions, origins: readOrigins() });
      const row = appendDecision({
        workspace,
        text: args.text,
        author: from,
        sessionId: parent.parentSessionId,
      });
      return textResult(`${row.at} ${row.author}: ${row.text}`);
    } catch (err) {
      return textResult(err instanceof Error ? err.message : String(err), true);
    }
  }
  if (name === 'silka_decisions') return textResult(formatDecisions(workspace, /** @type {number | undefined} */ (args.limit)));
  return null;
}

/** @returns {Promise<void>} */
export async function startBridge() {
  // Reconnecting link: if the hub is reinitiated (new token) or the SSE is dropped by
  // inactivity, the next tool reopens the connection (and raises the hub if he died)
  // instead of returning "fetch failed" to restart the harness.
  // hub-link.mjs returns a Proxy; cast at the binding site to the HubLink
  // surface used below so hub.* calls keep their runtime behavior untouched.
  const hub = /** @type {HubLink} */ (createHubLink(async () => {
    const status = await ensureHub();
    const runtimeToken = status.runtime?.token;
    if (!runtimeToken) throw new Error('Hub runtime token unavailable.');
    const client = new Client({ name: 'silka-bridge', version: '0.1.0' });
    const sse = new SSEClientTransport(new URL(status.url), sseTransportInit(runtimeToken));
    await client.connect(sse);
    return client;
  }));
  await hub.connect();
  const hubListing = await hub.listTools(undefined, { timeout: 20_000 });
  const hubTools = hubListing.tools ?? [];
  const tools = [
    ...hubTools.filter((tool) => tool.name !== 'silka_notes' && !tool.name.startsWith('silka_')),
    NOTES_TOOL,
    SEND_TOOL,
    WAIT_TOOL,
    ...STATE_TOOLS,
    ...CODE_MODE_TOOLS,
  ];
  const tokenMetrics = measureNfrTok01(hubTools);
  if (process.env.SILKA_LOG_CODE_MODE_TOKENS === '1') {
    console.error(`[silka] NFR-TOK-01 estimate: definitions ${tokenMetrics.toolDefinitionSavingsPercent}% · batch ${tokenMetrics.batchScenarioSavingsPercent}%`);
  }

  const server = createBridgeServer();
  server.setRequestHandler(ListToolsRequestSchema, async () => {
    const manager = isManager(callerFrom(server.getClientVersion()));
    const allowed = new Set(visibleToolNames(tools.map((tool) => tool.name), {
      depth: currentDepth(),
      manager,
    }));
    return {
      tools: tools
        .filter((tool) => allowed.has(tool.name))
        .map((tool) => ({
          name: tool.name,
          // P1-B: the hub's agent_session_send text claims shim-opencode is
          // 'live'; the bridge rewrites it to the verified transport truth.
          description: tool.name === 'agent_session_send' ? sendToolDescription() : tool.description,
          inputSchema: tool.inputSchema,
        })),
    };
  });
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const name = request.params.name;
    const args = request.params.arguments || {};
    const from = callerFrom(server.getClientVersion());
    const manager = isManager(from);
    /** @type {SessionSummary[]} */
    let sessions = [];
    let listed = false;
    if (!visibleToolNames([name], { depth: currentDepth(), manager }).includes(name)) {
      // The message says the real reason: only manager tool or depth cap.
      if (name === 'silka_notes' && !manager) {
        return textResult('silka_notes is only for the manager (claude or you), not for sub- agents.', true);
      }
      return depthBlocked(name, currentDepth(), { code: true });
    }
    if (name === 'silka_notes') {
      if (!manager) return { content: [{ type: 'text', text: 'silka_notes is only for the manager.' }], isError: true };
      const markRead = args.markRead !== false;
      const notesArg = { sessionId: args.sessionId, markRead };
      const body = args.sessionId
        ? managerNotes(notesArg)
        : notesSummary();
      return { content: [{ type: 'text', text: JSON.stringify(body) }] };
    }
    if (name === 'silka_search') {
      const result = searchSignatures(String(args.query || ''));
      return textResult(JSON.stringify(result));
    }
    if (name === 'silka_execute') {
      let workspace;
      try {
        workspace = assertWorkspace(workspaceOf(args), loadSilkaConfig().config.allowedWorkspaces || []);
      } catch (err) {
        return textResult(JSON.stringify({
          code: 'E_SCOPE',
          message: err instanceof Error ? err.message : String(err),
        }), true);
      }
      try {
        sessions = await hubSessions(hub);
        listed = true;
      } catch {
        sessions = [];
      }
      const lineage = resolveLineage({
        envDepth: currentDepth(),
        from,
        workspace,
        sessions,
        origins: readOrigins(),
      });
      if (lineage.depth >= maxDepth() && !isManager(from)) return depthBlocked(name, lineage.depth, { code: true });
      try {
        const execution = await executeCodeMode({
          code: String(args.code || ''),
          workspace,
          timeoutSeconds: /** @type {number | undefined} */ (args.timeoutSeconds),
          author: from,
          ctx: {
            workspace,
            ownTaskId: callerTaskId(),
            callHub: createHubCaller(hub),
            callBridgeTool: async (toolName, toolArgs) => {
              if (toolName === 'silka_send') {
                const session = matchSession(sessions, String(toolArgs.sessionId || ''));
                const result = performSilkaSend({
                  from,
                  manager,
                  session,
                  origins: readOrigins(),
                  text: toolArgs.text,
                  now: toolArgs.now === true,
                });
                return result.interrupted ? `already sent ${result.item.id}` : `queued ${result.item.id}`;
              }
              return createBridgeToolCaller({ localTool, textResult, from, sessions })(toolName, toolArgs);
            },
            listSessions: () => hubSessions(hub),
          },
        });
        return withExecutionSessionIds(textResult(JSON.stringify(execution)), execution);
      } catch (err) {
        const body = isSilkaError(err)
          ? err
          : { code: 'E_RUNTIME', message: err instanceof Error ? err.message : String(err) };
        return textResult(JSON.stringify(body), true);
      }
    }
    if (name === 'silka_send') {
      try {
        sessions = await hubSessions(hub);
        const session = matchSession(sessions, String(args.sessionId || ''));
        const result = performSilkaSend({
          from,
          manager,
          session,
          origins: readOrigins(),
          text: args.text,
          now: args.now === true,
        });
        const line = result.interrupted ? `already sent ${result.item.id}` : `queued ${result.item.id}`;
        return textResult(line);
      } catch (err) {
        return textResult(err instanceof Error ? err.message : String(err), true);
      }
    }
    if (name === 'agent_session_wait') {
      /** @type {WaitArgs} */
      let waitArgs;
      try {
        waitArgs = parseWaitArgs(args);
      } catch (err) {
        return textResult(JSON.stringify({
          code: codeOf(err) ?? 'E_INPUT',
          message: err instanceof Error ? err.message : String(err),
        }), true);
      }
      try {
        const waited = await waitForSessionTerminal({
          sessionId: waitArgs.sessionId,
          timeoutSeconds: waitArgs.timeoutSeconds,
          pollMs: WAIT_POLL_MS,
          fetchStatus: async (id) => {
            const statusResult = await hub.callTool(
              { name: 'agent_session_status', arguments: { sessionId: id } },
              undefined,
              { timeout: 20_000 },
            );
            const text = statusResult.content?.find((item) => item.type === 'text')?.text ?? '';
            if (statusResult.isError) throw new Error(text || 'agent_session_status failed.');
            const parsed = parseJson(text);
            if (!parsed || typeof parsed !== 'object') throw new Error('Unexpected agent_session_status response.');
            return /** @type {SessionStatusInfo} */ (parsed);
          },
        });
        const body = {
          ...waited.info,
          elapsedMs: waited.elapsedMs,
          ...(waited.outcome === 'timeout' ? { waitTimedOut: true } : {}),
        };
        return textResult(JSON.stringify(body));
      } catch (err) {
        return textResult(JSON.stringify({
          code: codeOf(err) === 'E_NOT_FOUND' ? 'E_NOT_FOUND' : 'E_HUB',
          message: err instanceof Error ? err.message : String(err),
        }), true);
      }
    }
    if ((name.startsWith('silka_') || isDelegatingTool(name)) && !listed) {
      try {
        sessions = await hubSessions(hub);
        listed = true;
      } catch { /* the local state does not depend on the hub */ }
    }
    const local = localTool(name, args, from, sessions);
    if (local) return local;
    const lineage = resolveLineage({
      envDepth: currentDepth(),
      from,
      workspace: workspaceOf(args),
      sessions,
      origins: readOrigins(),
    });
    if (isDelegatingTool(name) && lineage.depth >= maxDepth()) return depthBlocked(name, lineage.depth, { code: true });
    const known = tools.some((tool) => tool.name === name);
    if (!known) return { content: [{ type: 'text', text: `Herramienta desconocida: ${name}` }], isError: true };
    if (createsSession(name) || name.startsWith('silka_')) {
      try {
        assertWorkspace(workspaceOf(args), loadSilkaConfig().config.allowedWorkspaces || []);
      } catch (err) {
        return { content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }], isError: true };
      }
    }
    let stamped = stampArgs(name, args, lineage.depth, from);
    if (name === 'agent_session_send' && typeof args.message === 'string') {
      // P1-D: stamp follow-ups with the session's stored creation author so
      // the turn records the same `from` as creation, not the 'tú' fallback.
      const originsNow = readOrigins();
      const sendAuthor = resolveSendAuthor({ from, sessionId: String(args.sessionId || ''), origins: originsNow });
      const storedDepth = Number(originEntryFor(String(args.sessionId || ''), originsNow)?.depth);
      stamped = {
        ...stamped,
        message: stampPrompt(args.message, Number.isFinite(storedDepth) ? storedDepth : lineage.depth, sendAuthor),
      };
    }
    const before = new Set(sessions.map((session) => session.sessionId));
    let result = await hub.callTool({ name, arguments: stamped }, undefined, { timeout: callTimeout(stamped) });
    if (isDelegatingTool(name) && listed) {
      const text = result.content?.map((item) => item.text || '').join('\n') ?? '';
      try {
        const afterList = await hubSessions(hub);
        const after = afterList.map((session) => session.sessionId);
        rememberNewSessions(before, after, text, from, lineage.depth, lineage.parentSessionId, afterList);
        // P0-B + MCP-FIX3: sync run results carry no sessionId from the hub;
        // surface the fresh session(s) additively (structuredContent, text
        // untouched) — on error results too, when listing succeeded (the
        // ceiling below still leaves error text untouched). Several fresh
        // ids surface sorted as sessionIds; exactly one keeps the singular
        // field. The same seam owns the sync-result ceiling for sync runs
        // only: agent_review's sync result is structured JSON and must not
        // be truncated here. When listing failed we never reach this branch
        // (listed=false above, or the catch below) and no id is fabricated.
        if (isSessionEnrichableTool(name)) {
          const freshIds = newSessionIds(before, afterList);
          result = withSessionIdsResult(result, freshIds);
          if (name === 'agent_run' || /_run$/.test(name)) {
            const uniqueFresh = [...new Set(freshIds)];
            const syncSessionId = uniqueFresh.length === 1 ? uniqueFresh[0] : null;
            result = applySyncResultCeiling(result, syncSessionId);
          }
        }
      } catch {
        rememberNewSessions(before, before, text, from, lineage.depth, lineage.parentSessionId, sessions);
      }
    }
    return result;
  });

  const transport = new StdioServerTransport();
  await server.connect(transport);
  await new Promise((resolve) => {
    const done = () => resolve(undefined);
    transport.onclose = done;
    process.stdin.on('end', done);
    process.stdin.on('close', done);
  });
  await hub.close().catch(() => {});
}
