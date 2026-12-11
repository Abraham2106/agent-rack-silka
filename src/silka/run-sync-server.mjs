import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { createHash, timingSafeEqual } from 'node:crypto';
import { exportRun, importRun, failoverRun, NODE_ID_PATTERN } from './run-sync.mjs';
import { redactSecrets } from './redact.mjs';

/**
 * @typedef {{ [key: string]: unknown }} LooseObject
 * @typedef {Error & { code: string, divergenceIndex?: number, actualEpoch?: number, actualWriterNodeId?: string | null, writerNodeId?: string | null, writeEpoch?: number, holderId?: unknown, runId?: string }} SyncCodedError
 * @typedef {string | Buffer} PemMaterial
 * @typedef {{ key?: PemMaterial, cert?: PemMaterial, ca?: PemMaterial }} ServerTlsOptions
 * @typedef {{ key: PemMaterial, cert: PemMaterial, ca?: PemMaterial, requestCert?: boolean, rejectUnauthorized?: boolean }} ServerTlsNormalized
 * @typedef {{ ca?: PemMaterial, cert?: PemMaterial, key?: PemMaterial, rejectUnauthorized?: boolean }} ClientTlsOptions
 * @typedef {{ ca?: PemMaterial, cert?: PemMaterial, key?: PemMaterial, rejectUnauthorized: boolean }} ClientTlsNormalized
 * @typedef {{ tokenHash: string, revoked?: boolean }} TokenRingEntry
 * @typedef {Record<string, TokenRingEntry>} TokenRingMap
 * @typedef {TokenRingMap | (() => TokenRingMap | null | undefined)} TokenRingOption
 * @typedef {{ hashBuf: Buffer, revoked: boolean }} NormalizedRingEntry
 * @typedef {{ maxFailures?: number, windowMs?: number, baseBackoffMs?: number, maxBackoffMs?: number, lockoutMs?: number, maxTrackedIps?: number, now?: () => unknown }} AuthRateLimitOpts
 * @typedef {{ count: number, windowStart: number, lockedUntil: number, cycle: number }} RateLimitEntry
 * @typedef {{ allowed: boolean, retryAfterMs: number }} AuthGateResult
 * @typedef {{ check: (ip: string) => AuthGateResult, recordFailure: (ip: string) => { locked: boolean, retryAfterMs: number }, recordSuccess: (ip: string) => void }} RateLimiter
 * @typedef {{ exportPacket: (runId: string, opts?: { cursor?: string, nodeId?: string | null }) => Promise<unknown> | unknown, importPacket: (packet: import('./run-sync.mjs').SyncPacket, opts?: { participantId?: string, nodeId?: string | null }) => Promise<unknown> | unknown, failoverPacket: (runId: string, opts: { toNodeId?: string | null, expectedEpoch?: number, expectedWriterNodeId?: string | null, participantId?: string }) => Promise<unknown> | unknown }} SyncHandlers
 * @typedef {{ runs?: import('./run-sync.mjs').SyncRunsStore, handlers?: SyncHandlers, token?: string, tokenRing?: TokenRingOption, authRateLimit?: AuthRateLimitOpts | false, host?: string, port?: number, now?: import('./run-sync.mjs').NowFn, telemetry?: unknown, nodeId?: string | null, deliveryDirectory?: string, maxBodyBytes?: number, tls?: ServerTlsOptions }} SyncServerOpts
 * @typedef {{ listen: () => Promise<SyncServerHandle>, close: () => Promise<void>, url: string | null, port: number, address: () => import('node:net').AddressInfo | string | null, server: import('node:http').Server | import('node:https').Server }} SyncServerHandle
 * @typedef {{ packet?: import('./run-sync.mjs').SyncPacket, cursor?: string, nodeId?: string | null, participantId?: string, expectedEpoch?: number, expectedWriterNodeId?: string | null, toNodeId?: string | null, [key: string]: unknown }} SyncRequestBody
 * @typedef {{ status: number, text: () => Promise<string> }} SyncFetchResponse
 * @typedef {(url: string, init?: { method?: string, headers?: Record<string, string>, body?: string, signal?: AbortSignal }) => Promise<SyncFetchResponse>} SyncFetchFn
 * @typedef {{ baseUrl?: string, token?: string, runId?: string, cursor?: string, nodeId?: string | null, fetch?: SyncFetchFn, tls?: ClientTlsOptions, onWarning?: (line: string) => void, timeoutMs?: number, signal?: AbortSignal }} FetchSyncPacketOpts
 * @typedef {(opts: FetchSyncPacketOpts) => Promise<import('./run-sync.mjs').SyncPacket>} FetchSyncPacketFn
 * @typedef {{ baseUrl?: string, token?: string, packet?: import('./run-sync.mjs').SyncPacket, participantId?: string, nodeId?: string | null, fetch?: SyncFetchFn, tls?: ClientTlsOptions, onWarning?: (line: string) => void, timeoutMs?: number, signal?: AbortSignal }} PushSyncPacketOpts
 * @typedef {(opts: PushSyncPacketOpts) => Promise<unknown>} PushSyncPacketFn
 * @typedef {{ baseUrl?: string, token?: string, runId?: string, toNodeId?: string | null, expectedEpoch?: number, expectedWriterNodeId?: string | null, participantId?: string, fetch?: SyncFetchFn, tls?: ClientTlsOptions, onWarning?: (line: string) => void, timeoutMs?: number, signal?: AbortSignal }} RemoteFailoverOpts
 * @typedef {(opts: RemoteFailoverOpts) => Promise<unknown>} RemoteFailoverFn
 * @typedef {{ baseUrl?: string, token?: string, route: string, body?: unknown, fetchImpl?: SyncFetchFn, timeoutMs?: number, signal?: AbortSignal, tls?: ClientTlsOptions, onWarning?: (line: string) => void }} SyncRequestOpts
 * @typedef {{ url: URL, bodyText: string, token: string, tls: ClientTlsNormalized, signal?: AbortSignal }} HttpsSyncRequestOpts
 * @typedef {{ tls?: ClientTlsOptions, env?: Record<string, string | undefined> }} ValidateSyncBaseUrlOpts
 * @typedef {{ url: URL, tls?: ClientTlsNormalized }} ValidatedSyncBaseUrl
 * @typedef {{ [key: string]: string | number }} ErrorExtras
 * @typedef {{ pattern: RegExp, method: string, kind: string }} SyncRouteDef
 */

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
// never carry it (see the silka_run_sync_fetch MCP extra).
//
// Token ring (per-client revocable tokens): createSyncServer also accepts
// `tokenRing` — an object mapping clientId -> {tokenHash (sha256 hex),
// revoked} or a getter function returning the current ring, consulted per
// request so revocation applies without a restart. Backward-compat rule:
// with NO ring configured, the legacy single env token works exactly as
// before (clientId legacy). WITH a ring configured, a token must match a
// non-revoked ring entry (constant-time compare of sha256 digests; raw
// tokens never enter the ring); the legacy env token is accepted only if
// a matching entry exists. hashTokenForRing/loadTokenRingFile build and
// validate ring files (hashes only, closed shape).
//
// Failed-auth rate limiting: per-client-IP in-process memory (residual:
// a restart clears it and limits are per server process). Failed
// authentications increment a counter; reaching maxFailures inside the
// window locks the IP until now + backoff (lockoutMs floor, exponential
// from baseBackoffMs, capped at maxBackoffMs, doubling per consecutive
// lockout cycle). During lockout EVERY attempt from that IP gets 429
// with Retry-After — including a correct token; that is deliberate, so a
// lockout cannot be probed for validity. A successful auth outside
// lockout resets the counter and the cycle. Windows expire lazily.
// Shipped defaults set the lockout floor equal to the cap (30000 ms), so
// every lockout lasts exactly 30000 ms; doubling across cycles is
// observable only when an operator lowers lockoutMs below maxBackoffMs
// (lockoutMs > maxBackoffMs refuses E_INPUT). Tracked IPs are capped
// (maxTrackedIps): expired entries evict first, then oldest unlocked;
// locked entries are never evicted early, and a brand-new IP is left
// untracked (fail-open) only while every slot is locked.
//
// Insecure TLS fails closed: client tls.rejectUnauthorized === false is
// refused (E_POLICY, before any dial) unless SYNC_TLS_INSECURE_ENV is
// exactly "1" AND the host is loopback; non-loopback insecure is refused
// even with the opt-in. Every connection attempt under the opt-in warns
// via the injectable onWarning hook (default: stderr). The normalized
// client tls always carries explicit rejectUnauthorized (true by default),
// and https dispatch rides the node:https transport, so a process-wide
// NODE_TLS_REJECT_UNAUTHORIZED=0 in the operator environment cannot
// silently downgrade verification on either transport (SECFIX F6; the
// caller-injected-fetch seam is documented at the client header).

export const SYNC_TOKEN_ENV = 'SILKA_SYNC_TOKEN';
export const SYNC_TLS_INSECURE_ENV = 'SILKA_SYNC_TLS_INSECURE';
// Bridge env carrying the PATH of a TLS CA PEM file for
// silka_run_sync_fetch (read by run-connector.mjs at fetch time; TLS
// material never travels as a tool argument).
export const SYNC_TLS_CA_ENV = 'SILKA_SYNC_TLS_CA';
export const DEFAULT_MAX_BODY_BYTES = 8 * 1024 * 1024;
export const DEFAULT_SYNC_TIMEOUT_MS = 10000;
// Hard cap on tracked IPs in the failed-auth limiter (SECFIX F3); see
// createAuthRateLimiter for the eviction policy.
export const DEFAULT_MAX_TRACKED_AUTH_IPS = 10000;
export const LOOPBACK_HOSTS = Object.freeze(['127.0.0.1', '::1', 'localhost']);

/**
 * @type {(code: string, message: string, extra?: Record<string, unknown>) => SyncCodedError}
 */
const fail = (code, message, extra = {}) => Object.assign(new Error(message), { code }, extra);
/**
 * @type {(message?: string) => SyncCodedError}
 */
const input = (message = 'Invalid sync arguments.') => fail('E_INPUT', message);
/**
 * @type {(message: string) => SyncCodedError}
 */
const policy = (message) => fail('E_POLICY', message);

/**
 * @param {string | undefined} host
 * @returns {boolean}
 */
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

/**
 * @param {PemMaterial | undefined} value
 * @param {string} field
 * @returns {PemMaterial}
 */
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
/**
 * @param {ServerTlsOptions | undefined} tls
 * @param {string | undefined} host
 * @returns {ServerTlsNormalized | null}
 */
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
  /** @type {ServerTlsNormalized} */
  const opts = { key: pemMaterial(/** @type {PemMaterial} */ (tls.key), 'key'), cert: pemMaterial(/** @type {PemMaterial} */ (tls.cert), 'cert') };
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
// (Node's verification). false fails closed: validateSyncBaseUrl refuses
// it unless the SILKA_SYNC_TLS_INSECURE=1 opt-in AND a loopback host
// both hold (see the header), and syncRequest warns per connection.
/**
 * @param {ClientTlsOptions | undefined} tls
 * @returns {ClientTlsNormalized | undefined}
 */
function normalizeClientTls(tls) {
  if (tls === undefined) return undefined;
  if (!tls || typeof tls !== 'object' || Array.isArray(tls)) {
    throw input('Sync client TLS options must be an object (ca, cert, key, rejectUnauthorized).');
  }
  for (const key of Object.keys(tls)) {
    if (!CLIENT_TLS_KEYS.includes(key)) throw input('Unsupported sync client TLS option "' + key + '".');
  }
  // Read each caller property exactly once into locals: the returned plain
  // object is the single snapshot that both validation policy and dispatch
  // bind to, so a stateful getter flipping rejectUnauthorized between
  // reads cannot make validation see one value and dispatch another
  // (SECFIX F1 TOCTOU).
  const ca = tls.ca;
  const cert = tls.cert;
  const key = tls.key;
  const rejectUnauthorized = tls.rejectUnauthorized;
  const hasCert = cert !== undefined;
  const hasKey = key !== undefined;
  if (hasCert !== hasKey) throw input('Sync client TLS cert and key must be supplied together (mTLS client identity).');
  /** @type {ClientTlsOptions} */
  const opts = {};
  if (ca !== undefined) opts.ca = pemMaterial(ca, 'ca');
  if (hasCert) {
    opts.cert = pemMaterial(/** @type {PemMaterial} */ (cert), 'cert');
    opts.key = pemMaterial(/** @type {PemMaterial} */ (key), 'key');
  }
  if (rejectUnauthorized !== undefined && typeof rejectUnauthorized !== 'boolean') {
    throw input('Sync client TLS rejectUnauthorized must be a boolean.');
  }
  // SECFIX F6: the normalized snapshot always carries an explicit
  // rejectUnauthorized (true by default) so a process-wide
  // NODE_TLS_REJECT_UNAUTHORIZED=0 in the operator environment cannot
  // silently downgrade verification — Node applies that env var only when
  // the per-request option is absent, and an explicit true overrides it.
  // Explicit false still binds to the loopback + SILKA_SYNC_TLS_INSECURE=1
  // gate in validateSyncBaseUrlInternal plus the per-connection warning.
  opts.rejectUnauthorized = rejectUnauthorized === undefined ? true : rejectUnauthorized;
  return /** @type {ClientTlsNormalized} */ (opts);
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
// SECFIX F1: the internal form normalizes the caller's tls options ONCE
// and returns that normalized snapshot alongside the URL; every policy
// check below reads the snapshot, never the raw caller object again, and
// syncRequest dispatches with the same snapshot (no second normalization,
// no re-read of caller properties).
/**
 * @param {string | undefined} baseUrl
 * @param {ValidateSyncBaseUrlOpts} [opts]
 * @returns {ValidatedSyncBaseUrl}
 */
function validateSyncBaseUrlInternal(baseUrl, opts = {}) {
  const tlsInput = opts?.tls;
  const env = opts?.env ?? process.env;
  if (typeof baseUrl !== 'string' || !baseUrl.trim()) throw input('A sync base URL is required.');
  let url;
  try { url = new URL(baseUrl); } catch { throw input('Invalid sync base URL.'); }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw policy('Sync server URLs must use http or https.');
  }
  if (url.username || url.password) throw policy('Sync base URLs must not embed credentials.');
  // Normalize once; the snapshot binds validation and dispatch (F1).
  const clientTls = tlsInput !== undefined ? normalizeClientTls(tlsInput) : undefined;
  // Insecure TLS fails closed: rejectUnauthorized=false is refused before
  // any dial unless the loudly named env opt-in is exactly "1" AND the
  // target is loopback. Non-loopback insecure refuses even with opt-in.
  if (clientTls?.rejectUnauthorized === false) {
    if (!isLoopbackHost(url.hostname)) {
      throw policy('Sync client refused insecure TLS (rejectUnauthorized=false) for a non-loopback host; insecure sync TLS is loopback-only even with ' + SYNC_TLS_INSECURE_ENV + '=1.');
    }
    if (env?.[SYNC_TLS_INSECURE_ENV] !== '1') {
      throw policy('Sync client refused insecure TLS (rejectUnauthorized=false); set ' + SYNC_TLS_INSECURE_ENV + '=1 for loopback-only insecure sync connections.');
    }
  }
  if (url.protocol === 'http:') {
    if (!isLoopbackHost(url.hostname)) {
      throw policy('Sync client targets loopback only over plaintext HTTP (127.0.0.1, ::1 or localhost); a non-loopback target requires https with TLS options.');
    }
    if (clientTls !== undefined) {
      throw policy('Sync client TLS options require an https URL; refusing to combine them with plaintext http.');
    }
  } else if (!isLoopbackHost(url.hostname) && clientTls === undefined) {
    throw policy('Sync client targets a non-loopback host only over https with caller-supplied TLS options (the tls option: ca/cert/key); refusing without them.');
  }
  url.pathname = url.pathname.replace(/\/+$/, '');
  url.search = '';
  url.hash = '';
  return { url, tls: clientTls };
}

/**
 * @param {string | undefined} baseUrl
 * @param {ValidateSyncBaseUrlOpts} [opts]
 * @returns {URL}
 */
export function validateSyncBaseUrl(baseUrl, opts = {}) {
  return validateSyncBaseUrlInternal(baseUrl, opts).url;
}

/**
 * @param {string | undefined} token
 * @param {Record<string, string | undefined>} [env]
 * @returns {string}
 */
function resolveTokenParam(token, env = process.env) {
  const value = (typeof token === 'string' && token) ? token : env?.[SYNC_TOKEN_ENV];
  if (typeof value !== 'string' || !value) {
    throw policy(`Sync authentication requires the ${SYNC_TOKEN_ENV} environment variable (or an explicit token); refusing without it.`);
  }
  return value;
}

/**
 * @param {unknown} text
 * @param {string | null | undefined} token
 * @returns {string}
 */
function redactForLog(text, token) {
  let out = redactSecrets(String(text ?? ''));
  if (typeof token === 'string' && token) out = out.split(token).join('[redacted]');
  return out;
}

/**
 * @type {(value: unknown) => Buffer}
 */
const sha256Digest = (value) => createHash('sha256').update(String(value)).digest();
// Constant-time compare: hashing both sides first makes the compared
// buffers fixed-length, so timingSafeEqual never leaks length and never
// throws on a length mismatch.
/**
 * @param {unknown} provided
 * @param {string | null | undefined} expected
 * @returns {boolean}
 */
function tokenMatches(provided, expected) {
  if (typeof provided !== 'string' || !provided) return false;
  return timingSafeEqual(sha256Digest(provided), sha256Digest(expected));
}

// --- Token ring (per-client revocable tokens) -------------------------------
// Ring shape: { clientId: { tokenHash (sha256 hex), revoked (bool) } }.
// Raw tokens never enter a ring: operators store hashTokenForRing(token).
const TOKEN_HASH_PATTERN = /^[0-9a-f]{64}$/;
const TOKEN_RING_CLIENT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

/**
 * @param {string | undefined} token
 * @returns {string}
 */
export function hashTokenForRing(token) {
  if (typeof token !== 'string' || !token) throw input('A sync token is required to compute its ring hash.');
  return createHash('sha256').update(token).digest('hex');
}

/**
 * @param {string} clientId
 * @param {TokenRingEntry | undefined} entry
 * @returns {NormalizedRingEntry}
 */
function normalizeRingEntry(clientId, entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    throw input('Invalid sync token ring entry for client "' + clientId + '".');
  }
  for (const key of Object.keys(entry)) {
    if (key !== 'tokenHash' && key !== 'revoked') {
      throw input('Sync token ring entry for client "' + clientId + '" has an unsupported field.');
    }
  }
  if (typeof entry.tokenHash !== 'string' || !TOKEN_HASH_PATTERN.test(entry.tokenHash)) {
    throw input('Sync token ring entry for client "' + clientId + '" must carry a sha256 hex tokenHash.');
  }
  if (entry.revoked !== undefined && typeof entry.revoked !== 'boolean') {
    throw input('Sync token ring entry for client "' + clientId + '" revoked must be a boolean.');
  }
  return { hashBuf: Buffer.from(entry.tokenHash, 'hex'), revoked: entry.revoked === true };
}

/**
 * @param {TokenRingMap | undefined} ring
 * @returns {Map<string, NormalizedRingEntry>}
 */
function normalizeTokenRing(ring) {
  if (!ring || typeof ring !== 'object' || Array.isArray(ring)) {
    throw input('Sync token ring must be an object mapping clientId to {tokenHash, revoked}.');
  }
  const map = new Map();
  for (const [clientId, entry] of Object.entries(ring)) {
    if (!TOKEN_RING_CLIENT_ID_PATTERN.test(clientId)) throw input('Invalid sync token ring clientId.');
    map.set(clientId, normalizeRingEntry(clientId, entry));
  }
  return map;
}

// Ring file format: a JSON array of closed {clientId, tokenHash, revoked?}
// entries (array form makes duplicate clientIds detectable, unlike a JSON
// object whose duplicates would silently collapse). Closed validation:
// malformed JSON, non-array top level, unknown fields, bad clientId, bad
// hash format, non-boolean revoked, and duplicate clientIds all refuse
// typed E_INPUT. Error text names clientIds only — never token material.
/**
 * @param {string | undefined} filePath
 * @returns {TokenRingMap}
 */
export function loadTokenRingFile(filePath) {
  if (typeof filePath !== 'string' || !filePath) throw input('A sync token ring file path is required.');
  let text;
  try { text = fs.readFileSync(filePath, 'utf8'); }
  catch { throw input('Sync token ring file cannot be read.'); }
  let parsed;
  try { parsed = JSON.parse(text); }
  catch { throw input('Sync token ring file is not valid JSON.'); }
  if (!Array.isArray(parsed)) {
    throw input('Sync token ring file must be a JSON array of {clientId, tokenHash, revoked} entries.');
  }
  /** @type {TokenRingMap} */
  const ring = {};
  for (const entry of parsed) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw input('Invalid sync token ring file entry.');
    }
    for (const key of Object.keys(entry)) {
      if (!['clientId', 'tokenHash', 'revoked'].includes(key)) {
        throw input('Sync token ring file entry has an unsupported field.');
      }
    }
    const { clientId, ...rest } = entry;
    if (typeof clientId !== 'string' || !TOKEN_RING_CLIENT_ID_PATTERN.test(clientId)) {
      throw input('Invalid sync token ring clientId.');
    }
    if (Object.hasOwn(ring, clientId)) {
      throw input('Sync token ring file repeats client "' + clientId + '".');
    }
    const normalized = normalizeRingEntry(clientId, rest);
    ring[clientId] = { tokenHash: rest.tokenHash, revoked: normalized.revoked };
  }
  return ring;
}

// --- Failed-authentication rate limiting (per client IP, per process) ------
// Semantics (stated in the module header): failures increment a counter in
// a fixed window; reaching maxFailures locks the IP for a backoff duration
// (lockoutMs floor, exponential from baseBackoffMs doubling per consecutive
// lockout cycle, capped at maxBackoffMs). During lockout check() refuses
// every attempt — the server answers 429 even for a correct token, so a
// lockout cannot be probed for validity. recordSuccess clears counter AND
// cycle. Expired windows reset the count lazily on the next failure;
// attempts during lockout do not extend it. State is process memory only.
//
// SECFIX F2 (defaults coherence): shipped defaults are baseBackoffMs=1000,
// lockoutMs=30000 (floor) and maxBackoffMs=30000 (cap). Every lockout then
// lasts exactly min(30000, max(30000, 1000*2^(cycle-1))) = 30000 ms — the
// same effective first-lockout duration the previous incoherent defaults
// (floor 60000 over cap 30000) actually shipped, so the security posture
// is unchanged, while the documented model is now true: the floor
// dominates at the defaults, and exponential doubling governs later
// cycles only when an operator sets lockoutMs below maxBackoffMs.
// lockoutMs > maxBackoffMs refuses E_INPUT at construction.
//
// SECFIX F3 (bounded retention): at most maxTrackedIps entries are kept
// (default DEFAULT_MAX_TRACKED_AUTH_IPS). On inserting a NEW IP at cap:
// expired entries (unlocked and window elapsed) are evicted first, then
// the oldest unlocked entries (insertion order); a locked entry is NEVER
// evicted early (that would reopen brute force). If every slot is locked,
// the new IP is simply not tracked (fail-open for brand-new IPs only) and
// starts counting once a slot frees. check() also drops its own expired
// entry opportunistically. Tracked IPs keep identical per-IP semantics.
/**
 * @param {AuthRateLimitOpts} [opts]
 * @returns {RateLimiter}
 */
export function createAuthRateLimiter(opts = {}) {
  const {
    maxFailures = 5, windowMs = 60000, baseBackoffMs = 1000,
    maxBackoffMs = 30000, lockoutMs = 30000, maxTrackedIps = DEFAULT_MAX_TRACKED_AUTH_IPS,
    now = Date.now,
  } = opts ?? {};
  /**
   * @type {(v: number | undefined, min: number) => boolean}
   */
  const bad = (v, min) => !Number.isSafeInteger(v) || /** @type {number} */ (v) < min;
  if (bad(maxFailures, 1) || bad(windowMs, 1) || bad(baseBackoffMs, 1)
      || bad(maxBackoffMs, 1) || bad(lockoutMs, 0) || bad(maxTrackedIps, 1)
      || typeof now !== 'function') {
    throw input('Invalid sync auth rate limit options.');
  }
  if (maxBackoffMs < baseBackoffMs) {
    throw input('Invalid sync auth rate limit options: maxBackoffMs must be >= baseBackoffMs.');
  }
  if (lockoutMs > maxBackoffMs) {
    throw input('Invalid sync auth rate limit options: lockoutMs must be <= maxBackoffMs.');
  }
  /** @type {Map<string, RateLimitEntry>} */
  const entries = new Map();
  const clockMs = () => {
    const value = Number(now());
    return Number.isFinite(value) ? value : Date.now();
  };
  /**
   * @type {(entry: RateLimitEntry, t: number) => boolean}
   */
  const isExpired = (entry, t) => entry.lockedUntil <= t && t - entry.windowStart >= windowMs;
  // Make room for a NEW entry: expired first, then oldest unlocked; locked
  // entries are never evicted. Returns false when every slot is locked
  // (caller then fails open for this brand-new IP only).
  /**
   * @param {number} t
   * @returns {boolean}
   */
  function makeRoom(t) {
    if (entries.size < maxTrackedIps) return true;
    for (const [key, entry] of entries) {
      if (isExpired(entry, t)) entries.delete(key);
    }
    for (const [key, entry] of entries) {
      if (entries.size < maxTrackedIps) break;
      if (entry.lockedUntil <= t) entries.delete(key);
    }
    return entries.size < maxTrackedIps;
  }
  return {
    check(ip) {
      const key = String(ip);
      const entry = entries.get(key);
      const t = clockMs();
      if (entry && entry.lockedUntil > t) {
        return { allowed: false, retryAfterMs: entry.lockedUntil - t };
      }
      if (entry && isExpired(entry, t)) entries.delete(key);
      return { allowed: true, retryAfterMs: 0 };
    },
    recordFailure(ip) {
      const key = String(ip);
      const t = clockMs();
      let entry = entries.get(key);
      if (!entry) {
        if (!makeRoom(t)) return { locked: false, retryAfterMs: 0 };
        entry = { count: 0, windowStart: t, lockedUntil: 0, cycle: 0 };
        entries.set(key, entry);
      }
      if (entry.lockedUntil > t) {
        return { locked: true, retryAfterMs: entry.lockedUntil - t };
      }
      if (t - entry.windowStart >= windowMs) {
        entry.count = 0;
        entry.windowStart = t;
      }
      entry.count += 1;
      if (entry.count >= maxFailures) {
        entry.cycle += 1;
        const backoff = Math.min(
          maxBackoffMs,
          Math.max(lockoutMs, baseBackoffMs * 2 ** (entry.cycle - 1)),
        );
        entry.lockedUntil = t + backoff;
        entry.count = 0;
        entry.windowStart = t;
        return { locked: true, retryAfterMs: backoff };
      }
      return { locked: false, retryAfterMs: 0 };
    },
    recordSuccess(ip) {
      entries.delete(String(ip));
    },
  };
}

// Domain error -> HTTP status, mirroring the codes persistent-runs and
// run-sync already carry on .code. Conflict and held are both 409 (the
// wire-visible split-brain/stale-writer refusals).
/**
 * @type {Record<string, number>}
 */
export const SYNC_ERROR_STATUS = Object.freeze({
  E_INPUT: 400,
  E_UNAUTHORIZED: 401,
  E_FORBIDDEN: 403,
  E_POLICY: 403,
  E_NOT_FOUND: 404,
  E_CONFLICT: 409,
  E_HELD: 409,
  E_TOO_LARGE: 413,
  E_RATE_LIMITED: 429,
});

// Safe scalar extras a domain error may carry onto the wire (ids/epochs/
// indices only — never packet bodies or secrets). The client rebuilds its
// typed error from these so divergenceIndex/actualEpoch survive the wire.
/**
 * @type {Array<'divergenceIndex' | 'actualEpoch' | 'writerNodeId' | 'actualWriterNodeId' | 'writeEpoch' | 'holderId'>}
 */
const ERROR_EXTRA_FIELDS = ['divergenceIndex', 'actualEpoch', 'writerNodeId', 'actualWriterNodeId', 'writeEpoch', 'holderId'];
/**
 * @param {unknown} err
 * @returns {ErrorExtras}
 */
function errorExtras(err) {
  const errRecord = /** @type {SyncCodedError} */ (err);
  /** @type {ErrorExtras} */
  const extras = {};
  for (const field of ERROR_EXTRA_FIELDS) {
    const value = errRecord?.[field];
    if (Number.isSafeInteger(value) || (typeof value === 'string' && value && value.length <= 128)) {
      extras[field] = /** @type {string | number} */ (value);
    }
  }
  return extras;
}

/**
 * @param {unknown} err
 * @param {string} [fallback]
 * @returns {string}
 */
function codeOf(err, fallback = 'E_INTERNAL') {
  const errRecord = /** @type {SyncCodedError} */ (err);
  return typeof errRecord?.code === 'string' && /^E_[A-Z_]+$/.test(errRecord.code) ? errRecord.code : fallback;
}

// createSyncServer({runs, token, tokenRing?, authRateLimit?, host='127.0.0.1',
//   port=0, now, telemetry, nodeId, deliveryDirectory, maxBodyBytes, tls?, handlers?})
// `tokenRing` (object map or per-request getter) switches auth to ring mode
// (see header); with it the legacy token becomes optional. `authRateLimit`
// tunes createAuthRateLimiter (pass false to disable it).
// `runs` is a persistent-runs store instance (the library/test path).
// `handlers` is the CLI-serve bridge adapter ({exportPacket, importPacket,
// failoverPacket} async fns over the MCP bridge tools) — exactly one of
// runs/handlers is required. `tls` ({key, cert, ca?} PEM strings/Buffers,
// paths resolved by the caller) selects HTTPS; without it the server is
// plaintext HTTP and binds loopback only. Returns {listen(), close(), url,
// port, address()} where url/port reflect the bound ephemeral port after
// listen() and url carries the https scheme exactly when tls was supplied.
/**
 * @param {SyncServerOpts} [opts]
 * @returns {SyncServerHandle}
 */
export function createSyncServer(opts = {}) {
  const {
    runs, handlers, token, tokenRing, authRateLimit, host = '127.0.0.1', port = 0, now, telemetry,
    nodeId, deliveryDirectory, maxBodyBytes = DEFAULT_MAX_BODY_BYTES, tls,
  } = opts ?? {};
  const serverTls = normalizeServerTls(tls, host);
  if (!Number.isSafeInteger(port) || port < 0 || port > 65535) throw input('Invalid sync server port.');
  if (!Number.isSafeInteger(maxBodyBytes) || maxBodyBytes < 1) throw input('Invalid sync body size cap.');
  if (nodeId !== undefined && nodeId !== null
      && (typeof nodeId !== 'string' || !NODE_ID_PATTERN.test(nodeId))) throw input('Invalid sync server nodeId.');
  // Auth mode: a configured ring (object or getter) switches to ring mode,
  // where the legacy token is only a fallback candidate and may be absent.
  // Without a ring the legacy token is required exactly as before.
  const ringConfigured = tokenRing !== undefined;
  const staticRingMap = ringConfigured && typeof tokenRing !== 'function'
    ? normalizeTokenRing(tokenRing) : null;
  const expectedToken = ringConfigured
    ? ((typeof token === 'string' && token) ? token
      : (typeof process.env[SYNC_TOKEN_ENV] === 'string' && process.env[SYNC_TOKEN_ENV]
        ? process.env[SYNC_TOKEN_ENV] : null))
    : resolveTokenParam(token);
  const rateLimiter = authRateLimit === false
    ? null : createAuthRateLimiter(authRateLimit ?? {});
  const RING_DENY = Symbol('sync-token-ring-deny');
  /** @type {Map<string, NormalizedRingEntry>} */
  const EMPTY_RING = new Map();
  /**
   * @returns {Map<string, NormalizedRingEntry> | typeof RING_DENY | null}
   */
  function currentRingMap() {
    if (!ringConfigured) return null;
    if (staticRingMap) return staticRingMap;
    const ringGetter = tokenRing;
    if (typeof ringGetter !== 'function') return RING_DENY;
    let raw;
    try { raw = ringGetter(); } catch { return RING_DENY; }
    // A getter returning null/undefined is an empty ring (fail closed):
    // a transient ring outage must not fall back to the legacy token.
    if (raw == null) return EMPTY_RING;
    try { return normalizeTokenRing(raw); } catch { return RING_DENY; }
  }
  /**
   * @param {string | null | undefined} provided
   * @returns {{ ok: boolean, clientId?: string }}
   */
  function authenticate(provided) {
    const ring = currentRingMap();
    if (ring === RING_DENY) return { ok: false };
    if (ring) {
      if (typeof provided !== 'string' || !provided) return { ok: false };
      const digest = sha256Digest(provided);
      /** @type {string | null} */
      let match = null;
      // No early exit: every entry is compared so position/revocation of
      // the matching entry does not leak through timing.
      for (const [clientId, entry] of ring) {
        if (timingSafeEqual(digest, entry.hashBuf) && !entry.revoked) match = clientId;
      }
      return match ? { ok: true, clientId: match } : { ok: false };
    }
    return tokenMatches(provided, expectedToken)
      ? { ok: true, clientId: 'legacy' } : { ok: false };
  }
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

  /**
   * @param {string} runId
   * @param {SyncRequestBody} body
   * @returns {Promise<unknown>}
   */
  async function doExport(runId, body) {
    const callOpts = {
      ...(body.cursor !== undefined ? { cursor: body.cursor } : {}),
      ...(body.nodeId !== undefined ? { nodeId: body.nodeId } : serverNodeId ? { nodeId: serverNodeId } : {}),
    };
    if (handlers) return handlers.exportPacket(runId, callOpts);
    return exportRun(/** @type {import('./run-sync.mjs').SyncRunsStore} */ (runs), runId, {
      ...callOpts,
      ...(deliveryDirectory !== undefined ? { deliveryDirectory } : {}),
      ...(now !== undefined ? { now } : {}),
      ...(telemetry !== undefined ? { telemetry } : {}),
    });
  }

  /**
   * @param {import('./run-sync.mjs').SyncPacket} packet
   * @param {SyncRequestBody} body
   * @returns {Promise<unknown>}
   */
  async function doImport(packet, body) {
    const callOpts = {
      ...(body.participantId !== undefined ? { participantId: body.participantId } : {}),
      ...(body.nodeId !== undefined ? { nodeId: body.nodeId } : serverNodeId ? { nodeId: serverNodeId } : {}),
    };
    if (handlers) return handlers.importPacket(packet, callOpts);
    return importRun(/** @type {import('./run-sync.mjs').SyncRunsStore} */ (runs), packet, {
      ...callOpts,
      ...(deliveryDirectory !== undefined ? { deliveryDirectory } : {}),
      ...(now !== undefined ? { now } : {}),
      ...(telemetry !== undefined ? { telemetry } : {}),
    });
  }

  /**
   * @param {string} runId
   * @param {SyncRequestBody} body
   * @returns {Promise<unknown>}
   */
  async function doFailover(runId, body) {
    /** @type {string | null | undefined} */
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
    return failoverRun(/** @type {import('./run-sync.mjs').SyncRunsStore} */ (runs), runId, {
      ...callOpts,
      ...(now !== undefined ? { now } : {}),
      ...(telemetry !== undefined ? { telemetry } : {}),
    });
  }

  /**
   * @param {import('node:http').ServerResponse} res
   * @param {number} status
   * @param {unknown} value
   * @returns {void}
   */
  function sendJson(res, status, value) {
    const payload = JSON.stringify(value);
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'content-length': Buffer.byteLength(payload),
    });
    res.end(payload);
  }

  /**
   * @param {import('node:http').ServerResponse} res
   * @param {number} status
   * @param {string} code
   * @param {string} message
   * @param {ErrorExtras} [extras]
   * @param {Record<string, string>} [headers]
   * @returns {void}
   */
  function sendError(res, status, code, message, extras = {}, headers = {}) {
    const payload = JSON.stringify({
      error: { code, message: redactForLog(message, expectedToken), ...extras },
    });
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'content-length': Buffer.byteLength(payload),
      ...headers,
    });
    res.end(payload);
  }

  /**
   * @param {import('node:http').ServerResponse} res
   * @param {unknown} err
   * @returns {void}
   */
  function sendDomainError(res, err) {
    const errRecord = /** @type {SyncCodedError} */ (err);
    const code = codeOf(err);
    const status = SYNC_ERROR_STATUS[code] ?? 500;
    sendError(res, status, code === 'E_INTERNAL' ? 'E_INTERNAL' : code,
      status >= 500 ? 'Sync request failed.' : (errRecord?.message ?? 'Sync request failed.'),
      errorExtras(err));
  }

  // Reads the whole body under the cap; over-cap refuses 413 before any
  // handler/store call, malformed JSON after. Empty bodies read as {}.
  // Past the cap the rest of the body is drained and discarded (destroying
  // the socket mid-upload would eat the 413 itself), with a hard drain
  // ceiling so an endless authenticated stream cannot pin the handler.
  /**
   * @param {import('node:http').IncomingMessage} req
   * @returns {Promise<SyncRequestBody>}
   */
  async function readJsonBody(req) {
    const drainCeiling = maxBodyBytes + 8 * 1024 * 1024;
    return /** @type {Promise<SyncRequestBody>} */ (new Promise((resolve, reject) => {
      /** @type {Buffer[]} */
      const chunks = [];
      let total = 0;
      let tooLarge = false;
      let settled = false;
      /**
       * @template T
       * @param {(value: T) => void} fn
       * @param {T} value
       * @returns {void}
       */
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
    }));
  }

  /**
   * @param {SyncRequestBody} body
   * @param {string[]} allow
   * @returns {void}
   */
  function assertClosedKeys(body, allow) {
    if (Object.keys(body).some((key) => !allow.includes(key))) throw input('Sync request body has unexpected fields.');
  }

  /** @type {SyncRouteDef[]} */
  const routes = [
    { pattern: /^\/runs\/([^/]+)\/packet$/, method: 'POST', kind: 'export' },
    { pattern: /^\/runs\/import$/, method: 'POST', kind: 'import' },
    { pattern: /^\/runs\/([^/]+)\/failover$/, method: 'POST', kind: 'failover' },
  ];

  /**
   * @type {(req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => Promise<void>}
   */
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
      // Rate limit precedes auth: during lockout every attempt from this
      // IP is 429, including a correct token (see createAuthRateLimiter).
      const clientIp = req.socket?.remoteAddress ?? 'unknown';
      const gate = rateLimiter?.check(clientIp);
      if (gate && !gate.allowed) {
        sendError(res, 429, 'E_RATE_LIMITED', 'too many failed authentication attempts', {}, {
          'retry-after': String(Math.max(1, Math.ceil(gate.retryAfterMs / 1000))),
        });
        req.resume();
        return;
      }
      if (!authenticate(provided).ok) {
        rateLimiter?.recordFailure(clientIp);
        sendError(res, 401, 'E_UNAUTHORIZED', 'unauthorized');
        req.resume();
        return;
      }
      rateLimiter?.recordSuccess(clientIp);
      const route = routes.find((r) => r.method === req.method && r.pattern.test(pathname));
      if (!route) {
        sendError(res, 404, 'E_NOT_FOUND', 'Sync route not found.');
        req.resume();
        return;
      }
      const match = /** @type {RegExpMatchArray} */ (pathname.match(route.pattern));
      const body = await readJsonBody(req);
      if (route.kind === 'export') {
        assertClosedKeys(body, ['cursor', 'nodeId']);
        const result = await doExport(decodeURIComponent(/** @type {string} */ (match[1])), body);
        sendJson(res, 200, { ok: true, result });
        return;
      }
      if (route.kind === 'import') {
        assertClosedKeys(body, ['packet', 'participantId', 'nodeId']);
        if (!Object.hasOwn(body, 'packet')) throw input('Sync import requires a packet.');
        const result = await doImport(/** @type {import('./run-sync.mjs').SyncPacket} */ (body.packet), body);
        sendJson(res, 200, { ok: true, result });
        return;
      }
      assertClosedKeys(body, ['expectedEpoch', 'expectedWriterNodeId', 'toNodeId', 'participantId']);
      if (!Object.hasOwn(body, 'expectedEpoch')) throw input('Sync failover requires expectedEpoch.');
      const result = await doFailover(decodeURIComponent(/** @type {string} */ (match[1])), body);
      sendJson(res, 200, { ok: true, result });
    } catch (err) {
      if (res.headersSent) { res.destroy(); return; }
      try { sendDomainError(res, err); } catch { /* socket already gone */ }
    }
  };

  /** @type {import('node:http').Server | import('node:https').Server} */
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
    (/** @type {import('node:https').Server} */ (httpServer)).on('tlsClientError', () => {});
  }

  let boundPort = port;
  let listening = false;
  /** @type {SyncServerHandle} */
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
      await /** @type {Promise<void>} */ (new Promise((resolve, reject) => {
        /**
         * @param {Error} err
         * @returns {void}
         */
        const onError = (err) => { httpServer.off('listening', onListening); reject(err); };
        const onListening = () => {
          httpServer.off('error', onError);
          resolve();
        };
        httpServer.once('error', onError);
        httpServer.once('listening', onListening);
        httpServer.listen(port, host);
      }));
      listening = true;
      const address = httpServer.address();
      if (address && typeof address === 'object') boundPort = address.port;
      return handle;
    },
    async close() {
      if (!listening) return;
      listening = false;
      await /** @type {Promise<void>} */ (new Promise((resolve) => {
        httpServer.close(() => resolve());
        // Do not let keep-alive fetch sockets hold the close (or a test) open.
        httpServer.closeAllConnections?.();
      }));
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
// SECFIX F6: https requests without tls options and without an injected
// fetch also ride the node:https transport, with explicit
// rejectUnauthorized:true, because global fetch cannot express that option
// (undici is not importable on supported runtimes) and would otherwise
// silently honor NODE_TLS_REJECT_UNAUTHORIZED=0. The normalized tls
// snapshot likewise always carries explicit rejectUnauthorized (true by
// default; false only via the loopback opt-in gate). Remaining seam: an
// explicitly injected fetchImpl without tls options keeps the fetch
// transport, so TLS behavior inside that caller-supplied fetch (including
// any process-env downgrade it honors) is caller-owned.
// Requests are bounded by an AbortController timeout (10s default).
// Non-2xx replies reject with a typed error carrying .status and the
// server's .code (plus the safe extras) when present; transport failures
// (including TLS handshake failures) reject E_NETWORK and timeouts
// E_TIMEOUT identically on both transports. Nothing here logs the token.

/**
 * @param {HttpsSyncRequestOpts} opts
 * @returns {Promise<SyncFetchResponse>}
 */
function httpsSyncRequest({ url, bodyText, token, tls, signal }) {
  return /** @type {Promise<SyncFetchResponse>} */ (new Promise((resolve, reject) => {
    let settled = false;
    /**
     * @template T
     * @param {(value: T) => void} fn
     * @param {T} value
     * @returns {void}
     */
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
      // normalized snapshot (SECFIX F6: rejectUnauthorized is always
      // explicit — true by default — so NODE_TLS_REJECT_UNAUTHORIZED=0
      // cannot downgrade verification on this transport).
      ...tls,
    }, (res) => {
      /** @type {Buffer[]} */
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
  }));
}

const TLS_INSECURE_WARNING = 'WARNING: silka sync TLS certificate verification is disabled (rejectUnauthorized=false) under ' + SYNC_TLS_INSECURE_ENV + '=1 for a loopback host; the server identity is NOT authenticated.';

/**
 * @param {SyncRequestOpts} opts
 * @returns {Promise<unknown>}
 */
async function syncRequest({ baseUrl, token, route, body, fetchImpl, timeoutMs, signal, tls, onWarning }) {
  // Single normalized tls snapshot binds validation policy (inside
  // validateSyncBaseUrlInternal) and dispatch below; caller properties
  // are never re-read here (SECFIX F1).
  const { url: base, tls: clientTls } = validateSyncBaseUrlInternal(baseUrl, { tls });
  // Opt-in insecure connections warn once per connection attempt (each
  // syncRequest dials once). validateSyncBaseUrl has already refused
  // every non-opted-in or non-loopback case before this point.
  if (clientTls?.rejectUnauthorized === false) {
    const warnFn = typeof onWarning === 'function'
      ? onWarning : /** @type {(line: string) => void} */ ((line) => process.stderr.write(String(line) + '\n'));
    try { warnFn(TLS_INSECURE_WARNING); } catch { /* a warning hook must not break the request */ }
  }
  const resolvedToken = resolveTokenParam(token);
  /** @type {SyncFetchFn | undefined} */
  const fetchFn = fetchImpl ?? globalThis.fetch;
  // SECFIX F6 transport selection: caller tls options ride the node:https
  // transport with their normalized snapshot (explicit rejectUnauthorized
  // true by default). https WITHOUT tls options and WITHOUT an injected
  // fetch rides the same transport with explicit verification — global
  // fetch cannot express per-request TLS options and undici is not
  // importable on supported runtimes (no new dependency), so the fetch
  // path would otherwise honor NODE_TLS_REJECT_UNAUTHORIZED=0 silently.
  // An explicitly injected fetchImpl without tls options keeps the fetch
  // transport: TLS inside a caller-supplied fetch is caller-owned (the
  // remaining seam, documented in the client header).
  const useHttpsTransport = clientTls !== undefined
    || (base.protocol === 'https:' && fetchImpl === undefined);
  if (!useHttpsTransport && typeof fetchFn !== 'function') {
    throw fail('E_POLICY', 'No fetch implementation is available for sync requests.');
  }
  const transportTls = clientTls ?? { rejectUnauthorized: true };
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
  /** @type {SyncFetchResponse | undefined} */
  let response;
  try {
    // origin + trimmed pathname: a bare-origin URL serializes with a
    // trailing slash, which would double-slash the route join.
    const requestUrl = base.origin + base.pathname.replace(/\/+$/, '') + route;
    const bodyText = JSON.stringify(body ?? {});
    response = useHttpsTransport
      ? await httpsSyncRequest({
        url: new URL(requestUrl), bodyText, token: resolvedToken, tls: transportTls, signal: controller.signal,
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
    const errRecord = /** @type {SyncCodedError} */ (err);
    if (timedOut) throw fail('E_TIMEOUT', 'Sync request timed out.');
    if (errRecord?.name === 'AbortError' || signal?.aborted) throw fail('E_ABORTED', 'Sync request was aborted.');
    throw fail('E_NETWORK', redactForLog('Sync request failed: ' + (errRecord?.message ?? 'network error'), resolvedToken));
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

/**
 * @type {(runId: string | undefined, field?: string) => string}
 */
const uuidSegment = (runId, field = 'runId') => {
  if (typeof runId !== 'string' || !runId) throw input('A sync ' + field + ' is required.');
  return encodeURIComponent(runId);
};

// fetchSyncPacket({baseUrl, token, runId, cursor?, nodeId?, fetch?, tls?, onWarning?, timeoutMs?, signal?})
// -> the exportRun packet from the remote sync server (loopback http, or
// https on any host when tls options are supplied).
/**
 * @param {FetchSyncPacketOpts} [opts]
 * @returns {Promise<import('./run-sync.mjs').SyncPacket>}
 */
export async function fetchSyncPacket(opts = {}) {
  const { baseUrl, token, runId, cursor, nodeId, fetch: fetchImpl, tls, onWarning, timeoutMs, signal } = opts ?? {};
  return /** @type {import('./run-sync.mjs').SyncPacket} */ (await syncRequest({
    baseUrl, token, fetchImpl, tls, onWarning, timeoutMs, signal,
    route: '/runs/' + uuidSegment(runId) + '/packet',
    body: {
      ...(cursor !== undefined ? { cursor } : {}),
      ...(nodeId !== undefined ? { nodeId } : {}),
    },
  }));
}

// pushSyncPacket({baseUrl, token, packet, participantId?, nodeId?, fetch?, tls?, onWarning?, timeoutMs?, signal?})
// -> the import result from the remote sync server.
/**
 * @param {PushSyncPacketOpts} [opts]
 * @returns {Promise<unknown>}
 */
export async function pushSyncPacket(opts = {}) {
  const { baseUrl, token, packet, participantId, nodeId, fetch: fetchImpl, tls, onWarning, timeoutMs, signal } = opts ?? {};
  if (!packet || typeof packet !== 'object' || Array.isArray(packet)) throw input('A sync packet is required.');
  return syncRequest({
    baseUrl, token, fetchImpl, tls, onWarning, timeoutMs, signal,
    route: '/runs/import',
    body: {
      packet,
      ...(participantId !== undefined ? { participantId } : {}),
      ...(nodeId !== undefined ? { nodeId } : {}),
    },
  });
}

// remoteFailover({baseUrl, token, runId, toNodeId?, expectedEpoch, expectedWriterNodeId?, participantId?, fetch?, tls?, onWarning?, timeoutMs?, signal?})
// -> the failover result. Without toNodeId the remote node takes writer
// itself (the server's configured node identity).
/**
 * @param {RemoteFailoverOpts} [opts]
 * @returns {Promise<unknown>}
 */
export async function remoteFailover(opts = {}) {
  const {
    baseUrl, token, runId, toNodeId, expectedEpoch, expectedWriterNodeId,
    participantId, fetch: fetchImpl, tls, onWarning, timeoutMs, signal,
  } = opts ?? {};
  if (!Number.isSafeInteger(expectedEpoch) || /** @type {number} */ (expectedEpoch) < 0) throw input('Remote failover requires a non-negative expectedEpoch.');
  return syncRequest({
    baseUrl, token, fetchImpl, tls, onWarning, timeoutMs, signal,
    route: '/runs/' + uuidSegment(runId) + '/failover',
    body: {
      ...(toNodeId !== undefined ? { toNodeId } : {}),
      expectedEpoch: /** @type {number} */ (expectedEpoch),
      ...(expectedWriterNodeId !== undefined ? { expectedWriterNodeId } : {}),
      ...(participantId !== undefined ? { participantId } : {}),
    },
  });
}
