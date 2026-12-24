import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { resolvePolicySupport } from 'agent-rack/dist/security/policy.js';
import { withFileLock, writeDurableJson } from './lock.mjs';
import { stripSilkaMark } from './mark.mjs';
import { pathKey } from './paths.mjs';
import { followUp } from './rack-conversations.mjs';

/**
 * @typedef {{ id: string }} LaunchSessionLike
 * @typedef {import('agent-rack').AgentMCPServerContext['sessionManager']} SessionManagerLike
 * @typedef {(this: SessionManagerLike, session: LaunchSessionLike & { turnCount: number }, prompt: unknown, resume: unknown) => unknown} TrackRunFn
 * @typedef {{ file: string, binding: string, resume: boolean, sessionId?: string }} LaunchClaim
 * @typedef {{ version?: unknown, binding?: unknown, sessionId?: unknown, turn?: number }} SavedLaunchReceipt
 * @typedef {{ content: Array<{ type: string, text: string }> }} Reply
 */

export const launchTool = 'silka_internal_launch';
export const continueTool = 'silka_internal_continue';
export const conversationTool = 'silka_internal_conversation';
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
/** @param {unknown} value @returns {string} */
const digest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
/** @param {unknown} result @returns {Reply} */
const reply = (result) => ({ content: [{ type: 'text', text: JSON.stringify(result) }] });

/**
 * Rack silently drops a mode its adapter does not know, so name Silka's access
 * the way this agent's transport does (read-only is `plan` for Claude's CLI).
 * @param {import('agent-rack').AgentMCPServerContext} ctx @param {string} agent
 * @param {'read-only'|'workspace-write'} access
 * @returns {{ mode: string | undefined, refused: boolean }} refused: read-only would only be a request in the prompt
 */
export function nativePolicy(ctx, agent, access) {
  const transport = /** @type {Parameters<typeof resolvePolicySupport>[0]} */ (ctx.config.agents[agent]?.transport);
  const { mode, isNativelyEnforced } = resolvePolicySupport(transport, access);
  return { mode, refused: access === 'read-only' && !isNativelyEnforced };
}

/**
 * Rack 0.12.1 calls trackRun after assigning the ID and before starting
 * the worker. Persist at that boundary, not after the transport responds.
 * Never persist prompts, output, credentials, or workspace paths.
 * @param {import('agent-rack').AgentMCPServerContext} ctx @param {string} directory @returns {void}
 */
export function installLaunchReceipts(ctx, directory) {
  const manager = ctx.sessionManager;
  const native = ctx.toolMap.get('agent_session_create');
  if (typeof Reflect.get(manager, 'trackRun') !== 'function' || typeof native?.handler !== 'function') {
    throw new Error('This Agent Rack version cannot record launch receipts.');
  }
  /** @type {AsyncLocalStorage<LaunchClaim>} */
  const storage = new AsyncLocalStorage();
  const trackRun = /** @type {TrackRunFn} */ (Reflect.get(manager, 'trackRun'));
  Reflect.set(manager, 'trackRun', /** @type {TrackRunFn} */ (function (session, prompt, resume) {
    const claim = storage.getStore();
    if (claim && Boolean(resume) === claim.resume) {
      if (claim.sessionId || !uuid.test(session.id)) throw Error('Unexpected launch identity.');
      writeDurableJson(claim.file, { version: 1, binding: claim.binding, sessionId: session.id, ...(resume ? { turn: session.turnCount + 1 } : {}) });
      claim.sessionId = session.id;
    }
    return trackRun.call(this, session, prompt, resume);
  }));
  /**
   * One operation starts at most one process: its receipt is written before the
   * process, and a repeated call only reads it.
   * @param {unknown} operation @param {string} binding @param {boolean} resume
   * @param {(saved: { sessionId: string, turn?: number }) => Reply} replay
   * @param {(claim: LaunchClaim) => Reply | Promise<Reply>} start
   * @returns {Reply | Promise<Reply>}
   */
  function once(operation, binding, resume, replay, start) {
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const file = path.join(directory, /** @type {string} */ (operation) + '.json');
    return withFileLock(file + '.lock', () => {
      /** @type {SavedLaunchReceipt} */
      let saved;
      try { saved = JSON.parse(fs.readFileSync(file, 'utf8')); }
      catch (err) {
        return /** @type {{ code?: unknown } | null | undefined} */ (err)?.code === 'ENOENT' ? start({ file, binding, resume }) : reply({ code: 'E_LAUNCH_UNKNOWN' });
      }
      const { version, sessionId, turn } = saved ?? {};
      return version === 1 && typeof sessionId === 'string' && uuid.test(sessionId) && saved.binding === binding
        ? replay({ sessionId, turn }) : reply({ code: 'E_CONFLICT' });
    });
  }
  /** @type {{ name: string, description: string, inputSchema: Record<string, unknown>, handler: (args: Record<string, unknown>) => Promise<Record<string, unknown>> }} */
  const tool = {
    name: launchTool, description: 'Recover a locally authorized Silka project launch.',
    inputSchema: { type: 'object', properties: {} },
    async handler(args) {
      const { operation, project, agent, workspace, mode, model, prompt, timeoutSeconds } = args;
      if (![operation, project].every((id) => typeof id === 'string' && uuid.test(id))
        || !['read-only', 'workspace-write'].includes(/** @type {string} */ (mode))
        || ![agent, workspace, prompt].every((value) => typeof value === 'string' && value)
        || (model !== undefined && typeof model !== 'string')) return reply({ code: 'E_INPUT' });
      const policy = nativePolicy(ctx, /** @type {string} */ (agent), /** @type {'read-only'|'workspace-write'} */ (mode));
      const payload = { agent, workspace, mode: policy.mode, model, prompt, ...(timeoutSeconds ? { timeoutSeconds } : {}) };
      // Bound to the Silka access, not its translation: older receipts still match.
      const binding = digest([project, agent, pathKey(workspace), mode, model, stripSilkaMark(prompt)]);
      return once(operation, binding, false, ({ sessionId }) => {
        const session = manager.getSession(sessionId);
        return reply({ sessionId, agentId: agent, status: session?.status ?? 'interrupted', reused: true });
      }, claim => {
        if (policy.refused) return reply({ code: 'E_POLICY' });
        // The pinned native handler enters trackRun synchronously. Hold the
        // claim lock through that boundary so concurrent retries cannot spawn.
        const result = storage.run(claim, () => native.handler(payload));
        return Promise.resolve(result).then((value) => claim.sessionId ? /** @type {Reply} */ (value) : reply({ code: 'E_LAUNCH_UNKNOWN' }));
      });
    },
  };
  ctx.toolMap.set(tool.name, tool);
  ctx.toolMap.set(continueTool, { ...tool, name: continueTool, async handler({ operation, project, sessionId, message }) {
    if (![operation, project, sessionId].every(id => typeof id === 'string' && uuid.test(id))
      || typeof message !== 'string' || !message) return reply({ code: 'E_INPUT' });
    const id = /** @type {string} */ (sessionId);
    return once(operation, digest([project, id, stripSilkaMark(message)]), true,
      ({ turn }) => reply({ sessionId: id, turn, status: manager.getSession(id)?.status ?? 'interrupted', reused: true }), claim => {
        try { storage.run(claim, () => manager.sendToSession(id, message)); }
        catch (e) {
          // Rack reopens the session before the receipt exists. Without a process nobody would close it again.
          const session = manager.getSession(id);
          if (!claim.sessionId && session?.status === 'running' && !session.controller.isProcessLive()) session.settle('failed');
          throw e;
        }
        const turn = manager.getSession(id)?.turnCount;
        // A live agent reads the message in the process it already has.
        if (!claim.sessionId) writeDurableJson(claim.file, { version: 1, binding: claim.binding, sessionId: id, turn });
        return reply({ sessionId: id, turn, status: 'running' });
      });
  } });
  ctx.toolMap.set(conversationTool, { ...tool, name: conversationTool,
    handler: async ({ sessionId }) => reply(followUp(manager, String(sessionId)) ?? {}) });
  // These are host-to-host operations, not tools advertised to workers.
}
