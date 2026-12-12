// Setup and check-out launcher in separate process (BUG-11). Hub supervisor no longer runs
// task commands within your cycle: launches job-worker.mjs, continues with the rest and in cycles
// next you see the result in the store. Thus the cycle lasts milliseconds although the check it late
// minutes, and the 2-minute watchman (hanging cycle) does not confuse him with a hanging.
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pidAlive } from '../hub-config.mjs';
import { readProcessStartMs } from '../lock.mjs';

const WORKER = path.join(path.dirname(fileURLToPath(import.meta.url)), 'job-worker.mjs');
/** A work that passes through this is killed: each command already has its own top (verifyTimeoutMs). */
const JOB_MAX_MS = 30 * 60_000;
/** Reattempts to a work whose process died without results. */
const MAX_ATTEMPTS = 3;

/**
 * @param {string} repoRoot
 * @param {string} taskId
 * @returns {string}
 */
const keyOf = (repoRoot, taskId) => `${path.resolve(repoRoot).toLowerCase()}|${taskId}`;

/**
 * @typedef {{ log?: (msg: string) => void, maxMs?: number, workerPath?: string }} JobRunnerOptions
 */
/**
 * @typedef {{ busy: (repoRoot: string, task: { id: string, job?: import('./store.mjs').JobRecord }) => boolean, busyKey: (key: string) => boolean, start: (kind: string, repoRoot: string, taskId: string, options?: { key?: string, args?: unknown[] }) => boolean, readonly size: number, idle: () => Promise<void> }} JobRunner
 */

/**
 * @param {JobRunnerOptions} [options]
 * @returns {JobRunner}
 */
export function createJobRunner({ log = () => {}, maxMs = JOB_MAX_MS, workerPath = WORKER } = {}) {
  const running = new Map();
  const attempts = new Map();
  // Pid + time check-up cache (Windows costs to launch PowerShell).
  const ownerChecked = new Map();

  /** Is the process that the store says is working still alive? (e.g. after restart the hub)
   * @param {import('./store.mjs').JobRecord | undefined} job
   * @returns {boolean}
   */
  function storedJobAlive(job) {
    if (!job || !Number.isInteger(job.pid) || !pidAlive(job.pid)) return false;
    const cacheKey = `${job.pid}:${job.startedAt}`;
    if (!ownerChecked.has(cacheKey)) {
      const live = readProcessStartMs(job.pid);
      // No starting time data is trusted in the pid; with data, it must match (against reuse of pid).
      ownerChecked.set(cacheKey, !Number.isFinite(live) || !Number.isFinite(job.startedAt) || live === null || Math.abs(live - job.startedAt) < 1500);
    }
    return ownerChecked.get(cacheKey) ?? false;
  }

  /**
   * @param {string} repoRoot
   * @param {{ id: string, job?: import('./store.mjs').JobRecord }} task
   * @returns {boolean}
   */
  function busy(repoRoot, task) {
    if (running.has(keyOf(repoRoot, task.id))) return true;
    return storedJobAlive(task.job);
  }

  /** Is a work with this key in progress? (e.g. the merge of a repo, one per repo)
   * @param {string} key
   * @returns {boolean}
   */
  function busyKey(key) {
    return running.has(key);
  }

  /**
   * Lanza `job-worker.mjs <kind> <repoRoot> <taskId> ...args`. `key` agrupa trabajos que no pueden
   * run at the same time (by default, one per task).
   * @param {string} kind
   * @param {string} repoRoot
   * @param {string} taskId
   * @param {{ key?: string, args?: unknown[] }} [options]
   * @returns {boolean}
   */
  function start(kind, repoRoot, taskId, { key: customKey, args = [] } = {}) {
    const key = customKey || keyOf(repoRoot, taskId);
    if (running.has(key)) return false;
    const n = (attempts.get(`${key}|${kind}`) || 0) + 1;
    if (n > MAX_ATTEMPTS) return false;
    attempts.set(`${key}|${kind}`, n);
    const child = spawn(process.execPath, [workerPath, kind, repoRoot, taskId, ...args.map(String)], {
      cwd: repoRoot,
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: true,
      env: process.env,
    });
    let stderr = '';
    child.stderr?.on('data', (d) => { stderr = (stderr + d).slice(-2000); });
    const timer = setTimeout(() => {
      log(`[silka] ${kind} ${taskId} passed from ${Math.round(maxMs / 60_000)} min; it is cut.`);
      try { child.kill(); } catch { /* It's over. */ }
    }, maxMs);
    timer.unref?.();
    const done = new Promise((resolve) => {
      const finish = (/** @type {number} */ code) => {
        clearTimeout(timer);
        running.delete(key);
        if (code === 0) attempts.delete(`${key}|${kind}`);
        else {
          const last = n >= MAX_ATTEMPTS ? ' No more retrying.' : '';
          log(`[silka] ${kind} de ${taskId} ended with error (code ${code}).${last} ${stderr.trim().split('\n').slice(-3).join(' | ')}`);
        }
        resolve(code);
      };
      child.once('exit', (code) => finish(code ?? 1));
      child.once('error', (err) => { log(`[silka] ${kind} could not be released from ${taskId}: ${err.message}`); finish(1); });
    });
    running.set(key, { kind, child, startedAt: Date.now(), done });
    log(`[silka] ${kind} for ${taskId} in a separate process (pid ${child.pid}).`);
    return true;
  }

  return {
    busy,
    busyKey,
    start,
    get size() { return running.size; },
    /** Wait for the work in progress to be completed (tests and orderly closure). */
    async idle() {
      while (running.size) {
        await Promise.all([...running.values()].map((j) => j.done));
      }
    },
  };
}
