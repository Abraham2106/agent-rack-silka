import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { resolvePolicySupport } from 'agent-rack/dist/security/policy.js';
import { withFileLock, writeDurableJson } from './lock.mjs';
import { stripSilkaMark } from './mark.mjs';
import { pathKey } from './paths.mjs';

/**
 * @typedef {{ id: string }} LaunchSessionLike
 * @typedef {import('agent-rack').AgentMCPServerContext['sessionManager']} SessionManagerLike
 * @typedef {(this: SessionManagerLike, session: LaunchSessionLike, prompt: unknown, resume: unknown) => unknown} TrackRunFn
 * @typedef {{ file: string, binding: string, sessionId?: string }} LaunchClaim
 * @typedef {{ version?: unknown, binding?: unknown, sessionId?: unknown }} SavedLaunchReceipt
 */

export const launchTool = 'silka_internal_launch';
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
/** @param {unknown} value @returns {string} */
const digest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
/** @param {unknown} result @returns {{ content: Array<{ type: string, text: string }> }} */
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
    if (claim && !resume) {
      if (claim.sessionId || !uuid.test(session.id)) throw Error('Unexpected launch identity.');
      writeDurableJson(claim.file, { version: 1, binding: claim.binding, sessionId: session.id });
      claim.sessionId = session.id;
    }
    return trackRun.call(this, session, prompt, resume);
  }));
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
      fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
      const file = path.join(directory, /** @type {string} */ (operation) + '.json');
      return withFileLock(file + '.lock', () => {
        /** @type {SavedLaunchReceipt} */
        let saved = {};
        let hasReceipt = false;
        try {
          const raw = fs.readFileSync(file, 'utf8');
          hasReceipt = true;
          saved = JSON.parse(raw);
        }
        catch (err) { if (/** @type {{ code?: unknown } | null | undefined} */ (err)?.code !== 'ENOENT') return reply({ code: 'E_LAUNCH_UNKNOWN' }); }
        if (hasReceipt) {
          if (saved?.version !== 1 || !uuid.test(/** @type {string} */ (saved.sessionId ?? '')) || saved.binding !== binding) {
            return reply({ code: 'E_CONFLICT' });
          }
          const session = manager.listSessions().find((s) => s.id === saved.sessionId);
          return reply(session ? { sessionId: session.id, agentId: agent, status: session.status, reused: true }
            : { sessionId: saved.sessionId, agentId: agent, status: 'interrupted', reused: true });
        }
        if (policy.refused) return reply({ code: 'E_POLICY' });
        /** @type {LaunchClaim} */
        const claim = { file, binding };
        // The pinned native handler enters trackRun synchronously. Hold the
        // claim lock through that boundary so concurrent retries cannot spawn.
        const result = storage.run(claim, () => native.handler(payload));
        return Promise.resolve(result).then((value) => {
          if (!claim.sessionId) return reply({ code: 'E_LAUNCH_UNKNOWN' });
          return value;
        });
      });
    },
  };
  ctx.toolMap.set(tool.name, tool);
  // This is a host-to-host operation, not a tool advertised to workers.
}
