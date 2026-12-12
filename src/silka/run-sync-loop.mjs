import { exportRun, importRun, NODE_ID_PATTERN } from './run-sync.mjs';
import {
  fetchSyncPacket as defaultFetchSyncPacket,
  pushSyncPacket as defaultPushSyncPacket,
  validateSyncBaseUrl,
  SYNC_TOKEN_ENV,
} from './run-sync-server.mjs';
import {
  FALLBACK_POLL_MS, RECONNECT_DELAY_MS, createCoalescingWake, createStoreWatchWake, subscribeRunsToWake,
} from './watch-wake.mjs';
import { resolveTelemetryEmitter } from './telemetry.mjs';
import { redactSecrets } from './redact.mjs';
import { assertRunFeatureEnabled } from './feature-flags.mjs';

/**
 * @typedef {{ [key: string]: unknown }} LooseObject
 * @typedef {Error & { code: string, divergenceIndex?: number, actualEpoch?: number, actualWriterNodeId?: string | null, writerNodeId?: string | null, writeEpoch?: number, holderId?: unknown, runId?: string }} SyncCodedError
 * @typedef {(name: string, fields: LooseObject, startedAt?: number) => boolean} TelemetryEmitFn
 * @typedef {TelemetryEmitFn & { enabled?: boolean, sink?: unknown, dropped?: () => number }} TelemetryEmit
 * @typedef {{ timeoutMs?: number, sleep?: (ms: number) => unknown, timers?: unknown, signal?: AbortSignal }} WakeWaitArgs
 * @typedef {{ wait: (args: WakeWaitArgs) => Promise<string>, notify: () => void, clearPending?: () => void }} WakeGateLike
 * @typedef {{ wake: WakeGateLike, error: unknown, close: () => void }} StoreWatchHandle
 * @typedef {{ appendedCount?: number, fresh?: boolean, [key: string]: unknown }} LoopPushResult
 * @typedef {{ appendedCount?: number, fresh?: boolean, stateHash?: string, writeEpoch?: number, writerNodeId?: string | null, [key: string]: unknown }} LoopImportResult
 * @typedef {{ exportPacket: (runId: string) => Promise<import('./run-sync.mjs').SyncPacket> | import('./run-sync.mjs').SyncPacket, importPacket: (packet: import('./run-sync.mjs').SyncPacket) => Promise<LoopImportResult> | LoopImportResult, subscribe?: (listener: () => void) => unknown, listRunIds?: (projectIds?: string[]) => Promise<string[] | { runs: Array<{ runId: string }> }> | string[] | { runs: Array<{ runId: string }> }, directory?: string | null }} LocalAdapter
 * @typedef {{ directory: string | null, exportPacket: (runId: string) => Promise<import('./run-sync.mjs').SyncPacket> | import('./run-sync.mjs').SyncPacket, importPacket: (packet: import('./run-sync.mjs').SyncPacket) => Promise<LoopImportResult> | LoopImportResult, subscribe: ((listener: () => void) => unknown) | null, hasDiscovery: boolean, listRunIds: () => Promise<string[]> }} LoopAdapter
 * @typedef {{ baseUrl?: string, token?: string, tls?: import('./run-sync-server.mjs').ClientTlsOptions, onWarning?: (line: string) => void, fetchSyncPacket?: import('./run-sync-server.mjs').FetchSyncPacketFn, pushSyncPacket?: import('./run-sync-server.mjs').PushSyncPacketFn, remoteFailover?: import('./run-sync-server.mjs').RemoteFailoverFn, fetch?: import('./run-sync-server.mjs').SyncFetchFn, fetchImpl?: import('./run-sync-server.mjs').SyncFetchFn, timeoutMs?: number, backoffBaseMs?: number, backoffCapMs?: number }} RemoteOpts
 * @typedef {{ runs?: import('./run-sync.mjs').SyncRunsStore, call?: import('./run-sync.mjs').SyncCallFn | { call: import('./run-sync.mjs').SyncCallFn }, connection?: { call: import('./run-sync.mjs').SyncCallFn }, adapter?: LocalAdapter, runId?: string, runIds?: string[], projectSessionId?: string, projectSessionIds?: string[], nodeId?: string | null, participantId?: string, deliveryDirectory?: string, storeDirectory?: string, runsDirectory?: string, directory?: string, subscribe?: (listener: () => void) => unknown, now?: import('./run-sync.mjs').NowFn, telemetry?: unknown, remote?: RemoteOpts, baseUrl?: string, url?: string, tls?: import('./run-sync-server.mjs').ClientTlsOptions, onWarning?: (line: string) => void, token?: string, fetchSyncPacket?: import('./run-sync-server.mjs').FetchSyncPacketFn, pushSyncPacket?: import('./run-sync-server.mjs').PushSyncPacketFn, remoteFailover?: import('./run-sync-server.mjs').RemoteFailoverFn, timeoutMs?: number, fetchImpl?: import('./run-sync-server.mjs').SyncFetchFn, fetch?: import('./run-sync-server.mjs').SyncFetchFn, fallbackMs?: number, backoffBaseMs?: number, backoffCapMs?: number, timers?: unknown, wake?: WakeGateLike, sleep?: (ms: number) => unknown, onWatchError?: (err: unknown) => void }} SyncLoopOpts
 * @typedef {{ runId?: string, outcome: string, code?: string | null, pushedAppended?: number, importedAppended?: number, stateHash?: string | null, writeEpoch?: number | null, writerNodeId?: string | null, [key: string]: unknown }} LoopRunEntry
 * @typedef {{ syncedRuns: number, nochangeRuns: number, conflictRuns: number, heldRuns: number, errorRuns: number, pushedAppended: number, importedAppended: number }} LoopCounts
 * @typedef {{ runId?: string, code?: string | null, [key: string]: unknown }} LoopConflict
 * @typedef {{ outcome: string, runs: number, durationMs: number, code: string | null, conflict: LoopConflict | null, results: LoopRunEntry[], counts?: LoopCounts, consecutiveFailures?: number, backoffMs?: number, nextRetryDelayMs?: number }} LoopPassResult
 * @typedef {{ status: string, state: string, running: boolean, passes: number, attempts: number, lastOutcome: string | null, lastErrorCode: string | null, lastMessage: string | null, conflict: LoopConflict | null, runs: number, fallbackMs: number, lastOutcomes: LoopRunEntry[], counts: LoopCounts | null, consecutiveFailures: number, nextRetryDelayMs: number, backoffBaseMs: number, backoffCapMs: number, lastResult: LoopPassResult | null }} SyncLoopState
 * @typedef {{ start: () => Promise<void>, stop: () => Promise<void>, syncOnce: (signal?: AbortSignal) => Promise<LoopPassResult>, state: () => SyncLoopState }} SyncLoopHandle
 * @typedef {{ signal: AbortSignal, cleanup: () => void }} LinkedSignal
 * @typedef {{ baseMs?: number, capMs?: number, fallbackMs?: number }} BackoffOpts
 */

// watch-wake.mjs/createStoreWatchWake carries no JSDoc types (outside this
// wave's four files): bind it once to the concrete store-watch signature.
const createStoreWatchWakeTyped = /** @type {(opts: { directory: string, timers?: unknown, onError?: (err: unknown) => void }) => StoreWatchHandle} */ (createStoreWatchWake);

// Authenticated AUTO-SYNC loop over the existing sync transport (§7.13
// residual): when a peer run changes locally, the loop pushes/pulls packets
// until both stores converge (same stateHash, same writer epoch lineage),
// with divergence failing closed. This module adds NO new merge semantics:
// every claim still runs through exportRun/importRun and the persistent-runs
// single-writer epoch CAS unchanged (multi-writer CRDT remains out of
// scope). The loop NEVER transfers the writer itself — failover stays an
// explicit operator action (failoverRun / remoteFailover / CLI verbs).
//
// Wake sources (mirroring mission-supervisor watch() wiring, no forked gate):
// the loop reuses the watch-wake coalescing gate. In co-located use the
// local store's process-local subscribe() feeds the gate; where a store
// directory is known (`storeDirectory`/`runsDirectory`) and no gate was
// injected, createStoreWatchWake on that directory (fs.watch on the run store files)
// is the gate itself — the cross-process source, since a bridge-owned store
// cannot reach a watcher process by callback. An injected `wake` gate
// replaces the fs.watch source (its owner wires sources, as in watchMission)
// while the store subscribe still feeds it. Coverage gaps (e.g. a remote-only
// mutation no local source can see) are picked up by the labeled safety-net
// fallback: gate.wait races events against FALLBACK_POLL_MS (30s), the same
// measured fallback the other watcher loops print at startup. Attempts only
// ever happen after a gate wait resolves (event or fallback) or an explicit
// syncOnce() — a failed pass writes nothing locally that could re-wake
// itself, so there is no tight retry loop and no polling faster than one
// coalesced pass per wake burst.
//
// Converge order per pass: PUSH-then-FETCH, in deterministic (sorted)
// runId order regardless of discovery/input order. Phase 1 pushes every
// tracked run's local packet (remote import is append-only on a clean
// canonical prefix, idempotent no-op when the local packet is a prefix,
// and refuses E_CONFLICT on divergence/stale epoch — it can never
// truncate, downgrade the epoch, or lose events); phase 2 then fetches
// and imports every run whose push did not refuse. Fetch-last also
// captures remote advances made during the push window, which
// fetch-first would miss until the fallback tick; if a writer-epoch bump
// lands mid-pass, the exported snapshot is immutable (at worst a prefix
// no-op on the peer) and the mutation that bumped it fires the local
// wake during the pass, coalescing into exactly one follow-up pass that
// pushes the newest state.
//
// Per-run isolation (ordering guarantee): a failure for one run —
// divergent push, divergent import, auth/network error — is recorded as
// that run's outcome and NEVER aborts the pass for the remaining runs:
// every tracked run gets its push attempt (phase 1, sorted) and, unless
// its own push refused, its fetch/import attempt (phase 2, sorted) in
// the same pass. A refused push skips only that run's fetch (fetching
// would import the very journal the peer just refused to converge
// with). The store tx is atomic per hop, so a refused hop leaves that
// run's journals byte-identical on both sides while other runs converge
// normally. The pass outcome aggregates per-run outcomes with priority
// conflict > held > error > synced > nochange; the primary failure
// (first, in sorted runId order, at the winning priority) supplies
// lastErrorCode/conflict/lastMessage and the autosync_failed telemetry.
// A run known only remotely (local export E_NOT_FOUND) bootstraps
// fetch-then-import in the same pass; a run known nowhere surfaces the
// typed fetch error as its per-run outcome.
//
// Backoff: a failed pass (any per-run failure, or a pass-level
// token/discovery failure) increments a consecutive-failure counter and
// the next gate wait uses a capped exponential delay instead of the
// fallback interval: AUTOSYNC_BACKOFF_BASE_MS (the watcher reconnect
// delay, 1500ms) doubling per consecutive failure, capped at
// AUTOSYNC_BACKOFF_CAP_MS (the 30s fallback; never longer than a
// configured smaller fallback). Event wakes still interrupt the wait
// immediately; a fully successful pass resets the counter to 0. So
// there is no tight retry loop and no polling faster than one coalesced
// pass per wake burst or backoff/fallback expiry, whichever fires.
//
// Auth/TLS: the bearer token resolves per pass by the exact rule of
// run-sync-server's client helpers — explicit `remote.token`, else the
// SILKA_SYNC_TOKEN environment variable, else the pass fails E_POLICY
// without any network traffic (per-pass resolution means env rotation
// recovers on the next wake without restarting the loop). TLS options
// (`remote.tls`: ca/cert/key PEM strings/Buffers in library use; the CLI
// reads files) pass through to the client helpers unchanged, so the loop
// works over loopback HTTPS and the shipped non-loopback TLS path alike.
// Insecure TLS (remote.tls.rejectUnauthorized === false) is refused by
// the client helpers unless SILKA_SYNC_TLS_INSECURE=1 and the remote is
// loopback; `remote.onWarning` receives the per-connection warning then
// (the CLI wires it to stderr).
// `remote.fetchImpl` (alias `remote.fetch`) is the injectable low-level
// fetch forwarded to the client helpers for tests (ignored when `tls`
// selects the node:https transport, exactly as in run-sync-server).
// `remote.remoteFailover` is accepted (and shape-validated) for symmetry
// with the client helpers but is never invoked automatically (see above).
//
// Topology limits: one explicit remote base URL per loop (as everywhere in
// this slice); the remote side is discovered only through fetch, so a
// remote-only change is seen at the next local wake or fallback tick —
// there is no remote wake channel. Tracked runs come from the explicit
// `runIds` list, or discovery scoped to the configured project(s) via
// listSchedulerRuns (never a whole-store scan that loads foreign projects).
//
// MCP: deliberately NO silka_run_sync_once extra. The loop is a long-lived
// operator process (like watch-runs/watch-mission) holding the token env
// and lifecycle; a request-scoped bridge tool cannot own that lifecycle,
// and agents keep using the existing run/sync tools. syncOnce() above is
// the library surface the CLI `runs sync watch` verb drives.

export const AUTOSYNC_FALLBACK_POLL_MS = FALLBACK_POLL_MS;
// Capped exponential backoff between automatically repeated failed
// passes (see header): base is the shared watcher reconnect delay and
// the cap is the labeled fallback interval, so a failing peer is
// retried at 1.5s, 3s, 6s, ... 30s, 30s... (event wakes interrupt).
export const AUTOSYNC_BACKOFF_BASE_MS = RECONNECT_DELAY_MS;
export const AUTOSYNC_BACKOFF_CAP_MS = FALLBACK_POLL_MS;

// Delay before the next automatic (non-event) pass after
// `consecutiveFailures` failed passes: base * 2^(n-1), capped at capMs
// and never longer than a configured positive fallback interval.
/**
 * @param {number} consecutiveFailures
 * @param {BackoffOpts} [opts]
 * @returns {number}
 */
export function autosyncBackoffDelayMs(consecutiveFailures, {
  baseMs = AUTOSYNC_BACKOFF_BASE_MS,
  capMs = AUTOSYNC_BACKOFF_CAP_MS,
  fallbackMs = AUTOSYNC_FALLBACK_POLL_MS,
} = {}) {
  if (!Number.isSafeInteger(consecutiveFailures) || consecutiveFailures <= 0) return fallbackMs;
  const capped = Math.min(capMs, baseMs * 2 ** (consecutiveFailures - 1));
  return fallbackMs === 0 ? capped : Math.min(capped, fallbackMs);
}

/**
 * @type {(code: string, message: string, extra?: Record<string, unknown>) => SyncCodedError}
 */
const fail = (code, message, extra = {}) => Object.assign(new Error(message), { code }, extra);
/**
 * @type {(message?: string) => SyncCodedError}
 */
const input = (message = 'Invalid run sync loop arguments.') => fail('E_INPUT', message);
/**
 * @type {(message: string) => SyncCodedError}
 */
const policy = (message) => fail('E_POLICY', message);

// Mirror of run-sync-server.mjs resolveTokenParam (not exported there):
// explicit non-empty string token wins, else the SILKA_SYNC_TOKEN env.
/**
 * @param {string | undefined} token
 * @param {Record<string, string | undefined>} [env]
 * @returns {string}
 */
function resolveLoopToken(token, env = process.env) {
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

// Safe scalar extras carried from a typed domain/network error (ids/epochs
// only — same allowlist spirit as run-sync-server errorExtras).
/**
 * @type {Array<'divergenceIndex' | 'actualEpoch' | 'writerNodeId' | 'actualWriterNodeId' | 'writeEpoch' | 'holderId'>}
 */
const ERROR_EXTRA_FIELDS = ['divergenceIndex', 'actualEpoch', 'writerNodeId', 'actualWriterNodeId', 'writeEpoch', 'holderId'];
/**
 * @param {unknown} err
 * @returns {Record<string, string | number>}
 */
function errorExtras(err) {
  const errRecord = /** @type {SyncCodedError} */ (err);
  /** @type {Record<string, string | number>} */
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
 * @returns {string}
 */
function codeOf(err) {
  const errRecord = /** @type {SyncCodedError} */ (err);
  if (typeof errRecord?.code === 'string' && /^E_[A-Z_]+$/.test(errRecord.code)) return errRecord.code;
  if (errRecord?.name === 'AbortError') return 'E_ABORTED';
  return 'E_RUNTIME';
}

/**
 * @param {unknown} err
 * @returns {boolean}
 */
function isNotFound(err) {
  const errRecord = /** @type {SyncCodedError} */ (err);
  if (errRecord?.code === 'E_NOT_FOUND') return true;
  // Bridge transports can drop structured codes; the store's typed
  // unavailable error carries exactly this message shape. Fallback only.
  return /\bnot found\b/i.test(String(errRecord?.message ?? '')) || /^unavailable$/i.test(String(errRecord?.message ?? '').trim());
}

/**
 * @returns {SyncCodedError}
 */
function abortedError() {
  const err = /** @type {SyncCodedError} */ (new Error('Run sync loop pass was aborted.'));
  err.name = 'AbortError';
  err.code = 'E_ABORTED';
  return err;
}

/**
 * @param {SyncLoopOpts} opts
 * @returns {string[]}
 */
function normalizeRunIds(opts) {
  const raw = [];
  if (opts.runIds !== undefined) {
    if (!Array.isArray(opts.runIds)) throw input('Run sync loop runIds must be an array.');
    raw.push(...opts.runIds);
  }
  if (opts.runId !== undefined) raw.push(opts.runId);
  const seen = new Set();
  const ids = [];
  for (const id of raw) {
    if (typeof id !== 'string' || !id) throw input('Run sync loop runIds must be non-empty strings.');
    if (!seen.has(id)) { seen.add(id); ids.push(id); }
  }
  return ids;
}

/**
 * @param {SyncLoopOpts} opts
 * @returns {string[]}
 */
function normalizeProjectIds(opts) {
  const raw = [];
  if (typeof opts.projectSessionId === 'string' && opts.projectSessionId) raw.push(opts.projectSessionId);
  if (opts.projectSessionIds !== undefined) {
    if (!Array.isArray(opts.projectSessionIds)) throw input('Run sync loop projectSessionIds must be an array.');
    raw.push(...opts.projectSessionIds);
  }
  return [...new Set(raw.filter((v) => typeof v === 'string' && v))];
}

// Local adapter: one internal shape over (a) a direct persistent-runs store,
// (b) a bridge `call(name, args)` adapter (silka_run_sync_* tools), or
// (c) an explicit {exportPacket, importPacket, listRunIds?, subscribe?}
// adapter object (test fakes / embedded stores).
/**
 * @param {SyncLoopOpts} opts
 * @param {string[]} _explicitRunIds
 * @param {string[]} projectIds
 * @returns {LoopAdapter}
 */
function buildAdapter(opts, _explicitRunIds, projectIds) {
  const hasRuns = Boolean(opts.runs);
  /** @type {import('./run-sync.mjs').SyncCallFn | null} */
  const callFn = typeof opts.call === 'function' ? opts.call
    : (typeof opts.call?.call === 'function' ? opts.call.call.bind(opts.call)
      : (typeof opts.connection?.call === 'function' ? opts.connection.call.bind(opts.connection) : null));
  const hasCall = Boolean(callFn);
  const hasAdapter = Boolean(opts.adapter);
  const sources = [hasRuns && 'runs', hasCall && 'call', hasAdapter && 'adapter'].filter(Boolean);
  if (sources.length !== 1) {
    throw input('createRunSyncLoop requires exactly one local source: runs, call (or connection.call), or adapter.');
  }
  const { nodeId, participantId, deliveryDirectory, now, telemetry } = opts;
  const directory = opts.storeDirectory ?? opts.runsDirectory ?? opts.directory ?? null;

  /**
   * @type {(listViaProject: (projectSessionId: string) => Promise<{ runs: Array<{ runId: string }> } | undefined>) => Promise<string[]>}
   */
  const discover = async (listViaProject) => {
    /** @type {string[]} */
    const ids = [];
    for (const projectSessionId of projectIds) {
      const listed = await listViaProject(projectSessionId);
      const runs = Array.isArray(listed?.runs) ? listed.runs : [];
      for (const row of runs) if (typeof row?.runId === 'string') ids.push(row.runId);
    }
    return ids;
  };

  if (hasAdapter) {
    const adapter = opts.adapter;
    if (!adapter || typeof adapter !== 'object'
        || typeof adapter.exportPacket !== 'function' || typeof adapter.importPacket !== 'function') {
      throw input('Run sync loop adapter must provide exportPacket and importPacket functions.');
    }
    return {
      directory: directory ?? adapter.directory ?? null,
      exportPacket: (runId) => adapter.exportPacket(runId),
      importPacket: (packet) => adapter.importPacket(packet),
      subscribe: typeof adapter.subscribe === 'function' ? (listener) => (/** @type {(listener: () => void) => unknown} */ (adapter.subscribe))(listener) : null,
      hasDiscovery: typeof adapter.listRunIds === 'function',
      async listRunIds() {
        if (typeof adapter.listRunIds !== 'function') throw input('Run sync loop adapter has no listRunIds discovery.');
        const listed = await adapter.listRunIds(projectIds.length ? [...projectIds] : undefined);
        return Array.isArray(listed) ? listed : listed?.runs?.map((r) => r.runId) ?? [];
      },
    };
  }

  if (hasCall) {
    const call = /** @type {import('./run-sync.mjs').SyncCallFn} */ (callFn);
    return {
      directory,
      async exportPacket(runId) {
        return /** @type {import('./run-sync.mjs').SyncPacket} */ (await call('silka_run_sync_export', {
          runId,
          ...(nodeId !== undefined ? { nodeId } : {}),
          ...(deliveryDirectory !== undefined ? { deliveryDirectory } : {}),
        }));
      },
      async importPacket(packet) {
        return /** @type {LoopImportResult} */ (await call('silka_run_sync_import', {
          packet,
          ...(participantId !== undefined ? { participantId } : {}),
          ...(nodeId !== undefined ? { nodeId } : {}),
          ...(deliveryDirectory !== undefined ? { deliveryDirectory } : {}),
        }));
      },
      subscribe: typeof opts.subscribe === 'function' ? (listener) => (/** @type {(listener: () => void) => unknown} */ (opts.subscribe))(listener) : null,
      hasDiscovery: projectIds.length > 0,
      listRunIds: () => discover((projectSessionId) =>
        /** @type {Promise<{ runs: Array<{ runId: string }> }>} */ (call('silka_run_list_scheduler_runs', { projectSessionId }))),
    };
  }

  const runs = opts.runs;
  if (!runs || typeof runs.runSnapshot !== 'function' || typeof runs.syncPacketState !== 'function'
      || typeof runs.importSyncPacket !== 'function') {
    throw input('Run sync loop runs store does not provide the run sync methods.');
  }
  return {
    directory,
    exportPacket: (runId) => exportRun(runs, runId, {
      ...(nodeId !== undefined ? { nodeId } : {}),
      ...(deliveryDirectory !== undefined ? { deliveryDirectory } : {}),
      ...(now !== undefined ? { now } : {}),
      ...(telemetry !== undefined ? { telemetry } : {}),
    }),
    importPacket: (packet) => importRun(runs, packet, {
      ...(nodeId !== undefined ? { nodeId } : {}),
      ...(participantId !== undefined ? { participantId } : {}),
      ...(deliveryDirectory !== undefined ? { deliveryDirectory } : {}),
      ...(now !== undefined ? { now } : {}),
      ...(telemetry !== undefined ? { telemetry } : {}),
    }),
    subscribe: typeof runs.subscribe === 'function' ? (listener) => (/** @type {(listener: () => void) => () => void} */ (runs.subscribe))(listener) : null,
    hasDiscovery: projectIds.length > 0,
    listRunIds: () => discover((projectSessionId) => /** @type {(args: { projectSessionId: string }) => Promise<{ runs: Array<{ runId: string }> }>} */ (runs.listSchedulerRuns)({ projectSessionId })),
  };
}

/**
 * @param {SyncLoopOpts} [opts]
 * @returns {SyncLoopHandle}
 */
export function createRunSyncLoop(opts = {}) {
  // Autosync is default-off: constructing the loop (and therefore ever
  // allocating its fs.watch/fallback timers) requires SILKA_RUN_AUTOSYNC=1.
  assertRunFeatureEnabled('autosync');
  if (!opts || typeof opts !== 'object' || Array.isArray(opts)) throw input();
  const remote = opts.remote ?? {};
  if (!remote || typeof remote !== 'object' || Array.isArray(remote)) throw input('Run sync loop remote options must be an object.');
  if (opts.nodeId !== undefined && opts.nodeId !== null
      && (typeof opts.nodeId !== 'string' || !NODE_ID_PATTERN.test(opts.nodeId))) throw input('Invalid run sync loop nodeId.');

  const explicitRunIds = normalizeRunIds(opts);
  const projectIds = normalizeProjectIds(opts);
  const adapter = buildAdapter(opts, explicitRunIds, projectIds);
  if (!explicitRunIds.length && !adapter.hasDiscovery) {
    throw input('CreateRunSyncLoop requires tracked runs: runIds (or runId), a projectSessionId for listSchedulerRuns discovery, or an adapter.listRunIds.');
  }

  const baseUrl = remote.baseUrl ?? opts.baseUrl ?? opts.url;
  if (typeof baseUrl !== 'string' || !baseUrl.trim()) throw input('Run sync loop requires a remote baseUrl.');
  const tls = remote.tls ?? opts.tls;
  const onWarning = remote.onWarning ?? opts.onWarning;
  if (onWarning !== undefined && typeof onWarning !== 'function') {
    throw input('Run sync loop remote onWarning must be a function when supplied.');
  }
  validateSyncBaseUrl(baseUrl, { tls });
  const remoteToken = remote.token ?? opts.token;
  const fetchFn = remote.fetchSyncPacket ?? opts.fetchSyncPacket ?? defaultFetchSyncPacket;
  /** @type {(opts: import('./run-sync-server.mjs').PushSyncPacketOpts) => Promise<LoopPushResult>} */
  const pushFn = /** @type {(opts: import('./run-sync-server.mjs').PushSyncPacketOpts) => Promise<LoopPushResult>} */ (remote.pushSyncPacket ?? opts.pushSyncPacket ?? defaultPushSyncPacket);
  if (typeof fetchFn !== 'function' || typeof pushFn !== 'function') {
    throw input('Run sync loop remote requires fetchSyncPacket and pushSyncPacket functions.');
  }
  if (remote.remoteFailover !== undefined && typeof remote.remoteFailover !== 'function') {
    throw input('Run sync loop remoteFailover must be a function when supplied.');
  }
  const timeoutMs = remote.timeoutMs ?? opts.timeoutMs;
  if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs <= 0)) throw input('Invalid run sync loop timeout.');
  const fetchImpl = remote.fetchImpl ?? remote.fetch ?? opts.fetchImpl ?? opts.fetch;
  if (fetchImpl !== undefined && typeof fetchImpl !== 'function') {
    throw input('Run sync loop remote fetchImpl must be a function when supplied.');
  }

  const fallbackMs = opts.fallbackMs ?? AUTOSYNC_FALLBACK_POLL_MS;
  if (typeof fallbackMs !== 'number' || !Number.isFinite(fallbackMs) || fallbackMs < 0) throw input('Invalid run sync loop fallback interval.');
  const backoffBaseMs = remote.backoffBaseMs ?? opts.backoffBaseMs ?? AUTOSYNC_BACKOFF_BASE_MS;
  const backoffCapMs = remote.backoffCapMs ?? opts.backoffCapMs ?? AUTOSYNC_BACKOFF_CAP_MS;
  if (!Number.isFinite(backoffBaseMs) || backoffBaseMs <= 0) throw input('Invalid run sync loop backoff base interval.');
  if (!Number.isFinite(backoffCapMs) || backoffCapMs <= 0) throw input('Invalid run sync loop backoff cap interval.');
  const timers = opts.timers;
  const injectedWake = opts.wake;
  if (injectedWake !== undefined
      && (typeof injectedWake?.wait !== 'function' || typeof injectedWake?.notify !== 'function')) {
    throw input('Run sync loop wake must be a coalescing wake gate (wait/notify).');
  }
  const emit = /** @type {TelemetryEmit} */ (resolveTelemetryEmitter(opts.telemetry, { now: opts.now }));

  let running = false;
  /** @type {AbortController | null} */
  let controller = null;
  /** @type {Promise<void> | null} */
  let runnerPromise = null;
  /** @type {Promise<void> | null} */
  let startPromise = null;
  /** @type {Promise<void> | null} */
  let stopPromise = null;
  /** @type {(() => void) | null} */
  let resolveFirstPass = null;
  /** @type {WakeGateLike | null} */
  let gate = null;
  /** @type {StoreWatchHandle | null} */
  let fsWatchHandle = null;
  /** @type {Array<() => void>} */
  let unsubscribers = [];
  /** @type {Promise<LoopPassResult> | null} */
  let inFlight = null;

  let passes = 0;
  let attempts = 0;
  /** @type {string | null} */
  let lastOutcome = null;
  /** @type {string | null} */
  let lastErrorCode = null;
  /** @type {string | null} */
  let lastMessage = null;
  /** @type {LoopConflict | null} */
  let lastConflict = null;
  /** @type {LoopPassResult | null} */
  let lastResult = null;
  let consecutiveFailures = 0;

  const nextRetryDelayMs = () => (consecutiveFailures > 0
    ? autosyncBackoffDelayMs(consecutiveFailures, { baseMs: backoffBaseMs, capMs: backoffCapMs, fallbackMs })
    : fallbackMs);

  /**
   * @type {(value: unknown) => number}
   */
  const safeCount = (value) => (Number.isSafeInteger(value) && /** @type {number} */ (value) >= 0 ? /** @type {number} */ (value) : 0);

  /**
   * @param {AbortSignal | undefined} external
   * @returns {LinkedSignal}
   */
  function linkedSignal(external) {
    const linked = new AbortController();
    const loopController = controller;
    const abort = () => { try { linked.abort(); } catch { /* already aborted */ } };
    if (external?.aborted || loopController?.signal?.aborted) abort();
    else {
      external?.addEventListener?.('abort', abort, { once: true });
      loopController?.signal?.addEventListener?.('abort', abort, { once: true });
    }
    return {
      signal: linked.signal,
      cleanup() {
        external?.removeEventListener?.('abort', abort);
        loopController?.signal?.removeEventListener?.('abort', abort);
      },
    };
  }

  /**
   * @returns {Promise<string[]>}
   */
  async function resolveTrackedRunIds() {
    // Deterministic order: every pass processes runs in sorted runId
    // order (code-unit), whatever the input/discovery order was.
    if (explicitRunIds.length) return [...explicitRunIds].sort();
    const discovered = await adapter.listRunIds();
    if (!Array.isArray(discovered)) throw input('Run sync loop discovery did not return run ids.');
    return [...new Set(discovered.filter((id) => typeof id === 'string' && id))].sort();
  }

  // Phase 1 for one run: export locally and push (skipped when the run is
  // known only remotely). Returns the carried push facts for phase 2.
  /**
   * @param {string} runId
   * @param {string} token
   * @param {AbortSignal | undefined} signal
   * @returns {Promise<{ pushedAppended: number, pushResult: LoopPushResult | null }>}
   */
  async function pushRun(runId, token, signal) {
    /** @type {import('./run-sync.mjs').SyncPacket | null} */
    let localPacket = null;
    let bootstrapping = false;
    try {
      localPacket = await adapter.exportPacket(runId);
    } catch (err) {
      if (!isNotFound(err)) throw Object.assign(/** @type {SyncCodedError} */ (err), { runId });
      bootstrapping = true;
    }
    if (!bootstrapping) {
      if (!localPacket || typeof localPacket !== 'object' || Array.isArray(localPacket) || localPacket.runId !== runId) {
        throw Object.assign(input('Run sync loop local export returned a packet for a different run.'), { runId });
      }
    }
    let pushedAppended = 0;
    /** @type {LoopPushResult | null} */
    let pushResult = null;
    if (!bootstrapping) {
      if (signal?.aborted) throw Object.assign(abortedError(), { runId });
      pushResult = await pushFn({
        baseUrl, token, packet: /** @type {import('./run-sync.mjs').SyncPacket} */ (localPacket),
        ...(tls !== undefined ? { tls } : {}),
        ...(onWarning !== undefined ? { onWarning } : {}),
        ...(fetchImpl !== undefined ? { fetch: fetchImpl } : {}),
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        ...(signal ? { signal } : {}),
      });
      pushedAppended = safeCount(pushResult?.appendedCount);
    }
    return { pushedAppended, pushResult };
  }

  // Phase 2 for one run: fetch the remote packet and import it locally.
  /**
   * @param {string} runId
   * @param {string} token
   * @param {AbortSignal | undefined} signal
   * @param {{ pushedAppended: number, pushResult: LoopPushResult | null }} pushed
   * @returns {Promise<LoopRunEntry>}
   */
  async function fetchRun(runId, token, signal, pushed) {
    if (signal?.aborted) throw Object.assign(abortedError(), { runId });
    const remotePacket = await fetchFn({
      baseUrl, token, runId,
      ...(tls !== undefined ? { tls } : {}),
      ...(onWarning !== undefined ? { onWarning } : {}),
      ...(fetchImpl !== undefined ? { fetch: fetchImpl } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      ...(signal ? { signal } : {}),
    });
    if (!remotePacket || typeof remotePacket !== 'object' || Array.isArray(remotePacket) || remotePacket.runId !== runId) {
      throw Object.assign(input('Run sync loop remote fetch returned a packet for a different run.'), { runId });
    }
    if (signal?.aborted) throw Object.assign(abortedError(), { runId });
    const importResult = await adapter.importPacket(remotePacket);
    const importedAppended = safeCount(importResult?.appendedCount);
    const changed = pushed.pushedAppended > 0 || importedAppended > 0
      || importResult?.fresh === true || pushed.pushResult?.fresh === true;
    return {
      runId,
      outcome: changed ? 'synced' : 'nochange',
      pushedAppended: pushed.pushedAppended,
      importedAppended,
      stateHash: importResult?.stateHash ?? remotePacket.stateHash ?? null,
      writeEpoch: importResult?.writeEpoch ?? remotePacket.sync?.writeEpoch ?? null,
      writerNodeId: importResult?.writerNodeId ?? remotePacket.sync?.writerNodeId ?? null,
    };
  }

  /**
   * @param {string} code
   * @returns {string}
   */
  function outcomeFor(code) {
    if (code === 'E_CONFLICT') return 'conflict';
    if (code === 'E_HELD') return 'held';
    return 'error';
  }

  /**
   * @param {AbortSignal | undefined} externalSignal
   * @returns {Promise<LoopPassResult>}
   */
  async function doSyncOnce(externalSignal) {
    const startedAt = performance.now();
    const { signal, cleanup } = linkedSignal(externalSignal);
    // Per-run outcomes keyed by runId, in sorted runId order (runIds is
    // sorted before either phase). A failure entry replaces only that
    // run's entry; it never aborts the remaining runs (see header).
    /** @type {Map<string, LoopRunEntry>} */
    const entryByRun = new Map();
    /** @type {Map<string, unknown>} */
    const errorByRun = new Map();
    let trackedCount = explicitRunIds.length || 0;
    /** @type {string | null} */
    let tokenForRedact = null;
    const durationNow = () => Math.max(0, Math.round((performance.now() - startedAt) * 100) / 100);
    /**
     * @type {(runIds: string[]) => LoopRunEntry[]}
     */
    const orderedResults = (runIds) => /** @type {LoopRunEntry[]} */ (runIds
      .map((runId) => entryByRun.get(runId))
      .filter(Boolean));
    /**
     * @type {(err: unknown) => boolean}
     */
    const isAbort = (err) => signal.aborted || codeOf(err) === 'E_ABORTED';
    /**
     * @param {string} runId
     * @param {unknown} err
     * @returns {void}
     */
    function recordFailure(runId, err) {
      const code = codeOf(err);
      const outcome = outcomeFor(code);
      const extras = errorExtras(err);
      entryByRun.set(runId, { runId, outcome, code, ...extras });
      errorByRun.set(runId, err);
    }
    // Outcome counts for telemetry/state: ids/codes/counts only, never
    // bodies, URLs, or tokens. Runs counts classify every entry.
    /**
     * @param {Iterable<LoopRunEntry>} entries
     * @returns {LoopCounts}
     */
    function summarize(entries) {
      /** @type {LoopCounts} */
      const counts = {
        syncedRuns: 0, nochangeRuns: 0, conflictRuns: 0, heldRuns: 0, errorRuns: 0,
        pushedAppended: 0, importedAppended: 0,
      };
      for (const entry of entries) {
        if (entry.outcome === 'synced') counts.syncedRuns += 1;
        else if (entry.outcome === 'nochange') counts.nochangeRuns += 1;
        else if (entry.outcome === 'conflict') counts.conflictRuns += 1;
        else if (entry.outcome === 'held') counts.heldRuns += 1;
        else if (entry.outcome === 'error') counts.errorRuns += 1;
        counts.pushedAppended += safeCount(entry.pushedAppended);
        counts.importedAppended += safeCount(entry.importedAppended);
      }
      return counts;
    }
    /**
     * @type {(counts: LoopCounts, extra?: Record<string, unknown>) => Record<string, unknown>}
     */
    const passAttributes = (counts, extra = {}) => ({
      runs: trackedCount,
      syncedRuns: counts.syncedRuns,
      nochangeRuns: counts.nochangeRuns,
      conflictRuns: counts.conflictRuns,
      heldRuns: counts.heldRuns,
      errorRuns: counts.errorRuns,
      pushedAppended: counts.pushedAppended,
      importedAppended: counts.importedAppended,
      consecutiveFailures,
      backoffMs: nextRetryDelayMs(),
      ...extra,
    });
    try {
      const token = resolveLoopToken(remoteToken);
      tokenForRedact = token;
      const runIds = await resolveTrackedRunIds();
      trackedCount = runIds.length;

      // Phase 1 — PUSH every tracked run, in sorted runId order. A
      // refused push records only that run's failure and skips its fetch
      // in phase 2; later runs still push.
      /** @type {Map<string, { pushedAppended: number, pushResult: LoopPushResult | null }>} */
      const pushedByRun = new Map();
      for (const runId of runIds) {
        if (signal.aborted) throw abortedError();
        attempts += 1;
        try {
          pushedByRun.set(runId, await pushRun(runId, token, signal));
        } catch (err) {
          if (isAbort(err)) throw err;
          recordFailure(runId, err);
        }
      }

      // Phase 2 — FETCH+IMPORT every run phase 1 did not refuse, in the
      // same sorted order. One run's divergent/auth failure is recorded
      // per-run and the rest still converge in this pass.
      for (const runId of runIds) {
        if (!pushedByRun.has(runId)) continue;
        if (signal.aborted) throw abortedError();
        try {
          entryByRun.set(runId, await fetchRun(runId, token, signal, /** @type {{ pushedAppended: number, pushResult: LoopPushResult | null }} */ (pushedByRun.get(runId))));
        } catch (err) {
          if (isAbort(err)) throw err;
          recordFailure(runId, err);
        }
      }

      const results = orderedResults(runIds);
      const counts = summarize(results);
      // Aggregation priority: conflict > held > error > synced > nochange.
      // Primary failure = first entry (sorted runId order) at the winning
      // priority; it supplies code/conflict/message below.
      const primary = results.find((e) => e.outcome === 'conflict')
        ?? results.find((e) => e.outcome === 'held')
        ?? results.find((e) => e.outcome === 'error')
        ?? null;
      const durationMs = durationNow();
      const outcome = primary?.outcome ?? (counts.syncedRuns > 0 ? 'synced' : 'nochange');
      consecutiveFailures = primary ? consecutiveFailures + 1 : 0;
      const delayMs = nextRetryDelayMs();
      /** @type {LoopConflict | null} */
      const conflict = primary && (primary.outcome === 'conflict' || primary.outcome === 'held')
        ? { runId: primary.runId, code: primary.code, ...errorExtras(errorByRun.get(/** @type {string} */ (primary.runId)) ?? primary) }
        : null;
      lastOutcome = outcome;
      lastErrorCode = primary?.code ?? null;
      lastMessage = primary
        ? redactForLog((/** @type {SyncCodedError} */ (errorByRun.get(/** @type {string} */ (primary.runId))))?.message ?? 'Run sync loop pass failed.', tokenForRedact)
        : null;
      lastConflict = conflict;
      passes += 1;
      const result = {
        outcome, runs: trackedCount, durationMs,
        code: primary?.code ?? null, conflict, results,
        counts, consecutiveFailures, backoffMs: delayMs, nextRetryDelayMs: delayMs,
      };
      lastResult = result;
      if (emit.enabled) {
        emit('sync.autosync_pass', { outcome, durationMs, attributes: passAttributes(counts) });
        if (primary) {
          emit('sync.autosync_failed', {
            outcome, errorCode: primary.code,
            attributes: passAttributes(counts, {
              code: primary.code, ...errorExtras(errorByRun.get(/** @type {string} */ (primary.runId)) ?? primary),
            }),
          });
        }
      }
      return result;
    } catch (err) {
      const durationMs = durationNow();
      if (signal.aborted || codeOf(err) === 'E_ABORTED') {
        // Aborted passes are not counted as completed passes and record
        // no new outcomes (entries finished before the abort are
        // returned for the caller, never persisted into lastResult).
        const doneIds = [...entryByRun.keys()].sort();
        return {
          outcome: 'aborted', runs: trackedCount, durationMs,
          code: 'E_ABORTED', conflict: null, results: orderedResults(doneIds),
        };
      }
      // Pass-level failure only (token resolution / discovery): no
      // per-run attempts were made, so the synthetic entry has no runId.
      const code = codeOf(err);
      const outcome = outcomeFor(code);
      const extras = errorExtras(err);
      const results = [...entryByRun.values()];
      results.push({ outcome, code, ...extras });
      /** @type {LoopConflict | null} */
      const conflict = (outcome === 'conflict' || outcome === 'held')
        ? { code, ...extras }
        : null;
      consecutiveFailures += 1;
      const delayMs = nextRetryDelayMs();
      const counts = summarize(entryByRun.values());
      lastOutcome = outcome;
      lastErrorCode = code;
      lastMessage = redactForLog((/** @type {SyncCodedError} */ (err))?.message ?? 'Run sync loop pass failed.', tokenForRedact);
      lastConflict = conflict;
      passes += 1;
      const result = {
        outcome, runs: trackedCount, durationMs, code, conflict, results,
        counts, consecutiveFailures, backoffMs: delayMs, nextRetryDelayMs: delayMs,
      };
      lastResult = result;
      if (emit.enabled) {
        emit('sync.autosync_pass', { outcome, durationMs, attributes: passAttributes(counts) });
        emit('sync.autosync_failed', {
          outcome, errorCode: code,
          attributes: passAttributes(counts, { code, ...extras }),
        });
      }
      return result;
    } finally {
      cleanup();
    }
  }

  /**
   * @param {AbortSignal | undefined} [signal]
   * @returns {Promise<LoopPassResult>}
   */
  function syncOnce(signal) {
    if (inFlight) return inFlight;
    const promise = doSyncOnce(signal);
    inFlight = promise;
    promise.then(
      () => { if (inFlight === promise) inFlight = null; },
      () => { if (inFlight === promise) inFlight = null; },
    );
    return promise;
  }

  /**
   * @param {WakeGateLike} loopGate
   * @param {AbortController} ctrl
   * @returns {Promise<void>}
   */
  async function runLoop(loopGate, ctrl) {
    let first = true;
    try {
      while (!ctrl.signal.aborted) {
        loopGate.clearPending?.();
        await syncOnce(ctrl.signal);
        if (first) {
          first = false;
          resolveFirstPass?.();
          resolveFirstPass = null;
        }
        if (ctrl.signal.aborted) break;
        // Failed passes wait out the capped exponential backoff instead
        // of the fallback interval; an event wake still interrupts
        // immediately (the gate races notify against this timeout).
        const wakeKind = await loopGate.wait({
          timeoutMs: nextRetryDelayMs(), timers, signal: ctrl.signal,
          ...(typeof opts.sleep === 'function' ? { sleep: opts.sleep } : {}),
        });
        if (wakeKind === 'aborted') break;
      }
    } finally {
      if (first) { resolveFirstPass?.(); resolveFirstPass = null; }
    }
  }

  /**
   * @returns {WakeGateLike}
   */
  function wireSources() {
    unsubscribers = [];
    fsWatchHandle = null;
    if (injectedWake) {
      gate = injectedWake;
    } else if (adapter.directory) {
      fsWatchHandle = createStoreWatchWakeTyped({
        directory: adapter.directory,
        ...(timers ? { timers } : {}),
        ...(typeof opts.onWatchError === 'function' ? { onError: opts.onWatchError } : {}),
      });
      gate = fsWatchHandle.wake;
    } else {
      gate = /** @type {WakeGateLike} */ (createCoalescingWake());
    }
    if (adapter.subscribe) {
      /**
       * @type {(listener: () => void) => unknown}
       */
      const source = (listener) => (/** @type {(listener: () => void) => unknown} */ (adapter.subscribe))(listener);
      const unsubscribe = subscribeRunsToWake(source, gate);
      if (typeof unsubscribe === 'function') unsubscribers.push(unsubscribe);
    }
    return /** @type {WakeGateLike} */ (gate);
  }

  /**
   * @returns {void}
   */
  function unwireSources() {
    for (const unsubscribe of unsubscribers.splice(0)) {
      try { unsubscribe(); } catch { /* already removed */ }
    }
    try { fsWatchHandle?.close(); } catch { /* already closed */ }
    fsWatchHandle = null;
    gate = null;
  }

  /**
   * @returns {Promise<void>}
   */
  function start() {
    if (stopPromise) return stopPromise.then(() => start());
    if (running) return /** @type {Promise<void>} */ (startPromise);
    running = true;
    controller = new AbortController();
    const ctrl = controller;
    let loopGate;
    try {
      loopGate = wireSources();
    } catch (err) {
      running = false;
      controller = null;
      unwireSources();
      throw err;
    }
    startPromise = /** @type {Promise<void>} */ (new Promise((resolve) => { resolveFirstPass = resolve; }));
    runnerPromise = runLoop(loopGate, ctrl);
    // The runner never rejects by construction; guard anyway so a defect
    // cannot surface as an unhandled rejection in a long-lived watcher.
    runnerPromise.catch(() => {});
    return startPromise;
  }

  /**
   * @returns {Promise<void>}
   */
  function stop() {
    if (stopPromise) return stopPromise;
    if (!running && !runnerPromise) return Promise.resolve();
    stopPromise = (async () => {
      running = false;
      const ctrl = controller;
      controller = null;
      try { ctrl?.abort(); } catch { /* already aborted */ }
      const pending = runnerPromise;
      runnerPromise = null;
      if (pending) {
        try { await pending; } catch { /* runner settles aborted */ }
      }
      unwireSources();
      startPromise = null;
    })();
    stopPromise.then(
      () => { stopPromise = null; },
      () => { stopPromise = null; },
    );
    return stopPromise;
  }

  /**
   * @returns {SyncLoopState}
   */
  function state() {
    const status = lastOutcome === 'conflict' ? 'conflict'
      : lastOutcome === 'held' ? 'held'
        : lastOutcome === 'error' ? 'error'
          : 'idle';
    return {
      status,
      state: status,
      running,
      passes,
      attempts,
      lastOutcome,
      lastErrorCode,
      lastMessage,
      conflict: lastConflict,
      runs: lastResult?.runs ?? explicitRunIds.length,
      fallbackMs,
      // Per-run outcomes of the last completed (non-aborted) pass, in
      // sorted runId order — ids/codes/counts/hashes only, no bodies.
      lastOutcomes: lastResult?.results ?? [],
      counts: lastResult?.counts ?? null,
      consecutiveFailures,
      nextRetryDelayMs: nextRetryDelayMs(),
      backoffBaseMs,
      backoffCapMs,
      lastResult,
    };
  }

  return { start, stop, syncOnce, state };
}
