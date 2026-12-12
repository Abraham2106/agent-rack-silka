// Run the workspace scan out of the TUI thread and save the last result.
import { Worker } from 'node:worker_threads';

/**
 * @typedef {{ id?: number, hot?: string[], board?: import('./workspace-worker.mjs').WorkspaceBoard | null, clear?: boolean, error?: string }} ScanResult
 */
/**
 * @typedef {{ hot: Set<string>, board: import('./workspace-worker.mjs').WorkspaceBoard | null, clear: boolean }} ScannerState
 */
/**
 * @typedef {{ onUpdate?: () => void, everyMs?: number, inline?: ((job: import('./workspace-worker.mjs').ScanWorkspacesArgs) => ScanResult) | null }} ScannerOptions
 */
/**
 * @typedef {{ request: (job: import('./workspace-worker.mjs').ScanWorkspacesArgs, sig: string) => void, latest: () => ScannerState, close: () => Promise<void> }} WorkspaceScanner
 */
/**
 * @typedef {{ postMessage: (message: unknown) => void, terminate: () => Promise<unknown>, unref: () => void, on: (event: string, listener: (result: ScanResult) => void) => unknown }} WorkerLike
 */

/** @type {ScannerState} */
const EMPTY = { hot: new Set(), board: null, clear: true };

/**
 * @param {ScannerOptions} [opts]
 * @returns {WorkspaceScanner}
 */
export function createWorkspaceScanner({ onUpdate, everyMs = 3000, inline = null } = {}) {
  /** @type {ScannerState} */
  let latest = EMPTY;
  let busy = false;
  let lastAt = 0;
  let lastSig = '';
  /** @type {{ job: import('./workspace-worker.mjs').ScanWorkspacesArgs, sig: string } | null} */
  let pending = null;
  let seq = 0;
  /** @type {WorkerLike | null} */
  let worker = null;
  let closed = false;

  /** @param {ScanResult} result */
  function accept(result) {
    busy = false;
    if (closed || !result || result.error) return;
    latest = { hot: new Set(result.hot || []), board: result.board ?? null, clear: Boolean(result.clear) };
    onUpdate?.();
    if (pending) { const next = pending; pending = null; run(next.job, next.sig); }
  }

  try {
    if (!inline) {
      worker = new Worker(new URL('./workspace-worker.mjs', import.meta.url));
      worker.unref();
      worker.on('message', accept);
      worker.on('error', () => { worker = null; busy = false; });
    }
  } catch {
    worker = null;
  }

  /**
   * @param {import('./workspace-worker.mjs').ScanWorkspacesArgs} job
   * @param {string} sig
   * @returns {Promise<void>}
   */
  async function run(job, sig) {
    busy = true;
    lastAt = Date.now();
    lastSig = sig;
    if (worker) {
      worker.postMessage({ id: ++seq, ...JSON.parse(JSON.stringify(job)) });
      return;
    }
    // No worker (rare environment): same work, but at least spaced.
    const scan = inline || (await import('./workspace-worker.mjs')).scanWorkspaces;
    setTimeout(() => {
      try { accept(scan(job)); } catch { busy = false; }
    }, 0);
  }

  return {
    /** Ask for a scan if it plays: it changed a state or passed `everyMs`. */
    request(job, sig) {
      if (closed) return;
      const due = sig !== lastSig || Date.now() - lastAt >= everyMs;
      if (!due) return;
      if (busy) { if (sig !== lastSig) pending = { job, sig }; return; }
      run(job, sig);
    },
    latest: () => latest,
    async close() {
      closed = true;
      if (worker) await worker.terminate().catch(() => {});
    },
  };
}
