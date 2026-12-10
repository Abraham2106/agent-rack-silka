import http from 'node:http';
import https from 'node:https';
import { createHash, timingSafeEqual } from 'node:crypto';
import { exportRun, importRun, failoverRun, NODE_ID_PATTERN } from './run-sync.mjs';
import { redactSecrets } from './redact.mjs';

// Authenticated HTTP/HTTPS transport for run sync packets (MISSION §7.13
// network slice). The packet format and every import/failover claim are
// reused UNCHANGED from run-sync.mjs / persistent-runs.mjs: this module
// only moves bytes between two processes and maps the existing typed domain
// errors onto HTTP statuses. There is NO auto-sync loop here (each verb is
// an explicit request) and NO consensus/CRDT. Transport policy defaults to
// resistance: plaintext HTTP binds/targets loopback only, exactly as the
// loopback slice did, because a bearer token over plaintext is only
// defensible on loopback. A complete `tls` option ({key, cert} PEM strings
// or Buffers supplied by the caller — paths are resolved by callers, this
// module never reads profile files for key material; `pfx` is not accepted)
// additionally allows non-loopback binds/targets over HTTPS, with the
// bearer token retained as defense in depth (TLS provides
// confidentiality/integrity, the token provides authorization). An optional
// `ca` turns on mTLS client-certificate verification (requestCert +
// rejectUnauthorized): a client presenting no/invalid cert fails the
// handshake and sees a connection error client-side, never an ambiguous
// 401. Mutating routes reach the store only after bearer auth
// (constant-time compare over hashed tokens) and a closed-shape JSON body
// within the size cap; every refusal is a typed error with zero writes and
// no packet/token echo.
//
// Auth secret: the token is read by CALLERS from the SILKA_SYNC_TOKEN
// environment variable and passed in as a string. It is never stored in a
// profile, the run store, packets, logs or telemetry, and tool arguments
// never carry it (see the silka_run_sync_fetch MCP extra). Token rotation
// is out of this slice (restart the server with a new env value).

export const SYNC_TOKEN_ENV = 'SILKA_SYNC_TOKEN';
// Bridge env carrying the PATH of a TLS CA PEM file for
// silka_run_sync_fetch (read by run-connector.mjs at fetch time; TLS
// material never travels as a tool argument).
export const SYNC_TLS_CA_ENV = 'SILKA_SYNC_TLS_CA';
export const DEFAULT_MAX_BODY_BYTES = 8 * 1024 * 1024;
export const DEFAULT_SYNC_TIMEOUT_MS = 10000;
export const LOOPBACK_HOSTS = Object.freeze(['127.0.0.1', '::1', 'localhost']);

const fail = (code, message, extra = {}) => Object.assign(new Error(message), { code }, extra);
const input = (message = 'Invalid sync arguments.') => fail('E_INPUT', message);
const policy = (message) => fail('E_POLICY', message);

export function isLoopbackHost(host) {
  if (typeof host !== 'string') return false;
  const normalized = host.trim().toLowerCase().replace(/^\[(.*)\]$/, '$1');
  return LOOPBACK_HOSTS.includes(normalized);
}

// --- TLS option normalization (server + client) -----------------------------
// Material is PEM strings/Buffers supplied BY THE CALLER (the CLI layer
// reads files; the MCP bridge reads SILKA_SYNC_TLS_CA). Validation
// failures are typed and never echo the material itself.
const SERVER_TLS_KEYS = ['key', 'cert', 'ca'];
const CLIENT_TLS_KEYS = ['ca', 'cert', 'key', 'rejectUnauthorized'];

function pemMaterial(value, field) {
  if (typeof value === 'string' && value.trim()) return value;
  if (Buffer.isBuffer(value) && value.length > 0) return value;
  throw input(`Sync TLS ${field} must be a non-empty PEM string or Buffer.`);
}

// Server side: no tls => plaintext (loopback only, unchanged). A tls
// option must be complete (key+cert together); `ca` additionally enables
// mTLS client verification. Incomplete options refuse E_POLICY; malformed
// material/E_INPUT shape refuse E_INPUT (PEM validity itself is proven by
// https.createServer construction in createSyncServer).
function normalizeServerTls(tls, host) {
  if (tls === undefined) {
    if (!isLoopbackHost(host)) {
      throw policy('Sync server binds loopback only over plaintext HTTP (127.0.0.1, ::1 or localhost); a non-loopback bind requires TLS (the tls option with key and cert PEM material).');
    }
    return null;
  }
  if (!tls || typeof tls !== 'object' || Array.isArray(tls)) {
    throw input('Sync server TLS options must be an object with key and cert PEM material.');
  }
  for (const key of Object.keys(tls)) {
    if (!SERVER_TLS_KEYS.includes(key)) {
      throw input('Unsupported sync server TLS option "' + key + '"; supply key and cert PEM material (callers resolve paths).');
    }
  }
  const hasKey = tls.key !== undefined;
  const hasCert = tls.cert !== undefined;
  if (hasKey !== hasCert) throw policy('Sync server TLS options are incomplete: key and cert must be supplied together.');
  if (!hasKey) throw policy('Sync server TLS options are incomplete: key and cert are required.');
  const opts = { key: pemMaterial(tls.key, 'key'), cert: pemMaterial(tls.cert, 'cert') };
  if (tls.ca !== undefined) {
    // mTLS: ca set => request + verify client certs. rejectUnauthorized
    // is always true here: an absent/invalid client cert fails the
    // handshake (client-side connection error), never a silent pass.
    opts.ca = pemMaterial(tls.ca, 'ca');
    opts.requestCert = true;
    opts.rejectUnauthorized = true;
  }
  return opts;
}

// Client side: {ca?, cert?, key?, rejectUnauthorized?}. cert+key are an
// mTLS identity and must be paired. rejectUnauthorized defaults to true
// (Node's verification); false is honored ONLY when the caller passes it
// explicitly — this module never defaults to insecure.
function normalizeClientTls(tls) {
  if (tls === undefined) return undefined;
  if (!tls || typeof tls !== 'object' || Array.isArray(tls)) {
    throw input('Sync client TLS options must be an object (ca, cert, key, rejectUnauthorized).');
  }
  for (const key of Object.keys(tls)) {
    if (!CLIENT_TLS_KEYS.includes(key)) throw input('Unsupported sync client TLS option "' + key + '".');
  }
  const hasCert = tls.cert !== undefined;
  const hasKey = tls.key !== undefined;
  if (hasCert !== hasKey) throw input('Sync client TLS cert and key must be supplied together (mTLS client identity).');
  const opts = {};
  if (tls.ca !== undefined) opts.ca = pemMaterial(tls.ca, 'ca');
  if (hasCert) {
    opts.cert = pemMaterial(tls.cert, 'cert');
    opts.key = pemMaterial(tls.key, 'key');
  }
  if (tls.rejectUnauthorized !== undefined) {
    if (typeof tls.rejectUnauthorized !== 'boolean') throw input('Sync client TLS rejectUnauthorized must be a boolean.');
    opts.rejectUnauthorized = tls.rejectUnauthorized;
  }
  return opts;
}

// Client-side base URL validation (opts.tls = caller-supplied TLS options,
// forwarded by syncRequest): plaintext http is loopback-only (a bearer
// token must never be sent over plaintext HTTP off-host, and TLS options
// over http refuse rather than silently downgrade); https is allowed on
// loopback with or without tls options, and on ANY non-loopback host only
// when tls options are supplied (an empty object means "default CA
// verification via the https transport"). Credentials embedded in the URL
// refuse as well. Returns a URL whose pathname has any trailing slash
// stripped for route joins.
export function validateSyncBaseUrl(baseUrl, opts = {}) {
  const tls = opts?.tls;
  if (typeof baseUrl !== 'string' || !baseUrl.trim()) throw input('A sync base URL is required.');
  let url;
  try { url = new URL(baseUrl); } catch { throw input('Invalid sync base URL.'); }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw policy('Sync server URLs must use http or https.');
  }
  if (url.username || url.password) throw policy('Sync base URLs must not embed credentials.');
  // Shape-validate TLS options eagerly so a bad combo refuses pre-network.
  if (tls !== undefined) normalizeClientTls(tls);
  if (url.protocol === 'http:') {
    if (!isLoopbackHost(url.hostname)) {
      throw policy('Sync client targets loopback only over plaintext HTTP (127.0.0.1, ::1 or localhost); a non-loopback target requires https with TLS options.');
    }
    if (tls !== undefined) {
      throw policy('Sync client TLS options require an https URL; refusing to combine them with plaintext http.');
    }
  } else if (!isLoopbackHost(url.hostname) && tls === undefined) {
    throw policy('Sync client targets a non-loopback host only over https with caller-supplied TLS options (the tls option: ca/cert/key); refusing without them.');
  }
  url.pathname = url.pathname.replace(/\/+$/, '');
  url.search = '';
  url.hash = '';
  return url;
}

function resolveTokenParam(token, env = process.env) {
  const value = (typeof token === 'string' && token) ? token : env?.[SYNC_TOKEN_ENV];
  if (typeof value !== 'string' || !value) {
    throw policy(`Sync authentication requires the ${SYNC_TOKEN_ENV} environment variable (or an explicit token); refusing without it.`);
  }
  return value;
}

function redactForLog(text, token) {
  let out = redactSecrets(String(text ?? ''));
  if (typeof token === 'string' && token) out = out.split(token).join('[redacted]');
  return out;
}

const sha256Digest = (value) => createHash('sha256').update(String(value)).digest();
// Constant-time compare: hashing both sides first makes the compared
// buffers fixed-length, so timingSafeEqual never leaks length and never
// throws on a length mismatch.
function tokenMatches(provided, expected) {
  if (typeof provided !== 'string' || !provided) return false;
  return timingSafeEqual(sha256Digest(provided), sha256Digest(expected));
}

// Domain error -> HTTP status, mirroring the codes persistent-runs and
// run-sync already carry on .code. Conflict and held are both 409 (the
// wire-visible split-brain/stale-writer refusals).
export const SYNC_ERROR_STATUS = Object.freeze({
  E_INPUT: 400,
  E_UNAUTHORIZED: 401,
  E_FORBIDDEN: 403,
  E_POLICY: 403,
  E_NOT_FOUND: 404,
  E_CONFLICT: 409,
  E_HELD: 409,
  E_TOO_LARGE: 413,
});

// Safe scalar extras a domain error may carry onto the wire (ids/epochs/
// indices only — never packet bodies or secrets). The client rebuilds its
// typed error from these so divergenceIndex/actualEpoch survive the wire.
const ERROR_EXTRA_FIELDS = ['divergenceIndex', 'actualEpoch', 'writerNodeId', 'actualWriterNodeId', 'writeEpoch', 'holderId'];
function errorExtras(err) {
  const extras = {};
  for (const field of ERROR_EXTRA_FIELDS) {
    const value = err?.[field];
    if (Number.isSafeInteger(value) || (typeof value === 'string' && value && value.length <= 128)) {
      extras[field] = value;
    }
  }
  return extras;
}

function codeOf(err, fallback = 'E_INTERNAL') {
  return typeof err?.code === 'string' && /^E_[A-Z_]+$/.test(err.code) ? err.code : fallback;
}

// createSyncServer({runs, token, host='127.0.0.1', port=0, now, telemetry,
//   nodeId, deliveryDirectory, maxBodyBytes, tls?, handlers?})
// `runs` is a persistent-runs store instance (the library/test path).
// `handlers` is the CLI-serve bridge adapter ({exportPacket, importPacket,
// failoverPacket} async fns over the MCP bridge tools) — exactly one of
// runs/handlers is required. `tls` ({key, cert, ca?} PEM strings/Buffers,
// paths resolved by the caller) selects HTTPS; without it the server is
// plaintext HTTP and binds loopback only. Returns {listen(), close(), url,
// port, address()} where url/port reflect the bound ephemeral port after
// listen() and url carries the https scheme exactly when tls was supplied.
export function createSyncServer(opts = {}) {
  const {
    runs, handlers, token, host = '127.0.0.1', port = 0, now, telemetry,
    nodeId, deliveryDirectory, maxBodyBytes = DEFAULT_MAX_BODY_BYTES, tls,
  } = opts ?? {};
  const serverTls = normalizeServerTls(tls, host);
  if (!Number.isSafeInteger(port) || port < 0 || port > 65535) throw input('Invalid sync server port.');
  if (!Number.isSafeInteger(maxBodyBytes) || maxBodyBytes < 1) throw input('Invalid sync body size cap.');
  if (nodeId !== undefined && nodeId !== null
      && (typeof nodeId !== 'string' || !NODE_ID_PATTERN.test(nodeId))) throw input('Invalid sync server nodeId.');
  const expectedToken = resolveTokenParam(token);
  const hasRuns = Boolean(runs);
  const hasHandlers = Boolean(handlers);
  if (hasRuns === hasHandlers) {
    throw input('createSyncServer requires exactly one of runs or handlers.');
  }
  if (handlers && (typeof handlers.exportPacket !== 'function'
      || typeof handlers.importPacket !== 'function'
      || typeof handlers.failoverPacket !== 'function')) {
    throw input('Sync handlers must provide exportPacket, importPacket and failoverPacket.');
  }
  if (runs && (typeof runs.runSnapshot !== 'function' || typeof runs.syncPacketState !== 'function'
      || typeof runs.importSyncPacket !== 'function' || typeof runs.failoverSync !== 'function')) {
    throw input('Sync server runs store does not provide the run sync methods.');
  }

  const serverNodeId = nodeId ?? null;

  async function doExport(runId, body) {
    const callOpts = {
      ...(body.cursor !== undefined ? { cursor: body.cursor } : {}),
      ...(body.nodeId !== undefined ? { nodeId: body.nodeId } : serverNodeId ? { nodeId: serverNodeId } : {}),
    };
    if (handlers) return handlers.exportPacket(runId, callOpts);
    return exportRun(runs, runId, {
      ...callOpts,
      ...(deliveryDirectory !== undefined ? { deliveryDirectory } : {}),
      ...(now !== undefined ? { now } : {}),
      ...(telemetry !== undefined ? { telemetry } : {}),
    });
  }

  async function doImport(packet, body) {
    const callOpts = {
      ...(body.participantId !== undefined ? { participantId: body.participantId } : {}),
      ...(body.nodeId !== undefined ? { nodeId: body.nodeId } : serverNodeId ? { nodeId: serverNodeId } : {}),
    };
    if (handlers) return handlers.importPacket(packet, callOpts);
    return importRun(runs, packet, {
      ...callOpts,
      ...(deliveryDirectory !== undefined ? { deliveryDirectory } : {}),
      ...(now !== undefined ? { now } : {}),
      ...(telemetry !== undefined ? { telemetry } : {}),
    });
  }

  async function doFailover(runId, body) {
    let toNodeId = body.toNodeId ?? serverNodeId;
    if (!toNodeId && runs && typeof runs.writerState === 'function') {
      // No configured server node: the store's own node identity (if any)
      // is the failover target — the spec-shaped {expectedEpoch,...} body.
      const writer = runs.writerState({ runId });
      toNodeId = writer?.nodeId ?? null;
    }
    const callOpts = {
      toNodeId, expectedEpoch: body.expectedEpoch,
      ...(body.expectedWriterNodeId !== undefined && body.expectedWriterNodeId !== null
        ? { expectedWriterNodeId: body.expectedWriterNodeId } : {}),
      ...(body.participantId !== undefined ? { participantId: body.participantId } : {}),
    };
    if (handlers) return handlers.failoverPacket(runId, callOpts);
    return failoverRun(runs, runId, {
      ...callOpts,
      ...(now !== undefined ? { now } : {}),
      ...(telemetry !== undefined ? { telemetry } : {}),
    });
  }

  function sendJson(res, status, value) {
    const payload = JSON.stringify(value);
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'content-length': Buffer.byteLength(payload),
    });
    res.end(payload);
  }

  function sendError(res, status, code, message, extras = {}) {
    sendJson(res, status, {
      error: { code, message: redactForLog(message, expectedToken), ...extras },
    });
  }

  function sendDomainError(res, err) {
    const code = codeOf(err);
    const status = SYNC_ERROR_STATUS[code] ?? 500;
    sendError(res, status, code === 'E_INTERNAL' ? 'E_INTERNAL' : code,
      status >= 500 ? 'Sync request failed.' : (err?.message ?? 'Sync request failed.'),
      errorExtras(err));
  }

  // Reads the whole body under the cap; over-cap refuses 413 before any
  // handler/store call, malformed JSON after. Empty bodies read as {}.
  // Past the cap the rest of the body is drained and discarded (destroying
  // the socket mid-upload would eat the 413 itself), with a hard drain
  // ceiling so an endless authenticated stream cannot pin the handler.
  async function readJsonBody(req) {
    const drainCeiling = maxBodyBytes + 8 * 1024 * 1024;
    return new Promise((resolve, reject) => {
      const chunks = [];
      let total = 0;
      let tooLarge = false;
      let settled = false;
      const done = (fn, value) => { if (!settled) { settled = true; fn(value); } };
      req.on('data', (chunk) => {
        total += chunk.length;
        if (total > drainCeiling) {
          done(reject, fail('E_TOO_LARGE', 'Sync request body exceeds the size limit.'));
          req.destroy();
          return;
        }
        if (total > maxBodyBytes) {
          tooLarge = true;
          chunks.length = 0;
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => {
        if (tooLarge) {
          done(reject, fail('E_TOO_LARGE', 'Sync request body exceeds the size limit.'));
          return;
        }
        if (!total) { done(resolve, {}); return; }
        let parsed;
        try { parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
        catch { done(reject, input('Sync request body is not valid JSON.')); return; }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          done(reject, input('Sync request body must be a JSON object.'));
          return;
        }
        done(resolve, parsed);
      });
      req.on('error', (err) => done(reject, err));
    });
  }

  function assertClosedKeys(body, allow) {
    if (Object.keys(body).some((key) => !allow.includes(key))) throw input('Sync request body has unexpected fields.');
  }

  const routes = [
    { pattern: /^\/runs\/([^/]+)\/packet$/, method: 'POST', kind: 'export' },
    { pattern: /^\/runs\/import$/, method: 'POST', kind: 'import' },
    { pattern: /^\/runs\/([^/]+)\/failover$/, method: 'POST', kind: 'failover' },
  ];

  const onRequest = async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const pathname = url.pathname;
      if (req.method === 'GET' && pathname === '/healthz') {
        // Unauthenticated by design; leaks nothing but liveness.
        sendJson(res, 200, { ok: true });
        return;
      }
      const header = req.headers.authorization;
      const provided = typeof header === 'string' && /^Bearer\s+(.+)$/i.test(header)
        ? header.replace(/^Bearer\s+/i, '').trim() : null;
      if (!tokenMatches(provided, expectedToken)) {
        sendError(res, 401, 'E_UNAUTHORIZED', 'unauthorized');
        req.resume();
        return;
      }
      const route = routes.find((r) => r.method === req.method && r.pattern.test(pathname));
      if (!route) {
        sendError(res, 404, 'E_NOT_FOUND', 'Sync route not found.');
        req.resume();
        return;
      }
      const match = pathname.match(route.pattern);
      const body = await readJsonBody(req);
      if (route.kind === 'export') {
        assertClosedKeys(body, ['cursor', 'nodeId']);
        const result = await doExport(decodeURIComponent(match[1]), body);
        sendJson(res, 200, { ok: true, result });
        return;
      }
      if (route.kind === 'import') {
        assertClosedKeys(body, ['packet', 'participantId', 'nodeId']);
        if (!Object.hasOwn(body, 'packet')) throw input('Sync import requires a packet.');
        const result = await doImport(body.packet, body);
        sendJson(res, 200, { ok: true, result });
        return;
      }
      assertClosedKeys(body, ['expectedEpoch', 'expectedWriterNodeId', 'toNodeId', 'participantId']);
      if (!Object.hasOwn(body, 'expectedEpoch')) throw input('Sync failover requires expectedEpoch.');
      const result = await doFailover(decodeURIComponent(match[1]), body);
      sendJson(res, 200, { ok: true, result });
    } catch (err) {
      if (res.headersSent) { res.destroy(); return; }
      try { sendDomainError(res, err); } catch { /* socket already gone */ }
    }
  };

  let httpServer;
  try {
    httpServer = serverTls ? https.createServer(serverTls, onRequest) : http.createServer(onRequest);
  } catch {
    // Bad PEM fails SecureContext creation synchronously: refuse typed at
    // construction with zero listening, never echoing the material.
    throw input('Sync TLS key/cert/ca material is invalid PEM.');
  }
  if (serverTls) {
    // Handshake failures (e.g. an mTLS client cert absent/invalid) surface
    // client-side as connection errors; swallow the server-side noise.
    httpServer.on('tlsClientError', () => {});
  }

  let boundPort = port;
  let listening = false;
  const handle = {
    get url() {
      if (!listening) return null;
      const shown = host === '::1' ? '[::1]' : host;
      return (serverTls ? 'https' : 'http') + '://' + shown + ':' + boundPort;
    },
    get port() { return boundPort; },
    address: () => httpServer.address(),
    server: httpServer,
    async listen() {
      if (listening) return handle;
      await new Promise((resolve, reject) => {
        const onError = (err) => { httpServer.off('listening', onListening); reject(err); };
        const onListening = () => {
          httpServer.off('error', onError);
          resolve();
        };
        httpServer.once('error', onError);
        httpServer.once('listening', onListening);
        httpServer.listen(port, host);
      });
      listening = true;
      const address = httpServer.address();
      if (address && typeof address === 'object') boundPort = address.port;
      return handle;
    },
    async close() {
      if (!listening) return;
      listening = false;
      await new Promise((resolve) => {
        httpServer.close(() => resolve());
        // Do not let keep-alive fetch sockets hold the close (or a test) open.
        httpServer.closeAllConnections?.();
      });
    },
  };
  return handle;
}

// --- Client -----------------------------------------------------------------
// Each helper takes the bearer token as a string param (callers resolve it
// from SILKA_SYNC_TOKEN; the fallback below reads only that env var, never
// a profile file) and an injectable fetch (default: global fetch). When the
// caller supplies `tls` options ({ca?, cert?, key?, rejectUnauthorized?}
// PEM strings/Buffers resolved by the caller), requests go through the
// node:https transport below instead of fetch: undici/global fetch cannot
// take per-request TLS options, and no agent/undici dependency is added.
// An explicit fetchImpl is then ignored (tls wins — documented choice).
// Requests are bounded by an AbortController timeout (10s default).
// Non-2xx replies reject with a typed error carrying .status and the
// server's .code (plus the safe extras) when present; transport failures
// (including TLS handshake failures) reject E_NETWORK and timeouts
// E_TIMEOUT identically on both transports. Nothing here logs the token.

function httpsSyncRequest({ url, bodyText, token, tls, signal }) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (fn, value) => { if (!settled) { settled = true; fn(value); } };
    const req = https.request({
      protocol: 'https:',
      hostname: url.hostname,
      port: url.port || 443,
      path: url.pathname + url.search,
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + token,
        'content-type': 'application/json',
        accept: 'application/json',
        'content-length': Buffer.byteLength(bodyText),
      },
      // ca/cert/key/rejectUnauthorized forwarded verbatim from the
      // normalized caller options (rejectUnauthorized only present when
      // the caller set it explicitly; Node defaults verification on).
      ...tls,
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        signal?.removeEventListener?.('abort', onAbort);
        const text = Buffer.concat(chunks).toString('utf8');
        done(resolve, { status: res.statusCode ?? 0, text: async () => text });
      });
      res.on('error', (err) => {
        signal?.removeEventListener?.('abort', onAbort);
        done(reject, err);
      });
    });
    const onAbort = () => {
      const err = new Error('Sync request was aborted.');
      err.name = 'AbortError';
      req.destroy(err);
    };
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener?.('abort', onAbort, { once: true });
    }
    req.on('error', (err) => {
      signal?.removeEventListener?.('abort', onAbort);
      done(reject, err);
    });
    req.end(bodyText);
  });
}

async function syncRequest({ baseUrl, token, route, body, fetchImpl, timeoutMs, signal, tls }) {
  const base = validateSyncBaseUrl(baseUrl, { tls });
  const clientTls = normalizeClientTls(tls);
  const resolvedToken = resolveTokenParam(token);
  const fetchFn = fetchImpl ?? globalThis.fetch;
  if (clientTls === undefined && typeof fetchFn !== 'function') {
    throw fail('E_POLICY', 'No fetch implementation is available for sync requests.');
  }
  const timeout = timeoutMs === undefined ? DEFAULT_SYNC_TIMEOUT_MS : timeoutMs;
  if (!Number.isFinite(timeout) || timeout <= 0) throw input('Invalid sync request timeout.');
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeout);
  const onCallerAbort = () => controller.abort();
  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener?.('abort', onCallerAbort, { once: true });
  }
  let response;
  try {
    // origin + trimmed pathname: a bare-origin URL serializes with a
    // trailing slash, which would double-slash the route join.
    const requestUrl = base.origin + base.pathname.replace(/\/+$/, '') + route;
    const bodyText = JSON.stringify(body ?? {});
    response = clientTls !== undefined
      ? await httpsSyncRequest({
        url: new URL(requestUrl), bodyText, token: resolvedToken, tls: clientTls, signal: controller.signal,
      })
      : await fetchFn(requestUrl, {
        method: 'POST',
        headers: {
          authorization: 'Bearer ' + resolvedToken,
          'content-type': 'application/json',
          accept: 'application/json',
        },
        body: bodyText,
        signal: controller.signal,
      });
  } catch (err) {
    if (timedOut) throw fail('E_TIMEOUT', 'Sync request timed out.');
    if (err?.name === 'AbortError' || signal?.aborted) throw fail('E_ABORTED', 'Sync request was aborted.');
    throw fail('E_NETWORK', redactForLog('Sync request failed: ' + (err?.message ?? 'network error'), resolvedToken));
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener?.('abort', onCallerAbort);
  }
  const text = typeof response?.text === 'function' ? await response.text() : '';
  let parsed = null;
  if (text) { try { parsed = JSON.parse(text); } catch { parsed = null; } }
  const status = Number(response?.status) || 0;
  if (status < 200 || status >= 300) {
    const serverError = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed.error : null;
    const code = typeof serverError?.code === 'string' && /^E_[A-Z_]+$/.test(serverError.code)
      ? serverError.code : 'E_SYNC_HTTP';
    const message = redactForLog(
      typeof serverError?.message === 'string' && serverError.message ? serverError.message
        : code === 'E_UNAUTHORIZED' ? 'unauthorized' : 'Sync request failed.',
      resolvedToken,
    );
    throw Object.assign(new Error(message), { code, status }, errorExtras(serverError ?? {}));
  }
  if (!parsed || typeof parsed !== 'object' || parsed.ok !== true || !Object.hasOwn(parsed, 'result')) {
    throw Object.assign(new Error('Invalid sync response.'), { code: 'E_RESPONSE', status });
  }
  return parsed.result;
}

const uuidSegment = (runId, field = 'runId') => {
  if (typeof runId !== 'string' || !runId) throw input('A sync ' + field + ' is required.');
  return encodeURIComponent(runId);
};

// fetchSyncPacket({baseUrl, token, runId, cursor?, nodeId?, fetch?, tls?, timeoutMs?, signal?})
// -> the exportRun packet from the remote sync server (loopback http, or
// https on any host when tls options are supplied).
export async function fetchSyncPacket(opts = {}) {
  const { baseUrl, token, runId, cursor, nodeId, fetch: fetchImpl, tls, timeoutMs, signal } = opts ?? {};
  return syncRequest({
    baseUrl, token, fetchImpl, tls, timeoutMs, signal,
    route: '/runs/' + uuidSegment(runId) + '/packet',
    body: {
      ...(cursor !== undefined ? { cursor } : {}),
      ...(nodeId !== undefined ? { nodeId } : {}),
    },
  });
}

// pushSyncPacket({baseUrl, token, packet, participantId?, nodeId?, fetch?, tls?, timeoutMs?, signal?})
// -> the import result from the remote sync server.
export async function pushSyncPacket(opts = {}) {
  const { baseUrl, token, packet, participantId, nodeId, fetch: fetchImpl, tls, timeoutMs, signal } = opts ?? {};
  if (!packet || typeof packet !== 'object' || Array.isArray(packet)) throw input('A sync packet is required.');
  return syncRequest({
    baseUrl, token, fetchImpl, tls, timeoutMs, signal,
    route: '/runs/import',
    body: {
      packet,
      ...(participantId !== undefined ? { participantId } : {}),
      ...(nodeId !== undefined ? { nodeId } : {}),
    },
  });
}

// remoteFailover({baseUrl, token, runId, toNodeId?, expectedEpoch, expectedWriterNodeId?, participantId?, fetch?, tls?, timeoutMs?, signal?})
// -> the failover result. Without toNodeId the remote node takes writer
// itself (the server's configured node identity).
export async function remoteFailover(opts = {}) {
  const {
    baseUrl, token, runId, toNodeId, expectedEpoch, expectedWriterNodeId,
    participantId, fetch: fetchImpl, tls, timeoutMs, signal,
  } = opts ?? {};
  if (!Number.isSafeInteger(expectedEpoch) || expectedEpoch < 0) throw input('Remote failover requires a non-negative expectedEpoch.');
  return syncRequest({
    baseUrl, token, fetchImpl, tls, timeoutMs, signal,
    route: '/runs/' + uuidSegment(runId) + '/failover',
    body: {
      ...(toNodeId !== undefined ? { toNodeId } : {}),
      expectedEpoch,
      ...(expectedWriterNodeId !== undefined ? { expectedWriterNodeId } : {}),
      ...(participantId !== undefined ? { participantId } : {}),
    },
  });
}
