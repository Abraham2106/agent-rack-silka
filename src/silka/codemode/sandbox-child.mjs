import { formatRuntimeError } from './errors.mjs';

/** @typedef {{code: string, message: string, [key: string]: unknown}} PlainErrorObject */
/** @typedef {{type?: string, id?: number, ok?: boolean, value?: unknown, error?: {message?: string, [key: string]: unknown}, code?: string}} ParentMessage */
/** @typedef {{resolve: (value: unknown) => void, reject: (err: unknown) => void}} PendingSlot */

// SEC-02: the Node 22 mode permission does not cut the network. In addition to denying the modules
// (sandbox-holk), you remove the globals that open it and you access them to internal bindings.
// They are replaced by functions that fail with E_POLICY (a "is not defined" does not explain why).
/**
 * @param {string} name
 * @returns {() => never}
 */
const networkDenied = (name) => function denied() {
  throw Object.assign(new Error(`E_POLICY: '${name}' (red) no permitido en Code Mode`), { code: 'E_POLICY' });
};
for (const name of ['fetch', 'WebSocket', 'EventSource']) {
  try { Object.defineProperty(globalThis, name, { value: networkDenied(name), configurable: false, writable: false }); } catch { /* */ }
}
/** @type {Record<string, unknown>} */
const globals = /** @type {Record<string, unknown>} */ (globalThis);
for (const name of ['Request', 'Response', 'Headers', 'FormData']) {
  try { delete globals[name]; } catch { /* no configurable */ }
}
for (const name of ['binding', '_linkedBinding', 'dlopen']) {
  try { Object.defineProperty(process, name, { value: undefined, configurable: false, writable: false }); } catch { /* */ }
}

/** Error does not survive the IPC (they are serialized without message): they are sent as a flat object. */
/**
 * @param {unknown} err
 * @returns {PlainErrorObject}
 */
function plainError(err) {
  const coded = /** @type {{code?: unknown, permission?: unknown, message?: unknown} | null | undefined} */ (err);
  // An access denied by the permission model is a policy violation (FR-CM-05: E_POLICY).
  if (coded?.code === 'ERR_ACCESS_DENIED') {
    return { code: 'E_POLICY', message: `E_POLICY: access to ${String(coded.permission || 'system resource')} not allowed in Code Mode (${String(coded.message)})` };
  }
  const base = formatRuntimeError(err);
  return { ...base, code: base?.code, message: base?.message ?? String(err) };
}

const TOP = new Set(['launch', 'wait', 'waitAll', 'status', 'card', 'get', 'send', 'cancel']);
const NS = new Set(['plan', 'state', 'memory', 'agents', 'review', 'merge', 'workspace']);

let invokeSeq = 0;
/** @type {Map<number, PendingSlot>} */
const pending = new Map();

/**
 * @param {string[]} path
 * @returns {unknown}
 */
function makeNamespace(path) {
  return new Proxy({}, {
    get(_, method) {
      if (typeof method !== 'string') return undefined;
      /** @type {(...args: unknown[]) => Promise<unknown>} */
      const call = (...args) => invokeApi([...path, method], args);
      return call;
    },
  });
}

/**
 * @param {string[]} path
 * @param {unknown[]} args
 * @returns {Promise<unknown>}
 */
function invokeApi(path, args) {
  const id = ++invokeSeq;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    process.send?.({ type: 'api', id, path, args });
  });
}

const silka = new Proxy({}, {
  get(_, key) {
    if (typeof key !== 'string') return undefined;
    if (TOP.has(key)) {
      /** @type {(...args: unknown[]) => Promise<unknown>} */
      const callTop = (...args) => invokeApi([key], args);
      return callTop;
    }
    if (NS.has(key)) return makeNamespace([key]);
    return undefined;
  },
});

/**
 * @param {ParentMessage} msg
 * @returns {Promise<void>}
 */
async function onMessage(msg) {
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'api-result') {
    const slot = pending.get(msg.id ?? -1);
    if (!slot) return;
    pending.delete(msg.id ?? -1);
    if (msg.ok) slot.resolve(msg.value);
    else slot.reject(Object.assign(new Error(msg.error?.message || 'Error en API'), msg.error || {}));
    return;
  }
  if (msg.type === 'run') {
    try {
      const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
      const fn = new AsyncFunction('silka', String(msg.code || ''));
      const value = await fn(silka);
      process.send?.({ type: 'done', value });
    } catch (err) {
      process.send?.({ type: 'error', error: plainError(err) });
    }
  }
}

process.on('message', onMessage);
