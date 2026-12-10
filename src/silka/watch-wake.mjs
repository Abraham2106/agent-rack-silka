import fs from 'node:fs';
import path from 'node:path';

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
//   atomic rename of runs.json (writeDurableJson). So the production wake
//   source is fs.watch on that directory, filtered to runs.json.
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

const wakeInput = () => Object.assign(new Error('Invalid wake arguments.'), { code: 'E_INPUT' });

/**
 * A coalescing wake gate. notify() either resolves current waiters ('event')
 * or, when a pass is in flight, sets a single pending flag: any number of
 * mutations during one pass coalesce to at most one extra pass. Loops call
 * clearPending() right before a pass starts — mutations that landed before
 * that point are already visible to the pass's fresh reads, so they must not
 * schedule another pass; mutations during the pass set the flag again.
 * wait() races notify against a fallback timeout (injectable sleep or
 * setTimeout/clearTimeout timers) and an optional AbortSignal.
 */
export function createCoalescingWake() {
  let pending = false;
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
        let timerId;
        let timerArmed = false;
        const clearTimer = timers?.clearTimeout ?? clearTimeout;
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
            Promise.resolve().then(() => sleep(timeoutMs))
              .then(() => finish('fallback'), () => finish('fallback'));
          } else {
            const setTimer = timers?.setTimeout ?? setTimeout;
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
 */
export function createStoreWatchWake({ directory, fileName = 'runs.json', watch = fs.watch, debounceMs = 25, timers, onError } = {}) {
  const wake = createCoalescingWake();
  let watcher = null;
  let debounceId = null;
  let closed = false;
  let currentError = null;
  const setTimer = timers?.setTimeout ?? setTimeout;
  const clearTimer = timers?.clearTimeout ?? clearTimeout;
  const clearDebounce = () => {
    if (debounceId !== null) { clearTimer(debounceId); debounceId = null; }
  };
  const fail = (err) => {
    currentError = err;
    clearDebounce();
    try { watcher?.close(); } catch { /* already closed */ }
    watcher = null;
    if (typeof onError === 'function') onError(err);
  };
  try {
    if (typeof directory !== 'string' || !directory) throw wakeInput();
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    watcher = watch(directory, (_eventType, filename) => {
      if (closed) return;
      if (filename != null && path.basename(String(filename)) !== fileName) return;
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
 */
export function subscribeRunsToWake(source, wake) {
  const subscribe = typeof source === 'function' ? source : source?.subscribe;
  if (typeof subscribe !== 'function' || typeof wake?.notify !== 'function') throw wakeInput();
  const unsubscribe = subscribe.call(source, () => wake.notify());
  return typeof unsubscribe === 'function' ? unsubscribe : () => {};
}
