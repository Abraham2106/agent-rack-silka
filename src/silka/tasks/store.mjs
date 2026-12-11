import crypto from 'node:crypto';
import path from 'node:path';
import { readJsonRetry, withFileLock, writeAtomic } from '../lock.mjs';

/**
 * A job (setup/verify/merge/integration) recorded on a task row while its
 * worker process runs.
 * @typedef {{ kind: string, pid: number, startedAt: number }} JobRecord
 */
/**
 * A persisted task row: the normalized task input plus the fields the
 * manager/supervisor record over its life.
 * @typedef {import('./model.mjs').NormalizedTask & {
 *   id: string,
 *   state?: string,
 *   startMode?: string,
 *   version?: number,
 *   createdAt?: string,
 *   transitions?: Array<{ at: string, from: string | null, to: string, cause?: string }>,
 *   sessionAlive?: boolean,
 *   pendingDiscard?: boolean,
 *   pendingRepair?: unknown,
 *   baseCommit?: string | null,
 *   branch?: string | null,
 *   worktreePath?: string | null,
 *   allocatedPorts?: number[],
 *   sessionId?: string | null,
 *   awaitingHubSession?: boolean,
 *   card?: unknown,
 *   job?: JobRecord,
 *   replacedBy?: string,
 *   routing?: unknown,
 *   openQuestions?: string[],
 *   repairCount?: number,
 *   repairDispatchId?: string,
 *   blockedReason?: string | null,
 *   setupDoneAt?: string | number,
 *   setupEvidence?: unknown,
 *   setupLockHash?: string,
 *   startError?: string,
 *   startingBy?: string,
 *   sessionOutcome?: string,
 *   sessionOutcomeDetail?: string,
 *   verifyStartedAt?: string | number,
 *   mergeFailure?: unknown,
 * }} TaskRecord
 */
/**
 * @typedef {{ version: number, tasks: TaskRecord[], plans?: unknown[], maxConcurrentTasks: number }} TaskStore
 */

/**
 * @param {string} repoRoot
 * @returns {string}
 */
export function tasksRoot(repoRoot) {
  return path.join(repoRoot, '.silka', 'tasks-v1');
}

/**
 * @param {string} repoRoot
 * @returns {string}
 */
function storeFile(repoRoot) {
  return path.join(tasksRoot(repoRoot), 'tasks.json');
}

/**
 * @param {string} repoRoot
 * @returns {string}
 */
function lockFile(repoRoot) {
  return path.join(tasksRoot(repoRoot), 'tasks.lock');
}

/**
 * @returns {string}
 */
export function newTaskId() {
  return `tk-${crypto.randomBytes(4).toString('hex')}`;
}

/**
 * @param {string} repoRoot
 * @returns {TaskStore}
 */
export function readTaskStore(repoRoot) {
  const file = storeFile(repoRoot);
  const parsed = readJsonRetry(file, { retries: 1, fallback: null });
  if (!parsed || typeof parsed !== 'object') {
    return { version: 1, tasks: [], maxConcurrentTasks: 5 };
  }
  return {
    version: Number(parsed.version) || 1,
    tasks: Array.isArray(parsed.tasks) ? parsed.tasks : [],
    plans: Array.isArray(parsed.plans) ? parsed.plans : [],
    maxConcurrentTasks: Number(parsed.maxConcurrentTasks) > 0 ? Number(parsed.maxConcurrentTasks) : 5,
  };
}

/**
 * @param {string} repoRoot
 * @param {TaskStore} store
 * @returns {void}
 */
export function writeTaskStore(repoRoot, store) {
  writeAtomic(storeFile(repoRoot), `${JSON.stringify(store, null, 2)}\n`);
}

/**
 * @template T
 * @param {string} repoRoot
 * @param {(store: TaskStore) => T} fn
 * @returns {T}
 */
export function withTaskStore(repoRoot, fn) {
  return withFileLock(lockFile(repoRoot), () => fn(readTaskStore(repoRoot)));
}

/**
 * @param {string} repoRoot
 * @param {(store: TaskStore) => (TaskStore | void)} mutator
 * @returns {TaskStore}
 */
export function mutateTaskStore(repoRoot, mutator) {
  return withFileLock(lockFile(repoRoot), () => {
    const store = readTaskStore(repoRoot);
    const next = mutator(store) ?? store;
    writeTaskStore(repoRoot, next);
    return next;
  });
}

/**
 * @param {string} repoRoot
 * @param {string} id
 * @returns {TaskRecord | null}
 */
export function getTask(repoRoot, id) {
  const store = readTaskStore(repoRoot);
  return store.tasks.find((t) => t.id === id) || null;
}