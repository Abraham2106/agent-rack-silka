import { withFinishInTurnInstruction } from '../mark.mjs';

/** The finish-in-turn rule for string prompts; non-strings pass through untouched. */
function completePrompt(prompt) {
  return typeof prompt === 'string' ? withFinishInTurnInstruction(prompt) : prompt;
}

/** Adapts the hub client to Code Mode callHub contract. */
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