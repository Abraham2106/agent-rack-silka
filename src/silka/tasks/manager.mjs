import fs from 'node:fs';
import path from 'node:path';
import { silkaError } from '../codemode/errors.mjs';
import { withFinishInTurnInstruction } from '../mark.mjs';
import { isSessionLimitError, noteSessionCapacity, noteSessionLimit, sessionLimitActive } from './session-capacity.mjs';
import { registerTaskRepo } from './repo-registry.mjs';
import { warnLiveWorktreeBudget } from './disk.mjs';
import { diffSummary, currentCommit, findGitRoot, gitRun } from './git.mjs';
import { RECIPE_FILE, automaticMemoryEnabled, commandsFor, readRecipe, workspaceEnv } from './recipe.mjs';
import {
  copyWorkspaceFiles,
  listWorkspaceRuns,
  runArchiveCommands,
  startWorkspaceRun,
  stopAllWorkspaceRuns,
  stopWorkspaceRun,
} from './workspace.mjs';
import { buildDeliveryCard } from './card.mjs';
import { writeTaskLog, readTaskLogRef } from './log-store.mjs';
import { validateTaskList, normalizeTaskInput } from './model.mjs';
import { loadRouting, resolveRouting } from '../routing.mjs';
import { runAcceptCriteria } from './accept.mjs';
import { buildRepairMessage } from './repair.mjs';
import { allocatePorts, releasePorts, portsEnv } from './ports.mjs';
import {
  getTask,
  mutateTaskStore,
  newTaskId,
  readTaskStore,
  tasksRoot,
  withTaskStore,
  writeTaskStore,
} from './store.mjs';
import { activeWorkStates, canTransition, STATES } from './states.mjs';
import { createTaskWorktree, isValidWorktree, removeTaskWorktree } from './worktree.mjs';
import { silkaSecretDenylist } from './denylist.mjs';
import { assertVerifyDeclared, runVerifyWithEvidence } from './verify.mjs';
import { lockfileHash, runSetupWithEvidence, setupForTask } from './setup.mjs';
import { integrationBlockedReason } from '../integration/blocked.mjs';
import { recordDeliveryMetricIfClosed } from '../metrics/task-close.mjs';
import { deleteSessionNotes } from '../notes.mjs';
import { memoryPrefix, noteTaskFailure, seedMemory } from '../memory.mjs';
import { skillsPrefix } from '../skills.mjs';

export { isSessionLimitError, resetSessionLimitBackoff, SESSION_LIMIT_BACKOFF_MS, sessionLimit } from './session-capacity.mjs';

/**
 * @typedef {import('./store.mjs').TaskRecord} TaskRecord
 * @typedef {import('./store.mjs').TaskStore} TaskStore
 * @typedef {import('./model.mjs').TaskInput} TaskInput
 * @typedef {import('./model.mjs').NormalizedTask} NormalizedTask
 * @typedef {import('../review/inbox.mjs').DeliveryCard} DeliveryCard
 * @typedef {import('../integration/store.mjs').IntegrationEvidenceItem} ManagerEvidenceItem
 * @typedef {import('./hub-call.mjs').HubCallArgs} HubCallArgs
 * @typedef {(name: string, args?: HubCallArgs) => Promise<{ content: Array<{ type: string, text: string }> } | undefined>} CallHubFn
 * @typedef {{ verifyTimeoutMs?: number, maxConcurrentTasks?: number, preferManual?: boolean, [key: string]: unknown }} TaskManagerOptions
 * @typedef {{ manual?: boolean, callHub?: CallHubFn, cause?: string, replaceDiscarded?: boolean, deferStart?: boolean, defaultAgent?: string, defaultModel?: string, log?: (msg: string) => void, jobs?: import('./jobs.mjs').JobRunner, verifyTimeoutMs?: number, [key: string]: unknown }} LaunchOptions
 * @typedef {{ callHub?: CallHubFn, defaultAgent?: string, defaultModel?: string, log?: (msg: string) => void, jobs?: import('./jobs.mjs').JobRunner }} StartPendingSessionsOptions
 * @typedef {{ pid: number, at: number }} StartingBy
 * @typedef {Omit<TaskRecord, 'startingBy'> & { startingBy?: StartingBy }} TaskWithStartingBy
 * @typedef {{ id: string, message: string }} PendingRepair
 * @typedef {{ kind?: string, log?: string, stderr?: string, stdout?: string, paths?: string[], [key: string]: unknown }} MergeFailureDetail
 * @typedef {{ id: string, sessionId: string | null | undefined, state: string | undefined, title: string, workspace: string | null | undefined, worktreePath: string | null | undefined, branch: string | null | undefined, ports: number[], version: number | undefined }} LaunchPayload
 * @typedef {{ role?: string, size?: string, agent?: string, model?: string, rule?: string, agentRule?: string, fallback?: unknown, attempt?: number, [key: string]: unknown }} RoutingInfo
 */

/**
 * @returns {string}
 */
function nowIso() {
  return new Date().toISOString();
}

/**
 * @param {TaskRecord} task
 * @param {string} to
 * @param {string} [cause]
 * @returns {TaskRecord}
 */
function recordTransition(task, to, cause) {
  /** @type {string} */
  const from = /** @type {string} */ (task.state);
  if (!canTransition(from, to)) {
    throw silkaError('E_POLICY', `Invalid transition: ${from} → ${to}`);
  }
  task.state = to;
  task.version = (Number(task.version) || 0) + 1;
  task.transitions = task.transitions || [];
  task.transitions.push({ at: nowIso(), from, to, cause: cause || '' });
  return task;
}

// readTaskStore normalizes the in-memory store (numeric version /
// maxConcurrentTasks, plans default, unknown top-level keys dropped). The
// no-op write guards in setSessionAlive/schedule compare against that
// normalized view, so without this check a legacy or hand-edited
// tasks.json would never be persisted back to canonical form by those
// hot paths. Returns true when the on-disk bytes differ from the
// canonical serialization writeTaskStore would produce (one-time write;
// canonical stores stay write-free).
/**
 * @param {string} repoRoot
 * @param {TaskStore} store
 * @returns {boolean}
 */
function storeFileNeedsNormalization(repoRoot, store) {
  try {
    const raw = fs.readFileSync(path.join(tasksRoot(repoRoot), 'tasks.json'), 'utf8');
    return raw !== `${JSON.stringify(store, null, 2)}\n`;
  } catch {
    return true;
  }
}

/**
 * @param {TaskStore} store
 * @param {TaskRecord} task
 * @returns {boolean}
 */
function depsMerged(store, task) {
  const deps = task.dependsOn || [];
  if (!deps.length) return true;
  return deps.every((depId) => {
    const dep = store.tasks.find((t) => t.id === depId);
    return dep && dep.state === STATES.MERGED;
  });
}

/**
 * @param {TaskStore} store
 * @param {TaskRecord} task
 * @returns {boolean}
 */
function depsDiscarded(store, task) {
  return (task.dependsOn || []).some((depId) => {
    const dep = store.tasks.find((t) => t.id === depId);
    return dep && (dep.state === STATES.DISCARDED || dep.state === STATES.BLOCKED);
  });
}

/**
 * @param {TaskRecord} task
 * @returns {LaunchPayload}
 */
function launchPayload(task) {
  return {
    id: task.id,
    sessionId: task.sessionId,
    state: task.state,
    title: task.title,
    workspace: task.worktreePath,
    worktreePath: task.worktreePath,
    branch: task.branch,
    ports: task.allocatedPorts || [],
    version: task.version,
  };
}

/**
 * @param {{ title: string, deliver?: string, scope?: string[], prompt?: string }} task
 * @returns {string}
 */
export function agentPrompt(task) {
  const body = [
    task.title,
    task.deliver ? `Entregar: ${task.deliver}` : '',
    task.scope?.length ? `Scope: ${task.scope.join(', ')}` : '',
    task.prompt || '',
  ].filter(Boolean).join('\n');
  return body ? withFinishInTurnInstruction(body) : body;
}

/**
 * @param {{ content?: Array<{ type: string, text: string }> } | null | undefined} result
 * @returns {Record<string, unknown>}
 */
function parseHubJson(result) {
  const text = result?.content?.find((item) => item.type === 'text')?.text ?? '';
  try {
    return JSON.parse(text);
  } catch {
    return {};
  }
}

/**
 * I warn the agent when his delivery could not be merged (conflict, verify on main, etc.).
 * @param {MergeFailureDetail | null | undefined} detail
 * @returns {string}
 */
function mergeRepairMessage(detail) {
  const kind = detail?.kind || 'merge';
  const head = kind === 'conflict'
    ? `Your changes conflict with main (files: ${(detail?.paths || []).join(', ') || '?'}).`
    : `Merging your changes into main failed (${kind}).`;
  const body = String(detail?.log || detail?.stderr || '').slice(-4000);
  const how = kind === 'conflict'
    ? 'Run `git rebase main` in this directory, resolve the conflicts and finish the rebase. Do not change branch.'
    : 'Fix your changes against main and resubmit.';
  return [head, how, body]
    .filter(Boolean).join('\n\n');
}

/**
 * Evidence of how the agent's session ended; null if the task does not have a hub session.
 * @param {TaskRecord} task
 * @returns {ManagerEvidenceItem | null}
 */
function sessionEvidence(task) {
  if (!task.sessionId || !task.sessionOutcome) return null;
  const outcome = task.sessionOutcome;
  const ok = outcome === 'completed';
  return {
    kind: 'session',
    ok,
    cmd: '(agent session)',
    detail: ok
      ? 'the session ended well'
      : `The agent's session ended: ${outcome}${task.sessionOutcomeDetail ? ` (${task.sessionOutcomeDetail})` : ''}`,
    outcome,
    sessionId: task.sessionId,
    exitCode: null,
    durationMs: 0,
    ref: null,
  };
}

/**
 * Evidence of delivery: no changed files fail, except allowEmptyDiff.
 * @param {{ files?: string[] } | null | undefined} diff
 * @param {TaskRecord} task
 * @returns {ManagerEvidenceItem}
 */
function diffEvidence(diff, task) {
  const n = (diff?.files || []).length;
  const ok = n > 0 || Boolean(task.allowEmptyDiff);
  return {
    kind: 'diff',
    ok,
    cmd: '(changes in worktree)',
    detail: n > 0
      ? `${n} file(s) changed`
      : (ok ? 'No change (allowEmptyDiff)' : 'the agent did not change any files'),
    files: n,
    exitCode: null,
    durationMs: 0,
    ref: null,
  };
}

/** A start claim is over 10 min even if the process is still alive (e.g. a hanging bridge). */
const START_CLAIM_TTL_MS = 10 * 60_000;

/**
 * @param {number} pid
 * @returns {boolean}
 */
function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (/** @type {{ code?: unknown } | null | undefined} */ (err))?.code === 'EPERM';
  }
}

export class TaskManager {
  /**
   * @param {string} workspace
   * @param {TaskManagerOptions} [opts]
   */
  constructor(workspace, opts = {}) {
    this.workspace = workspace;
    this.repoRoot = findGitRoot(workspace) || workspace;
    this.verifyTimeoutMs = opts.verifyTimeoutMs ?? 120_000;
    this.maxConcurrent = opts.maxConcurrentTasks;
    this.preferManual = opts.preferManual ?? true;
  }

  /**
   * @returns {TaskRecord[]}
   */
  list() {
    return readTaskStore(this.repoRoot).tasks;
  }

  /**
   * @param {string} taskId
   * @returns {DeliveryCard}
   */
  card(taskId) {
    const task = getTask(this.repoRoot, taskId);
    if (!task) throw silkaError('E_NOT_FOUND', `Task not found: ${taskId}`);
    if (!task.card) throw silkaError('E_NOT_FOUND', `The ${taskId} task has not yet been checked.`);
    return /** @type {DeliveryCard} */ (task.card);
  }

  /**
   * @param {TaskInput[]} items
   * @returns {NormalizedTask[]}
   */
  planFromList(items) {
    return validateTaskList(items, { repoRoot: this.repoRoot });
  }

  /**
   * Record the tasks of the plan. An id already used gives E_CONFLICT with a clear message; if the task
   * old is discarded and is ordered `replace` (`--replace-discarded`, `replaceDiscarded`), the old
   * conserva renombrada (`<id>~reemplazada-<n>`with his record) and the id is free.
   * @param {TaskInput[]} specs
   * @param {{ cause?: string, replace?: boolean, manual?: boolean }} [options]
   * @returns {TaskRecord[]}
   */
  registerPlan(specs, { cause, replace = false, manual = true } = {}) {
    const normalized = specs.map((s) => normalizeTaskInput(s, {
      id: /** @type {string} */ (s.id || newTaskId()),
      repoRoot: this.repoRoot,
      strictVerify: true,
    }));
    /** @type {TaskRecord[]} */
    const created = [];
    mutateTaskStore(this.repoRoot, (store) => {
      const seen = new Set();
      for (const spec of normalized) {
        if (seen.has(spec.id)) throw silkaError('E_CONFLICT', `The plan repeats the ${spec.id} id: each task needs an id of its own.`);
        seen.add(spec.id);
        const old = store.tasks.find((t) => t.id === spec.id);
        if (old && old.state === STATES.DISCARDED && replace) {
          let n = 1;
          while (store.tasks.some((t) => t.id === `${spec.id}~reemplazada-${n}`)) n += 1;
          old.id = `${spec.id}~reemplazada-${n}`;
          old.replacedBy = spec.id;
        } else if (old && old.state === STATES.DISCARDED) {
          throw silkaError('E_CONFLICT', `ID ${spec.id} belongs to a discarded task; IDs are not reused automatically. `
            + `Use another ID (for example, ${spec.id}-2) or replace the discarded task: `
            + '`silka task run --replace-discarded` or `replaceDiscarded: true` in silka.launch.');
        } else if (old) {
          throw silkaError('E_CONFLICT', `A task ${spec.id} already exists (state: ${old.state}). Use a different id; `
            + 'only a discarded task can be replaced.');
        }
        const needsDeps = (spec.dependsOn || []).length > 0;
        const row = /** @type {TaskRecord} */ ({
          ...spec,
          // How to start the task when you touch the quota: 'hub' (the supervisor creates the session of the
          // agent) or 'manual' (hand-held turn).
          // who ran away with preferManual, passed the tasks while waiting to work without agent.
          startMode: manual ? 'manual' : 'hub',
          state: needsDeps ? STATES.WAITING_FOR_DEPENDENCIES : STATES.PLANNED,
          version: 1,
          transitions: [{ at: nowIso(), from: null, to: needsDeps ? STATES.WAITING_FOR_DEPENDENCIES : STATES.PLANNED, cause: cause || 'plan' }],
          createdAt: nowIso(),
          sessionAlive: false,
          pendingDiscard: false,
          baseCommit: null,
          worktreePath: null,
          branch: null,
          allocatedPorts: [],
          sessionId: null,
          awaitingHubSession: false,
          card: null,
        });
        store.tasks.push(row);
        created.push({ ...row });
      }
      if (this.maxConcurrent) store.maxConcurrentTasks = this.maxConcurrent;
      return store;
    });
    // Remains of the worktree or the branch of the replaced task should not prevent the creation of new ones.
    if (replace) for (const row of created) removeTaskWorktree(this.repoRoot, row.id);
    return created;
  }

  /**
   * @returns {{ alive: number, limit: number }}
   */
  warnDiskIfNeeded() {
    return warnLiveWorktreeBudget(this.repoRoot);
  }

  /**
   * @param {TaskInput[]} specs
   * @param {LaunchOptions} [opts]
   * @returns {Promise<LaunchPayload[]>}
   */
  async launch(specs, opts = {}) {
    const manual = opts.manual ?? !opts.callHub;
    this.preferManual = manual;
    // agent-memory: the known learners enter only once by workspace; it does not stop the launch.
    if (automaticMemoryEnabled(this.repoRoot)) {
      try { seedMemory(this.repoRoot); } catch { /* la memoria es opcional */ }
    }
    const rows = this.registerPlan(specs, { cause: opts.cause || 'launch', replace: Boolean(opts.replaceDiscarded), manual });
    try { registerTaskRepo(this.repoRoot); } catch { /* the record does not stop the launch */ }
    this.schedule({ manual });
    // BUG-05: with `deferStart` (the bridge and `silka task run`, which speak with a live hub) the launch
    // only records and creates the worktrees; the situp and the session of the agent are made by the supervisor of the
    // The bridge used to make them here, synchronous and between calls to the hub:
    // slow setup was cut off its connection (ECONOMRESET, reproduced with a single hub).
    if (opts.callHub && !opts.deferStart) await this.startPendingSessions(opts);
    return rows.map((t) => launchPayload(getTask(this.repoRoot, t.id) || t));
  }

  /**
   * @param {StartPendingSessionsOptions} [options]
   * @returns {Promise<string[]>}
   */
  async startPendingSessions({ callHub, defaultAgent = 'codex', defaultModel = '', log = () => {}, jobs } = {}) {
    // Only tasks that are still alive: before it started sessions of tasks already discarded.
    /** @type {Set<string | undefined>} */
    const startable = new Set([STATES.PLANNED, STATES.WAITING_FOR_DEPENDENCIES]);
    const pending = this.list().filter((t) => t.awaitingHubSession && t.worktreePath && startable.has(t.state));
    /** @type {string[]} */
    const started = [];
    for (const task of pending) {
      // BUG-05 (found when replicating it): the bridge launch and the hub supervisor started
      // the same task at once (double setup, two sessions of the agent).
      // task before preparing it; if another alive has it claimed, it leaves it.
      if (!this.claimStart(task.id)) continue;
      let keepClaim = false;
      try {
      // BUG-06: an agent is never started on a lost worktree (git would fall on another repo).
      if (!isValidWorktree(task.worktreePath)) {
        this.blockTask(task.id, `worktree missing or damaged: ${task.worktreePath}`);
        log(`[silka] ${task.id} blocked: your worktree is not valid.`);
        continue;
      }
      // BUG-11: in the hub, the setup (e.g. npm install) runs in a separate process; session
      // the agent is created in a later cycle, when the setup is over.
      if (!task.setupDoneAt && jobs) {
        if (!jobs.busy(this.repoRoot, task)) jobs.start('setup', this.repoRoot, task.id);
        keepClaim = true;
        continue;
      }
      // Setup by creating the worktree, before the agent: this is how he works with his dependencies.
      if (!task.setupDoneAt && !this.prepareWorktree(task.id)) {
        log(`[silka] ${task.id}: the setup failed; it is in failed verification.`);
        continue;
      }
      if (sessionLimitActive()) continue;
      // agent-memory: only existing entries from the scope of this task, before the order.
      // Role-skills: skills of the role of the task and its scope, with its own top (never prevent launching).
      const prompt = (automaticMemoryEnabled(this.repoRoot) ? memoryPrefix(this.repoRoot, task.scope) : '')
        + skillsPrefix(this.repoRoot, /** @type {{ taskRole?: string, scope?: never[] }} */ ({ taskRole: task.role, scope: task.scope }))
        + agentPrompt(task);
      if (!prompt.trim()) throw silkaError('E_POLICY', `The ${task.id} task has no prompt.`);
      // model-routing: explicit task, then the .silka/routing.json table, then the default.
      // An invalid table fails this task (it is left in startError) without throwing it with that table.
      const routingOptions = { routing: loadRouting(this.repoRoot), defaultAgent, defaultModel };
      const routing = resolveRouting(task, routingOptions);
      const payload = {
        agent: routing.agent,
        prompt,
        workspace: /** @type {string | undefined} */ (task.worktreePath),
        model: routing.model || undefined,
      };
      const created = parseHubJson(await (/** @type {CallHubFn} */ (callHub))('agent_session_create', payload));
      const sessionId = String(created.sessionId || '');
      if (!sessionId) throw silkaError('E_HUB', `The hub did not return sessionId for ${task.id}.`);
      let orphan = false;
      mutateTaskStore(this.repoRoot, (store) => {
        const row = store.tasks.find((t) => t.id === task.id);
        // It was discarded (or blocked) while the session was being created: that session should not live.
        if (!row || !startable.has(row.state)) {
          orphan = true;
          return store;
        }
        row.sessionId = sessionId;
        // What role, agent and model they ran and why rule (card, FR-MR-03).
        row.routing = routing;
        row.awaitingHubSession = false;
        row.sessionAlive = true;
        delete row.startError;
        delete row.startingBy;
        delete row.sessionOutcome;
        delete row.sessionOutcomeDetail;
        recordTransition(row, STATES.WORKING, 'inicio_sesion_hub');
        return store;
      });
      if (orphan) {
        log(`[silka] ${task.id} changed status while it was starting; its ${sessionId} session is cancelled.`);
        await (/** @type {CallHubFn} */ (callHub))('agent_session_cancel', { sessionId }).catch(() => {});
        continue;
      }
      started.push(task.id);
      noteSessionCapacity(log);
      } catch (err) {
        // A task that does not start does not block others; the reason remains in the task.
        // silkaError returns a flat object ({code, message}), not an Error: without this the log said [object object].
        const msg = err instanceof Error ? err.message : String((/** @type {{ message?: unknown } | null | undefined} */ (err))?.message ?? err);
        const limit = isSessionLimitError(msg);
        if (limit) noteSessionLimit(log, msg);
        const stored = msg.slice(0, 500);
        // Same error as the previous time: not repeated in the log (BUG-10).
        if (!limit && task.startError !== stored) log(`[silka] did not start ${task.id}: ${msg}`);
        if (task.startError !== stored) {
          mutateTaskStore(this.repoRoot, (store) => {
            const row = store.tasks.find((t) => t.id === task.id);
            if (row) row.startError = stored;
            return store;
          });
        }
      } finally {
        if (!keepClaim) this.releaseStart(task.id);
      }
    }
    return started;
  }

  /**
   * It claims to start the task (setup + session) for this process. It fails if another process lives the
   * has claimed less than START_CLAIM_TTL_MS, or if it is no longer pending to start.
   * @param {string} taskId
   * @returns {boolean}
   */
  claimStart(taskId) {
    let ok = false;
    mutateTaskStore(this.repoRoot, (store) => {
      /** @type {TaskWithStartingBy | undefined} */
      const row = /** @type {TaskWithStartingBy | undefined} */ (store.tasks.find((t) => t.id === taskId));
      if (!row || !row.awaitingHubSession) return store;
      const c = row.startingBy;
      if (c && c.pid !== process.pid && processAlive(c.pid) && Date.now() - Number(c.at) < START_CLAIM_TTL_MS) return store;
      if (!c || c.pid !== process.pid) row.startingBy = { pid: process.pid, at: Date.now() };
      ok = true;
      return store;
    });
    return ok;
  }

  /**
   * @param {string} taskId
   * @returns {void}
   */
  releaseStart(taskId) {
    mutateTaskStore(this.repoRoot, (store) => {
      /** @type {TaskWithStartingBy | undefined} */
      const row = /** @type {TaskWithStartingBy | undefined} */ (store.tasks.find((t) => t.id === taskId));
      if (row?.startingBy?.pid === process.pid) delete row.startingBy;
      return store;
    });
  }

  /**
   * It blocks a task with a visible motive (e.g. worktree lost).
   * @param {string} taskId
   * @param {string} reason
   * @returns {void}
   */
  blockTask(taskId, reason) {
    mutateTaskStore(this.repoRoot, (store) => {
      const row = store.tasks.find((t) => t.id === taskId);
      if (!row || row.state === STATES.BLOCKED || !canTransition(/** @type {string} */ (row.state), STATES.BLOCKED)) return store;
      row.blockedReason = reason;
      row.awaitingHubSession = false;
      recordTransition(row, STATES.BLOCKED, 'worktree_invalido');
      return store;
    });
  }

  /**
   * worktree Setup when creating it, before starting the agent. Save the evidence and the
   * log print; check only again if that print changes. If it fails, the task does not
   * start: it is in failed verification with the complete error on its card.
   * @param {string} taskId
   * @returns {boolean}
   */
  prepareWorktree(taskId) {
    const task = getTask(this.repoRoot, taskId);
    if (!task?.worktreePath) return false;
    const { recipe, errors: recipeErrors } = this.recipeFor();
    const sr = recipeErrors.length
      ? {
          ok: false,
          items: [{ kind: 'setup', ok: false, cmd: `${RECIPE_FILE}: ${recipeErrors.join('; ')}`, exitCode: null, durationMs: 0, ref: null }],
          setupRef: null,
          log: '',
        }
      : runSetupWithEvidence(this.repoRoot, taskId, task.worktreePath, this.setupSpecFor(task), {
          timeoutMs: this.verifyTimeoutMs,
          env: this.envFor(task),
          repoRootForLink: this.repoRoot,
          shell: recipe?.shell ?? null,
        });
    const hash = lockfileHash(task.worktreePath);
    if (sr.ok) {
      mutateTaskStore(this.repoRoot, (store) => {
        const row = store.tasks.find((t) => t.id === taskId);
        if (!row) return store;
        row.setupDoneAt = nowIso();
        row.setupLockHash = hash;
        row.setupEvidence = sr.items;
        return store;
      });
      return true;
    }
    const card = buildDeliveryCard(task, {
      diff: diffSummary(/** @type {string} */ (task.worktreePath), /** @type {string} */ (task.baseCommit), { repoRoot: this.repoRoot }),
      evidence: /** @type {Array<{ ok: boolean }>} */ (sr.items),
      verifyRef: sr.setupRef || null,
      agentSays: '',
      verifySource: task.verifySource,
    });
    mutateTaskStore(this.repoRoot, (store) => {
      const row = store.tasks.find((t) => t.id === taskId);
      if (!row || !canTransition(/** @type {string} */ (row.state), STATES.VERIFICATION_FAILED)) return store;
      row.card = card;
      row.setupEvidence = sr.items;
      row.awaitingHubSession = false;
      row.startError = `setup failed: ${(/** @type {Array<Record<string, unknown>>} */ (sr.items).find((i) => !i.ok)?.cmd) || 'no details'}`;
      recordTransition(row, STATES.VERIFICATION_FAILED, 'setup_fallido');
      return store;
    });
    recordDeliveryMetricIfClosed(this.repoRoot, taskId);
    // agent-memory: the failed file records its cause; the learning is pending (not injected).
    if (automaticMemoryEnabled(this.repoRoot)) noteTaskFailure(this.repoRoot, task, `setup failed: ${/** @type {Array<Record<string, unknown>>} */ (sr.items).find((i) => !i.ok)?.cmd || 'no details'}`);
    return false;
  }

  /**
   * @param {string} taskId
   * @param {string} to
   * @param {string} [cause]
   * @returns {TaskRecord | null}
   */
  transition(taskId, to, cause) {
    mutateTaskStore(this.repoRoot, (store) => {
      const task = store.tasks.find((t) => t.id === taskId);
      if (!task) throw silkaError('E_NOT_FOUND', `Task not found: ${taskId}`);
      recordTransition(task, to, cause);
      return store;
    });
    return getTask(this.repoRoot, taskId);
  }

  /**
   * @param {string} taskId
   * @param {boolean} alive
   * @returns {void}
   */
  setSessionAlive(taskId, alive) {
    withTaskStore(this.repoRoot, (store) => {
      const task = store.tasks.find((t) => t.id === taskId);
      if (!task) throw silkaError('E_NOT_FOUND', `Task not found: ${taskId}`);
      const next = Boolean(alive);
      if (task.sessionAlive === next
          && !storeFileNeedsNormalization(this.repoRoot, store)) return;
      task.sessionAlive = next;
      writeTaskStore(this.repoRoot, store);
    });
  }

  /**
   * BUG-09: save how the agent's session ended (completed, failed, cancelled or
   * Only while the task is working: it is the data of that turn.
   * @param {string} taskId
   * @param {string} outcome
   * @param {string} [detail]
   * @returns {void}
   */
  recordSessionOutcome(taskId, outcome, detail = '') {
    mutateTaskStore(this.repoRoot, (store) => {
      const row = store.tasks.find((t) => t.id === taskId);
      if (!row || row.state !== STATES.WORKING) return store;
      row.sessionOutcome = String(outcome || 'desaparecida');
      if (detail) row.sessionOutcomeDetail = String(detail).slice(0, 300);
      else delete row.sessionOutcomeDetail;
      return store;
    });
  }

  /**
   * @param {{ manual?: boolean }} [options]
   * @returns {string[]}
   */
  schedule({ manual = false } = {}) {
    /** @type {string[]} */
    const started = [];
    /** @type {Array<{ id: string, ports: number, manual: boolean }>} */
    const pickList = [];
    withTaskStore(this.repoRoot, (store) => {
      const limit = this.maxConcurrent ?? store.maxConcurrentTasks ?? 5;
      const activeStates = activeWorkStates();
      let active = store.tasks.filter((task) => activeStates.has(/** @type {string} */ (task.state))).length;
      let changed = false;
      /**
       * @param {TaskRecord} task
       * @param {string} reason
       * @param {string} cause
       * @returns {void}
       */
      const block = (task, reason, cause) => {
        if (activeStates.has(/** @type {string} */ (task.state))) active -= 1;
        task.blockedReason = reason;
        recordTransition(task, STATES.BLOCKED, cause);
        changed = true;
      };
      for (const task of store.tasks) {
        if (active + pickList.length >= limit) break;
        if (task.state === STATES.BLOCKED || task.state === STATES.DISCARDED) continue;
        if (task.worktreePath) continue;
        if (depsDiscarded(store, task)) {
          block(task, 'A dependency was discarded', 'dependencia_descartada');
          continue;
        }
        const waveBlock = integrationBlockedReason(this.repoRoot, task);
        if (waveBlock) {
          if (task.state !== STATES.BLOCKED) {
            block(task, waveBlock, 'oleada_integración');
          }
          continue;
        }
        const waiting = task.state === STATES.WAITING_FOR_DEPENDENCIES || task.state === STATES.PLANNED;
        if (!waiting) continue;
        if ((task.dependsOn || []).length && !depsMerged(store, task)) continue;
        pickList.push({ id: task.id, ports: task.ports, manual: task.startMode ? task.startMode === 'manual' : manual });
      }
      if (changed || storeFileNeedsNormalization(this.repoRoot, store)) {
        writeTaskStore(this.repoRoot, store);
      }
    });

    for (const pick of pickList) {
      const baseCommit = currentCommit(this.repoRoot);
      const wt = createTaskWorktree(this.repoRoot, pick.id, baseCommit, { denylist: silkaSecretDenylist() });
      // FR-TK-13 / FR-TK-14: with a prescription, the unversioned ones are copied and the range of ports is reserved.
      const { recipe } = this.recipeFor();
      if (recipe) copyWorkspaceFiles(this.repoRoot, wt.worktreePath, recipe);
      const portCount = pick.ports > 0 ? pick.ports : (recipe ? recipe.ports : 0);
      const ports = portCount > 0 ? allocatePorts(this.repoRoot, pick.id, portCount) : [];
      mutateTaskStore(this.repoRoot, (store) => {
        const task = store.tasks.find((t) => t.id === pick.id);
        if (!task) return store;
        task.baseCommit = wt.baseCommit;
        task.worktreePath = wt.worktreePath;
        task.branch = wt.branch;
        task.allocatedPorts = ports;
        if (pick.manual) {
          recordTransition(task, STATES.WORKING, 'inicio_worktree');
        } else {
          task.awaitingHubSession = true;
        }
        started.push(task.id);
        return store;
      });
    }
    this.warnDiskIfNeeded();
    return started;
  }

  /**
   * @param {string} taskId
   * @returns {Record<string, string>}
   */
  portsEnvFor(taskId) {
    const task = getTask(this.repoRoot, taskId);
    return portsEnv(task?.allocatedPorts);
  }

  /**
   * silka.json of the repo (FR-TK-12). `recipe` is null if there is no file or if it is not valid.
   * @returns {ReturnType<typeof readRecipe>}
   */
  recipeFor() {
    return readRecipe(this.repoRoot);
  }

  /**
   * Stup of the task: the recipe if you declare it for this platform; if not, the usual.
   * @param {TaskRecord} task
   * @returns {import('./setup.mjs').SetupSpec}
   */
  setupSpecFor(task) {
    const { recipe } = this.recipeFor();
    if (recipe?.setup != null) {
      return { mode: 'install', commands: commandsFor(recipe.setup), source: 'declarado' };
    }
    return setupForTask(task, this.repoRoot);
  }

  /**
   * Tasks environment variables (FR-TK-14): ports and SILKA_* for setup, run, verify and agent.
   * @param {TaskRecord | null | undefined} task
   * @returns {Record<string, string>}
   */
  envFor(task) {
    const ports = task?.allocatedPorts || [];
    const branch = gitRun(this.repoRoot, ['symbolic-ref', '--short', '-q', 'HEAD'], { repoRoot: this.repoRoot });
    return {
      ...portsEnv(ports),
      ...workspaceEnv({
        taskId: task?.id,
        worktreePath: /** @type {string | undefined} */ (task?.worktreePath),
        rootPath: this.repoRoot,
        workspaceName: path.basename(path.resolve(this.repoRoot)),
        defaultBranch: branch.ok && branch.stdout.trim() ? branch.stdout.trim() : 'main',
        ports,
      }),
    };
  }

  /**
   * `silka workspace run <task> <name>`: launches a `run` command from the recipe in the worktree.
   * @param {string} taskId
   * @param {string} name
   * @returns {import('./workspace.mjs').RunState}
   */
  startTaskRun(taskId, name) {
    const task = getTask(this.repoRoot, taskId);
    if (!task?.worktreePath) throw silkaError('E_POLICY', `The ${taskId} task does not have worktree.`);
    const { recipe } = this.recipeFor();
    if (!recipe) throw silkaError('E_POLICY', `There is no ${RECIPE_FILE} valid on the repo.`);
    if (!Object.prototype.hasOwnProperty.call(recipe.run, name)) {
      throw silkaError('E_NOT_FOUND', `The recipe does not define the run "${name}."`);
    }
    const command = commandsFor(recipe.run[name]).join(' && ');
    if (!command) throw silkaError('E_POLICY', `The run "${name}" has no command for this platform.`);
    return startWorkspaceRun({
      repoRoot: this.repoRoot,
      wt: task.worktreePath,
      name,
      command,
      shell: recipe.shell,
      env: this.envFor(task),
      runMode: recipe.runMode,
    });
  }

  /**
   * `silka workspace stop <task> [name]`: Stop one or all of the task runs.
   * @param {string} taskId
   * @param {string | null} [name]
   * @returns {import('./workspace.mjs').StopRunResult[]}
   */
  stopTaskRun(taskId, name = null) {
    const task = getTask(this.repoRoot, taskId);
    if (!task?.worktreePath) throw silkaError('E_POLICY', `The ${taskId} task does not have worktree.`);
    const ports = task.allocatedPorts || [];
    if (name) return [stopWorkspaceRun(task.worktreePath, name, { ports })];
    return stopAllWorkspaceRuns(task.worktreePath, { ports });
  }

  /**
   * @param {string} taskId
   * @returns {Array<import('./workspace.mjs').RunState & { alive: boolean }>}
   */
  listTaskRuns(taskId) {
    const task = getTask(this.repoRoot, taskId);
    return task?.worktreePath ? listWorkspaceRuns(task.worktreePath) : [];
  }

  /**
   * `archive` of the task (FR-TK-15): stop the process tree of your runs, run the `archive`
   * from the recipe and only then remove the worktree and release the ports.
   * @param {string} taskId
   * @returns {{ taskId: string, stops: import('./workspace.mjs').StopRunResult[], archive: Array<{ cmd: string, ok: boolean, exitCode: number | null }>, worktreeRemoved: boolean }}
   */
  archiveTaskWorkspace(taskId) {
    const task = getTask(this.repoRoot, taskId);
    if (!task) throw silkaError('E_NOT_FOUND', `Task not found: ${taskId}`);
    if (task.sessionAlive) throw silkaError('E_POLICY', `The ${taskId} task has a living session; it is not archived.`);
    const wt = task.worktreePath;
    const { recipe } = this.recipeFor();
    const stops = wt ? stopAllWorkspaceRuns(wt, { ports: task.allocatedPorts || [] }) : [];
    // SECFIX F7: cleanup runs whether the archive commands succeed, return
    // failures, or throw (e.g. a typed E_TASK_INVALID from the spawn seam);
    // the error still propagates to the caller after cleanup.
    /** @type {Array<{ cmd: string, ok: boolean, exitCode: number | null }>} */
    let archive;
    try {
      archive = wt && recipe
        ? runArchiveCommands(wt, commandsFor(recipe.archive), { shell: recipe.shell, env: this.envFor(task) })
        : [];
    } finally {
      this.cleanupTask(taskId);
    }
    return { taskId, stops, archive, worktreeRemoved: !wt || !fs.existsSync(wt) };
  }

  /**
   * @param {string} taskId
   * @param {(worktreePath: string | null | undefined, env: Record<string, string>) => Promise<unknown> | unknown} workFn
   * @param {{ agentNotes?: string }} [options]
   * @returns {Promise<unknown>}
   */
  async runAgentTurn(taskId, workFn, { agentNotes } = {}) {
    const task = getTask(this.repoRoot, taskId);
    if (!task) throw silkaError('E_NOT_FOUND', `Task not found: ${taskId}`);
    if (task.state !== STATES.WORKING && task.state !== STATES.REJECTED) {
      throw silkaError('E_POLICY', `The ${taskId} task is not at work (status: ${task.state}).`);
    }
    if (task.state === STATES.REJECTED) {
      this.transition(taskId, STATES.WORKING, 'rechazo_reanuda');
    }
    this.setSessionAlive(taskId, true);
    try {
      await workFn(task.worktreePath, this.envFor(task));
    } finally {
      this.setSessionAlive(taskId, false);
    }
    return this.finishAgentTurn(taskId, { agentNotes });
  }

  /**
   * Can the turn be closed (verify and build the card) now that the session is over?
   * @param {string} taskId
   * @returns {boolean}
   */
  needsFinishAfterSession(taskId) {
    const task = getTask(this.repoRoot, taskId);
    if (!task) return false;
    if (task.state === STATES.READY_FOR_REVIEW || task.state === STATES.VERIFICATION_FAILED) return false;
    if (task.state === STATES.REPAIRING && !task.pendingRepair) return false;
    if (task.sessionAlive) return false;
    if (task.state === STATES.VERIFYING && task.card) return false;
    return task.state === STATES.WORKING || task.state === STATES.VERIFYING;
  }

  /**
   * @param {string} taskId
   * @param {{ agentNotes?: string, jobs?: import('./jobs.mjs').JobRunner }} [options]
   * @returns {boolean}
   */
  tryFinishAfterSession(taskId, { agentNotes, jobs } = {}) {
    if (!this.needsFinishAfterSession(taskId)) return false;
    if (jobs) {
      // BUG-11: in the hub, verify runs in a separate process; the card arrives in another cycle.
      /** @type {TaskRecord} */
      const task = /** @type {TaskRecord} */ (getTask(this.repoRoot, taskId));
      if (jobs.busy(this.repoRoot, task)) return false;
      return jobs.start('verify', this.repoRoot, taskId);
    }
    this.finishAgentTurn(taskId, { agentNotes });
    return true;
  }

  /**
   * @param {string} taskId
   * @param {{ agentNotes?: string, force?: boolean }} [opts]
   * @returns {unknown}
   */
  verifyTask(taskId, opts = {}) {
    const task = getTask(this.repoRoot, taskId);
    if (!task) throw silkaError('E_NOT_FOUND', `Task not found: ${taskId}`);
    if (task.sessionAlive) {
      throw silkaError('E_POLICY', 'The agent\'s session is still alive; cancel before checking.');
    }
    if (task.state === STATES.READY_FOR_REVIEW || task.state === STATES.VERIFICATION_FAILED) return task.card;
    return this.finishAgentTurn(taskId, { agentNotes: opts.agentNotes, force: opts.force });
  }

  /**
   * @param {string} taskId
   * @param {{ agentNotes?: string, force?: boolean }} [options]
   * @returns {unknown}
   */
  finishAgentTurn(taskId, { agentNotes, force } = {}) {
    const task = getTask(this.repoRoot, taskId);
    if (!task?.worktreePath) throw silkaError('E_POLICY', 'The task does not have worktree.');
    if (!force && (task.state === STATES.READY_FOR_REVIEW || task.state === STATES.VERIFICATION_FAILED)) return task.card;

    let runVerify = false;
    /** @type {string | null} */
    let exhaustedVerificationReason = null;
    mutateTaskStore(this.repoRoot, (store) => {
      const row = store.tasks.find((t) => t.id === taskId);
      if (!row) return store;
      if (!force && (row.state === STATES.READY_FOR_REVIEW || row.state === STATES.VERIFICATION_FAILED)) return store;
      if (row.state === STATES.VERIFYING && row.card) return store;
      if (row.state === STATES.VERIFYING) {
        runVerify = true;
        return store;
      }
      if (row.state !== STATES.WORKING) return store;
      recordTransition(row, STATES.VERIFYING, 'fin_turno_agente');
      row.verifyStartedAt = new Date().toISOString();
      row.sessionAlive = false;
      runVerify = true;
      return store;
    });
    const current = getTask(this.repoRoot, taskId);
    if (!runVerify || !current) return current?.card;

    const verifyCmds = assertVerifyDeclared(current.verify, { allowNoVerify: current.allowNoVerify });
    const env = this.envFor(current);
    /** @type {ManagerEvidenceItem[]} */
    let evidence = [];
    let verifyRef = writeTaskLog(this.repoRoot, taskId, 'verify', '');
    let allOk = true;

    // BUG-06: a lost worktree is never verified (the commands would run on another repo).
    const worktreeOk = isValidWorktree(current.worktreePath);
    // Without valid worktree, git would run on another repo: empty diff.
    const diff = worktreeOk
      ? diffSummary(/** @type {string} */ (current.worktreePath), /** @type {string} */ (current.baseCommit), { repoRoot: this.repoRoot })
      : { files: [], added: 0, removed: 0, statText: '' };

    // BUG-09: first the card was "pass" with the session down and without a single change, because only
    // look at the verify (and `npm test` passes over an intact worktree). Now they also tell how
    // the session is over and there is diff; if any fails, check it or run.
    const sessionItem = sessionEvidence(current);
    if (sessionItem) evidence.push(sessionItem);
    if (worktreeOk) evidence.push(diffEvidence(diff, current));
    const preOk = evidence.every((e) => e.ok);
    const sessionOk = !sessionItem || sessionItem.ok;
    allOk = preOk;

    if (!worktreeOk) {
      evidence.push({
        kind: 'setup',
        ok: false,
        cmd: '(worktree test)',
        detail: `worktree missing or damaged: ${current.worktreePath}; not verified outside`,
        exitCode: null,
        durationMs: 0,
        ref: null,
      });
      allOk = false;
    } else if (!preOk) {
      // Fallen or no change session: no delivery to be verified; no setup is run or checked.
    } else if (current.setupDoneAt && current.setupLockHash === lockfileHash(/** @type {string} */ (current.worktreePath))) {
      // Setup made when creating the worktree and the lockfile did not change: it is not repeated.
      evidence.push({ kind: 'setup', ok: true, cmd: '(setup at worktree creation; lockfile unchanged)', exitCode: 0, durationMs: 0, ref: null });
    } else {
      const setupSpec = this.setupSpecFor(current);
      const sr = runSetupWithEvidence(this.repoRoot, taskId, /** @type {string} */ (current.worktreePath), setupSpec, {
        timeoutMs: this.verifyTimeoutMs,
        env,
        repoRootForLink: this.repoRoot,
        shell: this.recipeFor().recipe?.shell ?? null,
      });
      evidence = evidence.concat(/** @type {ManagerEvidenceItem[]} */ (sr.items));
      allOk = allOk && sr.ok;
    }

    if (allOk && verifyCmds.length) {
      const vr = runVerifyWithEvidence(this.repoRoot, taskId, /** @type {string} */ (current.worktreePath), verifyCmds, {
        timeoutMs: this.verifyTimeoutMs,
        env,
        shell: this.recipeFor().recipe?.shell ?? null,
      });
      // It adds to the setup (before the overwriting and the card lost the setup).
      evidence = evidence.concat(/** @type {ManagerEvidenceItem[]} */ (vr.items));
      verifyRef = /** @type {string} */ (vr.verifyRef);
      allOk = allOk && vr.ok;
    }
    if (allOk && (current.accept || []).length) {
      const ar = runAcceptCriteria(this.repoRoot, taskId, /** @type {string} */ (current.worktreePath), current.accept, {
        timeoutMs: this.verifyTimeoutMs,
        env,
      });
      evidence = evidence.concat(/** @type {ManagerEvidenceItem[]} */ (ar.items));
      allOk = allOk && ar.ok;
    }
    const card = buildDeliveryCard(current, {
      diff,
      evidence,
      verifyRef,
      agentSays: agentNotes,
      verifySource: current.verifySource,
    });
    mutateTaskStore(this.repoRoot, (store) => {
      const row = store.tasks.find((t) => t.id === taskId);
      if (!row) return store;
      row.card = card;
      delete row.verifyStartedAt;
      if (row.state === STATES.VERIFYING) {
        if (allOk) {
          recordTransition(row, STATES.READY_FOR_REVIEW, 'verify_ok');
        } else {
          const maxRepairs = Number.isInteger(row.maxRepairs) ? row.maxRepairs : 2;
          const repairs = Number(row.repairCount) || 0;
          // A session that failed, was cancelled or disappeared does not resume by itself: the human decides.
          if (sessionOk && repairs < maxRepairs && row.sessionId) {
            const repairId = `${row.id}-repair-${repairs + 1}`;
            const enriched = evidence.map((e) => {
              if (e.ref && !e.ok) {
                try {
                  return { ...e, logSnippet: readTaskLogRef(e.ref, this.repoRoot) };
                } catch {
                  return e;
                }
              }
              return e;
            });
            row.pendingRepair = {
              id: repairId,
              message: buildRepairMessage({ evidence: /** @type {import('./repair.mjs').RepairEvidence[]} */ (enriched), verifyRef }),
            };
            recordTransition(row, STATES.REPAIRING, 'verify_falló');
          } else {
            recordTransition(row, STATES.VERIFICATION_FAILED, 'verify_agotado');
            exhaustedVerificationReason = evidence.find((e) => e && !e.ok)?.cmd || 'verification failed';
          }
        }
      }
      return store;
    });
    recordDeliveryMetricIfClosed(this.repoRoot, taskId);
    // agent-memory: out of the store writing (same lock); never launches.
    if (exhaustedVerificationReason && automaticMemoryEnabled(this.repoRoot)) noteTaskFailure(this.repoRoot, task, `Verification retries exhausted: ${exhaustedVerificationReason}`);
    return card;
  }

  /**
   * Dispatch repair to the same session (idempotent if the hub restarts).
   * @param {{ callHub?: CallHubFn, log?: (msg: string) => void }} [options]
   * @returns {Promise<number>}
   */
  async dispatchPendingRepairs({ callHub, log = () => {} } = {}) {
    if (!callHub) return 0;
    let n = 0;
    for (const task of this.list()) {
      /** @type {PendingRepair | undefined} */
      const pr = /** @type {PendingRepair | undefined} */ (task.pendingRepair);
      if (!pr?.message || !task.sessionId) continue;
      if (task.repairDispatchId === pr.id) continue;
      // BUG-06: Without worktree valid, resume the agent would leave him working on another repo.
      if (!isValidWorktree(task.worktreePath)) {
        this.blockTask(task.id, `worktree missing or damaged: ${task.worktreePath}`);
        continue;
      }
      // Resuming the session also counts for the agent-rack (BUG-10) cap.
      if (sessionLimitActive()) continue;
      try {
        await callHub('agent_session_send', { sessionId: task.sessionId, message: pr.message });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (!isSessionLimitError(msg)) throw err;
        noteSessionLimit(log, msg);
        continue;
      }
      mutateTaskStore(this.repoRoot, (store) => {
        const row = store.tasks.find((t) => t.id === task.id);
        if (!row?.pendingRepair || row.repairDispatchId === pr.id) return store;
        row.repairDispatchId = pr.id;
        row.repairCount = (Number(row.repairCount) || 0) + 1;
        delete row.pendingRepair;
        delete row.sessionOutcome;
        delete row.sessionOutcomeDetail;
        recordTransition(row, STATES.WORKING, 'reparación_auto');
        row.sessionAlive = true;
        return store;
      });
      n += 1;
    }
    return n;
  }

  /**
   * @param {string} taskId
   * @param {string} [cause]
   * @returns {TaskRecord | null}
   */
  markMerged(taskId, cause = 'mezcla') {
    const task = getTask(this.repoRoot, taskId);
    if (!task) throw silkaError('E_NOT_FOUND', `Task not found: ${taskId}`);
    if (task.sessionAlive) {
      throw silkaError('E_POLICY', 'Cannot merge while the session is still active.');
    }
    /** @type {TaskRecord} */
    const cur = /** @type {TaskRecord} */ (getTask(this.repoRoot, taskId));
    if (cur.state === STATES.READY_FOR_REVIEW) {
      this.transition(taskId, STATES.APPROVED, 'aprobación_previa_mezcla');
      this.transition(taskId, STATES.QUEUED_FOR_MERGE, 'cola_mezcla');
    }
    this.transition(taskId, STATES.MERGED, cause);
    this.cleanupTask(taskId);
    this.schedule({ manual: this.preferManual });
    return getTask(this.repoRoot, taskId);
  }

  /**
   * @param {string} taskId
   * @param {string} [cause]
   * @returns {TaskRecord | null}
   */
  completeMerge(taskId, cause = 'cola_mezcla_ok') {
    const task = getTask(this.repoRoot, taskId);
    if (!task) throw silkaError('E_NOT_FOUND', `Task not found: ${taskId}`);
    if (task.state !== STATES.QUEUED_FOR_MERGE) {
      throw silkaError('E_POLICY', `completeMerge requires en_cola_mezcla (state: ${task.state}).`);
    }
    this.transition(taskId, STATES.MERGED, cause);
    this.cleanupTask(taskId);
    this.schedule({ manual: this.preferManual });
    return getTask(this.repoRoot, taskId);
  }

  /**
   * @param {string} taskId
   * @param {MergeFailureDetail} detail
   * @param {{ callHub?: CallHubFn }} [options]
   * @returns {TaskRecord | null}
   */
  failMerge(taskId, detail, { callHub: _callHub } = {}) {
    const task = getTask(this.repoRoot, taskId);
    if (!task) throw silkaError('E_NOT_FOUND', `Task not found: ${taskId}`);
    if (task.state !== STATES.QUEUED_FOR_MERGE) return task;
    mutateTaskStore(this.repoRoot, (store) => {
      const row = store.tasks.find((t) => t.id === taskId);
      if (!row || row.state !== STATES.QUEUED_FOR_MERGE) return store;
      row.mergeFailure = detail;
      recordTransition(row, STATES.REPAIRING, 'mezcla_falló');
      // The merge runs in a separate process without connection to the hub: instead of sending the warning to the
      // from there, it remains as repair pending and the task supervisor has sent it
      // (send the message and the task back to work; when it is finished it is verified again).
      const maxRepairs = Number.isInteger(row.maxRepairs) ? row.maxRepairs : 2;
      const repairs = Number(row.repairCount) || 0;
      if (row.sessionId && repairs < maxRepairs) {
        row.pendingRepair = { id: `${row.id}-merge-${repairs + 1}`, message: mergeRepairMessage(detail) };
      }
      return store;
    });
    return getTask(this.repoRoot, taskId);
  }

  /**
   * @param {string} taskId
   * @param {string} [cause]
   * @returns {{ deferred: boolean, worktreeKept: boolean }}
   */
  requestDiscard(taskId, cause = 'descartar') {
    const task = getTask(this.repoRoot, taskId);
    if (!task) throw silkaError('E_NOT_FOUND', `Task not found: ${taskId}`);
    if (task.sessionAlive) {
      mutateTaskStore(this.repoRoot, (store) => {
        /** @type {TaskRecord} */
        const row = /** @type {TaskRecord} */ (store.tasks.find((t) => t.id === taskId));
        row.pendingDiscard = true;
        return store;
      });
      return { deferred: true, worktreeKept: true };
    }
    mutateTaskStore(this.repoRoot, (store) => {
      /** @type {TaskRecord} */
      const row = /** @type {TaskRecord} */ (store.tasks.find((t) => t.id === taskId));
      recordTransition(row, STATES.DISCARDED, cause);
      return store;
    });
    this.cleanupTask(taskId);
    return { deferred: false, worktreeKept: false };
  }

  /**
   * @param {string} taskId
   * @returns {TaskRecord | null}
   */
  finalizePendingDiscard(taskId) {
    const task = getTask(this.repoRoot, taskId);
    if (!task?.pendingDiscard || task.sessionAlive) return task;
    mutateTaskStore(this.repoRoot, (store) => {
      /** @type {TaskRecord} */
      const row = /** @type {TaskRecord} */ (store.tasks.find((t) => t.id === taskId));
      recordTransition(row, STATES.DISCARDED, 'descartar_pendiente');
      row.pendingDiscard = false;
      return store;
    });
    this.cleanupTask(taskId);
    return getTask(this.repoRoot, taskId);
  }

  /**
   * @param {string} taskId
   * @returns {void}
   */
  cleanupTask(taskId) {
    const task = getTask(this.repoRoot, taskId);
    if (!task || task.sessionAlive) return;
    // Merged or discarded task: your session notes no longer serve (FR-SN-03).
    if (task.sessionId) {
      try { deleteSessionNotes(task.sessionId); } catch { /* the notes are volatile: if it fails, the prune collects them */ }
    }
    releasePorts(this.repoRoot, taskId);
    if (task.worktreePath) removeTaskWorktree(this.repoRoot, taskId, task.worktreePath);
    mutateTaskStore(this.repoRoot, (store) => {
      const row = store.tasks.find((t) => t.id === taskId);
      if (row) {
        row.worktreePath = null;
        row.branch = null;
      }
      return store;
    });
  }
}

/**
 * @param {string} workspace
 * @param {TaskManagerOptions} [opts]
 * @returns {TaskManager}
 */
export function createTaskManager(workspace, opts) {
  return new TaskManager(workspace, opts);
}