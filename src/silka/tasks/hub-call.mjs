import { withFinishInTurnInstruction } from '../mark.mjs';

/**
 * The subset of an agent-rack session the supervisor/hub adapter read.
 * @typedef {{ sessionId: string, status: string, summary?: string }} HubSession
 */
/**
 * @typedef {{ type?: string, content?: string, metadata?: Record<string, unknown> }} HubEvent
 */
/**
 * @typedef {{ events: HubEvent[], nextCursor?: number, oldestCursor?: number, totalEvents?: number, droppedCount?: number }} HubLogPage
 */
/**
 * Structural type of the hub client this adapter calls (the real
 * DashboardRemoteClient has these methods; `callTool` is private there, so
 * the adapter describes the client it needs instead of importing the class).
 * @typedef {{
 *   callTool: (name: string, args: Record<string, unknown>) => Promise<unknown>,
 *   createSession: (agent: string | undefined, prompt: string | undefined, workspace: string | undefined, model?: string) => Promise<unknown>,
 *   getSessionStatus: (sessionId: string | undefined) => Promise<HubSession>,
 *   listSessions: () => Promise<HubSession[]>,
 *   cancelSession: (sessionId: string | undefined) => Promise<unknown>,
 *   sendInput: (sessionId: string | undefined, message: string | undefined) => Promise<unknown>,
 *   getSessionLogTail: (sessionId: string | undefined, count: number) => Promise<HubLogPage>,
 *   getSessionLogs: (sessionId: string | undefined, cursor?: number, limit?: number) => Promise<HubLogPage>,
 *   close: () => Promise<void>,
 * }} HubClient
 */
/**
 * @typedef {{ agent?: string, prompt?: string, workspace?: string, model?: string, mode?: string, sessionId?: string, message?: string, tail?: number, cursor?: number, limit?: number }} HubCallArgs
 */

/**
 * The finish-in-turn rule for string prompts; non-strings pass through untouched.
 * @template T
 * @param {string | T} prompt
 * @returns {string | T}
 */
function completePrompt(prompt) {
  return typeof prompt === 'string' ? withFinishInTurnInstruction(prompt) : prompt;
}

/**
 * Adapts the hub client to Code Mode callHub contract.
 * @param {HubClient} client
 * @returns {(name: string, args?: HubCallArgs) => Promise<{ content: Array<{ type: string, text: string }> } | undefined>}
 */
export function createHubCallAdapter(client) {
  return async function callHub(name, args = {}) {
    if (name === 'agent_session_create' && args.mode) {
      // review-guardrails: the reviewer asks for read-only mode; the hub applies it per agent.
      const text = await client.callTool('agent_session_create', {
        agent: args.agent,
        prompt: completePrompt(args.prompt),
        workspace: args.workspace,
        ...(args.model ? { model: args.model } : {}),
        mode: args.mode,
      });
      return { content: [{ type: 'text', text: typeof text === 'string' ? text : JSON.stringify(text ?? {}) }] };
    }
    if (name === 'agent_session_create') {
      const created = await client.createSession(
        args.agent,
        completePrompt(args.prompt),
        args.workspace,
        args.model || undefined,
      );
      return { content: [{ type: 'text', text: JSON.stringify(created ?? {}) }] };
    }
    if (name === 'agent_session_status') {
      let status;
      try {
        status = await client.getSessionStatus(args.sessionId);
      } catch {
        const list = await client.listSessions();
        status = list.find((s) => s.sessionId === args.sessionId) || { sessionId: args.sessionId, status: 'completed' };
      }
      return { content: [{ type: 'text', text: JSON.stringify(status ?? {}) }] };
    }
    if (name === 'agent_session_cancel') {
      await client.cancelSession(args.sessionId);
      return { content: [{ type: 'text', text: JSON.stringify({ sessionId: args.sessionId, status: 'cancelled' }) }] };
    }
    if (name === 'agent_session_send') {
      await client.sendInput(args.sessionId, args.message);
      return { content: [{ type: 'text', text: JSON.stringify({ sessionId: args.sessionId, sent: true }) }] };
    }
    if (name === 'agent_session_logs') {
      const page = typeof args.tail === 'number'
        ? await client.getSessionLogTail(args.sessionId, args.tail)
        : await client.getSessionLogs(args.sessionId, args.cursor, args.limit);
      return { content: [{ type: 'text', text: JSON.stringify(page ?? { events: [] }) }] };
    }
    return undefined;
  };
}