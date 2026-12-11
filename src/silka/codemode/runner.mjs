import { fork } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { formatRuntimeError, isSilkaError, silkaError } from './errors.mjs';
import { HEAP_MB, MAX_IPC_CALLS, wallMs } from './limits.mjs';
import { validateIpcPayload } from './api-schema.mjs';

/** @typedef {{type?: string, value?: unknown, error?: unknown, id: number, path: string[], args: unknown[], [key: string]: unknown}} ChildMessage */

const DIR = path.dirname(fileURLToPath(import.meta.url));
const CHILD = path.join(DIR, 'sandbox-child.mjs');
const PRELOAD = path.join(DIR, 'sandbox-preload.mjs');
// With --permission and without --allow-fs-read, Node cannot even load the sandbox itself.
// You can read only your files (no other paths, no writing).
const SANDBOX_FILES = ['sandbox-child.mjs', 'sandbox-preload.mjs', 'sandbox-hook.mjs', 'errors.mjs']
  .map((name) => path.join(DIR, name));

export class SandboxRunner {
  /**
   * @param {{ onApiCall: (path: string[], args: unknown[]) => Promise<unknown>, timeoutSeconds?: number, heapMb?: number, ipcCallLimit?: number }} opts
   */
  constructor(opts) {
    this.onApiCall = opts.onApiCall;
    this.timeoutSeconds = opts.timeoutSeconds;
    this.heapMb = opts.heapMb ?? HEAP_MB;
    this.ipcCallLimit = opts.ipcCallLimit ?? MAX_IPC_CALLS;
    this.child = null;
    this.ipcCalls = 0;
    this.cancelled = false;
  }

  /**
   * @returns {void}
   */
  cancel() {
    this.cancelled = true;
    if (this.child && !this.child.killed) {
      this.child.kill('SIGTERM');
    }
  }

  /**
   * @param {string} code
   * @returns {Promise<unknown>}
   */
  async run(code) {
    const deadline = Date.now() + wallMs(this.timeoutSeconds);
    return new Promise((resolve, reject) => {
      const child = fork(CHILD, [], {
        execArgv: [
          '--permission',
          ...SANDBOX_FILES.map((file) => `--allow-fs-read=${file}`),
          `--max-old-space-size=${this.heapMb}`,
          '--import',
          pathToFileURL(PRELOAD).href, // in Windows --import requires a file:// URL, no 'C:...'
        ],
        stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
        env: { ...process.env, SILKA_SANDBOX: '1' },
      });
      this.child = child;
      let settled = false;
      /**
       * @param {(value: unknown) => void} fn
       * @param {unknown} value
       * @returns {void}
       */
      function finish(fn, value) {
        if (settled) return;
        settled = true;
        clearInterval(watch);
        fn(value);
      }

      const watch = setInterval(() => {
        if (Date.now() > deadline) {
          this.cancel();
          finish(reject, silkaError('E_LIMIT', 'Execution timed out.', { limit: 'wallSeconds', max: wallMs(this.timeoutSeconds) / 1000 }));
        }
      }, 250);

      /**
       * @type {(msg: ChildMessage) => Promise<void>}
       */
      const onMessage = async (msg) => {
        if (!msg || typeof msg !== 'object') return;
        if (msg.type === 'done') {
          child.kill();
          finish(resolve, msg.value);
          return;
        }
        if (msg.type === 'error') {
          child.kill();
          finish(reject, msg.error || silkaError('E_RUNTIME', 'Error en sandbox'));
          return;
        }
        if (msg.type === 'api') {
          this.ipcCalls += 1;
          if (this.ipcCalls > this.ipcCallLimit) {
            this.cancel();
            finish(reject, silkaError('E_LIMIT', 'Demasiadas llamadas IPC.', { limit: 'ipcCalls', max: this.ipcCallLimit, value: this.ipcCalls }));
            return;
          }
          try {
            validateIpcPayload(msg);
            const value = await this.onApiCall(msg.path, msg.args);
            child.send({ type: 'api-result', id: msg.id, ok: true, value });
          } catch (err) {
            const error = isSilkaError(err)
              ? err
              : formatRuntimeError(err);
            child.send({ type: 'api-result', id: msg.id, ok: false, error });
          }
        }
      };
      child.on('message', onMessage);

      child.on('error', (err) => {
        finish(reject, formatRuntimeError(err));
      });

      child.on('close', (exitCode, signal) => { // 'close 'waits for stderr to empty (with' exit 'the detail was lost)
        if (settled) return;
        if (this.cancelled) {
          finish(reject, silkaError('E_LIMIT', 'Execution cancelled.'));
          return;
        }
        if (exitCode !== 0) {
          // FR-CM-05: the error returns complete (before it was discarded stderr and only the code was left).
          const detail = stderrText.trim().split('\n').slice(-8).join('\n');
          finish(reject, silkaError('E_RUNTIME', `The sandbox ended with code ${exitCode}${signal ? ` (${signal})` : ''}.${detail ? `\n${detail}` : ''}`));
        }
      });
      let stderrText = '';
      child.stderr?.on('data', (chunk) => { stderrText = (stderrText + chunk).slice(-8000); });

      child.send({ type: 'run', code });
    });
  }
}

/** Run a safety test snippet on the sandbox (without API). */
/**
 * @param {string} code
 * @param {{timeoutSeconds?: number, heapMb?: number, ipcCallLimit?: number}} [opts]
 * @returns {Promise<unknown>}
 */
export async function runSandboxSnippet(code, { timeoutSeconds = 15, heapMb = HEAP_MB, ipcCallLimit = 5 } = {}) {
  const runner = new SandboxRunner({
    timeoutSeconds,
    heapMb,
    ipcCallLimit,
    onApiCall: async () => {
      throw silkaError('E_POLICY', 'Llamada API inesperada en snippet de seguridad.');
    },
  });
  try {
    return await runner.run(code);
  } catch (err) {
    throw isSilkaError(err) ? err : formatRuntimeError(err);
  }
}
