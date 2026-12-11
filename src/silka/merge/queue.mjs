import { createTaskManager } from '../tasks/manager.mjs';
import { STATES } from '../tasks/states.mjs';
import { readMergeRuntime } from './state.mjs';

/**
 * @typedef {import('../tasks/store.mjs').TaskRecord & { mergeEnqueuedAt?: string, mergeDeferredReason?: string | null }} TaskWithMergeFields
 * @typedef {{ id: string, title: string, position: number, enqueuedAt: string, step: string | null | undefined, version: number | undefined }} MergeQueueItem
 * @typedef {{ id: string, state: string | undefined, position: number | null, step: string | null | undefined, enqueuedAt: string, mergeFailure: unknown, builderDeferred: boolean, deferredReason: string | null }} MergeTaskStatus
 */

/**
 * @param {TaskWithMergeFields} task
 * @returns {string}
 */
function enqueueAt(task) {
  const tr = (task.transitions || []).filter((t) => t.to === STATES.QUEUED_FOR_MERGE);
  const last = tr[tr.length - 1];
  if (last) return last.at;
  return task.mergeEnqueuedAt || task.createdAt || '';
}

/**
 * @param {string} repoRoot
 * @returns {MergeQueueItem[]}
 */
export function listMergeQueue(repoRoot) {
  const mgr = createTaskManager(repoRoot);
  /** @type {TaskWithMergeFields[]} */
  const queued = /** @type {TaskWithMergeFields[]} */ (mgr
    .list()
    .filter((t) => t.state === STATES.QUEUED_FOR_MERGE)
    .sort((a, b) => String(enqueueAt(a)).localeCompare(String(enqueueAt(b)))));
  const runtime = readMergeRuntime(repoRoot);
  return queued.map((task, index) => ({
    id: task.id,
    title: task.title,
    position: index + 1,
    enqueuedAt: enqueueAt(task),
    step: runtime?.taskId === task.id ? runtime.step : null,
    version: task.version,
  }));
}

/**
 * @param {string} repoRoot
 * @param {string} taskId
 * @returns {MergeTaskStatus | null}
 */
export function mergeTaskStatus(repoRoot, taskId) {
  const mgr = createTaskManager(repoRoot);
  /** @type {TaskWithMergeFields | undefined} */
  const task = /** @type {TaskWithMergeFields | undefined} */ (mgr.list().find((t) => t.id === taskId));
  if (!task) return null;
  const queue = listMergeQueue(repoRoot);
  const row = queue.find((q) => q.id === taskId);
  const runtime = readMergeRuntime(repoRoot);
  return {
    id: task.id,
    state: task.state,
    position: row?.position ?? null,
    step: runtime?.taskId === taskId ? runtime.step : row?.step ?? null,
    enqueuedAt: row?.enqueuedAt ?? enqueueAt(task),
    mergeFailure: task.mergeFailure || null,
    builderDeferred: Boolean(task.mergeDeferredReason),
    deferredReason: task.mergeDeferredReason || null,
  };
}
