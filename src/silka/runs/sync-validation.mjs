// @ts-check
// Cross-node sync packet validation (extracted from the run store module,
// TRIAGE-A3-SPLIT-WAVE1): closed-shape validation of untrusted sync packets,
// including the receipt validators. Pure over its inputs; the only external
// dependencies are the shared primitives and already-separate modules.
import {
  uuid, token, session, sha256Hex, variantKeyPattern, syncNodeIdPattern,
  fail, input, integer, hash, assertUuid, variantBudgetOf, variantIdempotencyKey, RUN_ROLES,
} from './run-primitives.mjs';
import { stateHashForEvents } from '../run-snapshots.mjs';
import { openCodeSessionId, openCodeMessageId } from '../opencode-observer.mjs';
import { normalizeSchedulerConfig } from '../mission-scheduler-config.mjs';
import { normalizeBudget } from '../budget.mjs';

/**
 * @typedef {{ commentId: number, draftSha256: string, criterion: string, rationale?: string, reference?: string, verification?: string, acceptedAt?: string }} SyncDecision
 * @typedef {{ execution: string, exitCode: number|null, verification: string, scope?: string, tokensReported?: number|null }} SyncViewReceipt
 * @typedef {{ adapter: string, sessionId: string, turn?: number, messageId?: string }} SyncReceiptBinding
 * @typedef {{ version?: string|null, revision?: string|null, nodeId?: string|null }} SyncReceiptHub
 * @typedef {{ binding: SyncReceiptBinding, receiptId?: string, attemptId?: string, status?: string, rackStatus?: string, execution?: string, exitCode?: number|null, hub?: SyncReceiptHub, tokensReported?: number|null }} SyncReceipt
 * @typedef {{ eventId: string, source: string, kind?: string, text?: string, to?: string, replyTo?: string|null, receipt?: SyncViewReceipt, decision?: SyncDecision }} SyncEventView
 * @typedef {{ runId: string, at: string, actor?: string|null, view: SyncEventView, receipt?: SyncReceipt|null }} SyncEventRecord
 * @typedef {{ id?: string, runId?: string, projectSessionId?: string, repo?: string, pr?: number, idempotencyKey?: string, kind?: string, sessionId?: string, turn?: number, messageId?: string, eventId?: string }} SyncFollowup
 * @typedef {'send-turn'|'delegation'|'dot'|'opencode'} SyncFollowupClass
 * @typedef {{ participantId: string, role: string, grantedBy?: string|null, grantedAt?: string|null }} SyncGrant
 * @typedef {{ index: number, exhaustReason: string, exhaustedAt?: string|null, exhaustedTurnCount?: number, exhaustedWallMs?: number }} SyncVariantExhausted
 * @typedef {{ winnerIndex: number, selectedAt?: string|null }} SyncVariantSelection
 * @typedef {{ checkpointIndex: number, count: number, baseKey: string, budget?: unknown, spawnedAt?: string|null, exhausted?: SyncVariantExhausted[], selection?: SyncVariantSelection|null }} SyncVariant
 * @typedef {{ nodeId?: string|null, exportedAt?: string|null, writerNodeId?: string|null, writeEpoch: number, fromEventId?: string|null, stateHash: string, eventsHash: string, eventCount: number }} SyncPacketSync
 * @typedef {{ schemaVersion: number, kind: string, runId: string, projectSessionId: string, stateHash: string, atEventId?: string|null, includedEventIds?: unknown, capturedAt?: unknown, forkedFrom?: unknown, events: unknown, followups?: unknown, grants?: unknown, variants?: unknown, delivery?: unknown, runMeta?: unknown, sync: SyncPacketSync }} SyncPacketRaw
 * @typedef {{ events: SyncEventRecord[], runId: string, projectSessionId: string, stateHash: string, sync: SyncPacketSync, atEventId?: string|null, includedEventIds?: string[], forkedFrom?: { runId: string, eventId: string, stateHash: string, at: string, eventCount: number }|null, followups: SyncFollowup[], grants: SyncGrant[], variants: SyncVariant[], runMeta: { createdAt?: string|null, schedulerConfig?: unknown, budget?: unknown, halted?: { at: string, by: string, reason?: string }|null } }} SyncPacket
 */

// --- Cross-node sync packet validation (DISTRIBUTED-RACK). The packet is
// untrusted input (it crossed machines as a file): every record class is
// shape-validated closed before any claim is honored, and integrity binds
// twice â€” the canonical stateHash (the supervisor-relevant projection
// shared with run-snapshots.mjs) plus a full-events hash over the exact
// journal records, so tampering with non-canonical receipt extras also
// refuses. Validation runs on a JSON-normalized clone so the hashes are
// computed over exactly the bytes that were transported.
/** @param {string} message @param {Record<string, unknown>} [extra] @returns {Error & Record<string, unknown>} */
export const syncConflict = (message, extra = {}) => Object.assign(fail('E_CONFLICT', message), extra);
/** @param {unknown} value @returns {value is Record<string, unknown>} */
const isPlainObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
/**
 * @param {unknown} obj
 * @param {string[]} allow
 * @returns {boolean}
 */
const closedKeys = (obj, allow) => isPlainObject(obj) && Object.keys(obj).every((key) => allow.includes(key));
/** @param {unknown} value @returns {value is string} */
const isoStamp = (value) => typeof value === 'string' && value.length >= 1 && value.length <= 64
  && Number.isFinite(Date.parse(value));
/** @param {SyncDecision} decision @returns {void} */
export function validateSyncDecision(decision) {
  if (!closedKeys(decision, ['commentId', 'draftSha256', 'criterion', 'rationale', 'reference', 'verification', 'acceptedAt'])) throw input();
  if (!integer(decision.commentId) || decision.commentId < 1
      || typeof decision.draftSha256 !== 'string' || !sha256Hex.test(decision.draftSha256)
      || typeof decision.criterion !== 'string' || !decision.criterion.trim() || decision.criterion.length > 12000) throw input();
  for (const key of /** @type {Array<'rationale'|'reference'|'verification'>} */ (['rationale', 'reference', 'verification'])) {
    if (decision[key] !== undefined && (typeof decision[key] !== 'string' || !decision[key].trim() || decision[key].length > 12000)) throw input();
  }
  if (decision.acceptedAt !== undefined && !isoStamp(decision.acceptedAt)) throw input();
}
// Receipt tokens naming (UPSTREAM-VISIBILITY): a receipt's own
// `tokensReported` is the PER-DELEGATION upstream report for that one
// turn (complete usage only; absent/null = unreported, never estimated).
// It is NOT the run-level spend: that cumulative is derived live by
// budget.mjs deriveSpend and surfaces as spend.tokensReported /
// budgetPause.spend.tokensReported, and in telemetry marking attributes
// as `spentTokensReported`. Same derivation source, different layer —
// never conflate the per-turn receipt field with the run-level spend.
/** @param {SyncViewReceipt} receipt @returns {void} */
export function validateSyncViewReceipt(receipt) {
  if (!closedKeys(receipt, ['execution', 'exitCode', 'verification', 'scope', 'tokensReported'])) throw input();
  if (!['not_observed', 'exited', 'signaled', 'blocked', 'terminal_unknown'].includes(receipt.execution)) throw input();
  if (!(receipt.exitCode === null || integer(receipt.exitCode))) throw input();
  if (receipt.tokensReported !== undefined
    && !(receipt.tokensReported === null || (integer(receipt.tokensReported) && receipt.tokensReported >= 0))) throw input();
  if (!['not_verified', 'passed', 'failed', 'stale'].includes(receipt.verification)) throw input();
  if (receipt.scope !== undefined && (typeof receipt.scope !== 'string' || receipt.scope.length > 256)) throw input();
}
/** @param {SyncReceipt} receipt @returns {void} */
export function validateSyncReceipt(receipt) {
  if (!isPlainObject(receipt)) throw input();
  const binding = receipt.binding;
  if (!closedKeys(binding, ['adapter', 'sessionId', 'turn', 'messageId'])) throw input();
  if (typeof binding.adapter !== 'string' || !binding.adapter || binding.adapter.length > 64
      || typeof binding.sessionId !== 'string' || !binding.sessionId || binding.sessionId.length > 128) throw input();
  if (binding.adapter === 'opencode') {
    if (!openCodeSessionId.test(binding.sessionId) || typeof binding.messageId !== 'string'
        || !openCodeMessageId.test(binding.messageId) || binding.turn !== undefined) throw input();
  } else if (binding.adapter === 'agent-rack') {
    if (!session.test(binding.sessionId) || binding.turn === undefined || !integer(binding.turn) || binding.turn < 1 || binding.messageId !== undefined) throw input();
  } else {
    if (binding.turn !== undefined && (!integer(binding.turn) || binding.turn < 1)) throw input();
    if (binding.messageId !== undefined && (typeof binding.messageId !== 'string' || !binding.messageId || binding.messageId.length > 128)) throw input();
  }
  if (receipt.receiptId !== undefined && (typeof receipt.receiptId !== 'string' || !uuid.test(receipt.receiptId))) throw input();
  if (receipt.attemptId !== undefined && (typeof receipt.attemptId !== 'string' || !uuid.test(receipt.attemptId))) throw input();
  for (const key of /** @type {Array<'status'|'rackStatus'|'execution'>} */ (['status', 'rackStatus', 'execution'])) {
    if (receipt[key] !== undefined && (typeof receipt[key] !== 'string' || receipt[key].length > 64)) throw input();
  }
  if (receipt.exitCode !== undefined && !(receipt.exitCode === null || integer(receipt.exitCode))) throw input();
  // §6.4 minting-hub identity: optional (pre-existing receipts omit it).
  if (receipt.hub !== undefined) {
    if (!closedKeys(receipt.hub, ['version', 'revision', 'nodeId'])) throw input();
    for (const key of /** @type {Array<'version'|'revision'|'nodeId'>} */ (['version', 'revision', 'nodeId'])) {
      const v = receipt.hub[key];
      if (v !== undefined && v !== null && (typeof v !== 'string' || !v || v.length > 128)) throw input();
    }
  }
  // Per-delegation upstream report (see validateSyncViewReceipt naming
  // note): optional, integer >= 0 or null; absent = unreported.
  if (receipt.tokensReported !== undefined
    && !(receipt.tokensReported === null || (integer(receipt.tokensReported) && receipt.tokensReported >= 0))) throw input();
}
/** @param {SyncEventRecord} record @param {string} runId @returns {void} */
export function validateSyncEventRecord(record, runId) {
  if (!closedKeys(record, ['runId', 'at', 'actor', 'view', 'receipt'])) throw input();
  if (record.runId !== runId || !isoStamp(record.at)) throw input();
  if (record.actor !== undefined && record.actor !== null
      && (typeof record.actor !== 'string' || record.actor.length > 128)) throw input();
  const view = record.view;
  if (!closedKeys(view, ['eventId', 'source', 'kind', 'text', 'to', 'replyTo', 'receipt', 'decision'])) throw input();
  if (typeof view.eventId !== 'string' || !uuid.test(view.eventId)) throw input();
  if (!['participant', 'runtime', 'system'].includes(view.source)) throw input();
  if (view.kind !== undefined && (typeof view.kind !== 'string' || view.kind.length > 64)) throw input();
  if (view.text !== undefined && (typeof view.text !== 'string' || view.text.length > 12000)) throw input();
  if (view.to !== undefined && (typeof view.to !== 'string' || !token.test(view.to))) throw input();
  if (view.replyTo !== undefined && view.replyTo !== null
      && (typeof view.replyTo !== 'string' || !uuid.test(view.replyTo))) throw input();
  if (view.receipt !== undefined) validateSyncViewReceipt(view.receipt);
  if (view.decision !== undefined) {
    if (view.source !== 'participant') throw input();
    validateSyncDecision(view.decision);
  }
  if (view.source === 'runtime') {
    if (!record.receipt) throw input();
    validateSyncReceipt(record.receipt);
    if (!view.receipt) throw input();
  } else if (record.receipt !== undefined && record.receipt !== null) throw input();
}
/** @param {SyncFollowup} followup @returns {SyncFollowupClass} */
export function syncFollowupClass(followup) {
  if (!closedKeys(followup, ['id', 'runId', 'projectSessionId', 'repo', 'pr', 'idempotencyKey', 'kind', 'sessionId', 'turn', 'messageId', 'eventId'])) throw input();
  if (followup.runId !== undefined && (typeof followup.runId !== 'string' || !uuid.test(followup.runId))) throw input();
  if (followup.projectSessionId !== undefined && (typeof followup.projectSessionId !== 'string' || !uuid.test(followup.projectSessionId))) throw input();
  if (followup.repo !== undefined && (typeof followup.repo !== 'string'
      || !/^[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9_.-]{1,100}$/i.test(followup.repo))) throw input();
  if (followup.pr !== undefined && (!integer(followup.pr) || followup.pr < 1)) throw input();
  if (followup.kind === 'send-turn') {
    if (typeof followup.sessionId === 'string' && session.test(followup.sessionId)
        && followup.turn !== undefined && integer(followup.turn) && followup.turn >= 1
        && followup.idempotencyKey === undefined && followup.messageId === undefined && followup.eventId === undefined) return 'send-turn';
    throw input();
  }
  if (followup.kind !== undefined) throw input();
  if (followup.idempotencyKey !== undefined) {
    if (typeof followup.idempotencyKey !== 'string' || !variantKeyPattern.test(followup.idempotencyKey)
        || followup.sessionId !== undefined || followup.messageId !== undefined
        || followup.turn !== undefined || followup.eventId !== undefined) throw input();
    return 'delegation';
  }
  if (followup.eventId !== undefined) {
    if (typeof followup.eventId !== 'string' || !uuid.test(followup.eventId)
        || followup.sessionId !== undefined || followup.messageId !== undefined || followup.turn !== undefined) throw input();
    return 'dot';
  }
  if (followup.sessionId !== undefined && followup.messageId !== undefined) {
    if (!openCodeSessionId.test(followup.sessionId) || !openCodeMessageId.test(followup.messageId)
        || followup.turn !== undefined) throw input();
    return 'opencode';
  }
  throw input();
}
/** @param {SyncGrant[]} grants @returns {void} */
export function validateSyncGrants(grants) {
  if (!Array.isArray(grants) || grants.length > 1000) throw input();
  for (const grant of grants) {
    if (!closedKeys(grant, ['participantId', 'role', 'grantedBy', 'grantedAt'])) throw input();
    if (typeof grant.participantId !== 'string' || !token.test(grant.participantId) || !RUN_ROLES.includes(grant.role)) throw input();
    if (grant.grantedBy !== undefined && grant.grantedBy !== null
        && (typeof grant.grantedBy !== 'string' || !token.test(grant.grantedBy))) throw input();
    if (grant.grantedAt !== undefined && grant.grantedAt !== null && !isoStamp(grant.grantedAt)) throw input();
  }
}
/** @param {SyncVariant[]} variants @returns {void} */
export function validateSyncVariants(variants) {
  if (!Array.isArray(variants) || variants.length > 64) throw input();
  for (const variant of variants) {
    if (!closedKeys(variant, ['checkpointIndex', 'count', 'baseKey', 'budget', 'spawnedAt', 'exhausted', 'selection'])) throw input();
    if (!integer(variant.checkpointIndex) || variant.checkpointIndex < 0
        || !integer(variant.count) || variant.count < 2 || variant.count > 8) throw input();
    if (typeof variant.baseKey !== 'string' || !variantKeyPattern.test(variant.baseKey)
        || variantIdempotencyKey(variant.baseKey, 7).length > 128) throw input();
    variantBudgetOf(/** @type {import('./run-primitives.mjs').VariantBudget} */ (variant.budget));
    if (variant.spawnedAt !== undefined && variant.spawnedAt !== null && !isoStamp(variant.spawnedAt)) throw input();
    if (variant.exhausted !== undefined) {
      if (!Array.isArray(variant.exhausted) || variant.exhausted.length > 8) throw input();
      for (const exhausted of variant.exhausted) {
        if (!closedKeys(exhausted, ['index', 'exhaustReason', 'exhaustedAt', 'exhaustedTurnCount', 'exhaustedWallMs'])) throw input();
        if (!integer(exhausted.index) || exhausted.index < 0 || exhausted.index > 7
            || typeof exhausted.exhaustReason !== 'string' || !exhausted.exhaustReason) throw input();
        if (exhausted.exhaustedAt !== undefined && exhausted.exhaustedAt !== null && !isoStamp(exhausted.exhaustedAt)) throw input();
        if (exhausted.exhaustedTurnCount !== undefined && (!integer(exhausted.exhaustedTurnCount) || exhausted.exhaustedTurnCount < 0)) throw input();
        if (exhausted.exhaustedWallMs !== undefined && (!integer(exhausted.exhaustedWallMs) || exhausted.exhaustedWallMs < 0)) throw input();
      }
    }
    if (variant.selection !== undefined && variant.selection !== null) {
      if (!closedKeys(variant.selection, ['winnerIndex', 'selectedAt'])) throw input();
      if (!integer(variant.selection.winnerIndex) || variant.selection.winnerIndex < 0 || variant.selection.winnerIndex > 7) throw input();
      if (variant.selection.selectedAt !== undefined && variant.selection.selectedAt !== null && !isoStamp(variant.selection.selectedAt)) throw input();
    }
  }
}
/** @param {SyncPacketRaw} raw @returns {SyncPacket} */
export function validateSyncPacket(raw) {
  if (!closedKeys(raw, ['schemaVersion', 'kind', 'runId', 'projectSessionId', 'stateHash', 'atEventId',
    'includedEventIds', 'capturedAt', 'forkedFrom', 'events', 'followups', 'grants', 'variants', 'delivery', 'runMeta', 'sync'])) throw input();
  if (raw.schemaVersion !== 1 || raw.kind !== 'silka-run-sync') throw input();
  assertUuid(raw.runId);
  assertUuid(raw.projectSessionId);
  if (typeof raw.stateHash !== 'string' || !sha256Hex.test(raw.stateHash)) throw input();
  const sync = raw.sync;
  if (!closedKeys(sync, ['nodeId', 'exportedAt', 'writerNodeId', 'writeEpoch', 'fromEventId', 'stateHash', 'eventsHash', 'eventCount'])) throw input();
  if (sync.nodeId !== undefined && sync.nodeId !== null
      && (typeof sync.nodeId !== 'string' || !syncNodeIdPattern.test(sync.nodeId))) throw input();
  if (sync.exportedAt !== undefined && sync.exportedAt !== null && !isoStamp(sync.exportedAt)) throw input();
  if (sync.writerNodeId !== undefined && sync.writerNodeId !== null
      && (typeof sync.writerNodeId !== 'string' || !syncNodeIdPattern.test(sync.writerNodeId))) throw input();
  if (!integer(sync.writeEpoch) || sync.writeEpoch < 0) throw input();
  if (sync.writeEpoch > 0 && !sync.writerNodeId) throw input();
  if (sync.fromEventId !== undefined && sync.fromEventId !== null
      && (typeof sync.fromEventId !== 'string' || !uuid.test(sync.fromEventId))) throw input();
  if (typeof sync.stateHash !== 'string' || !sha256Hex.test(sync.stateHash)
      || typeof sync.eventsHash !== 'string' || !sha256Hex.test(sync.eventsHash)) throw input();
  if (!Array.isArray(raw.events) || raw.events.length > 100000 || sync.eventCount !== raw.events.length) throw input();
  let packet;
  try { packet = JSON.parse(JSON.stringify(raw)); } catch { throw input(); }
  const seen = new Set();
  for (const record of packet.events) {
    validateSyncEventRecord(record, packet.runId);
    if (seen.has(record.view.eventId)) throw input();
    seen.add(record.view.eventId);
  }
  const lastId = packet.events.length ? packet.events[packet.events.length - 1].view.eventId : null;
  if (packet.atEventId !== undefined && packet.atEventId !== null
      && (typeof packet.atEventId !== 'string' || !uuid.test(packet.atEventId))) throw input();
  if (packet.atEventId !== undefined && (packet.atEventId ?? null) !== lastId) throw input();
  if ((packet.sync.fromEventId ?? null) !== lastId && packet.sync.fromEventId !== undefined) throw input();
  if (packet.includedEventIds !== undefined
      && (!Array.isArray(packet.includedEventIds) || packet.includedEventIds.length !== packet.events.length
        || packet.includedEventIds.some(/** @param {string} id @param {number} i */ (id, i) => id !== packet.events[i].view.eventId))) throw input();
  if (packet.forkedFrom !== undefined && packet.forkedFrom !== null) {
    const forkedFrom = packet.forkedFrom;
    if (!closedKeys(forkedFrom, ['runId', 'eventId', 'stateHash', 'at', 'eventCount'])
        || typeof forkedFrom.runId !== 'string' || !uuid.test(forkedFrom.runId)
        || typeof forkedFrom.eventId !== 'string' || !uuid.test(forkedFrom.eventId)
        || typeof forkedFrom.stateHash !== 'string' || !sha256Hex.test(forkedFrom.stateHash)
        || !isoStamp(forkedFrom.at) || !integer(forkedFrom.eventCount) || forkedFrom.eventCount < 0) throw input();
  }
  const recomputed = stateHashForEvents(packet.events, packet.projectSessionId);
  if (recomputed !== packet.stateHash || recomputed !== packet.sync.stateHash) {
    throw syncConflict('Sync packet state hash mismatch.');
  }
  if (hash(packet.events) !== packet.sync.eventsHash) {
    throw syncConflict('Sync packet events hash mismatch.');
  }
  packet.followups ??= [];
  packet.grants ??= [];
  packet.variants ??= [];
  if (!Array.isArray(packet.followups) || packet.followups.length > 10000) throw input();
  for (const followup of packet.followups) {
    syncFollowupClass(followup);
    if (followup.runId !== undefined && followup.runId !== packet.runId) throw input();
    if (followup.projectSessionId !== undefined && followup.projectSessionId !== packet.projectSessionId) throw input();
  }
  validateSyncGrants(packet.grants);
  validateSyncVariants(packet.variants);
  const meta = packet.runMeta;
  if (!closedKeys(meta, ['createdAt', 'schedulerConfig', 'budget', 'halted'])) throw input();
  if (meta.createdAt !== undefined && meta.createdAt !== null && !isoStamp(meta.createdAt)) throw input();
  if (meta.schedulerConfig !== undefined && meta.schedulerConfig !== null) normalizeSchedulerConfig(meta.schedulerConfig);
  if (meta.budget !== undefined && meta.budget !== null) normalizeBudget(meta.budget);
  if (meta.halted !== undefined && meta.halted !== null) {
    if (!closedKeys(meta.halted, ['at', 'by', 'reason']) || !isoStamp(meta.halted.at)
        || typeof meta.halted.by !== 'string' || !meta.halted.by || meta.halted.by.length > 128
        || (meta.halted.reason !== undefined && (typeof meta.halted.reason !== 'string' || meta.halted.reason.length > 256))) throw input();
  }
  return packet;
}
