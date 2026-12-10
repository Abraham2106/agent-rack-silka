import { exportRun, importRun, NODE_ID_PATTERN } from './run-sync.mjs';
import {
  fetchSyncPacket as defaultFetchSyncPacket,
  pushSyncPacket as defaultPushSyncPacket,
  validateSyncBaseUrl,
  SYNC_TOKEN_ENV,
} from './run-sync-server.mjs';
import {
  FALLBACK_POLL_MS, createCoalescingWake, createStoreWatchWake, subscribeRunsToWake,
} from './watch-wake.mjs';
import { resolveTelemetryEmitter } from './telemetry.mjs';
import { redactSecrets } from './redact.mjs';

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
// injected, createStoreWatchWake on that directory (fs.watch on runs.json)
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
// Converge order per run: PUSH-then-FETCH. The local packet is pushed first
// (remote import is append-only on a clean canonical prefix, idempotent
// no-op when the local packet is a prefix, and refuses E_CONFLICT on
// divergence/stale epoch — it can never truncate, downgrade the epoch, or
// lose events), then the remote packet is fetched and imported locally for
// the same reasons. Fetch-last also captures remote advances made during
// the push window, which fetch-first would miss until the fallback tick;
// if a writer-epoch bump lands mid-pass, the exported snapshot is immutable
// (at worst a prefix no-op on the peer) and the mutation that bumped it
// fires the local wake during the pass, coalescing into exactly one
// follow-up pass that pushes the newest state. Either hop failing aborts
// the pass immediately: exactly one network attempt per pass on
// conflict/auth failure (no retry storm, no half-merged state — the store
// tx is atomic, so a refused hop leaves both stores byte-identical).
// A run known only remotely (local export E_NOT_FOUND) bootstraps
// fetch-then-import in the same pass; a run known nowhere surfaces the
// typed fetch error as the pass outcome.
//
// Auth/TLS: the bearer token resolves per pass by the exact rule of
// run-sync-server's client helpers — explicit `remote.token`, else the
// SILKA_SYNC_TOKEN environment variable, else the pass fails E_POLICY
// without any network traffic (per-pass resolution means env rotation
// recovers on the next wake without restarting the loop). TLS options
// (`remote.tls`: ca/cert/key PEM strings/Buffers in library use; the CLI
// reads files) pass through to the client helpers unchanged, so the loop
// works over loopback HTTPS and the shipped non-loopback TLS path alike.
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

const fail = (code, message, extra = {}) => Object.assign(new Error(message), { code }, extra);
const input = (message = 'Invalid run sync loop arguments.') => fail('E_INPUT', message);
const policy = (message) => fail('E_POLICY', message);

// Mirror of run-sync-server.mjs resolveTokenParam (not exported there):
// explicit non-empty string token wins, else the SILKA_SYNC_TOKEN env.
function resolveLoopToken(token, env = process.env) {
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

// Safe scalar extras carried from a typed domain/network error (ids/epochs
// only — same allowlist spirit as run-sync-server errorExtras).
const ERROR_EXTRA_FIELDS = ['divergenceIndex', 'actualEpoch', 'writerNodeId', 'actualWriterNodeId', 'writeEpoch'];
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

function codeOf(err) {
  if (typeof err?.code === 'string' && /^E_[A-Z_]+$/.test(err.code)) return err.code;
  if (err?.name === 'AbortError') return 'E_ABORTED';
  return 'E_RUNTIME';
}

function isNotFound(err) {
  if (err?.code === 'E_NOT_FOUND') return true;
  // Bridge transports can drop structured codes; the store's typed
  // unavailable error carries exactly this message shape. Fallback only.
  return /\bnot found\b/i.test(String(err?.message ?? '')) || /^unavailable$/i.test(String(err?.message ?? '').trim());
}

function abortedError() {
  const err = new Error('Run sync loop pass was aborted.');
  err.name = 'AbortError';
  err.code = 'E_ABORTED';
  return err;
}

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
function buildAdapter(opts, explicitRunIds, projectIds) {
  const hasRuns = Boolean(opts.runs);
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

  const discover = async (listViaProject) => {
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
      subscribe: typeof adapter.subscribe === 'function' ? (listener) => adapter.subscribe(listener) : null,
      hasDiscovery: typeof adapter.listRunIds === 'function',
      async listRunIds() {
        if (typeof adapter.listRunIds !== 'function') throw input('Run sync loop adapter has no listRunIds discovery.');
        const listed = await adapter.listRunIds(projectIds.length ? [...projectIds] : undefined);
        return Array.isArray(listed) ? listed : listed?.runs?.map((r) => r.runId) ?? [];
      },
    };
  }

  if (hasCall) {
    return {
      directory,
      async exportPacket(runId) {
        return callFn('silka_run_sync_export', {
          runId,
          ...(nodeId !== undefined ? { nodeId } : {}),
          ...(deliveryDirectory !== undefined ? { deliveryDirectory } : {}),
        });
      },
      async importPacket(packet) {
        return callFn('silka_run_sync_import', {
          packet,
          ...(participantId !== undefined ? { participantId } : {}),
          ...(nodeId !== undefined ? { nodeId } : {}),
          ...(deliveryDirectory !== undefined ? { deliveryDirectory } : {}),
        });
      },
      subscribe: typeof opts.subscribe === 'function' ? (listener) => opts.subscribe(listener) : null,
      hasDiscovery: projectIds.length > 0,
      listRunIds: () => discover((projectSessionId) =>
        callFn('silka_run_list_scheduler_runs', { projectSessionId })),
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
    subscribe: typeof runs.subscribe === 'function' ? (listener) => runs.subscribe(listener) : null,
    hasDiscovery: projectIds.length > 0,
    listRunIds: () => discover((projectSessionId) => runs.listSchedulerRuns({ projectSessionId })),
  };
}

export function createRunSyncLoop(opts = {}) {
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
  validateSyncBaseUrl(baseUrl, { tls });
  const remoteToken = remote.token ?? opts.token;
  const fetchFn = remote.fetchSyncPacket ?? opts.fetchSyncPacket ?? defaultFetchSyncPacket;
  const pushFn = remote.pushSyncPacket ?? opts.pushSyncPacket ?? defaultPushSyncPacket;
  if (typeof fetchFn !== 'function' || typeof pushFn !== 'function') {
    throw input('Run sync loop remote requires fetchSyncPacket and pushSyncPacket functions.');
  }
  if (remote.remoteFailover !== undefined && typeof remote.remoteFailover !== 'function') {
    throw input('Run sync loop remoteFailover must be a function when supplied.');
  }
  const timeoutMs = remote.timeoutMs ?? opts.timeoutMs;
  if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs <= 0)) throw input('Invalid run sync loop timeout.');
  const fetchImpl = remote.fetch ?? opts.fetch;

  const fallbackMs = opts.fallbackMs ?? AUTOSYNC_FALLBACK_POLL_MS;
  if (typeof fallbackMs !== 'number' || !Number.isFinite(fallbackMs) || fallbackMs < 0) throw input('Invalid run sync loop fallback interval.');
  const timers = opts.timers;
  const injectedWake = opts.wake;
  if (injectedWake !== undefined
      && (typeof injectedWake?.wait !== 'function' || typeof injectedWake?.notify !== 'function')) {
    throw input('Run sync loop wake must be a coalescing wake gate (wait/notify).');
  }
  const emit = resolveTelemetryEmitter(opts.telemetry, { now: opts.now });

  let running = false;
  let controller = null;
  let runnerPromise = null;
  let startPromise = null;
  let stopPromise = null;
  let resolveFirstPass = null;
  let gate = null;
  let fsWatchHandle = null;
  let unsubscribers = [];
  let inFlight = null;

  let passes = 0;
  let attempts = 0;
  let lastOutcome = null;
  let lastErrorCode = null;
  let lastMessage = null;
  let lastConflict = null;
  let lastResult = null;

  const safeCount = (value) => (Number.isSafeInteger(value) && value >= 0 ? value : 0);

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

  async function resolveTrackedRunIds() {
    if (explicitRunIds.length) return [...explicitRunIds];
    const discovered = await adapter.listRunIds();
    if (!Array.isArray(discovered)) throw input('Run sync loop discovery did not return run ids.');
    return [...new Set(discovered.filter((id) => typeof id === 'string' && id))];
  }

  async function syncRun(runId, token, signal) {
    const entryBase = { runId };
    let localPacket = null;
    let bootstrapping = false;
    try {
      localPacket = await adapter.exportPacket(runId);
    } catch (err) {
      if (!isNotFound(err)) throw Object.assign(err, { runId });
      bootstrapping = true;
    }
    if (!bootstrapping) {
      if (!localPacket || typeof localPacket !== 'object' || Array.isArray(localPacket) || localPacket.runId !== runId) {
        throw Object.assign(input('Run sync loop local export returned a packet for a different run.'), { runId });
      }
    }
    attempts += 1;
    let pushedAppended = 0;
    let pushResult = null;
    if (!bootstrapping) {
      if (signal?.aborted) throw Object.assign(abortedError(), { runId });
      pushResult = await pushFn({
        baseUrl, token, packet: localPacket,
        ...(tls !== undefined ? { tls } : {}),
        ...(fetchImpl !== undefined ? { fetch: fetchImpl } : {}),
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        ...(signal ? { signal } : {}),
      });
      pushedAppended = safeCount(pushResult?.appendedCount);
    }
    if (signal?.aborted) throw Object.assign(abortedError(), { runId });
    const remotePacket = await fetchFn({
      baseUrl, token, runId,
      ...(tls !== undefined ? { tls } : {}),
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
    const changed = pushedAppended > 0 || importedAppended > 0
      || importResult?.fresh === true || pushResult?.fresh === true;
    return {
      changed,
      entry: {
        ...entryBase,
        outcome: changed ? 'synced' : 'nochange',
        pushedAppended,
        importedAppended,
        stateHash: importResult?.stateHash ?? remotePacket.stateHash ?? null,
        writeEpoch: importResult?.writeEpoch ?? remotePacket.sync?.writeEpoch ?? null,
        writerNodeId: importResult?.writerNodeId ?? remotePacket.sync?.writerNodeId ?? null,
      },
    };
  }

  function outcomeFor(code) {
    if (code === 'E_CONFLICT') return 'conflict';
    if (code === 'E_HELD') return 'held';
    return 'error';
  }

  async function doSyncOnce(externalSignal) {
    const startedAt = performance.now();
    const { signal, cleanup } = linkedSignal(externalSignal);
    const results = [];
    let trackedCount = explicitRunIds.length || 0;
    let tokenForRedact = null;
    try {
      const token = resolveLoopToken(remoteToken);
      tokenForRedact = token;
      const runIds = await resolveTrackedRunIds();
      trackedCount = runIds.length;
      let anyChanged = false;
      for (const runId of runIds) {
        if (signal.aborted) throw abortedError();
        let synced;
        try {
          synced = await syncRun(runId, token, signal);
        } catch (err) {
          if (err && typeof err === 'object' && !err.runId) err.runId = runId;
          throw err;
        }
        results.push(synced.entry);
        if (synced.changed) anyChanged = true;
      }
      const durationMs = Math.max(0, Math.round((performance.now() - startedAt) * 100) / 100);
      const outcome = anyChanged ? 'synced' : 'nochange';
      lastOutcome = outcome;
      lastErrorCode = null;
      lastMessage = null;
      lastConflict = null;
      passes += 1;
      const result = { outcome, runs: trackedCount, durationMs, code: null, conflict: null, results };
      lastResult = result;
      if (emit.enabled) {
        emit('sync.autosync_pass', { outcome, durationMs, attributes: { runs: trackedCount } });
      }
      return result;
    } catch (err) {
      const durationMs = Math.max(0, Math.round((performance.now() - startedAt) * 100) / 100);
      if (signal.aborted || codeOf(err) === 'E_ABORTED') {
        return {
          outcome: 'aborted', runs: trackedCount, durationMs,
          code: 'E_ABORTED', conflict: null, results,
        };
      }
      const code = codeOf(err);
      const outcome = outcomeFor(code);
      const extras = errorExtras(err);
      const failedRunId = typeof err?.runId === 'string' ? err.runId : null;
      results.push({
        ...(failedRunId ? { runId: failedRunId } : {}),
        outcome, code, ...extras,
      });
      const conflict = (outcome === 'conflict' || outcome === 'held')
        ? {
            ...(failedRunId ? { runId: failedRunId } : {}),
            code, ...extras,
          }
        : null;
      lastOutcome = outcome;
      lastErrorCode = code;
      lastMessage = redactForLog(err?.message ?? 'Run sync loop pass failed.', tokenForRedact);
      lastConflict = conflict;
      passes += 1;
      const result = { outcome, runs: trackedCount, durationMs, code, conflict, results };
      lastResult = result;
      if (emit.enabled) {
        emit('sync.autosync_pass', { outcome, durationMs, attributes: { runs: trackedCount } });
        emit('sync.autosync_failed', {
          outcome, errorCode: code,
          attributes: { code, runs: trackedCount, ...extras },
        });
      }
      return result;
    } finally {
      cleanup();
    }
  }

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
        const wakeKind = await loopGate.wait({
          timeoutMs: fallbackMs, timers, signal: ctrl.signal,
          ...(typeof opts.sleep === 'function' ? { sleep: opts.sleep } : {}),
        });
        if (wakeKind === 'aborted') break;
      }
    } finally {
      if (first) { resolveFirstPass?.(); resolveFirstPass = null; }
    }
  }

  function wireSources() {
    unsubscribers = [];
    fsWatchHandle = null;
    if (injectedWake) {
      gate = injectedWake;
    } else if (adapter.directory) {
      fsWatchHandle = createStoreWatchWake({
        directory: adapter.directory,
        ...(timers ? { timers } : {}),
        ...(typeof opts.onWatchError === 'function' ? { onError: opts.onWatchError } : {}),
      });
      gate = fsWatchHandle.wake;
    } else {
      gate = createCoalescingWake();
    }
    if (adapter.subscribe) {
      const source = (listener) => adapter.subscribe(listener);
      const unsubscribe = subscribeRunsToWake(source, gate);
      if (typeof unsubscribe === 'function') unsubscribers.push(unsubscribe);
    }
    return gate;
  }

  function unwireSources() {
    for (const unsubscribe of unsubscribers.splice(0)) {
      try { unsubscribe(); } catch { /* already removed */ }
    }
    try { fsWatchHandle?.close(); } catch { /* already closed */ }
    fsWatchHandle = null;
    gate = null;
  }

  function start() {
    if (stopPromise) return stopPromise.then(() => start());
    if (running) return startPromise;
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
    startPromise = new Promise((resolve) => { resolveFirstPass = resolve; });
    runnerPromise = runLoop(loopGate, ctrl);
    // The runner never rejects by construction; guard anyway so a defect
    // cannot surface as an unhandled rejection in a long-lived watcher.
    runnerPromise.catch(() => {});
    return startPromise;
  }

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
      lastResult,
    };
  }

  return { start, stop, syncOnce, state };
}
