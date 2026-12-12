import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { stateHashForEvents } from './run-snapshots.mjs';
import { resolveTelemetryEmitter } from './telemetry.mjs';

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

export const uuidPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const sha256Hex = /^[0-9a-f]{64}$/;
/**
 * @type {(code: string, message: string, extra?: Record<string, unknown>) => SyncCodedError}
 */
export const fail = (code, message, extra = {}) => Object.assign(new Error(message), { code }, extra);
/**
 * @type {(message?: string) => SyncCodedError}
 */
export const input = (message = 'Invalid run sync arguments.') => fail('E_INPUT', message);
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
export function assertNodeId(value, field) {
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
