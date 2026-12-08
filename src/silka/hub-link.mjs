// Link to the hub that survives cuts: if the hub restarts (new token) or the
// SSE connection falls by inactivity, the next call reconnects instead of failing
// instead of failing indefinitely with "fetch failed".

const READ_METHOD = /^(list|get|read|status|logs?|identity|ping)/i;
const READ_TOOL = /(_list|_status|_logs|_identity|list_available|_search|_state|_notes|_decisions|_changes)$/i;

/** Legible text for network errors: "fetch failed" says nothing on its own. */
export function describeNetError(err) {
  const msg = err instanceof Error ? err.message : String(err);
  const cause = err?.cause;
  const code = cause?.code || err?.code;
  const where = cause?.address ? ` ${cause.address}${cause.port ? `:${cause.port}` : ''}` : '';
  if (code && !msg.includes(code)) return `${msg} (${code}${where})`;
  return msg;
}

/** The request never came to the hub: retry cannot duplicate anything. */
export function isNotSentError(err) {
  const code = err?.cause?.code || err?.code;
  if (code === 'ECONNREFUSED' || code === 'ENOTFOUND' || code === 'EAI_AGAIN') return true;
  const msg = String(err?.message || err);
  return /not connected|no hub is running|no hay hub|transport (is )?closed|SSE error|Session not found|401|403|unauthorized/i.test(msg);
}

/** Connection error (not tool logic). */
export function isConnectionError(err) {
  if (isNotSentError(err)) return true;
  const code = err?.cause?.code || err?.code;
  if (['ECONNRESET', 'EPIPE', 'ETIMEDOUT', 'UND_ERR_SOCKET', 'UND_ERR_BODY_TIMEOUT', 'UND_ERR_CLOSED'].includes(code)) return true;
  return /fetch failed|terminated|socket hang up|other side closed|connection closed|network/i.test(String(err?.message || err));
}

function isReadCall(method, args) {
  if (READ_METHOD.test(method)) return true;
  if (method === 'callTool') {
    const name = typeof args[0] === 'string' ? args[0] : args[0]?.name;
    return READ_TOOL.test(String(name || ''));
  }
  return false;
}

/**
 * Returns an object with the same methods as the client that creates `open()`, but that
 * It reconnects automatically. `open()` must return a connected client with `close()`.
 * Retry once after reconnect if the request did not reach the hub, or if it is read.
 */
export function createHubLink(open, { onState } = {}) {
  let client = null;
  let opening = null;
  let closed = false;

  async function current() {
    if (closed) throw new Error('The hub connection is closed.');
    if (client) return client;
    if (!opening) {
      opening = (async () => {
        try {
          const connected = await open();
          if (closed) {
            await connected.close?.().catch(() => {});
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

  async function drop() {
    const old = client;
    client = null;
    if (old) await old.close?.().catch(() => {});
  }

  async function call(method, args) {
    let c = await current();
    try {
      return await c[method](...args);
    } catch (err) {
      if (!isConnectionError(err)) throw err;
      onState?.({ ok: false, error: describeNetError(err) });
      await drop();
      if (!isNotSentError(err) && !isReadCall(method, args)) {
        throw new Error(`The hub connection dropped during ${method}. Not retrying to avoid duplicate writes. ${describeNetError(err)}`);
      }
      c = await current();
      return c[method](...args);
    }
  }

  return new Proxy({}, {
    get(_target, prop) {
      if (prop === 'then') return undefined; // It's not a promise.
      if (prop === 'close') return async () => { closed = true; await drop(); };
      if (prop === 'reconnect') return async () => { await drop(); return current(); };
      if (prop === 'connect') return async () => { await current(); };
      if (typeof prop !== 'string') return undefined;
      return (...args) => call(prop, args);
    },
  });
}
