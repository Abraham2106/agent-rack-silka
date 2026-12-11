import fs from 'node:fs';
import path from 'node:path';
import { LOG_FILE_NAME, SNAPSHOT_FILE_NAME } from './runs/run-store.mjs';

// Event-driven wake for the watcher loops (watchRunFollowups, watchMission,
// mission supervisor watch). Topology this covers, honestly:
//
// - The production watcher (`silka project watch-runs` / `watch-mission`) is
//   its own process. It holds no runs-store instance: it spawns the bridge
//   (`delegation-mcp`) as a child and talks to it over MCP, and that bridge
//   process owns the persistent-runs store. An in-process callback in the
//   writer therefore CANNOT reach a production watcher. But both processes
//   resolve the same local store directory (silkaConfigDir()/persistent-runs)
//   on the same host/filesystem, and every bridge mutation lands there as an
//   atomic rename of runs.json (writeDurableJson) — or, under the log
//   backend, an append to runs.log / rename of runs.snapshot.json at
//   compaction. So the production wake source is fs.watch on that
//   directory, filtered to those store filenames (STORE_WATCH_FILE_NAMES).
// - Co-located/library use (watcher and writer in one process, e.g. tests or
//   an embedded supervisor with deps.runs) uses the process-local registry in
//   persistent-runs.mjs: tx() notifies subscribers for its directory after a
//   committed write. subscribeRunsToWake() wires that into a gate.
// - What neither source sees: a hub worker finishing. No store write happens
//   until somebody calls observe, so completion discovered only by observe
//   polling the hub arrives on the safety-net fallback tick (or on the next
//   store mutation). That residual is deliberate and visible: a fallback pass
//   that finds new work emits watch.fallback_pickup (see telemetry.mjs).
//
// Safety net: FALLBACK_POLL_MS is a measured, labeled fallback only — the
// watcher startup line prints it, and README documents it. It is not the
// cadence of the loop anymore: idle produces zero passes until an event or
// the fallback fires. RECONNECT_DELAY_MS preserves the old error-path retry
// cadence (close + reconnect), raced against the same wake gate so a store
// mutation still retries promptly after a failure.
export const FALLBACK_POLL_MS = 30000;
export const RECONNECT_DELAY_MS = 1500;

// Store filenames whose change can carry a committed transaction, across
// both backends: the file backend rewrites runs.json; the log backend
// appends to runs.log and renames runs.snapshot.json at compaction.
// (Names imported from runs/run-store.mjs so the layout has one source.)
export const STORE_WATCH_FILE_NAMES = ['runs.json', LOG_FILE_NAME, SNAPSHOT_FILE_NAME];

/** @type {() => Error & { code: string }} */
const wakeInput = () => Object.assign(new Error('Invalid wake arguments.'), { code: 'E_INPUT' });

/**
 * @typedef {{ setTimeout(callback: () => void, ms: number): unknown, clearTimeout(id: unknown): void }} TimersLike
 * @typedef {{ timeoutMs?: number, sleep?: unknown, timers?: unknown, signal?: AbortSignal }} WakeWaitOpts
 * @typedef {{ notify: () => void, hasPending: () => boolean, isWaiting: () => boolean, clearPending: () => void, consumePending: () => boolean, wait: (opts?: WakeWaitOpts) => Promise<string> }} WakeGate
 * @typedef {{ directory?: string, fileName?: string, fileNames?: string[], watch?: unknown, debounceMs?: number, timers?: unknown, onError?: (err: unknown) => void }} StoreWatchOpts
 * @typedef {{ wake: WakeGate, error: unknown, close: () => void }} StoreWatchHandle
 * @typedef {{ close: () => void, on?: (event: string, listener: (err: unknown) => void) => unknown }} WatcherLike
 */

/**
 * A coalescing wake gate. notify() either resolves current waiters ('event')
 * or, when a pass is in flight, sets a single pending flag: any number of
 * mutations during one pass coalesce to at most one extra pass. Loops call
 * clearPending() right before a pass starts — mutations that landed before
 * that point are already visible to the pass's fresh reads, so they must not
 * schedule another pass; mutations during the pass set the flag again.
 * wait() races notify against a fallback timeout (injectable sleep or
 * setTimeout/clearTimeout timers) and an optional AbortSignal.
 * @returns {WakeGate}
 */
export function createCoalescingWake() {
  let pending = false;
  /** @type {Set<(kind: string) => void>} */
  const waiters = new Set();
  return {
    notify() {
      if (waiters.size) {
        for (const finish of [...waiters]) finish('event');
      } else {
        pending = true;
      }
    },
    hasPending() { return pending; },
    isWaiting() { return waiters.size > 0; },
    clearPending() { pending = false; },
    consumePending() {
      const was = pending;
      pending = false;
      return was;
    },
    wait({ timeoutMs = FALLBACK_POLL_MS, sleep, timers, signal } = {}) {
      if (signal?.aborted) return Promise.resolve('aborted');
      if (pending) {
        pending = false;
        return Promise.resolve('event');
      }
      return new Promise((resolve) => {
        let settled = false;
        /** @type {unknown} */
        let timerId;
        let timerArmed = false;
        const timersLike = /** @type {TimersLike | undefined} */ (timers);
        const clearTimer = /** @type {(id: unknown) => void} */ (timersLike?.clearTimeout ?? clearTimeout);
        /** @type {(kind: string) => void} */
        const finish = (kind) => {
          if (settled) return;
          settled = true;
          waiters.delete(finish);
          if (timerArmed) { try { clearTimer(timerId); } catch { /* already fired */ } }
          signal?.removeEventListener?.('abort', onAbort);
          resolve(kind);
        };
        const onAbort = () => finish('aborted');
        waiters.add(finish);
        signal?.addEventListener?.('abort', onAbort, { once: true });
        if (Number.isFinite(timeoutMs) && timeoutMs >= 0) {
          if (typeof sleep === 'function') {
            // Injected sleep seam (legacy supervisor.watch callers/tests):
            // raced like a timer; its errors read as the fallback firing.
            const sleepFn = /** @type {(ms: number) => unknown} */ (sleep);
            Promise.resolve().then(() => sleepFn(timeoutMs))
              .then(() => finish('fallback'), () => finish('fallback'));
          } else {
            const setTimer = /** @type {(callback: () => void, ms: number) => unknown} */ (timersLike?.setTimeout ?? setTimeout);
            timerId = setTimer(() => finish('fallback'), timeoutMs);
            timerArmed = true;
          }
        }
      });
    },
  };
}

/**
 * Cross-process wake source: fs.watch on the store directory, filtered to
 * the store file, trailing-debounced so a burst of atomic renames (tmp +
 * rename + lock churn) coalesces into one notify. Failure to watch (missing
 * directory, platform error, watcher 'error') is reported via onError and
 * leaves a gate that simply never fires from this source — callers keep the
 * labeled fallback poll, so coverage gaps stay visible instead of silent.
 * Returns { wake, error, close() }.
 * @param {StoreWatchOpts} [opts]
 * @returns {StoreWatchHandle}
 */
export function createStoreWatchWake({ directory, fileName, fileNames, watch = fs.watch, debounceMs = 25, timers, onError } = {}) {
  const watchNames = new Set(fileNames ?? (fileName !== undefined ? [fileName] : STORE_WATCH_FILE_NAMES));
  const wake = createCoalescingWake();
  /** @type {WatcherLike | null} */
  let watcher = null;
  /** @type {unknown} */
  let debounceId = null;
  let closed = false;
  /** @type {unknown} */
  let currentError = null;
  const timersLike = /** @type {TimersLike | undefined} */ (timers);
  const setTimer = /** @type {(callback: () => void, ms: number) => unknown} */ (timersLike?.setTimeout ?? setTimeout);
  const clearTimer = /** @type {(id: unknown) => void} */ (timersLike?.clearTimeout ?? clearTimeout);
  const watchFn = /** @type {(directory: string, listener: (eventType: string, filename: string | null) => void) => WatcherLike} */ (watch);
  const clearDebounce = () => {
    if (debounceId !== null) { clearTimer(debounceId); debounceId = null; }
  };
  /**
   * @param {unknown} err
   * @returns {void}
   */
  const fail = (err) => {
    currentError = err;
    clearDebounce();
    try { watcher?.close(); } catch { /* already closed */ }
    watcher = null;
    if (typeof onError === 'function') onError(err);
  };
  try {
    if (typeof directory !== 'string' || !directory) throw wakeInput();
    if (watchNames.size === 0) throw wakeInput();
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    watcher = watchFn(directory, (_eventType, filename) => {
      if (closed) return;
      if (filename != null && !watchNames.has(path.basename(String(filename)))) return;
      if (debounceMs > 0) {
        clearDebounce();
        debounceId = setTimer(() => { debounceId = null; if (!closed) wake.notify(); }, debounceMs);
      } else {
        wake.notify();
      }
    });
    watcher?.on?.('error', fail);
  } catch (err) {
    fail(err);
  }
  return {
    wake,
    get error() { return currentError; },
    close() {
      if (closed) return;
      closed = true;
      clearDebounce();
      try { watcher?.close(); } catch { /* already closed */ }
      watcher = null;
    },
  };
}

/**
 * Wire a persistent-runs change source into a wake gate. `source` is a runs
 * instance (its subscribe(listener) -> unsubscribe) or a bare subscribe
 * function(listener) -> unsubscribe. Returns the unsubscribe function.
 * Process-local only: the source must live in this process (see header).
 * @param {unknown} source
 * @param {unknown} wake
 * @returns {() => void}
 */
export function subscribeRunsToWake(source, wake) {
  const wakeLike = /** @type {{ notify?: unknown } | null | undefined} */ (wake);
  const subscribe = typeof source === 'function' ? source : /** @type {{ subscribe?: unknown } | null | undefined} */ (source)?.subscribe;
  if (typeof subscribe !== 'function' || typeof wakeLike?.notify !== 'function') throw wakeInput();
  /** @type {(listener: () => void) => unknown} */
  const subscribeFn = /** @type {(listener: () => void) => unknown} */ (subscribe);
  const unsubscribe = subscribeFn.call(source, () => {
    /** @type {{ notify: () => void }} */ (wakeLike).notify();
  });
  return typeof unsubscribe === 'function' ? /** @type {() => void} */ (unsubscribe) : () => {};
}
