import fs from 'node:fs';
import { silkaError } from '../codemode/errors.mjs';
import { recordMergeMetricForTask } from '../metrics/task-close.mjs';
import { createTaskManager } from '../tasks/manager.mjs';
import { getTask, mutateTaskStore } from '../tasks/store.mjs';
import { STATES } from '../tasks/states.mjs';
import { assertVerifyDeclared, runVerifyCommands } from '../tasks/verify.mjs';
import { runSetupWithEvidence, setupForTask } from '../tasks/setup.mjs';
import { portsEnv } from '../tasks/ports.mjs';
import { branchName } from '../tasks/worktree.mjs';
import { appendJournal } from './journal.mjs';
import {
  ensureDeliveryCommit,
  mergeDestBranch,
  rebaseOntoTarget,
  refSha,
  shouldDeferForDirtyBuilder,
  syncBuilderToDestAfterCas,
  updateRefCas,
} from './git-merge.mjs';
import { assertFencing } from './owner.mjs';
import { clearMergeRuntime, writeMergeRuntime } from './state.mjs';
import { listMergeQueue } from './queue.mjs';
import { afterTaskMerged } from '../integration/runner.mjs';

/**
 * @typedef {(name: string, args?: import('../tasks/hub-call.mjs').HubCallArgs) => Promise<{ content: Array<{ type: string, text: string }> } | undefined>} CallHubFn
 * @typedef {{ kind: string, [key: string]: unknown }} MergeDetail
 * @typedef {{ fencingToken?: number, callHub?: CallHubFn, verifyTimeoutMs?: number }} MergeOneTaskOptions
 * @typedef {{ skipped?: boolean, deferred?: boolean, reason?: string, repaired?: boolean, detail?: MergeDetail, merged?: boolean, commit?: string, integration?: import('../integration/runner.mjs').WaveIntegrationResult }} MergeOneTaskResult
 * @typedef {MergeOneTaskResult & { processed: number }} DrainMergeQueueResult
 * @typedef {import('./queue.mjs').TaskWithMergeFields} TaskWithMergeFields
 */

/**
 * @param {string} point
 * @returns {void}
 */
function injectCrash(point) {
  if (process.env.SILKA_MERGE_INJECT === point) {
    /** @type {Error & { code?: string }} */
    const err = new Error(`INJECT:${point}`);
    err.code = 'INJECT';
    throw err;
  }
}

/**
 * @param {string} kind
 * @param {Record<string, unknown>} detail
 * @returns {MergeDetail}
 */
function formatMergeError(kind, detail) {
  return { kind, ...detail };
}

// The warning to the agent after a failed merge is no longer sent from here: failMerge leaves a
// repair pending from the task supervisor (the merge runs in another process).

/**
 * @param {string} repoRoot
 * @param {string} taskId
 * @param {boolean | null} [verify]
 * @returns {void}
 */
function noteMergeBroken(repoRoot, taskId, verify = null) {
  recordMergeMetricForTask(repoRoot, taskId, { mergeBroke: true, verify });
}

/**
 * @param {string} repoRoot
 * @param {string} taskId
 * @param {MergeOneTaskOptions} [options]
 * @returns {Promise<MergeOneTaskResult>}
 */
export async function mergeOneTask(repoRoot, taskId, { fencingToken, callHub, verifyTimeoutMs } = {}) {
  assertFencing(repoRoot, fencingToken);
  const mgr = createTaskManager(repoRoot, { verifyTimeoutMs, preferManual: true });
  const task = getTask(repoRoot, taskId);
  if (!task || task.state !== STATES.QUEUED_FOR_MERGE) return { skipped: true };

  const dest = mergeDestBranch(repoRoot);
  if (shouldDeferForDirtyBuilder(repoRoot, dest)) {
    mutateTaskStore(repoRoot, (store) => {
      /** @type {TaskWithMergeFields | undefined} */
      const row = store.tasks.find((t) => t.id === taskId);
      if (row) row.mergeDeferredReason = 'builder_dirty';
      return store;
    });
    return { deferred: true, reason: 'builder_dirty' };
  }
  const branch = task.branch || branchName(taskId);
  const wt = task.worktreePath;
  if (!wt || !fs.existsSync(wt)) {
    throw silkaError('E_TASK_INVALID', `Missing worktree for ${taskId}`);
  }

  writeMergeRuntime(repoRoot, { taskId, step: 'rebase', fencingToken });

  const delivery = ensureDeliveryCommit(wt, taskId, { repoRoot });
  if (delivery.ok === false) {
    clearMergeRuntime(repoRoot);
    const detail = formatMergeError('commit', { stderr: delivery.stderr });
    mgr.failMerge(taskId, detail, { callHub });
    noteMergeBroken(repoRoot, taskId);
    return { repaired: true, detail };
  }

  const oldDest = refSha(repoRoot, dest);
  appendJournal(repoRoot, {
    phase: 'before',
    step: 'rebase',
    taskId,
    fencingToken,
    targetRef: `refs/heads/${dest}`,
    targetOld: oldDest,
    worktreePath: wt,
    branch,
  });
  injectCrash('after_rebase_before');

  const rebase = rebaseOntoTarget(wt, dest, { repoRoot });
  appendJournal(repoRoot, {
    phase: 'after',
    step: 'rebase',
    taskId,
    fencingToken,
    ok: rebase.ok,
    paths: rebase.paths || [],
  });
  injectCrash('after_rebase');

  if (!rebase.ok) {
    clearMergeRuntime(repoRoot);
    const detail = formatMergeError(rebase.kind || 'rebase', {
      paths: rebase.paths || [],
      stderr: rebase.stderr,
      stdout: rebase.stdout,
    });
    mgr.failMerge(taskId, detail, { callHub });
    noteMergeBroken(repoRoot, taskId);
    return { repaired: true, detail };
  }

  writeMergeRuntime(repoRoot, { taskId, step: 'verify', fencingToken });
  const setupSpec = setupForTask(task, repoRoot);
  const setupRes = runSetupWithEvidence(repoRoot, taskId, wt, setupSpec, {
    timeoutMs: verifyTimeoutMs ?? 120_000,
    env: portsEnv(task.allocatedPorts),
    repoRootForLink: repoRoot,
  });
  if (!setupRes.ok) {
    clearMergeRuntime(repoRoot);
    const detail = formatMergeError('setup', { log: setupRes.log || 'setup failed' });
    mgr.failMerge(taskId, detail, { callHub });
    noteMergeBroken(repoRoot, taskId);
    return { repaired: true, detail };
  }

  const verifyCmds = assertVerifyDeclared(task.verify);
  appendJournal(repoRoot, { phase: 'before', step: 'verify', taskId, fencingToken });
  injectCrash('during_verify');

  const { ok, log } = runVerifyCommands(wt, verifyCmds, {
    timeoutMs: verifyTimeoutMs ?? 120_000,
    env: portsEnv(task.allocatedPorts),
  });
  appendJournal(repoRoot, { phase: 'after', step: 'verify', taskId, fencingToken, ok });
  injectCrash('after_verify');

  if (!ok) {
    clearMergeRuntime(repoRoot);
    const detail = formatMergeError('verify', { log });
    mgr.failMerge(taskId, detail, { callHub });
    noteMergeBroken(repoRoot, taskId, false);
    return { repaired: true, detail };
  }

  const newTip = refSha(wt, 'HEAD');
  const destBefore = refSha(repoRoot, dest);
  writeMergeRuntime(repoRoot, { taskId, step: 'fast_forward', fencingToken });
  appendJournal(repoRoot, {
    phase: 'before',
    step: 'fast_forward',
    taskId,
    fencingToken,
    targetRef: `refs/heads/${dest}`,
    expectedOld: destBefore,
    expectedNew: newTip,
  });
  injectCrash('before_fast_forward_after');

  let cas = updateRefCas(repoRoot, `refs/heads/${dest}`, newTip, destBefore);
  if (!cas.ok) {
    const moved = refSha(repoRoot, dest);
    if (moved !== destBefore) {
      const latestDest = refSha(repoRoot, dest);
      appendJournal(repoRoot, {
        phase: 'before',
        step: 'rebase',
        taskId,
        fencingToken,
        retry: true,
        targetOld: latestDest,
      });
      const retryRebase = rebaseOntoTarget(wt, dest, { repoRoot });
      appendJournal(repoRoot, {
        phase: 'after',
        step: 'rebase',
        taskId,
        fencingToken,
        retry: true,
        ok: retryRebase.ok,
      });
      if (!retryRebase.ok) {
        clearMergeRuntime(repoRoot);
        const detail = formatMergeError('rebase', { paths: retryRebase.paths, stderr: retryRebase.stderr });
        mgr.failMerge(taskId, detail, { callHub });
        noteMergeBroken(repoRoot, taskId);
        return { repaired: true, detail };
      }
      const newDest = refSha(repoRoot, dest);
      const newTip2 = refSha(repoRoot, branch);
      cas = updateRefCas(repoRoot, `refs/heads/${dest}`, newTip2, newDest);
    }
  }

  appendJournal(repoRoot, {
    phase: 'after',
    step: 'fast_forward',
    taskId,
    fencingToken,
    ok: cas.ok,
  });
  injectCrash('after_fast_forward');

  if (!cas.ok) {
    clearMergeRuntime(repoRoot);
    const detail = formatMergeError('cas', { stderr: cas.stderr });
    mgr.failMerge(taskId, detail, { callHub });
    noteMergeBroken(repoRoot, taskId);
    return { repaired: true, detail };
  }

  syncBuilderToDestAfterCas(repoRoot, dest);

  clearMergeRuntime(repoRoot);
  mutateTaskStore(repoRoot, (store) => {
    /** @type {TaskWithMergeFields | undefined} */
    const row = store.tasks.find((t) => t.id === taskId);
    if (row) delete row.mergeDeferredReason;
    return store;
  });
  mgr.completeMerge(taskId);
  const integration = await afterTaskMerged(repoRoot, taskId, { callHub, verifyTimeoutMs });
  recordMergeMetricForTask(repoRoot, taskId, { mergeBroke: false, verify: true });
  return { merged: true, commit: newTip, integration };
}

/**
 * @param {string} repoRoot
 * @param {MergeOneTaskOptions} [opts]
 * @returns {Promise<DrainMergeQueueResult>}
 */
export async function drainMergeQueue(repoRoot, opts = {}) {
  assertFencing(repoRoot, opts.fencingToken);
  const queue = listMergeQueue(repoRoot);
  if (!queue.length) return { processed: 0 };
  const head = /** @type {import('./queue.mjs').MergeQueueItem} */ (queue[0]);
  const result = await mergeOneTask(repoRoot, head.id, opts);
  return { processed: 1, ...result };
}
