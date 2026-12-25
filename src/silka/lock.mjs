import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

/** @typedef {{ pid: number, startedAt: number, mtimeMs: number, partial: boolean }} LockSnapshot */

/** @param {number} ms @returns {void} */
function sleepMs(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) { /* espera corta */ }
  }
}

/** @param {number} pid @returns {boolean} */
export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return /** @type {{ code?: string } | null | undefined} */ (err)?.code === 'EPERM';
  }
}

// Own start time without launching processes (PowerShell takes ~ 0.5 s and under a caduca load).
// It is calculated once; the difference with which the SO reports is of milliseconds.
const ownStartedAt = Math.round(Date.now() - process.uptime() * 1000);
function selfProcessStartMs() {
  return ownStartedAt;
}

/**
 * Process start time in ms unix (epoch).
 * @param {number | string} pid @returns {number | null}
 */
export function readProcessStartMs(pid) {
  const id = Number(pid);
  if (!Number.isInteger(id) || id <= 0) return null;
  if (process.platform === 'win32') {
    // DateTimeOffset and not [datetime] '1970-01-01Z': that literal is read in local time and the result
    // it was run by the time spindle (6 h in UTC-6); all live pid seemed "reused."
    const script = `([DateTimeOffset](Get-Process -Id ${id} -ErrorAction Stop).StartTime).ToUnixTimeMilliseconds()`;
    const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 8_000,
    });
    const n = Number(String(r.stdout || '').trim());
    return Number.isFinite(n) ? n : null;
  }
  try {
    const txt = fs.readFileSync(`/proc/${id}/stat`, 'utf8');
    const close = txt.lastIndexOf(')');
    const rest = close >= 0 ? txt.slice(close + 2).split(' ') : [];
    const startTicks = Number(rest[19]);
    const uptimeSec = Number(fs.readFileSync('/proc/uptime', 'utf8').split(/\s+/)[0]);
    if (!Number.isFinite(startTicks) || !Number.isFinite(uptimeSec)) return null;
    const hz = 100;
    const boot = Date.now() - uptimeSec * 1000;
    return boot + Math.floor((startTicks / hz) * 1000);
  } catch {
    const r = spawnSync('ps', ['-o', 'lstart=', '-p', String(id)], { encoding: 'utf8', timeout: 5_000 });
    const raw = String(r.stdout || '').trim();
    const t = Date.parse(raw);
    return Number.isFinite(t) ? t : null;
  }
}

/**
 * Photo of the lock. `null` only if it does not exist. A lock that exists but does not yet have
 * legible content (its owner has just created it and has not written the pid) is NOT
 * "dead 'means the `partial` mark and only falls due to antiquity.
 */
/** @param {string} lockPath @returns {LockSnapshot | null} */
function readLockSnapshot(lockPath) {
  let stat;
  try { stat = fs.statSync(lockPath); } catch { return null; }
  try {
    const parsed = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
    return { pid: Number(parsed?.pid), startedAt: Number(parsed?.startedAt), mtimeMs: stat.mtimeMs, partial: false };
  } catch {
    return { pid: NaN, startedAt: NaN, mtimeMs: stat.mtimeMs, partial: true };
  }
}

/**
 * Same lock instance: same owner and same mtime (a new lock never matches).
 * @param {LockSnapshot | null} left @param {LockSnapshot | null} right @returns {boolean}
 */
function snapshotsMatch(left, right) {
  if (!left || !right) return false;
  return Object.is(left.pid, right.pid) && Object.is(left.startedAt, right.startedAt) && left.mtimeMs === right.mtimeMs;
}

/**
 * The owner of this photo is dead? It is decided on the photo, not by reading the file.
 * @param {LockSnapshot | null} snap @returns {boolean}
 */
function snapshotDead(snap) {
  if (!snap) return false;
  // A living owner renews the mtime every second: a recent lock is alive, without more
  // only a lock that stopped being renewed is examined (PID and time of start).
  const stale = Date.now() - snap.mtimeMs > 8000;
  if (!stale) return false;
  if (snap.partial || !Number.isInteger(snap.pid) || snap.pid <= 0) return stale;
  if (!pidAlive(snap.pid)) return true;
  if (!Number.isFinite(snap.startedAt) || snap.startedAt <= 0) return stale;
  const liveStart = readProcessStartMs(snap.pid);
  return liveStart !== null && Number.isFinite(liveStart) && Math.abs(liveStart - snap.startedAt) > 1500;
}

/**
 * Break a stale lock without races (C-01).
 * Rename and "return" the lock leaves a window where a third party creates it and the
 * The return steps it. Instead, a short-break lock (`<lock>.break`, created with
 * `wx`, atomic) ensures that only one process breaks at a time, and that process only erases
 * if the lock remains EXACTALY the dead instance you saw (same owner and mtime).
 * It returns true if you deleted the rancid lock (the caller retries to create it with `wx`).
 */
/** @param {string} lockPath @param {LockSnapshot | null} seen @returns {boolean} */
export function tryClaimStaleLock(lockPath, seen) {
  const breaker = `${lockPath}.break`;
  let fd;
  try {
    fd = fs.openSync(breaker, 'wx');
  } catch (err) {
    if ((/** @type {{ code?: string }} */ (err)).code !== 'EEXIST') return false;
    // A breaker who died in half leaves the file: it expires at 5 s (break hard more).
    try {
      if (Date.now() - fs.statSync(breaker).mtimeMs > 5000) fs.rmSync(breaker, { force: true });
    } catch { /* It's gone. */ }
    return false;
  }
  try {
    const now = readLockSnapshot(lockPath);
    if (!snapshotsMatch(now, seen) || !snapshotDead(now)) return false;
    fs.rmSync(lockPath, { force: true });
    return true;
  } catch {
    return false;
  } finally {
    try { fs.closeSync(fd); } catch { /* cerrado */ }
    try { fs.rmSync(breaker, { force: true }); } catch { /* It's gone. */ }
  }
}

/**
 * The lock can be taken if the owner no longer exists or reused his PID (C-03).
 * @param {string} lockPath @returns {boolean}
 */
export function lockHolderDead(lockPath) {
  return snapshotDead(readLockSnapshot(lockPath));
}

/**
 * Exclusive Lock. If you don't get it, launch: it doesn't go on without it.
 * The owner renews the mtime while he works.
 * @template T
 * @param {string} lockPath
 * @param {() => T} fn
 * @param {{ timeoutMs?: number }} [options]
 * @returns {T}
 */
export function withFileLock(lockPath, fn, { timeoutMs = 20_000 } = {}) {
  const start = Date.now();
  /** @type {number | undefined} */
  let fd;
  while (fd === undefined && Date.now() - start < timeoutMs) {
    try {
      fd = fs.openSync(lockPath, 'wx');
    } catch (err) {
      if ((/** @type {{ code?: string }} */ (err)).code === 'ENOENT') { fs.mkdirSync(path.dirname(lockPath), { recursive: true }); continue; }
      // In Windows, a newly deleted lock while another read it is "pending to delete"
      // and create a new EPERM/EBUSY da for an instant: it is transitory, it is retried.
      if ((/** @type {{ code?: string }} */ (err)).code === 'EPERM' || (/** @type {{ code?: string }} */ (err)).code === 'EBUSY') { sleepMs(15); continue; }
      if ((/** @type {{ code?: string }} */ (err)).code !== 'EEXIST') throw err;
      // A single photo: "dead" is decided and stolen on the MISMA instance (C-01).
      const seen = readLockSnapshot(lockPath);
      if (snapshotDead(seen) && tryClaimStaleLock(lockPath, seen)) continue;
      sleepMs(25);
    }
  }
  if (fd === undefined) throw new Error(`No pude tomar el lock ${lockPath}`);
  const startedAt = selfProcessStartMs();
  // Never an invented data: if there is no time to start, the time of the mtime is omitted and ordered.
  fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, startedAt: Number.isFinite(startedAt) ? startedAt : null }));
  const timer = setInterval(() => {
    try {
      const now = new Date();
      fs.futimesSync(fd, now, now);
    } catch { /* el lock sigue */ }
  }, 1000);
  timer.unref?.();
  try {
    return fn();
  } finally {
    clearInterval(timer);
    try { fs.closeSync(fd); } catch { /* ya cerrado */ }
    // Release with reattempts: if a reader has it open in Windows, the deletion may fail
    // for an instant; leaving it on would force others to wait for it to expire (8 s).
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try { fs.unlinkSync(lockPath); break; } catch (err) {
        if ((/** @type {{ code?: string }} */ (err)).code === 'ENOENT') break;
        sleepMs(10 * (attempt + 1));
      }
    }
  }
}

/**
 * Read JSON with a reattempt if the file is missing (rename in progress, C-02 / I-7).
 * @template T
 * @template F
 * @param {string} file
 * @param {{ retries?: number, fallback?: F | null, parse?: (text: string) => T }} [options]
 * @returns {T | F | null}
 */
export function readJsonRetry(file, { retries = 1, fallback = null, parse = JSON.parse } = {}) {
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    try {
      return parse(fs.readFileSync(file, 'utf8'));
    } catch {
      if (attempt < retries) {
        sleepMs(12);
        continue;
      }
      return fallback;
    }
  }
  return fallback;
}

/**
 * Write to a temporary and renombra it, with reattempt (Windows replaces without deleting before, C-02).
 * @param {string} file @param {string} body @returns {void}
 */
export function writeAtomic(file, body) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.tmp`);
  fs.writeFileSync(tmp, body);
  /** @type {Error | undefined} */
  let last;
  for (let attempt = 0; attempt < 6; attempt += 1) {
    try {
      fs.renameSync(tmp, file);
      return;
    } catch (err) {
      last = /** @type {Error} */ (err);
      if ((/** @type {{ code?: string }} */ (err)).code === 'EEXIST' || (/** @type {{ code?: string }} */ (err)).code === 'EPERM') {
        sleepMs(20 * (attempt + 1));
        continue;
      }
      sleepMs(20 * (attempt + 1));
    }
  }
  try {
    fs.copyFileSync(tmp, file);
    fs.rmSync(tmp, { force: true });
  } catch (err) {
    throw last || err;
  }
}
// Crash-safe replacement for receipts: private, synced, no non-atomic copy fallback.
/** @param {string} file @param {unknown} data @returns {void} */
export function writeDurableJson(file, data) {
  const tmp = file + '.' + randomUUID() + '.tmp';
  try {
    const fd = fs.openSync(tmp, 'wx', 0o600);
    try { fs.writeFileSync(fd, JSON.stringify(data)); fs.fsyncSync(fd); }
    finally { fs.closeSync(fd); }
    fs.renameSync(tmp, file);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}
