import { pidAlive } from '../hub-config.mjs';
import { readJsonRetry, readProcessStartMs, withFileLock, writeAtomic } from '../lock.mjs';
import { silkaError } from '../codemode/errors.mjs';
import { mergeOwnerPath } from './paths.mjs';

/**
 * @typedef {{ pid: number, startedAt: number, fencingToken: number, renewedAt?: string }} MergeOwner
 * @typedef {{ ok: boolean, fencingToken: number, owner: MergeOwner | null }} ClaimMergeLeaseResult
 */

/**
 * @returns {number}
 */
function selfProcessStartMs() {
  return Math.round(Date.now() - process.uptime() * 1000);
}

/**
 * @param {MergeOwner | null | undefined} owner
 * @returns {boolean}
 */
function ownerAlive(owner) {
  if (!owner || !Number.isInteger(owner.pid) || owner.pid <= 0) return false;
  if (!pidAlive(owner.pid)) return false;
  if (owner.pid === process.pid) return true;
  if (Number.isFinite(owner.startedAt) && owner.startedAt > 0) {
    const live = readProcessStartMs(owner.pid);
    if (Number.isFinite(live) && Math.abs(/** @type {number} */ (live) - owner.startedAt) > 1500) return false;
  }
  return true;
}

/**
 * @param {string} repoRoot
 * @returns {MergeOwner | null}
 */
export function readMergeOwner(repoRoot) {
  return /** @type {MergeOwner | null} */ (readJsonRetry(mergeOwnerPath(repoRoot), { fallback: null }));
}

/**
 * @template T
 * @param {string} repoRoot
 * @param {() => T} fn
 * @returns {T}
 */
function withOwnerLock(repoRoot, fn) {
  return withFileLock(`${mergeOwnerPath(repoRoot)}.lock`, fn);
}

/**
 * Take or renew the lease of the sole merge writer (FR-MQ-01).
 * @param {string} repoRoot
 * @param {{ pid?: number, startedAt?: number }} [options]
 * @returns {ClaimMergeLeaseResult}
 */
export function claimMergeLease(repoRoot, { pid = process.pid, startedAt } = {}) {
  /** @type {ClaimMergeLeaseResult} */
  let result = { ok: false, fencingToken: 0, owner: null };
  withOwnerLock(repoRoot, () => {
    const cur = readMergeOwner(repoRoot);
    /** @type {number} */
    const started = Number.isFinite(startedAt) ? /** @type {number} */ (startedAt) : selfProcessStartMs();
    if (cur && ownerAlive(cur) && cur.pid !== pid) {
      result = { ok: false, fencingToken: cur.fencingToken, owner: cur };
      return;
    }
    const fencingToken = cur && ownerAlive(cur) && cur.pid === pid
      ? cur.fencingToken
      : (Number(cur?.fencingToken) || 0) + 1;
    /** @type {MergeOwner} */
    const next = {
      pid,
      startedAt: started,
      fencingToken,
      renewedAt: new Date().toISOString(),
    };
    writeAtomic(mergeOwnerPath(repoRoot), `${JSON.stringify(next)}\n`);
    result = { ok: true, fencingToken, owner: next };
  });
  return result;
}

/**
 * @param {string} repoRoot
 * @param {number | undefined} fencingToken
 * @returns {void}
 */
export function assertFencing(repoRoot, fencingToken) {
  const cur = readMergeOwner(repoRoot);
  if (!cur || cur.fencingToken !== fencingToken || !ownerAlive(cur)) {
    throw silkaError('E_FENCING', 'Merge token is no longer current.');
  }
}
