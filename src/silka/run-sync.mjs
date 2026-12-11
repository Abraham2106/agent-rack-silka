import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { stateHashForEvents } from './run-snapshots.mjs';
import { requireRunsProfile } from './connector-profile.mjs';
import { assertRunFeatureEnabled } from './feature-flags.mjs';
import { resolveTelemetryEmitter } from './telemetry.mjs';
import { silkaConfigDir } from './paths.mjs';

/**
 * @typedef {{ [key: string]: unknown }} LooseObject
 * @typedef {Error & { code: string, divergenceIndex?: number, actualEpoch?: number, actualWriterNodeId?: string | null, writerNodeId?: string | null, writeEpoch?: number, holderId?: unknown, runId?: string }} SyncCodedError
 * @typedef {() => unknown} NowFn
 * @typedef {(name: string, fields: LooseObject, startedAt?: number) => boolean} TelemetryEmitFn
 * @typedef {TelemetryEmitFn & { enabled?: boolean, sink?: unknown, dropped?: () => number }} TelemetryEmit
 * @typedef {{ phase?: string, eventId?: string, [key: string]: unknown }} DeliveryClaim
 * @typedef {{ followupId: string, claim: DeliveryClaim }} DeliveryClaimEntry
 * @typedef {{ id: string, runId?: string, projectSessionId?: string, repo?: unknown, pr?: unknown, eventId?: string, idempotencyKey?: string, kind?: string, sessionId?: string, turn?: number, messageId?: string, [key: string]: unknown }} SyncFollowupRow
 * @typedef {{ runId: string, projectSessionId: string, atEventId: string | null, includedEventIds: string[], stateHash: string, capturedAt: string, forkedFrom?: import('./persistent-runs.mjs').ForkedFrom, events: import('./persistent-runs.mjs').PersistentEventRecord[] }} RunSnapshotSync
 * @typedef {{ createdAt: string | null, schedulerConfig?: import('./persistent-runs.mjs').PersistentSchedulerConfig | null, budget?: import('./persistent-runs.mjs').BudgetConfig | null, halted?: import('./persistent-runs.mjs').HaltRecord | null }} SyncRunMeta
 * @typedef {{ runId: string, projectSessionId: string, createdAt: string | null, writerNodeId: string | null, writeEpoch: number, halted: import('./persistent-runs.mjs').HaltRecord | null, budget: import('./persistent-runs.mjs').BudgetConfig | null, schedulerConfig: import('./persistent-runs.mjs').PersistentSchedulerConfig | null, followups: SyncFollowupRow[], grants: import('./runs/sync-validation.mjs').SyncGrant[], variants: import('./runs/sync-validation.mjs').SyncVariant[] }} SyncPacketState
 * @typedef {{ schemaVersion: number, kind: string, runId: string, projectSessionId: string, stateHash: string, atEventId?: string | null, includedEventIds?: string[], capturedAt?: string, forkedFrom?: import('./persistent-runs.mjs').ForkedFrom | null, events: import('./persistent-runs.mjs').PersistentEventRecord[], followups?: SyncFollowupRow[], grants?: import('./runs/sync-validation.mjs').SyncGrant[], variants?: import('./runs/sync-validation.mjs').SyncVariant[], delivery?: DeliveryClaimEntry[], runMeta?: SyncRunMeta, sync: import('./runs/sync-validation.mjs').SyncPacketSync }} SyncPacket
 * @typedef {{ runId: string, projectSessionId: string, fresh: boolean, alreadyImported: boolean, appendedCount: number, followupsAdopted: number, followupsSkipped: number, variantsChanged: number, eventCount: number, atEventId: string | null, stateHash: string, writerNodeId: string | null, writeEpoch: number, divergenceIndex: null }} ImportSyncResult
 * @typedef {ImportSyncResult & { deliveryApplied?: number }} ImportRunResult
 * @typedef {{ runId: string, projectSessionId: string, writerNodeId: string | null, writeEpoch: number, nodeId: string | null, isLocalWriter: boolean | null }} WriterStateSyncResult
 * @typedef {{ runSnapshot: (args: { runId: string, eventId?: string }) => RunSnapshotSync, syncPacketState: (args: { runId: string }) => SyncPacketState, importSyncPacket: (args: { packet: SyncPacket, participantId?: string, nodeId?: string | null }) => ImportSyncResult, failoverSync: (args: { runId: string, toNodeId: string, expectedEpoch: number, expectedWriterNodeId?: string | null, participantId?: string }) => import('./persistent-runs.mjs').FailoverSyncResult, writerState: (args: { runId: string }) => WriterStateSyncResult, subscribe?: (listener: () => void) => () => void, listSchedulerRuns?: (args: { projectSessionId: string }) => { runs: Array<{ runId: string }> } | Promise<{ runs: Array<{ runId: string }> }> }} SyncRunsStore
 * @typedef {{ cursor?: string, nodeId?: string | null, now?: NowFn, telemetry?: unknown, deliveryDirectory?: string }} ExportRunOpts
 * @typedef {{ nodeId?: string | null, participantId?: string, now?: NowFn, telemetry?: unknown, deliveryDirectory?: string }} ImportRunOpts
 * @typedef {{ toNodeId?: string | null, expectedEpoch?: number, expectedWriterNodeId?: string | null, participantId?: string, now?: NowFn, telemetry?: unknown }} FailoverRunOpts
 * @typedef {(name: string, args: LooseObject) => Promise<unknown>} SyncCallFn
 * @typedef {{ call: SyncCallFn, close: () => Promise<unknown> }} SyncConnection
 * @typedef {{ nodeId?: unknown, projectSessionId?: unknown, runCompletion?: { projectSessionId?: unknown }, [key: string]: unknown }} SyncProfileConfig
 * @typedef {{ verb: string, runId: string | null, runIds: string[], config: string | null, file: string | null, nodeId?: string, cursor?: string, participantId?: string, deliveryDirectory?: string, expectedWriterNodeId?: string, expectedEpoch?: number, port?: number, url?: string, failover: boolean, host?: string, tlsCert?: string, tlsKey?: string, tlsCa?: string, tokenRingFile?: string, insecure: boolean }} ParsedSyncArgs
 * @typedef {{ verb: string, [key: string]: unknown }} SyncCommandSummary
 * @typedef {{ print?: (line: string) => void, warn?: (line: string) => void, profile?: string, config?: SyncProfileConfig, tokenRingFile?: string, tokenRing?: import('./run-sync-server.mjs').TokenRingOption, token?: string, nodeId?: string, deliveryDirectory?: string, now?: NowFn, telemetry?: unknown, runs?: SyncRunsStore, connect?: (opts: { profile: string | null, config: SyncProfileConfig | null }) => Promise<SyncConnection>, abortSignal?: AbortSignal, fetchSyncPacket?: import('./run-sync-server.mjs').FetchSyncPacketFn, pushSyncPacket?: import('./run-sync-server.mjs').PushSyncPacketFn, remoteFailover?: import('./run-sync-server.mjs').RemoteFailoverFn, onWarning?: (line: string) => void, fetch?: import('./run-sync-server.mjs').SyncFetchFn, fetchImpl?: import('./run-sync-server.mjs').SyncFetchFn, timeoutMs?: number, wake?: import('./run-sync-loop.mjs').WakeGateLike, timers?: unknown, runsDirectory?: string, storeDirectory?: string, projectSessionId?: string }} RunSyncCommandDeps
 * @typedef {{ mtimeMs: number | null, size: number | null, ring: import('./run-sync-server.mjs').TokenRingMap }} TokenRingCache
 */

// Cross-node run sync (MISSION §7.13 smallest honest slice): the same rack
// works across machines local-first by moving a run's journal as a
// hash-validated packet. The file verbs came first; the network slice
// (run-sync-server.mjs) now carries the SAME packets over authenticated
// loopback HTTP between two processes, reusing every claim below
// unchanged. There is still NO consensus/CRDT and NO multi-host routing
// (one explicit base URL / bind host per invocation); the network slice
// allows non-loopback hosts ONLY over TLS (see run-sync-server.mjs), with
// plaintext HTTP loopback-only as before. The auto-sync loop itself lives
// in run-sync-loop.mjs (`silka runs sync watch` below drives it): it reuses
// exportRun / importRun / failoverRun here and the transport above
// unchanged, and never transfers the writer on its own. Explicit verbs
// remain — exportRun / importRun / failoverRun here, the `silka runs sync`
// CLI verbs, and the matching MCP extras in run-connector.mjs.
//
// Split of duties mirrors run-snapshots.mjs: this module owns packet
// assembly/validation, delivery-claim file transfer and sync telemetry;
// persistent-runs.mjs owns the single import/failover transactions, role
// gates and every one-time claim. Merge semantics (justified in the store
// method): canonical-projection prefix agreement, suffix adoption through
// the existing attempts/operations/followup claims, event ids preserved
// (the run identity is preserved, unlike forkRun), writer adoption only
// with a clean prefix at a higher epoch. Split-brain therefore fails
// CLOSED: divergent journals refuse E_CONFLICT at the divergence index and
// a stale writer's coordinator actions refuse E_HELD held-by-node once the
// failover packet reaches its store.
//
// Delivery claims (the watchCompletion claim files in a delivery
// directory) are NOT part of the journal snapshot. When the caller passes
// deliveryDirectory, exportRun carries the sent claims for this run's
// follow-ups and importRun materializes them on the target (only where
// absent — the local claim always arbitrates). Without a delivery
// directory the packet still imports and continues; the publish marker
// reconcile on the publisher side is then the exactly-once backstop, and a
// follow-up whose session the target cannot resolve stays unpublished
// until its session resolves. Both behaviors are stated, not hidden.

export const NODE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

const uuidPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const sha256Hex = /^[0-9a-f]{64}$/;
/**
 * @type {(code: string, message: string, extra?: Record<string, unknown>) => SyncCodedError}
 */
const fail = (code, message, extra = {}) => Object.assign(new Error(message), { code }, extra);
/**
 * @type {(message?: string) => SyncCodedError}
 */
const input = (message = 'Invalid run sync arguments.') => fail('E_INPUT', message);
/**
 * @type {(value: unknown) => string}
 */
const hash = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

/**
 * @param {NowFn | undefined} now
 * @returns {string}
 */
function nowIso(now) {
  const value = now ? now() : new Date().toISOString();
  const parsed = value instanceof Date ? value.getTime()
    : typeof value === 'number' ? value : Date.parse(/** @type {string} */ (value));
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : new Date().toISOString();
}

/**
 * @param {string | null | undefined} value
 * @param {string} field
 * @returns {void}
 */
function assertNodeId(value, field) {
  if (value !== undefined && value !== null
      && (typeof value !== 'string' || !NODE_ID_PATTERN.test(value))) throw input(`Invalid ${field}.`);
}

// run-snapshots.mjs/stateHashForEvents carries no JSDoc types (outside this
// wave's four files): bind it once to the concrete event-hash signature.
const stateHashForEventsTyped = /** @type {(events: import('./persistent-runs.mjs').PersistentEventRecord[], projectSessionId?: string | null) => string} */ (stateHashForEvents);

// Lightweight envelope preflight (hashes + closed top level). The store
// re-validates every record class authoritatively inside its tx; this pass
// exists so tampering refuses before any store call and so telemetry can
// name the refusal.
/**
 * @param {SyncPacket} packet
 * @returns {void}
 */
function validatePacketEnvelope(packet) {
  if (!packet || typeof packet !== 'object' || Array.isArray(packet)) throw input();
  const allow = ['schemaVersion', 'kind', 'runId', 'projectSessionId', 'stateHash', 'atEventId',
    'includedEventIds', 'capturedAt', 'forkedFrom', 'events', 'followups', 'grants', 'variants', 'delivery', 'runMeta', 'sync'];
  if (Object.keys(packet).some((key) => !allow.includes(key))) throw input();
  if (packet.schemaVersion !== 1 || packet.kind !== 'silka-run-sync') throw input();
  if (typeof packet.runId !== 'string' || !uuidPattern.test(packet.runId)
      || typeof packet.projectSessionId !== 'string' || !uuidPattern.test(packet.projectSessionId)) throw input();
  if (typeof packet.stateHash !== 'string' || !sha256Hex.test(packet.stateHash)) throw input();
  const sync = packet.sync;
  if (!sync || typeof sync !== 'object' || Array.isArray(sync)) throw input();
  assertNodeId(sync.nodeId, 'packet.sync.nodeId');
  assertNodeId(sync.writerNodeId, 'packet.sync.writerNodeId');
  if (!Number.isSafeInteger(sync.writeEpoch) || sync.writeEpoch < 0) throw input();
  if (typeof sync.stateHash !== 'string' || !sha256Hex.test(sync.stateHash)
      || typeof sync.eventsHash !== 'string' || !sha256Hex.test(sync.eventsHash)) throw input();
  if (!Array.isArray(packet.events) || packet.events.length > 100000 || sync.eventCount !== packet.events.length) throw input();
  /** @type {Array<'followups' | 'grants' | 'variants' | 'delivery'>} */
  const arrayKeys = ['followups', 'grants', 'variants', 'delivery'];
  for (const key of arrayKeys) {
    if (packet[key] !== undefined && !Array.isArray(packet[key])) throw input();
  }
  let recomputed;
  try {
    recomputed = stateHashForEventsTyped(packet.events, packet.projectSessionId);
  } catch { throw input('Sync packet events are malformed.'); }
  if (recomputed !== packet.stateHash || recomputed !== sync.stateHash) {
    throw fail('E_CONFLICT', 'Sync packet state hash mismatch.');
  }
  if (hash(packet.events) !== sync.eventsHash) {
    throw fail('E_CONFLICT', 'Sync packet events hash mismatch.');
  }
}

/**
 * @param {string | undefined} directory
 * @param {string[]} followupIds
 * @param {Set<string>} includedIds
 * @returns {DeliveryClaimEntry[]}
 */
function readDeliveryClaims(directory, followupIds, includedIds) {
  /** @type {DeliveryClaimEntry[]} */
  const entries = [];
  if (!directory) return entries;
  for (const followupId of followupIds) {
    /** @type {DeliveryClaim} */
    let claim;
    try { claim = JSON.parse(fs.readFileSync(path.join(directory, followupId + '.json'), 'utf8')); }
    catch { continue; }
    if (claim?.phase !== 'sent' || typeof claim.eventId !== 'string' || !includedIds.has(claim.eventId)) continue;
    entries.push({ followupId, claim });
  }
  return entries;
}

/**
 * @param {string | undefined} directory
 * @param {DeliveryClaimEntry[]} entries
 * @returns {number}
 */
function writeDeliveryClaims(directory, entries) {
  if (!directory || !entries.length) return 0;
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  let applied = 0;
  for (const entry of entries) {
    const file = path.join(directory, entry.followupId + '.json');
    if (fs.existsSync(file)) continue; // the local claim always arbitrates
    fs.writeFileSync(file, JSON.stringify(entry.claim) + '\n', { mode: 0o600 });
    applied += 1;
  }
  return applied;
}

/**
 * @param {TelemetryEmit} emit
 * @param {{ runId?: unknown, projectSessionId?: unknown, sync?: { nodeId?: unknown } }} packet
 * @param {unknown} err
 * @param {Record<string, unknown>} [extra]
 * @returns {void}
 */
function emitConflict(emit, packet, err, extra = {}) {
  const errRecord = /** @type {SyncCodedError} */ (err);
  if (!emit.enabled || errRecord?.code !== 'E_CONFLICT') return;
  emit('sync.conflict', {
    ...(typeof packet?.runId === 'string' ? { runId: packet.runId } : {}),
    ...(typeof packet?.projectSessionId === 'string' ? { projectSessionId: packet.projectSessionId } : {}),
    outcome: 'conflict', errorCode: 'E_CONFLICT',
    attributes: {
      ...(typeof packet?.sync?.nodeId === 'string' ? { fromNodeId: packet.sync.nodeId } : {}),
      ...(Number.isSafeInteger(errRecord.divergenceIndex) ? { divergenceIndex: errRecord.divergenceIndex } : {}),
      ...extra,
    },
  });
}

// exportRun(runs, runId, {cursor?, nodeId?, now?, telemetry?, deliveryDirectory?})
// Pure read: snapshot at the cursor (whole journal when no cursor) plus the
// sync metadata and the aux state (grants/follow-ups/variants/runMeta) the
// store import needs to adopt the run through its claims. Zero writes.
/**
 * @param {SyncRunsStore} runs
 * @param {string} runId
 * @param {ExportRunOpts} [opts]
 * @returns {SyncPacket}
 */
export function exportRun(runs, runId, opts = {}) {
  if (!runs || typeof runs.runSnapshot !== 'function' || typeof runs.syncPacketState !== 'function') throw input();
  if (typeof runId !== 'string' || !uuidPattern.test(runId)) throw input();
  const { cursor, nodeId, now, telemetry, deliveryDirectory } = opts ?? {};
  assertNodeId(nodeId, 'nodeId');
  if (cursor !== undefined && (typeof cursor !== 'string' || !uuidPattern.test(cursor))) throw input();
  const emit = /** @type {TelemetryEmit} */ (resolveTelemetryEmitter(telemetry, { now }));
  const state = runs.syncPacketState({ runId });
  const snapshot = runs.runSnapshot(cursor ? { runId, eventId: cursor } : { runId });
  const included = new Set(snapshot.includedEventIds);
  // Dot-message follow-ups reference a journal event; a row pointing past
  // the export cursor cannot be adopted at this cursor, so it stays home.
  const followups = state.followups.filter((row) => !(
    typeof row.eventId === 'string' && row.idempotencyKey === undefined
    && row.kind === undefined && row.sessionId === undefined && !included.has(row.eventId)));
  const packet = {
    schemaVersion: 1,
    kind: 'silka-run-sync',
    runId: snapshot.runId,
    projectSessionId: snapshot.projectSessionId,
    atEventId: snapshot.atEventId,
    includedEventIds: snapshot.includedEventIds,
    stateHash: snapshot.stateHash,
    capturedAt: snapshot.capturedAt,
    ...(snapshot.forkedFrom ? { forkedFrom: snapshot.forkedFrom } : {}),
    events: snapshot.events,
    followups,
    grants: state.grants,
    variants: state.variants,
    delivery: readDeliveryClaims(deliveryDirectory, followups.map((row) => row.id), included),
    runMeta: {
      createdAt: state.createdAt,
      ...(state.schedulerConfig ? { schedulerConfig: state.schedulerConfig } : {}),
      ...(state.budget ? { budget: state.budget } : {}),
      ...(state.halted ? { halted: state.halted } : {}),
    },
    sync: {
      nodeId: nodeId ?? state.writerNodeId ?? 'local',
      exportedAt: nowIso(now),
      writerNodeId: state.writerNodeId,
      writeEpoch: state.writeEpoch,
      fromEventId: snapshot.atEventId,
      stateHash: snapshot.stateHash,
      eventsHash: hash(snapshot.events),
      eventCount: snapshot.events.length,
    },
  };
  if (emit.enabled) {
    emit('sync.exported', {
      runId: packet.runId, projectSessionId: packet.projectSessionId,
      ...(packet.sync.fromEventId ? { eventId: packet.sync.fromEventId } : {}),
      outcome: 'exported',
      attributes: {
        eventCount: packet.sync.eventCount, writeEpoch: packet.sync.writeEpoch,
        ...(packet.sync.writerNodeId ? { writerNodeId: packet.sync.writerNodeId } : {}),
        fromNodeId: packet.sync.nodeId, stateHash: packet.sync.stateHash,
      },
    });
  }
  return packet;
}

// importRun(runs, packet, {nodeId?, participantId?, now?, telemetry?, deliveryDirectory?})
// Hash-validates the packet, then delegates to the store's single import
// tx (canonical prefix rule + claim adoption + epoch rules). Delivery
// claims materialize after the commit, only where absent.
/**
 * @param {SyncRunsStore} runs
 * @param {SyncPacket} packet
 * @param {ImportRunOpts} [opts]
 * @returns {ImportRunResult}
 */
export function importRun(runs, packet, opts = {}) {
  if (!runs || typeof runs.importSyncPacket !== 'function') throw input();
  const { nodeId, participantId, now, telemetry, deliveryDirectory } = opts ?? {};
  assertNodeId(nodeId, 'nodeId');
  const emit = /** @type {TelemetryEmit} */ (resolveTelemetryEmitter(telemetry, { now }));
  try {
    validatePacketEnvelope(packet);
    const result = runs.importSyncPacket({
      packet, ...(participantId !== undefined ? { participantId } : {}),
      ...(nodeId !== undefined ? { nodeId } : {}),
    });
    const deliveryApplied = deliveryDirectory
      ? writeDeliveryClaims(deliveryDirectory, packet.delivery ?? []) : 0;
    if (emit.enabled) {
      emit('sync.imported', {
        runId: result.runId, projectSessionId: result.projectSessionId,
        ...(result.atEventId ? { eventId: result.atEventId } : {}),
        outcome: result.alreadyImported ? 'already-imported' : 'imported',
        attributes: {
          appendedCount: result.appendedCount, eventCount: result.eventCount,
          writeEpoch: result.writeEpoch,
          ...(result.writerNodeId ? { writerNodeId: result.writerNodeId } : {}),
          ...(typeof packet.sync?.nodeId === 'string' ? { fromNodeId: packet.sync.nodeId } : {}),
          stateHash: result.stateHash, alreadyImported: result.alreadyImported, fresh: result.fresh,
        },
      });
    }
    return deliveryDirectory ? { ...result, deliveryApplied } : result;
  } catch (err) {
    emitConflict(emit, packet, err);
    throw err;
  }
}

// failoverRun(runs, runId, {toNodeId, expectedEpoch, expectedWriterNodeId?, participantId?, now?, telemetry?})
/**
 * @param {SyncRunsStore} runs
 * @param {string} runId
 * @param {Partial<FailoverRunOpts>} [opts]
 * @returns {import('./persistent-runs.mjs').FailoverSyncResult}
 */
export function failoverRun(runs, runId, opts = {}) {
  if (!runs || typeof runs.failoverSync !== 'function') throw input();
  if (typeof runId !== 'string' || !uuidPattern.test(runId)) throw input();
  const { toNodeId, expectedEpoch, expectedWriterNodeId, participantId, now, telemetry } = opts ?? {};
  if (typeof toNodeId !== 'string' || !NODE_ID_PATTERN.test(toNodeId)) throw input();
  if (!Number.isSafeInteger(expectedEpoch) || /** @type {number} */ (expectedEpoch) < 0) throw input();
  assertNodeId(expectedWriterNodeId, 'expectedWriterNodeId');
  const emit = /** @type {TelemetryEmit} */ (resolveTelemetryEmitter(telemetry, { now }));
  try {
    const result = runs.failoverSync({
      runId, toNodeId, expectedEpoch: /** @type {number} */ (expectedEpoch),
      ...(expectedWriterNodeId !== undefined ? { expectedWriterNodeId } : {}),
      ...(participantId !== undefined ? { participantId } : {}),
    });
    if (emit.enabled && !result.alreadyWriter) {
      emit('sync.failover', {
        runId: result.runId, projectSessionId: result.projectSessionId,
        ...(result.eventId ? { eventId: result.eventId } : {}),
        outcome: 'failover',
        attributes: {
          writeEpoch: result.writeEpoch, toNodeId: result.writerNodeId,
          ...(result.previousWriterNodeId ? { fromNodeId: result.previousWriterNodeId } : {}),
        },
      });
    }
    return result;
  } catch (err) {
    const errRecord = /** @type {SyncCodedError} */ (err);
    emitConflict(emit, { runId, sync: { nodeId: toNodeId } }, err,
      Number.isSafeInteger(errRecord?.actualEpoch) ? { writeEpoch: errRecord.actualEpoch } : {});
    throw err;
  }
}

// --- CLI: silka runs sync export|import|failover (thin dispatch in
// cli.mjs, handler here mirroring runRackCommand: requireRunsProfile gate,
// bridge child via connectProjectClient with GH tokens stripped, the tools
// do the work server-side). Sync stays explicit pull: these verbs move one
// packet per invocation; no loop is started here or anywhere in this slice.
export const RUN_SYNC_USAGE = 'Usage: silka runs sync export <runId> --config <file> --file <packet.json> [--node <id>] [--cursor <eventId>] [--delivery-dir <dir>]'
  + ' | silka runs sync import --config <file> --file <packet.json> [--node <id>] [--participant <id>] [--delivery-dir <dir>]'
  + ' | silka runs sync failover <runId> --config <file> --node <newWriterNodeId> --epoch <expectedEpoch> [--participant <id>] [--expected-writer <nodeId>]'
  + ' | silka runs sync serve --config <file> [--port <n>] [--host <host>] [--node <id>] [--delivery-dir <dir>] [--token-ring <ring.json>] [--tls-cert <pemFile> --tls-key <pemFile> [--tls-ca <pemFile>]] (sync server; plaintext binds loopback only, a non-loopback --host requires --tls-cert/--tls-key; auth from SILKA_SYNC_TOKEN env or a --token-ring file of per-client token hashes (revoked entries refused, re-read per request); runs until SIGINT)'
  + ' | silka runs sync pull --url <baseUrl> --run <runId> --config <file> [--failover] [--node <id>] [--participant <id>] [--delivery-dir <dir>] [--tls-ca <pemFile>] [--tls-cert <pemFile> --tls-key <pemFile>] [--insecure] (fetch a packet and import it locally; http is loopback-only, non-loopback https requires the tls flags (--insecure requires SILKA_SYNC_TLS_INSECURE=1 and a loopback url and warns per connection; refused otherwise); --failover reads the expected epoch from the local writerState)'
  + ' | silka runs sync watch --config <file> --url <baseUrl> [--run <runId>]... [--node <id>] [--participant <id>] [--delivery-dir <dir>] [--tls-ca <pemFile>] [--tls-cert <pemFile> --tls-key <pemFile>] [--insecure] (auto-sync loop until SIGINT: push-then-fetch per tracked run on store wake/fs.watch with the labeled 30s fallback safety net; divergence fails closed and surfaces, never merges; token from SILKA_SYNC_TOKEN env only, refused when unset; --insecure requires SILKA_SYNC_TLS_INSECURE=1 and a loopback url; without --run, runs are discovered for the profile project)';

/**
 * @param {string[]} [argv]
 * @returns {ParsedSyncArgs}
 */
export function parseSyncArgs(argv = []) {
  if (!Array.isArray(argv)) throw input(RUN_SYNC_USAGE);
  const verb = /** @type {string} */ (argv[0]);
  if (!['export', 'import', 'failover', 'serve', 'pull', 'watch'].includes(verb)) throw input(RUN_SYNC_USAGE);
  /** @type {string | null} */
  let runId = null;
  /** @type {string | null} */
  let config = null;
  /** @type {string | null} */
  let file = null;
  /** @type {string | undefined} */
  let nodeId;
  /** @type {string | undefined} */
  let cursor;
  /** @type {string | undefined} */
  let participantId;
  /** @type {string | undefined} */
  let deliveryDirectory;
  /** @type {string | undefined} */
  let expectedWriterNodeId;
  /** @type {number | undefined} */
  let expectedEpoch;
  /** @type {number | undefined} */
  let port;
  /** @type {string | undefined} */
  let url;
  /** @type {string | undefined} */
  let run;
  /** @type {string[]} */
  const runIds = [];
  /** @type {string | undefined} */
  let host;
  /** @type {string | undefined} */
  let tlsCert;
  /** @type {string | undefined} */
  let tlsKey;
  /** @type {string | undefined} */
  let tlsCa;
  /** @type {string | undefined} */
  let tokenRingFile;
  let insecure = false;
  let failover = false;
  /** @type {string[]} */
  const positional = [];
  /**
   * @type {(i: number) => string}
   */
  const valueOf = (i) => {
    if (i + 1 >= argv.length) throw input(RUN_SYNC_USAGE);
    return /** @type {string} */ (argv[i + 1]);
  };
  for (let i = 1; i < argv.length; i += 1) {
    const arg = /** @type {string} */ (argv[i]);
    if (arg === '--config') { config = valueOf(i); i += 1; }
    else if (arg === '--file') { file = valueOf(i); i += 1; }
    else if (arg === '--node') { nodeId = valueOf(i); i += 1; }
    else if (arg === '--cursor') { cursor = valueOf(i); i += 1; }
    else if (arg === '--participant' || arg === '--participant-id') { participantId = valueOf(i); i += 1; }
    else if (arg === '--delivery-dir') { deliveryDirectory = valueOf(i); i += 1; }
    else if (arg === '--expected-writer') { expectedWriterNodeId = valueOf(i); i += 1; }
    else if (arg === '--epoch') {
      expectedEpoch = Number(valueOf(i)); i += 1;
      if (!Number.isSafeInteger(expectedEpoch) || expectedEpoch < 0) throw input(RUN_SYNC_USAGE);
    } else if (arg === '--port') {
      port = Number(valueOf(i)); i += 1;
      if (!Number.isSafeInteger(port) || port < 0 || port > 65535) throw input(RUN_SYNC_USAGE);
    } else if (arg === '--url') { url = valueOf(i); i += 1; }
    else if (arg === '--run') { run = valueOf(i); runIds.push(run); i += 1; }
    else if (arg === '--host') { host = valueOf(i); i += 1; }
    else if (arg === '--tls-cert') { tlsCert = valueOf(i); i += 1; }
    else if (arg === '--tls-key') { tlsKey = valueOf(i); i += 1; }
    else if (arg === '--tls-ca') { tlsCa = valueOf(i); i += 1; }
    else if (arg === '--token-ring') { tokenRingFile = valueOf(i); i += 1; }
    else if (arg === '--insecure') { insecure = true; }
    else if (arg === '--failover') { failover = true; }
    else if (typeof arg === 'string' && arg.startsWith('--')) throw input(RUN_SYNC_USAGE);
    else positional.push(arg);
  }
  const networkOnly = host !== undefined || tlsCert !== undefined || tlsKey !== undefined
    || tlsCa !== undefined || tokenRingFile !== undefined || insecure;
  if (verb === 'import') {
    if (positional.length || !file || expectedEpoch !== undefined || cursor !== undefined) throw input(RUN_SYNC_USAGE);
    if (port !== undefined || url !== undefined || run !== undefined || failover || networkOnly) throw input(RUN_SYNC_USAGE);
  } else if (verb === 'serve') {
    if (positional.length || file !== null || cursor !== undefined || expectedEpoch !== undefined
        || expectedWriterNodeId !== undefined || url !== undefined || run !== undefined || failover) {
      throw input(RUN_SYNC_USAGE);
    }
  } else if (verb === 'pull') {
    runId = run ?? null;
    if (positional.length || runId === null || !uuidPattern.test(runId) || !url
        || file !== null || cursor !== undefined || expectedEpoch !== undefined
        || expectedWriterNodeId !== undefined || port !== undefined || host !== undefined
        || tokenRingFile !== undefined) {
      throw input(RUN_SYNC_USAGE);
    }
  } else if (verb === 'watch') {
    if (positional.length || !url
        || file !== null || cursor !== undefined || expectedEpoch !== undefined
        || expectedWriterNodeId !== undefined || port !== undefined || host !== undefined
        || tokenRingFile !== undefined || failover) {
      throw input(RUN_SYNC_USAGE);
    }
    if (runIds.some((id) => !uuidPattern.test(id))) throw input(RUN_SYNC_USAGE);
  } else {
    if (positional.length !== 1) throw input(RUN_SYNC_USAGE);
    runId = /** @type {string} */ (positional[0]);
    if (port !== undefined || url !== undefined || run !== undefined || failover || networkOnly) throw input(RUN_SYNC_USAGE);
  }
  if (verb === 'export' && !file) throw input(RUN_SYNC_USAGE);
  if (verb === 'failover' && (nodeId === undefined || expectedEpoch === undefined || file !== null)) throw input(RUN_SYNC_USAGE);
  if (nodeId !== undefined) assertNodeId(nodeId, '--node');
  if (expectedWriterNodeId !== undefined) assertNodeId(expectedWriterNodeId, '--expected-writer');
  return {
    verb, runId, runIds, config, file, nodeId, cursor, participantId, deliveryDirectory,
    expectedWriterNodeId, expectedEpoch, port, url, failover,
    host, tlsCert, tlsKey, tlsCa, tokenRingFile, insecure,
  };
}

/**
 * @param {string} profile
 * @returns {Promise<SyncConnection>}
 */
async function defaultSyncConnect(profile) {
  const env = Object.fromEntries(Object.entries(process.env)
    .filter(([key]) => !/^(?:GH|GITHUB)_(?:ENTERPRISE_)?TOKEN$/i.test(key)));
  const { connectProjectClient } = await import('./project-reconnect.mjs');
  return connectProjectClient(profile, { env });
}

// Network verbs (serve/pull) authenticate with a bearer token resolved
// only from deps.token or the SILKA_SYNC_TOKEN environment variable —
// never from a profile file, never printed, never passed as a tool arg.
/**
 * @param {RunSyncCommandDeps} [deps]
 * @returns {string}
 */
function resolveSyncToken(deps = {}) {
  const value = (typeof deps.token === 'string' && deps.token) ? deps.token : process.env.SILKA_SYNC_TOKEN;
  if (typeof value !== 'string' || !value) {
    throw fail('E_POLICY', 'Sync network commands require the SILKA_SYNC_TOKEN environment variable; refusing without it.');
  }
  return value;
}

// CLI-layer TLS file reading: PEM files are read HERE and only buffers
// reach run-sync-server.mjs (the module never reads profile files for key
// material). Read failures are typed and never echo file contents.
// Completeness (key+cert pairing) is refused by the server/client
// normalizers, so a lone --tls-cert / --tls-key surfaces typed there.
/**
 * @param {string} file
 * @param {string} field
 * @returns {Buffer}
 */
function readSyncPemFile(file, field) {
  try { return fs.readFileSync(file); }
  catch { throw input('Cannot read sync TLS ' + field + ' file.'); }
}

/**
 * @param {ParsedSyncArgs} args
 * @returns {import('./run-sync-server.mjs').ServerTlsOptions | undefined}
 */
function resolveServeTls(args) {
  if (args.tlsCert === undefined && args.tlsKey === undefined && args.tlsCa === undefined) return undefined;
  return {
    ...(args.tlsKey !== undefined ? { key: readSyncPemFile(args.tlsKey, 'key') } : {}),
    ...(args.tlsCert !== undefined ? { cert: readSyncPemFile(args.tlsCert, 'cert') } : {}),
    ...(args.tlsCa !== undefined ? { ca: readSyncPemFile(args.tlsCa, 'ca') } : {}),
  };
}

// --insecure is client-side only (pull/watch) and maps onto the library
// TLS rule: it requests rejectUnauthorized:false, which the client refuses
// unless SILKA_SYNC_TLS_INSECURE=1 AND the target is loopback (non-loopback
// insecure is refused even then). A loud stderr warning fires here and the
// library warns again per connection via onWarning (wired to warn below).
// Without any tls material and without --insecure, undefined is returned
// and the client's URL policy refuses non-loopback targets (plaintext or
// bare https alike).
/**
 * @param {ParsedSyncArgs} args
 * @param {(line: string) => void} warn
 * @returns {import('./run-sync-server.mjs').ClientTlsOptions | undefined}
 */
function resolvePullTls(args, warn) {
  return resolveClientTls(args, warn, 'pull');
}

/**
 * @param {ParsedSyncArgs} args
 * @param {(line: string) => void} warn
 * @returns {import('./run-sync-server.mjs').ClientTlsOptions | undefined}
 */
function resolveWatchTls(args, warn) {
  return resolveClientTls(args, warn, 'watch');
}

/**
 * @param {ParsedSyncArgs} args
 * @param {(line: string) => void} warn
 * @param {string} verb
 * @returns {import('./run-sync-server.mjs').ClientTlsOptions | undefined}
 */
function resolveClientTls(args, warn, verb) {
  const hasMaterial = args.tlsCert !== undefined || args.tlsKey !== undefined || args.tlsCa !== undefined;
  if (!hasMaterial && !args.insecure) return undefined;
  if (args.insecure) {
    warn('WARNING: silka runs sync ' + verb + ' --insecure requests disabled TLS certificate verification (rejectUnauthorized=false): refused unless SILKA_SYNC_TLS_INSECURE=1 and the target is loopback; the server identity is NOT authenticated. Prefer --tls-ca wherever possible.');
  }
  return {
    ...(args.tlsCa !== undefined ? { ca: readSyncPemFile(args.tlsCa, 'ca') } : {}),
    ...(args.tlsCert !== undefined ? { cert: readSyncPemFile(args.tlsCert, 'cert') } : {}),
    ...(args.tlsKey !== undefined ? { key: readSyncPemFile(args.tlsKey, 'key') } : {}),
    ...(args.insecure ? { rejectUnauthorized: false } : {}),
  };
}

/**
 * @param {AbortSignal | undefined} abortSignal
 * @returns {Promise<void>}
 */
function waitForStopSignal(abortSignal) {
  if (abortSignal?.aborted) return Promise.resolve();
  return /** @type {Promise<void>} */ (new Promise((resolve) => {
    const signals = process.platform === 'win32' ? ['SIGINT', 'SIGTERM', 'SIGBREAK'] : ['SIGINT', 'SIGTERM'];
    const done = () => {
      for (const signal of signals) process.off(signal, done);
      abortSignal?.removeEventListener?.('abort', done);
      resolve();
    };
    for (const signal of signals) process.once(signal, done);
    abortSignal?.addEventListener?.('abort', done, { once: true });
  }));
}

/**
 * @param {string[]} argv
 * @param {RunSyncCommandDeps} [deps]
 * @returns {Promise<SyncCommandSummary>}
 */
export async function runSyncCommand(argv, deps = {}) {
  const args = parseSyncArgs(argv);
  // Sync is default-off (SILKA_RUN_SYNC): every verb refuses here while
  // the flag is unset, before any profile read, token read or import of
  // the server/loop modules below. Usage errors above stay usage errors.
  assertRunFeatureEnabled('sync');
  /**
   * @type {(line: string) => void}
   */
  const print = deps.print ?? ((line) => console.log(line));
  /**
   * @type {(line: string) => void}
   */
  const warn = deps.warn ?? ((line) => process.stderr.write(String(line) + '\n'));
  const profilePath = args.config ?? deps.profile ?? null;
  /** @type {SyncProfileConfig | null} */
  let config = deps.config ?? null;
  if (profilePath && !config) config = requireRunsProfile(profilePath);

  if (args.verb === 'serve') {
    if (args.insecure) {
      throw input('Sync serve --insecure is a client-side (pull) option only; refusing it on serve rather than silently ignoring it.');
    }
    // Auth: --token-ring (or deps.tokenRing) switches to per-client ring
    // auth and makes the legacy env token optional; without a ring the
    // env token is required exactly as before.
    const ringFile = args.tokenRingFile ?? deps.tokenRingFile;
    /** @type {import('./run-sync-server.mjs').TokenRingOption | undefined} */
    let tokenRingOption = deps.tokenRing;
    if (ringFile) {
      const { loadTokenRingFile } = await import('./run-sync-server.mjs');
      // Loaded and validated once at startup (fail fast on a bad file);
      // per request the getter stats the file (small operator file — one
      // stat per request) and re-reads/re-validates only on mtime/size
      // change. A reload failure fails closed (empty ring, so 401s)
      // instead of falling back to the legacy env token.
      /** @type {TokenRingCache} */
      let cache = { mtimeMs: null, size: null, ring: loadTokenRingFile(ringFile) };
      const initialStat = fs.statSync(ringFile);
      cache.mtimeMs = initialStat.mtimeMs;
      cache.size = initialStat.size;
      tokenRingOption = () => {
        try {
          const stat = fs.statSync(ringFile);
          if (stat.mtimeMs === cache.mtimeMs && stat.size === cache.size) return cache.ring;
          const ring = loadTokenRingFile(ringFile);
          cache = { mtimeMs: stat.mtimeMs, size: stat.size, ring };
          return ring;
        } catch { return {}; }
      };
    }
    const token = (tokenRingOption !== undefined)
      ? ((typeof deps.token === 'string' && deps.token) ? deps.token
        : (process.env.SILKA_SYNC_TOKEN || undefined))
      : resolveSyncToken(deps);
    const serveTls = resolveServeTls(args);
    const serveHost = args.host ?? '127.0.0.1';
    const { createSyncServer } = await import('./run-sync-server.mjs');
    /** @type {SyncConnection | null} */
    let connection = null;
    /** @type {import('./run-sync-server.mjs').SyncServerHandle | null} */
    let server = null;
    try {
      const configNodeId = config?.nodeId;
      const serverNodeId = args.nodeId ?? deps.nodeId
        ?? (typeof configNodeId === 'string' && NODE_ID_PATTERN.test(configNodeId) ? configNodeId : undefined);
      const deliveryDirectory = args.deliveryDirectory ?? deps.deliveryDirectory;
      if (deps.runs) {
        server = createSyncServer({
          runs: deps.runs, token, host: serveHost, port: args.port ?? 0,
          ...(tokenRingOption !== undefined ? { tokenRing: tokenRingOption } : {}),
          ...(serveTls !== undefined ? { tls: serveTls } : {}),
          ...(serverNodeId !== undefined ? { nodeId: serverNodeId } : {}),
          ...(deliveryDirectory !== undefined ? { deliveryDirectory } : {}),
          ...(deps.now !== undefined ? { now: deps.now } : {}),
          ...(deps.telemetry !== undefined ? { telemetry: deps.telemetry } : {}),
        });
      } else {
        if (deps.connect) {
          connection = await deps.connect({ profile: profilePath, config });
        } else {
          if (!profilePath) throw input(RUN_SYNC_USAGE);
          connection = await defaultSyncConnect(profilePath);
        }
        const call = connection.call;
        // Bridge adapter: the HTTP server drives the same bridge store the
        // file verbs use, through the existing sync MCP extras.
        /** @type {import('./run-sync-server.mjs').SyncHandlers} */
        const handlers = {
          exportPacket: (runId, o = {}) => call('silka_run_sync_export', {
            runId,
            ...(o.cursor !== undefined ? { cursor: o.cursor } : {}),
            ...(o.nodeId !== undefined ? { nodeId: o.nodeId } : {}),
            ...(deliveryDirectory !== undefined ? { deliveryDirectory } : {}),
          }),
          importPacket: (packet, o = {}) => call('silka_run_sync_import', {
            packet,
            ...(o.participantId !== undefined ? { participantId: o.participantId } : {}),
            ...(o.nodeId !== undefined ? { nodeId: o.nodeId } : {}),
            ...(deliveryDirectory !== undefined ? { deliveryDirectory } : {}),
          }),
          failoverPacket: (runId, o = {}) => {
            if (!o.toNodeId) throw input('Sync failover requires a target node (--node on serve, or toNodeId in the request).');
            return call('silka_run_sync_failover', { runId, ...o });
          },
        };
        server = createSyncServer({
          handlers, token, host: serveHost, port: args.port ?? 0,
          ...(tokenRingOption !== undefined ? { tokenRing: tokenRingOption } : {}),
          ...(serveTls !== undefined ? { tls: serveTls } : {}),
          ...(serverNodeId !== undefined ? { nodeId: serverNodeId } : {}),
        });
      }
      await server.listen();
      const summary = {
        verb: 'serve', url: server.url, host: serveHost, port: server.port,
        scheme: new URL(/** @type {string} */ (server.url)).protocol.replace(/:$/, ''),
      };
      print(JSON.stringify(summary));
      await waitForStopSignal(deps.abortSignal);
      return summary;
    } finally {
      await server?.close?.().catch(() => {});
      await connection?.close?.().catch(() => {});
    }
  }

  if (args.verb === 'pull') {
    const token = resolveSyncToken(deps);
    const clientTls = resolvePullTls(args, warn);
    const { fetchSyncPacket: networkFetchSyncPacket } = await import('./run-sync-server.mjs');
    const fetchPacket = deps.fetchSyncPacket ?? networkFetchSyncPacket;
    const packet = await fetchPacket({
      baseUrl: args.url, token, runId: /** @type {string} */ (args.runId),
      onWarning: deps.onWarning ?? ((line) => warn(line)),
      ...(clientTls !== undefined ? { tls: clientTls } : {}),
      ...(deps.fetch !== undefined ? { fetch: deps.fetch } : {}),
      ...(deps.timeoutMs !== undefined ? { timeoutMs: deps.timeoutMs } : {}),
    });
    if (!packet || typeof packet !== 'object' || Array.isArray(packet) || packet.runId !== args.runId) {
      throw input('Sync pull returned a packet for a different run.');
    }
    const deliveryDirectory = args.deliveryDirectory ?? deps.deliveryDirectory;
    /** @type {SyncConnection | null} */
    let connection = null;
    try {
      /** @type {ImportRunResult} */
      let imported;
      /** @type {import('./persistent-runs.mjs').FailoverSyncResult | undefined} */
      let failoverResult;
      if (deps.runs) {
        imported = importRun(deps.runs, packet, {
          ...(args.nodeId !== undefined ? { nodeId: args.nodeId } : {}),
          ...(args.participantId !== undefined ? { participantId: args.participantId } : {}),
          ...(deliveryDirectory !== undefined ? { deliveryDirectory } : {}),
          ...(deps.now !== undefined ? { now: deps.now } : {}),
          ...(deps.telemetry !== undefined ? { telemetry: deps.telemetry } : {}),
        });
        if (args.failover) {
          const writer = deps.runs.writerState({ runId: /** @type {string} */ (args.runId) });
          const toNodeId = args.nodeId ?? writer?.nodeId;
          if (!toNodeId) throw input('Sync pull --failover requires the local node id (--node or a node-configured store).');
          failoverResult = failoverRun(deps.runs, /** @type {string} */ (args.runId), {
            toNodeId, expectedEpoch: writer.writeEpoch,
            ...(writer.writerNodeId ? { expectedWriterNodeId: writer.writerNodeId } : {}),
            ...(args.participantId !== undefined ? { participantId: args.participantId } : {}),
            ...(deps.now !== undefined ? { now: deps.now } : {}),
            ...(deps.telemetry !== undefined ? { telemetry: deps.telemetry } : {}),
          });
        }
      } else {
        if (deps.connect) {
          connection = await deps.connect({ profile: profilePath, config });
        } else {
          if (!profilePath) throw input(RUN_SYNC_USAGE);
          connection = await defaultSyncConnect(profilePath);
        }
        const call = connection.call;
        imported = /** @type {ImportRunResult} */ (await call('silka_run_sync_import', {
          packet,
          ...(args.nodeId !== undefined ? { nodeId: args.nodeId } : {}),
          ...(args.participantId !== undefined ? { participantId: args.participantId } : {}),
          ...(deliveryDirectory !== undefined ? { deliveryDirectory } : {}),
        }));
        if (args.failover) {
          const writer = /** @type {WriterStateSyncResult} */ (await call('silka_run_writer_state', { runId: args.runId }));
          const toNodeId = args.nodeId ?? writer?.nodeId;
          if (!toNodeId || !Number.isSafeInteger(writer?.writeEpoch)) {
            throw input('Sync pull --failover requires the local node id (--node or a node-configured store).');
          }
          failoverResult = /** @type {import('./persistent-runs.mjs').FailoverSyncResult} */ (await call('silka_run_sync_failover', {
            runId: args.runId, toNodeId, expectedEpoch: writer.writeEpoch,
            ...(writer.writerNodeId ? { expectedWriterNodeId: writer.writerNodeId } : {}),
            ...(args.participantId !== undefined ? { participantId: args.participantId } : {}),
          }));
        }
      }
      const summary = {
        verb: 'pull', runId: args.runId, imported,
        ...(failoverResult !== undefined ? { failover: failoverResult } : {}),
      };
      print(JSON.stringify(summary));
      return summary;
    } finally {
      await connection?.close?.().catch(() => {});
    }
  }

  if (args.verb === 'watch') {
    // Auto-sync loop (run-sync-loop.mjs): token env-only (deps.token in
    // tests, like serve/pull), refused before anything is printed or
    // connected when unset. --insecure is client-side only here too, with
    // the same loud warning as pull. Runs until SIGINT/abortSignal, like
    // serve; the startup line is printed once (never the token), the loop
    // converges in the background, and stop() leaves no writes behind.
    // Autosync is its own default-off flag on top of sync: refused here,
    // before the token read and before run-sync-loop.mjs is imported.
    assertRunFeatureEnabled('autosync');
    const token = resolveSyncToken(deps);
    const clientTls = resolveWatchTls(args, warn);
    const { validateSyncBaseUrl } = await import('./run-sync-server.mjs');
    validateSyncBaseUrl(/** @type {string} */ (args.url), { tls: clientTls });
    const { createRunSyncLoop, AUTOSYNC_FALLBACK_POLL_MS } = await import('./run-sync-loop.mjs');
    const configNodeId = config?.nodeId;
    const serverNodeId = args.nodeId ?? deps.nodeId
      ?? (typeof configNodeId === 'string' && NODE_ID_PATTERN.test(configNodeId) ? configNodeId : undefined);
    const deliveryDirectory = args.deliveryDirectory ?? deps.deliveryDirectory;
    const explicitRunIds = args.runIds ?? [];
    const discoveredProjectIds = /** @type {string[]} */ ([...new Set([
      config?.projectSessionId,
      typeof config?.runCompletion?.projectSessionId === 'string' ? config.runCompletion.projectSessionId : undefined,
      deps.projectSessionId,
    ].filter((v) => typeof v === 'string' && v))]);
    if (!explicitRunIds.length && !discoveredProjectIds.length) {
      throw input('Sync watch without --run requires a profile project (projectSessionId or runCompletion.projectSessionId) to discover tracked runs; refusing a whole-store scan.');
    }
    const loopBase = {
      ...(serverNodeId !== undefined ? { nodeId: serverNodeId } : {}),
      ...(args.participantId !== undefined ? { participantId: args.participantId } : {}),
      ...(deliveryDirectory !== undefined ? { deliveryDirectory } : {}),
      ...(explicitRunIds.length ? { runIds: explicitRunIds } : { projectSessionIds: discoveredProjectIds }),
      ...(deps.now !== undefined ? { now: deps.now } : {}),
      ...(deps.telemetry !== undefined ? { telemetry: deps.telemetry } : {}),
      ...(deps.wake !== undefined ? { wake: deps.wake } : {}),
      ...(deps.timers !== undefined ? { timers: deps.timers } : {}),
      remote: {
        baseUrl: args.url, token,
        onWarning: deps.onWarning ?? ((line) => warn(line)),
        ...(clientTls !== undefined ? { tls: clientTls } : {}),
        ...(deps.fetchSyncPacket !== undefined ? { fetchSyncPacket: deps.fetchSyncPacket } : {}),
        ...(deps.pushSyncPacket !== undefined ? { pushSyncPacket: deps.pushSyncPacket } : {}),
        ...(deps.remoteFailover !== undefined ? { remoteFailover: deps.remoteFailover } : {}),
        ...(deps.fetch !== undefined ? { fetch: deps.fetch } : {}),
        ...(deps.fetchImpl !== undefined ? { fetchImpl: deps.fetchImpl } : {}),
        ...(deps.timeoutMs !== undefined ? { timeoutMs: deps.timeoutMs } : {}),
      },
    };
    /** @type {SyncConnection | null} */
    let connection = null;
    /** @type {import('./run-sync-loop.mjs').SyncLoopHandle | null} */
    let loop = null;
    try {
      if (deps.runs) {
        loop = createRunSyncLoop({
          ...loopBase, runs: deps.runs,
          ...((deps.runsDirectory ?? deps.storeDirectory)
            ? { storeDirectory: deps.runsDirectory ?? deps.storeDirectory } : {}),
        });
      } else {
        if (deps.connect) {
          connection = await deps.connect({ profile: profilePath, config });
        } else {
          if (!profilePath) throw input(RUN_SYNC_USAGE);
          connection = await defaultSyncConnect(profilePath);
        }
        // Bridge-owned store in another process on this host: fs.watch on
        // the default runs directory is the wake source (mirror of
        // watchMission), overridable via deps.runsDirectory in tests.
        loop = createRunSyncLoop({
          ...loopBase, call: connection.call,
          storeDirectory: deps.runsDirectory ?? deps.storeDirectory
            ?? path.join(silkaConfigDir(), 'persistent-runs'),
        });
      }
      const summary = {
        verb: 'watch', url: args.url, runs: [...explicitRunIds],
        ...(explicitRunIds.length ? {} : { projectSessionIds: discoveredProjectIds }),
        scheme: new URL(/** @type {string} */ (args.url)).protocol.replace(/:$/, ''),
        fallbackMs: AUTOSYNC_FALLBACK_POLL_MS,
      };
      print(JSON.stringify(summary));
      loop.start();
      await waitForStopSignal(deps.abortSignal);
      await loop.stop();
      return { ...summary, state: loop.state() };
    } finally {
      await loop?.stop().catch(() => {});
      await connection?.close?.().catch(() => {});
    }
  }

  /** @type {SyncConnection | null} */
  let connection = null;
  try {
    if (deps.connect) {
      connection = await deps.connect({ profile: profilePath, config });
    } else {
      if (!profilePath) throw input(RUN_SYNC_USAGE);
      connection = await defaultSyncConnect(profilePath);
    }
    const call = connection.call;
    if (args.verb === 'export') {
      const packet = /** @type {SyncPacket} */ (await call('silka_run_sync_export', {
        runId: args.runId,
        ...(args.nodeId !== undefined ? { nodeId: args.nodeId } : {}),
        ...(args.cursor !== undefined ? { cursor: args.cursor } : {}),
        ...(args.deliveryDirectory !== undefined ? { deliveryDirectory: args.deliveryDirectory } : {}),
      }));
      fs.mkdirSync(path.dirname(path.resolve(/** @type {string} */ (args.file))), { recursive: true, mode: 0o700 });
      fs.writeFileSync(/** @type {string} */ (args.file), JSON.stringify(packet, null, 2) + '\n', { mode: 0o600 });
      const summary = {
        verb: 'export', runId: packet.runId, file: args.file,
        stateHash: packet.stateHash ?? null,
        eventCount: packet.sync?.eventCount ?? packet.events?.length ?? null,
        writeEpoch: packet.sync?.writeEpoch ?? null,
        writerNodeId: packet.sync?.writerNodeId ?? null,
      };
      print(JSON.stringify(summary));
      return summary;
    }
    if (args.verb === 'import') {
      /** @type {SyncPacket} */
      let packet;
      try { packet = JSON.parse(fs.readFileSync(/** @type {string} */ (args.file), 'utf8')); }
      catch { throw input('Sync packet file is not valid JSON.'); }
      const result = /** @type {SyncCommandSummary} */ (await call('silka_run_sync_import', {
        packet,
        ...(args.nodeId !== undefined ? { nodeId: args.nodeId } : {}),
        ...(args.participantId !== undefined ? { participantId: args.participantId } : {}),
        ...(args.deliveryDirectory !== undefined ? { deliveryDirectory: args.deliveryDirectory } : {}),
      }));
      print(JSON.stringify(result));
      return result;
    }
    const result = /** @type {SyncCommandSummary} */ (await call('silka_run_sync_failover', {
      runId: args.runId, toNodeId: args.nodeId, expectedEpoch: args.expectedEpoch,
      ...(args.expectedWriterNodeId !== undefined ? { expectedWriterNodeId: args.expectedWriterNodeId } : {}),
      ...(args.participantId !== undefined ? { participantId: args.participantId } : {}),
    }));
    print(JSON.stringify(result));
    return result;
  } finally {
    await connection?.close?.().catch(() => {});
  }
}
