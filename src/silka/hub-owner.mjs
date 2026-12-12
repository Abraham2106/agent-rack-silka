// BUG-04: a single hub per port. After restarting the equipment, each customer (bridges, TUI) saw "no
// there was hub "at the same time and he raised his: there were several `silka hub` alive and the supervisors of
// everyone competed (it breaks the invariant of a single writer, I-6).
// - Registered owner: <config>/hub-<puerto>.owner.json with pid and time of process start (the
//   time distinguishes the owner of another process to reuse your pid).
// - Start Candidate: claim the owner and decide whether to launch a hub is done under the same
//   File lock, so two processes never decide at once.
import fs from 'node:fs';
import path from 'node:path';
import { readProcessStartMs, withFileLock, writeAtomic } from './lock.mjs';
import { silkaConfigDir } from './paths.mjs';

/**
 * @typedef {{ pid: number, startedAt?: unknown, port?: unknown, since?: string, [key: string]: unknown }} HubOwner
 * @typedef {{ ok: true } | { ok: false, owner: HubOwner }} ClaimHubOwnershipResult
 * @typedef {{ startOf?: (pid: number) => number | null }} HubOwnerAliveOpts
 * @typedef {{ isAlive?: () => boolean, now?: () => number }} ShouldSpawnHubOpts
 */

const ownStartedAt = Math.round(Date.now() - process.uptime() * 1000);
/** A newly launched hub has this deadline to register before another client launches another. */
export const SPAWN_GRACE_MS = 20_000;

/**
 * @param {unknown} port
 * @returns {string}
 */
export function hubOwnerPath(port) {
  return path.join(silkaConfigDir(), `hub-${port}.owner.json`);
}

/**
 * @param {unknown} port
 * @returns {string}
 */
function hubLockPath(port) {
  return path.join(silkaConfigDir(), `hub-${port}.lock`);
}

/**
 * @param {unknown} port
 * @returns {string}
 */
function spawnMarkerPath(port) {
  return path.join(silkaConfigDir(), `hub-${port}.spawning.json`);
}

/**
 * @param {string} file
 * @returns {Record<string, unknown> | null}
 */
function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * @param {unknown} port
 * @returns {HubOwner | null}
 */
export function readHubOwner(port) {
  const owner = readJson(hubOwnerPath(port));
  return owner && Number.isInteger(owner.pid) ? /** @type {HubOwner} */ (owner) : null;
}

/**
 * @param {number} pid
 * @returns {boolean}
 */
function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return /** @type {{ code?: unknown } | null | undefined} */ (err)?.code === 'EPERM';
  }
}

/**
 * Is the owner process still alive? Same pid and same time of start (against pid reuse).
 * @param {HubOwner | null | undefined} owner
 * @param {HubOwnerAliveOpts} [opts]
 * @returns {boolean}
 */
export function hubOwnerAlive(owner, { startOf = readProcessStartMs } = {}) {
  if (!owner || !pidAlive(owner.pid)) return false;
  if (owner.pid === process.pid) return Math.abs(ownStartedAt - Number(owner.startedAt)) < 5000;
  const live = startOf(owner.pid);
  if (live === null || !Number.isFinite(live) || !Number.isFinite(Number(owner.startedAt))) return true;
  return Math.abs(live - Number(owner.startedAt)) < 5000;
}

/**
 * It claims to be the hub of this port. Returns {ok: true} or {ok: false, owner} if another hub lives
 * A hub that doesn't get the port doesn't start supervisors.
 * @param {unknown} port
 * @returns {ClaimHubOwnershipResult}
 */
export function claimHubOwnership(port) {
  return withFileLock(hubLockPath(port), () => {
    const owner = readHubOwner(port);
    if (owner && owner.pid !== process.pid && hubOwnerAlive(owner)) return { ok: false, owner };
    writeAtomic(hubOwnerPath(port), `${JSON.stringify({
      pid: process.pid,
      startedAt: ownStartedAt,
      port,
      since: new Date().toISOString(),
    })}\n`);
    try { fs.rmSync(spawnMarkerPath(port), { force: true }); } catch { /* no estaba */ }
    return { ok: true };
  });
}

/**
 * Release the record only if it remains ours (synchronous: serves in processs.on ('exit')).
 * @param {unknown} port
 * @returns {void}
 */
export function releaseHubOwnership(port) {
  try {
    const owner = readHubOwner(port);
    if (owner?.pid === process.pid) fs.rmSync(hubOwnerPath(port), { force: true });
  } catch { /* next hub will see the dead pid */ }
}

/**
 * Decide, under the lock, if this client should launch a hub. Do not throw it if there is already one alive.
 * (`isAlive`), if there is a registered owner alive (is starting) or if another client launched one does
 * less than SPAWN_GRACE_MS. If you decide to do so, leave the mark for others to wait.
 * @param {unknown} port
 * @param {ShouldSpawnHubOpts} [opts]
 * @returns {boolean}
 */
export function shouldSpawnHub(port, { isAlive = () => false, now = Date.now } = {}) {
  return withFileLock(hubLockPath(port), () => {
    if (isAlive()) return false;
    const owner = readHubOwner(port);
    if (owner && hubOwnerAlive(owner)) return false;
    const marker = readJson(spawnMarkerPath(port));
    if (marker && now() - Number(marker.at) < SPAWN_GRACE_MS) return false;
    writeAtomic(spawnMarkerPath(port), `${JSON.stringify({ at: now(), pid: process.pid })}\n`);
    return true;
  });
}
