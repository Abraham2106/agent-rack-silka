import nodePath from 'node:path';
import { cachedModels, loadModels } from '../models.mjs';
import { isBusy } from '../format.mjs';
import { matchSession } from '../commands.mjs';
import { createMergeService } from '../merge/service.mjs';
import { createIntegrationService } from '../integration/service.mjs';
import { createReviewService } from '../review/service.mjs';
import { auditBlocked, taskScopeViolation } from '../containment.mjs';
import { createTaskManager } from '../tasks/manager.mjs';
import { addMemory, confirmMemory, expireMemory, listMemory, replaceMemory } from '../memory.mjs';
import { planFromFile, planFromList } from '../tasks/plan.mjs';
import { readTaskLogRef } from '../tasks/log-store.mjs';
import { validateApiArgs } from './api-schema.mjs';
import { withFinishInTurnInstruction } from '../mark.mjs';
import { silkaError } from './errors.mjs';
import { getStoredRef } from './output-store.mjs';
import { getContextRef } from '../context/ref-store.mjs';
import { aggregateAgentStats } from '../metrics/stats.mjs';
import { enrichWaitCard } from './wait-result.mjs';

/** @typedef {{workspace: string, callHub: import('./bridge-context.mjs').HubCaller, callBridgeTool: import('./bridge-context.mjs').BridgeToolCaller, listSessions: () => Promise<import('./bridge-context.mjs').SessionSummary[]>, ownTaskId?: string}} ApiDispatcherContext */
/** @typedef {(path: string[], args: unknown[]) => Promise<unknown>} DispatchFn */
/** @typedef {{status?: string, [key: string]: unknown}} SessionCardLike */
/** @typedef {{isolate?: string, workspace?: string, maxConcurrentTasks?: number, agent?: string, model?: string, mode?: string, timeoutSeconds?: number, replaceDiscarded?: boolean, [key: string]: unknown}} LaunchOpts */
/** @typedef {{prompt?: unknown, title?: unknown, agent?: string, workspace?: string, model?: string, [key: string]: unknown}} TaskLike */

/**
 * @param {number} ms
 * @returns {Promise<void>}
 */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * @param {unknown} result
 * @returns {string}
 */
function hubText(result) {
  const hubResult = /** @type {import('./bridge-context.mjs').HubToolResult | null | undefined} */ (result);
  const text = hubResult?.content?.find((item) => item.type === 'text')?.text ?? '';
  if (hubResult?.isError) throw silkaError('E_HUB', text || 'The hub returned an error.');
  return text;
}

/**
 * @param {string} text
 * @returns {unknown}
 */
function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/**
 * @param {import('./bridge-context.mjs').HubCaller} callHub
 * @param {string} sessionId
 * @returns {Promise<import('./wait-result.mjs').AgentEvent[]>}
 */
async function sessionLogEvents(callHub, sessionId) {
  try {
    const page = /** @type {{events?: unknown} | null | undefined} */ (parseJson(hubText(await callHub('agent_session_logs', { sessionId, tail: 2000 }))));
    return Array.isArray(page?.events) ? /** @type {import('./wait-result.mjs').AgentEvent[]} */ (page.events) : [];
  } catch {
    return [];
  }
}

/**
 * @param {ApiDispatcherContext} ctx
 * @param {string} sessionId
 * @param {SessionCardLike} card
 * @returns {Promise<Record<string, unknown> & {turn: number, lastMessage: string, noText: boolean}>}
 */
async function finishWaitCard(ctx, sessionId, card) {
  const events = await sessionLogEvents(ctx.callHub, sessionId);
  return enrichWaitCard(card, events);
}

/**
 * @param {unknown} planOrTask
 * @returns {unknown[]}
 */
function normalizeTasks(planOrTask) {
  return Array.isArray(planOrTask) ? planOrTask : [planOrTask];
}

/**
 * @param {{prompt?: unknown, title?: unknown}} task
 * @returns {string}
 */
function taskPrompt(task) {
  return String(task.prompt || task.title || '').trim();
}

/**
 * @param {ApiDispatcherContext} ctx
 * @returns {DispatchFn}
 */
export function createApiDispatcher(ctx) {
  /**
   * @param {string[]} path
   * @param {unknown[]} args
   * @returns {Promise<unknown>}
   */
  async function dispatchApi(path, args) {
    const method = path.join('.');
    const validated = validateApiArgs(path, args);
    // SEC-16: a task only touches its own state; the attempt is audited and the manager is informed.
    const violation = taskScopeViolation(method, validated, ctx.ownTaskId);
    if (violation) {
      auditBlocked({ taskId: ctx.ownTaskId, action: `codemode ${method}`, rule: 'SEC-16', message: violation });
      throw silkaError('E_POLICY', violation);
    }

    if (method === 'get') {
      const ref = validated[0];
      if (String(ref).startsWith('log:')) {
        return readTaskLogRef(String(ref), ctx.workspace);
      }
      if (String(ref).startsWith('ctx:')) {
        return getContextRef(String(ref), ctx.workspace);
      }
      return getStoredRef(ref);
    }

    if (method === 'plan.fromFile') {
      const ws = nodePath.resolve(ctx.workspace);
      return planFromFile(String(validated[0]), ws);
    }

    if (method === 'plan.fromList') {
      return planFromList(/** @type {import('../tasks/model.mjs').TaskInput[]} */ (validated[0]), nodePath.resolve(ctx.workspace));
    }

    if (method === 'card') {
      const mgr = createTaskManager(ctx.workspace);
      return mgr.card(/** @type {string} */ (validated[0]));
    }

    if (method.startsWith('workspace.')) {
      const mgr = createTaskManager(ctx.workspace);
      const [taskId, name] = validated;
      if (method === 'workspace.run') return mgr.startTaskRun(/** @type {string} */ (taskId), /** @type {string} */ (name));
      if (method === 'workspace.stop') return mgr.stopTaskRun(/** @type {string} */ (taskId), /** @type {null} */ (name ?? null));
      if (method === 'workspace.runs') return mgr.listTaskRuns(/** @type {string} */ (taskId));
      if (method === 'workspace.archive') return mgr.archiveTaskWorkspace(/** @type {string} */ (taskId));
      throw silkaError('E_NOT_FOUND', `Method not available: ${method}`);
    }

    if (method === 'launch') {
      const [planOrTask, rawOpts = {}] = validated;
      const opts = /** @type {LaunchOpts} */ (rawOpts);
      const tasks = normalizeTasks(planOrTask);
      if (opts.isolate === 'worktree') {
        const ws = nodePath.resolve(opts.workspace || ctx.workspace);
        const mgr = createTaskManager(ws, {
          maxConcurrentTasks: opts.maxConcurrentTasks,
          preferManual: false,
        });
        return mgr.launch(/** @type {import('../tasks/model.mjs').TaskInput[]} */ (tasks), {
          cause: 'codemode',
          callHub: /** @type {import('../review/service.mjs').CallHubFn} */ (ctx.callHub),
          defaultAgent: opts.agent,
          defaultModel: opts.model,
          replaceDiscarded: Boolean(opts.replaceDiscarded),
          // The hub starts setup and session: the bridge is not blocked (BUG-05).
          deferStart: true,
        });
      }
      const launched = [];
      for (const task of tasks) {
        const taskLike = /** @type {TaskLike} */ (task);
        const prompt = taskPrompt(taskLike);
        if (!prompt) throw silkaError('E_POLICY', 'Each task requires a title or prompt.');
        const payload = {
          agent: taskLike.agent || opts.agent || 'codex',
          prompt: withFinishInTurnInstruction(prompt),
          workspace: taskLike.workspace || opts.workspace || ctx.workspace,
          mode: opts.mode,
          model: taskLike.model || opts.model,
          timeoutSeconds: opts.timeoutSeconds,
        };
        const text = hubText(await ctx.callHub('agent_session_create', payload));
        launched.push(parseJson(text));
      }
      return launched.length === 1 ? launched[0] : launched;
    }

    if (method === 'status') {
      const text = hubText(await ctx.callHub('agent_session_status', { sessionId: validated[0] }));
      return parseJson(text);
    }

    if (method === 'cancel') {
      const text = hubText(await ctx.callHub('agent_session_cancel', { sessionId: validated[0] }));
      return parseJson(text);
    }

    if (method === 'wait') {
      const [sessionId, rawOpts = {}] = validated;
      const opts = /** @type {{timeoutSeconds?: number, [key: string]: unknown}} */ (rawOpts);
      const timeoutMs = (Number(opts.timeoutSeconds) > 0 ? Number(opts.timeoutSeconds) : 900) * 1000;
      const started = Date.now();
      while (Date.now() - started < timeoutMs) {
        const card = /** @type {SessionCardLike} */ (await dispatchApi(['status'], [sessionId]));
        if (!isBusy(card?.status)) return finishWaitCard(ctx, String(sessionId), card);
        await sleep(1500);
      }
      throw silkaError('E_LIMIT', 'Tiempo de espera agotado en wait.', { limit: 'timeoutSeconds', value: opts.timeoutSeconds || 900 });
    }

    if (method === 'waitAll') {
      const [rawIds, rawOpts = {}] = validated;
      const ids = /** @type {unknown[]} */ (rawIds);
      const opts = /** @type {{timeoutSeconds?: number, [key: string]: unknown}} */ (rawOpts);
      const timeoutMs = (Number(opts.timeoutSeconds) > 0 ? Number(opts.timeoutSeconds) : 900) * 1000;
      const started = Date.now();
      const pending = new Set(ids.map(String));
      /** @type {Map<string, SessionCardLike>} */
      const out = new Map();
      while (pending.size && Date.now() - started < timeoutMs) {
        for (const id of [...pending]) {
          const card = /** @type {SessionCardLike} */ (await dispatchApi(['status'], [id]));
          out.set(id, card);
          if (!isBusy(card?.status)) pending.delete(id);
        }
        if (pending.size) await sleep(1500);
      }
      if (pending.size) {
        throw silkaError('E_LIMIT', 'Tiempo de espera agotado en waitAll.', { limit: 'timeoutSeconds', value: opts.timeoutSeconds || 900 });
      }
      const cards = await Promise.all(ids.map((id) => finishWaitCard(ctx, String(id), /** @type {SessionCardLike} */ (out.get(String(id))) )));
      return cards;
    }

    if (method === 'send') {
      const [sessionId, text, rawOpts = {}] = validated;
      const opts = /** @type {{now?: boolean, [key: string]: unknown}} */ (rawOpts);
      if (opts.now === true) {
        const sessions = await ctx.listSessions();
        const session = matchSession(sessions, String(sessionId));
        return hubText(await ctx.callBridgeTool('silka_send', {
          sessionId: session.sessionId,
          text,
          now: true,
          workspace: ctx.workspace,
        }));
      }
      return hubText(await ctx.callHub('agent_session_send', { sessionId, message: text }));
    }

    if (method === 'state.summary') {
      const text = await ctx.callBridgeTool('silka_state', { workspace: ctx.workspace });
      return { text: typeof text === 'string' ? text : hubText(text) };
    }
    if (method === 'state.changes') {
      const text = await ctx.callBridgeTool('silka_changes', { workspace: ctx.workspace, since: validated[0] });
      return typeof text === 'string' ? text : hubText(text);
    }
    if (method === 'state.decide') {
      const text = await ctx.callBridgeTool('silka_decide', { workspace: ctx.workspace, text: validated[0] });
      return typeof text === 'string' ? text : hubText(text);
    }

    if (method === 'memory.list') {
      return listMemory(ctx.workspace, (/** @type {{all?: boolean, scope?: string}} */ (validated[0])) || {});
    }
    if (method === 'memory.add') {
      return addMemory(ctx.workspace, { author: 'manager', ...(/** @type {Record<string, unknown>} */ (validated[0])) });
    }
    if (method === 'memory.confirm') {
      return confirmMemory(ctx.workspace, validated[0], { by: 'manager' });
    }
    if (method === 'memory.expire') {
      return expireMemory(ctx.workspace, validated[0], { by: 'manager' });
    }
    if (method === 'memory.replace') {
      return replaceMemory(ctx.workspace, validated[0], String(validated[1]), { by: 'manager' });
    }

    if (method === 'agents.list') {
      const text = hubText(await ctx.callHub('agent_list_available', {}));
      return parseJson(text);
    }

    if (method === 'agents.models') {
      const agent = /** @type {string} */ (validated[0]);
      /** @type {{length?: number, [key: string]: unknown} | unknown[]} */
      let models = cachedModels(agent);
      if (!models?.length) {
        try {
          models = await loadModels(agent, { refresh: false });
        } catch {
          models = [];
        }
      }
      return models;
    }

    if (method === 'review.inbox') {
      const svc = createReviewService(ctx.workspace, { actor: 'manager' });
      return svc.inbox();
    }

    if (method === 'review.approve') {
      const [taskId, opt = {}] = validated;
      const svc = createReviewService(ctx.workspace, { actor: 'manager' });
      return svc.approve(/** @type {string} */ (taskId), /** @type {Record<string, unknown>} */ (opt));
    }

    if (method === 'review.reject') {
      const [taskId, note, opt = {}] = validated;
      const svc = createReviewService(ctx.workspace, {
        actor: 'manager',
        callHub: /** @type {import('../review/service.mjs').CallHubFn} */ (ctx.callHub),
      });
      return svc.reject(/** @type {string} */ (taskId), /** @type {string} */ (note), /** @type {Record<string, unknown>} */ (opt));
    }

    if (method === 'review.discard') {
      const [taskId, opt = {}] = validated;
      const svc = createReviewService(ctx.workspace, { actor: 'manager' });
      return svc.discard(/** @type {string} */ (taskId), /** @type {Record<string, unknown>} */ (opt));
    }

    if (method === 'merge.queue') {
      const svc = createMergeService(ctx.workspace);
      return svc.queue();
    }

    if (method === 'merge.status') {
      const svc = createMergeService(ctx.workspace);
      return svc.status(/** @type {string} */ (validated[0]));
    }

    if (method === 'plan.status') {
      const svc = createIntegrationService(ctx.workspace);
      return svc.planStatus(/** @type {string} */ (validated[0]));
    }

    if (method === 'agents.stats') {
      const agent = validated[0];
      const model = validated[1];
      return aggregateAgentStats(ctx.workspace, { agent: /** @type {string | undefined} */ (agent), model: /** @type {string | undefined} */ (model) });
    }

    throw silkaError('E_NOT_IMPLEMENTED', `Unknown API method: ${method}`);
  }

  return dispatchApi;
}
