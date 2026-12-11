import { silkaError } from '../codemode/errors.mjs';
import { findGitRoot } from '../tasks/git.mjs';
import { createTaskManager } from '../tasks/manager.mjs';
import { canTransition, STATES } from '../tasks/states.mjs';
import { getTask, mutateTaskStore } from '../tasks/store.mjs';
import { appendReviewAudit } from './audit.mjs';
import { inboxItemFromTask, listInbox } from './inbox.mjs';
import { assertCanApprove } from './policy.mjs';
import { assertReviewNotPending } from './auto.mjs';

/**
 * @typedef {import('./inbox.mjs').DeliveryCard} DeliveryCard
 * @typedef {{ action: string, seenVersion: number, at: string, actor: string }} LastReview
 * @typedef {Omit<import('../tasks/store.mjs').TaskRecord, 'card'> & { card?: DeliveryCard | null, lastReview?: LastReview | null, rejectNote?: string }} TaskWithReview
 * @typedef {(name: string, args?: import('../tasks/hub-call.mjs').HubCallArgs) => Promise<{ content: Array<{ type: string, text: string }> } | undefined>} CallHubFn
 * @typedef {{ actor?: string, requireHumanForMedium?: boolean, callHub?: CallHubFn, verifyTimeoutMs?: number, preferManual?: boolean, maxConcurrentTasks?: number, [key: string]: unknown }} ReviewServiceOptions
 * @typedef {{ noop: boolean, task: TaskWithReview | null, state: string | undefined }} ApproveResult
 * @typedef {{ noop: boolean, task: TaskWithReview | null }} RejectResult
 * @typedef {{ noop: boolean, deferred: boolean, worktreeKept: boolean, task?: TaskWithReview | null }} DiscardResult
 * @typedef {{ inbox: () => import('./inbox.mjs').InboxItem[], approve: (taskId: string, options?: { version?: number }) => ApproveResult, reject: (taskId: string, note: string, options?: { version?: number }) => Promise<RejectResult>, discard: (taskId: string, options?: { version?: number }) => DiscardResult }} ReviewService
 */

/**
 * @returns {string}
 */
function nowIso() {
  return new Date().toISOString();
}

/**
 * @param {TaskWithReview} task
 * @param {string} to
 * @param {string} [cause]
 * @returns {TaskWithReview}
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

/**
 * @param {import('../tasks/store.mjs').TaskRecord} task
 * @returns {never}
 */
function staleError(task) {
  const item = inboxItemFromTask(task) || { id: task.id, version: task.version, state: task.state };
  throw silkaError('E_STALE', 'The task changed since you last viewed it. Refresh the task card.', { card: item });
}

/**
 * @param {{ version?: unknown } | null | undefined} opts
 * @returns {number}
 */
function assertVersion(opts) {
  const version = Number(opts?.version);
  if (!Number.isFinite(version) || version < 1) {
    throw silkaError('E_POLICY', 'Each review action requires version (version number seen).');
  }
  return version;
}

/**
 * @param {TaskWithReview} task
 * @param {string} action
 * @param {number} seenVersion
 * @returns {boolean}
 */
function lastReviewMatches(task, action, seenVersion) {
  const lr = task.lastReview;
  return lr?.action === action && Number(lr.seenVersion) === Number(seenVersion);
}

/**
 * @param {string} repoRoot
 * @param {import('./audit.mjs').ReviewAuditRow} row
 * @returns {void}
 */
function auditDecision(repoRoot, row) {
  appendReviewAudit(repoRoot, row);
}

/**
 * @param {string} workspace
 * @param {ReviewServiceOptions} [opts]
 * @returns {ReviewService}
 */
export function createReviewService(workspace, opts = {}) {
  const repoRoot = findGitRoot(workspace) || workspace;
  const actor = opts.actor === 'manager' ? 'manager' : 'human';
  const mgr = createTaskManager(repoRoot, opts);

  return {
    inbox() {
      return listInbox(repoRoot);
    },

    approve(taskId, options = {}) {
      const seenVersion = assertVersion(options);
      let noop = false;
      /** @type {TaskWithReview | null} */
      let resultTask = null;
      mutateTaskStore(repoRoot, (store) => {
        /** @type {TaskWithReview | undefined} */
        const task = /** @type {TaskWithReview | undefined} */ (store.tasks.find((t) => t.id === taskId));
        if (!task) throw silkaError('E_NOT_FOUND', `Task not found: ${taskId}`);
        if (lastReviewMatches(task, 'approve', seenVersion)) {
          noop = true;
          resultTask = task;
          return store;
        }
        if (Number(task.version) !== seenVersion) {
          staleError(task);
        }
        if (task.state !== STATES.READY_FOR_REVIEW) {
          throw silkaError('E_POLICY', `It is only approved from a review list (status: ${task.state}).`);
        }
        assertCanApprove(/** @type {DeliveryCard} */ (task.card), actor, {
          requireHumanForMedium: opts.requireHumanForMedium,
        });
        // review-guardrails: it is not approved as the reviewer continues; its finding could change the decision.
        assertReviewNotPending(/** @type {DeliveryCard} */ (task.card));
        recordTransition(task, STATES.APPROVED, 'revision_aprobar');
        recordTransition(task, STATES.QUEUED_FOR_MERGE, 'cola_mezcla_f4');
        task.lastReview = { action: 'approve', seenVersion, at: nowIso(), actor };
        auditDecision(repoRoot, {
          taskId,
          actor,
          decision: 'approve',
          seenVersion,
          taskVersion: task.version,
        });
        resultTask = task;
        return store;
      });
      return { noop, task: resultTask, state: (/** @type {TaskWithReview | null} */ (resultTask))?.state };
    },

    async reject(taskId, note, options = {}) {
      const text = String(note ?? '').trim();
      if (!text) throw silkaError('E_POLICY', 'Rejection requires a non-empty note.');
      const seenVersion = assertVersion(options);
      /** @type {TaskWithReview | null} */
      let task = /** @type {TaskWithReview | null} */ (getTask(repoRoot, taskId));
      if (!task) throw silkaError('E_NOT_FOUND', `Task not found: ${taskId}`);
      if (lastReviewMatches(task, 'reject', seenVersion)) {
        return { noop: true, task };
      }
      if (Number(task.version) !== seenVersion) staleError(task);
      if (task.state !== STATES.READY_FOR_REVIEW && task.state !== STATES.REPAIRING) {
        throw silkaError('E_POLICY', `It cannot be rejected in state ${task.state}.`);
      }

      mutateTaskStore(repoRoot, (store) => {
        /** @type {TaskWithReview | undefined} */
        const row = /** @type {TaskWithReview | undefined} */ (store.tasks.find((t) => t.id === taskId));
        if (!row) throw silkaError('E_NOT_FOUND', `Task not found: ${taskId}`);
        if (row.state === STATES.READY_FOR_REVIEW) recordTransition(row, STATES.REJECTED, 'revision_rechazar');
        else recordTransition(row, STATES.WORKING, 'revision_rechazar');
        row.rejectNote = text;
        row.lastReview = { action: 'reject', seenVersion, at: nowIso(), actor };
        auditDecision(repoRoot, {
          taskId,
          actor,
          decision: 'reject',
          seenVersion,
          taskVersion: row.version,
          note: text,
        });
        task = row;
        return store;
      });

      if (opts.callHub && task.sessionId) {
        await opts.callHub('agent_session_send', { sessionId: task.sessionId, message: text });
      }

      if (task.state === STATES.REJECTED) {
        mutateTaskStore(repoRoot, (store) => {
          const row = store.tasks.find((t) => t.id === taskId);
          if (row?.state === STATES.REJECTED) {
            recordTransition(/** @type {TaskWithReview} */ (row), STATES.WORKING, 'rechazo_reanuda');
          }
          return store;
        });
        task = /** @type {TaskWithReview | null} */ (getTask(repoRoot, taskId));
      }

      return { noop: false, task };
    },

    discard(taskId, options = {}) {
      const seenVersion = assertVersion(options);
      /** @type {TaskWithReview | null} */
      const task = /** @type {TaskWithReview | null} */ (getTask(repoRoot, taskId));
      if (!task) throw silkaError('E_NOT_FOUND', `Task not found: ${taskId}`);
      if (lastReviewMatches(task, 'discard', seenVersion) || task.state === STATES.DISCARDED) {
        return { noop: true, ...mgr.requestDiscard(taskId) };
      }
      if (Number(task.version) !== seenVersion) staleError(task);
      if (task.state !== STATES.READY_FOR_REVIEW && task.state !== STATES.REPAIRING) {
        throw silkaError('E_POLICY', `Cannot discard a task in state ${task.state}.`);
      }
      auditDecision(repoRoot, {
        taskId,
        actor,
        decision: 'discard',
        seenVersion,
        taskVersion: task.version,
      });
      mutateTaskStore(repoRoot, (store) => {
        /** @type {TaskWithReview | undefined} */
        const row = /** @type {TaskWithReview | undefined} */ (store.tasks.find((t) => t.id === taskId));
        if (row) row.lastReview = { action: 'discard', seenVersion, at: nowIso(), actor };
        return store;
      });
      const res = mgr.requestDiscard(taskId, 'revision_descartar');
      return { noop: false, ...res, task: /** @type {TaskWithReview | null} */ (getTask(repoRoot, taskId)) };
    },
  };
}
