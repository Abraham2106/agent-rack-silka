// Link to the hub that survives cuts: if the hub restarts (new token) or the
// SSE connection falls by inactivity, the next call reconnects instead of failing
// instead of failing indefinitely with "fetch failed".

/**
 * @typedef {{ message?: unknown, code?: unknown, cause?: { code?: unknown, address?: unknown, port?: unknown } | null | undefined }} NetErrorLike
 * @typedef {{ ok: boolean, error?: string }} HubLinkState
 * @typedef {{ onState?: (state: HubLinkState) => void }} HubLinkOpts
 * @typedef {(...callArgs: unknown[]) => unknown} HubMethodFn
 */

const READ_METHOD = /^(list|get|read|status|logs?|identity|ping)/i;
const READ_TOOL = /(_list|_status|_logs|_identity|list_available|_search|_state|_notes|_decisions|_changes)$/i;

/**
 * Legible text for network errors: "fetch failed" says nothing on its own.
 * @param {unknown} err
 * @returns {string}
 */
export function describeNetError(err) {
  const record = /** @type {NetErrorLike | null | undefined} */ (err);
  const msg = err instanceof Error ? err.message : String(err);
  const cause = record?.cause;
  const code = /** @type {string | undefined} */ (cause?.code || record?.code);
  const where = cause?.address ? ` ${cause.address}${cause.port ? `:${cause.port}` : ''}` : '';
  if (code && !msg.includes(code)) return `${msg} (${code}${where})`;
  return msg;
}

/**
 * The request never came to the hub: retry cannot duplicate anything.
 * @param {unknown} err
 * @returns {boolean}
 */
export function isNotSentError(err) {
  const record = /** @type {NetErrorLike | null | undefined} */ (err);
  const code = record?.cause?.code || record?.code;
  if (code === 'ECONNREFUSED' || code === 'ENOTFOUND' || code === 'EAI_AGAIN') return true;
  const msg = String(record?.message || err);
  return /not connected|no hub is running|no hay hub|transport (is )?closed|SSE error|Session not found|401|403|unauthorized/i.test(msg);
}

/**
 * Connection error (not tool logic).
 * @param {unknown} err
 * @returns {boolean}
 */
export function isConnectionError(err) {
  if (isNotSentError(err)) return true;
  const record = /** @type {NetErrorLike | null | undefined} */ (err);
  const code = record?.cause?.code || record?.code;
  if (['ECONNRESET', 'EPIPE', 'ETIMEDOUT', 'UND_ERR_SOCKET', 'UND_ERR_BODY_TIMEOUT', 'UND_ERR_CLOSED'].includes(/** @type {string} */ (code))) return true;
  return /fetch failed|terminated|socket hang up|other side closed|connection closed|network/i.test(String(record?.message || err));
}

/**
 * @param {string} method
 * @param {unknown[]} args
 * @returns {boolean}
 */
function isReadCall(method, args) {
  if (READ_METHOD.test(method)) return true;
  if (method === 'callTool') {
    const name = typeof args[0] === 'string' ? args[0] : /** @type {{ name?: unknown } | null | undefined} */ (args[0])?.name;
    return READ_TOOL.test(String(name || ''));
  }
  return false;
}

/**
 * Returns an object with the same methods as the client that creates `open()`, but that
 * It reconnects automatically. `open()` must return a connected client with `close()`.
 * Retry once after reconnect if the request did not reach the hub, or if it is read.
 * @param {() => Promise<object>} open
 * @param {HubLinkOpts} [opts]
 * @returns {unknown}
 */
export function createHubLink(open, { onState } = {}) {
  /** @type {object | null} */
  let client = null;
  /** @type {Promise<object> | null} */
  let opening = null;
  let closed = false;

  /**
   * @returns {Promise<object>}
   */
  async function current() {
    if (closed) throw new Error('The hub connection is closed.');
    if (client) return client;
    if (!opening) {
      opening = (async () => {
        try {
          const connected = await open();
          if (closed) {
            await /** @type {{ close?: () => Promise<unknown> }} */ (connected).close?.().catch(() => {});
            throw new Error('The hub connection is closed.');
          }
          client = connected;
          onState?.({ ok: true });
          return client;
        } finally {
          opening = null;
        }
      })();
    }
    return opening;
  }

  /**
   * @returns {Promise<void>}
   */
  async function drop() {
    const old = client;
    client = null;
    if (old) await /** @type {{ close?: () => Promise<unknown> }} */ (old).close?.().catch(() => {});
  }

  /**
   * @param {string} method
   * @param {unknown[]} args
   * @returns {Promise<unknown>}
   */
  async function call(method, args) {
    let c = await current();
    try {
      return await /** @type {HubMethodFn} */ (/** @type {Record<string, HubMethodFn>} */ (c)[method])(...args);
    } catch (err) {
      if (!isConnectionError(err)) throw err;
      onState?.({ ok: false, error: describeNetError(err) });
      await drop();
      if (!isNotSentError(err) && !isReadCall(method, args)) {
        throw new Error(`The hub connection dropped during ${method}. Not retrying to avoid duplicate writes. ${describeNetError(err)}`);
      }
      c = await current();
      return /** @type {HubMethodFn} */ (/** @type {Record<string, HubMethodFn>} */ (c)[method])(...args);
    }
  }

  return new Proxy({}, {
    get(_target, prop) {
      if (prop === 'then') return undefined; // It's not a promise.
      if (prop === 'close') return async () => { closed = true; await drop(); };
      if (prop === 'reconnect') return async () => { await drop(); return current(); };
      if (prop === 'connect') return async () => { await current(); };
      if (typeof prop !== 'string') return undefined;
      return (
        /** @param {unknown[]} args @returns {Promise<unknown>} */
        (...args) => call(prop, args)
      );
    },
  });
}
