import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { normalizeSchedulerConfig } from './mission-scheduler-config.mjs';
import { openCodeSessionId, openCodeMessageId } from './opencode-observer.mjs';
import { redactSecrets } from './redact.mjs';
import { resolveTelemetryEmitter } from './telemetry.mjs';
import { silkaBuildIdentity } from './silka-build.mjs';
import { canonicalProjection, stateHashForEvents } from './run-snapshots.mjs';
import { MEMORY_TYPES, addMemory, readMemory, setMemoryStatus } from './memory.mjs';
import { DEFAULT_RESULT_FORMAT } from './task-envelope.mjs';
import {
  normalizeBudget, hasBudget, semanticCacheKey,
  tokensReportedOf,
} from './budget.mjs';
import { evaluateSafetyPolicy } from './safety-policy.mjs';
import {
  SELF_EDIT_VALUE_MAX_BYTES, SELF_EDIT_DEFAULT_EPSILON, SELF_EDIT_DEFAULT_MIN_SCORE,
  parseSelfEditTarget, selfEditDefForTarget, validateSelfEditValue, validateSelfEditRationale,
  cloneSelfEditValue, readRoutingLeaf, writeRoutingLeaf, readAutomaticMemory, writeAutomaticMemory,
} from './self-edit.mjs';
import {
  uuid, token, session, sha256Hex, variantKeyPattern, syncNodeIdPattern, syncNodeHolderPattern,
  fail, input, integer, hash, assertUuid, variantBudgetOf, RUN_ROLES, variantBaseKey, variantIdempotencyKey,
  recordOf, unavailable, sameVariantBudget, fields, position,
} from './runs/run-primitives.mjs';
import { writerOf, assertWriter, seedWriter } from './runs/writer-lineage.mjs';
import { syncConflict, syncFollowupClass, validateSyncPacket } from './runs/sync-validation.mjs';
import {
  PRESENCE_TTL_MS, heldError, holderParts, storedHolderId, holderLive, assertHolder,
  prunePresence, presenceView,
} from './runs/holder-identity.mjs';
import { runRoleRank, callerOf, effectiveOf, grantsOf, assertRole } from './runs/run-roles.mjs';
import { haltViewOf } from './runs/halt-view.mjs';
import { createStoreCore, setupOf, queueDotMessage } from './runs/store-core.mjs';
import { createSchedulerMethods } from './runs/scheduler-methods.mjs';
import {
  RUN_MEMORY_SUMMARY_MAX_BYTES, memoryFactId, memoryScopePattern, lexicalTokens, memorySource,
  parseMemorySource, cleanActorScope, isSuperseded, supersededByOf, deriveRunSummary,
} from './runs/memory-text.mjs';
import {
  approvalView, expireApprovalRow, approvalTargetHash, approvalRequestKey, approvalBlocked, throwApprovalBlocked,
} from './runs/approvals.mjs';
import { budgetStateOf, markBudgetPausedInTx, emitBudgetMarking } from './runs/spend-marking.mjs';

/**
 * @typedef {import('./runs/run-roles.mjs').RunRole} RunRole
 * @typedef {import('./runs/run-roles.mjs').RunGrant} RunGrant
 * @typedef {import('./runs/holder-identity.mjs').PresenceRow} PresenceRow
 * @typedef {import('./runs/spend-marking.mjs').BudgetPause} BudgetPause
 * @typedef {import('./runs/halt-view.mjs').HaltRecord} HaltRecord
 * @typedef {import('./runs/run-primitives.mjs').VariantBudget} VariantBudget
 * @typedef {import('./runs/sync-validation.mjs').SyncEventRecord} SyncEventRecord
 * @typedef {import('./runs/sync-validation.mjs').SyncFollowup} SyncFollowup
 * @typedef {import('./runs/sync-validation.mjs').SyncFollowupClass} SyncFollowupClass
 * @typedef {import('./runs/sync-validation.mjs').SyncPacketRaw} SyncPacketRaw
 * @typedef {{ runId: string, projectSessionId: string, writerNodeId: string|null, previousWriterNodeId: string|null, writeEpoch: number, previousEpoch: number, eventId: string|null, alreadyWriter: boolean }} FailoverSyncResult
 * @typedef {{ eventId: string, state: string }} ReplyWorkerResult
 * @typedef {{ result: ReplyWorkerResult } | { key: string, projectId: string, runId: string, sessionId: string, turn: number|undefined, result: ReplyWorkerResult }} ReplyWorkerClaim
 * @typedef {{ maxTurns?: number, maxWallMs?: number, maxTokensReported?: number }} BudgetConfigInput
 * @typedef {Record<string, number> & { maxTurns?: number, maxWallMs?: number, maxTokensReported?: number }} BudgetConfig
 * @typedef {{ runId: string, eventId: string, stateHash: string, at: string, eventCount: number }} ForkedFrom
 * @typedef {{ priority: number, wake: import('./runs/scheduler-helpers.mjs').SchedulerWake }} PersistentSchedulerConfig
 * @typedef {{ id: string, projectId: string, events: string[], createdAt?: string|null, writerNodeId?: string|null, writeEpoch?: number, holderId?: string|null, holderSince?: string|null, schedulerConfig?: PersistentSchedulerConfig|null, schedulerState?: import('./runs/scheduler-helpers.mjs').SchedulerStateRaw|null, budget?: BudgetConfig, budgetPause?: BudgetPause|null, halted?: HaltRecord|null, forkedFrom?: ForkedFrom|null }} PersistentRun
 * @typedef {{ commentId: number, draftSha256: string, criterion?: string, rationale?: string, reference?: string, verification?: string, acceptedAt?: string }} PersistentDecision
 * @typedef {{ eventId: string, source: string, kind?: string, text?: string, to?: string, replyTo?: string|null, decision?: PersistentDecision }} PersistentEventView
 * @typedef {{ receiptId?: string, projectId?: string, runId?: string, taskId?: string, attemptId?: string, binding?: { adapter: string, sessionId: string, turn?: number, messageId?: string }, observedAt?: string, status?: string, rackStatus?: string, execution?: string, exitCode?: number|null, tokensReported?: number, verification?: string, hub?: { version: string|null, revision: string|null, nodeId?: string } }} PersistentReceipt
 * @typedef {{ runId: string, at: string, actor: string|null, view: PersistentEventView, receipt?: PersistentReceipt }} PersistentEventRecord
 * @typedef {{ source: string, kind?: string, text?: string, to?: string, replyTo?: string|null, decision?: PersistentDecision, receipt?: { execution?: string, exitCode?: number|null, verification?: string, tokensReported?: number } }} PersistentAppendView
 * @typedef {{ id: string, runId: string, projectSessionId: string, repo: unknown, pr: unknown, eventId: string, idempotencyKey?: string, kind?: string, sessionId?: string, turn?: number, messageId?: string }} PersistentFollowup
 * @typedef {{ eventId?: string, winnerIndex?: number, followupId?: string, checkpointIndex?: number, selectedAt?: string, accepted?: boolean, alreadyAccepted?: boolean, queued?: boolean, state?: string } & Record<string, unknown>} PersistentOperationValue
 * @typedef {{ fingerprint: string, value: PersistentOperationValue }} PersistentOperation
 * @typedef {{ runId: string, attemptId: string, eventId?: string }} PersistentAttempt
 * @typedef {{ id: string, runId: string, checkpointIndex: number, index: number, count: number, baseKey: string, idempotencyKey: string, projectSessionId: string, budget: VariantBudget, spawnedAt: string, exhaustedAt?: string|null, exhaustReason?: string, exhaustedTurnCount?: number, exhaustedWallMs?: number }} PersistentVariantRow
 * @typedef {RunGrant & { id?: string, projectSessionId?: string }} PersistentGrantRow
 * @typedef {{ factId: string, runId: string, projectSessionId: string, eventId: string|null, kind: string, actor: string, scope: string, createdAt: string, supersededBy?: string|null, supersededAt?: string|null, stateHash?: string, sourceEventIds?: string[] }} PersistentMemoryRow
 * @typedef {{ kind: string, target: string, surface: string, role?: string, size?: string, field?: string }} SelfEditDef
 * @typedef {{ suite: string, score: number, casesPass: number, casesTotal: number, exactFailures: number, gate: string, error?: string, at?: string, epsilon?: number, acceptanceScore?: number }} SelfEditEvalResult
 * @typedef {{ value: unknown, proposalId?: string|null, appliedAt?: string }} PersistentSelfEditConfigEntry
 * @typedef {{ id: string, projectSessionId: string, runId: string, kind: string, target: string, patch: { key: string, value: unknown }, rationale: string, author: { id: string, actor: string|null, claimed: string|null, selfAsserted: boolean }, baseHash: string, baseValue: unknown, baseAbsent: boolean, createdAt: string, state: string, supersedes: string|null, evalResult: SelfEditEvalResult|null, evalClaimId: string|null, evaluatingAt?: string, evaluator?: string|null, evaluatedAt?: string, reevalClaimId?: string|null, reevaluator?: string|null, reevalResult?: SelfEditEvalResult|null, appliedAt: string|null, appliedBy: string|null, appliedFromHash?: string|null, applyEventId?: string, previousValue: unknown, previousAbsent: boolean, previousHash: string|null, previousProposalId: string|null, rolledBackAt: string|null, rolledBackBy: string|null, rollbackReason: string|null, rollbackOf: string|null, rollbackEventId?: string }} PersistentSelfEditRow
 * @typedef {import('./runs/approvals.mjs').ApprovalRow & { requestKey: string, requestedByClaimed?: string|null }} PersistentApprovalRow
 * @typedef {{ key: string, projectSessionId: string, runId: string, eventId: string, artifactRef: string|null, cachedAt: string, expiresAt: string|null }} PersistentSemanticCacheRow
 * @typedef {{ setups: Record<string, { runId: string, eventId: string }>, runs: Record<string, PersistentRun>, events: Record<string, PersistentEventRecord>, followups: Record<string, PersistentFollowup>, operations: Record<string, PersistentOperation>, attempts: Record<string, PersistentAttempt>, variants: Record<string, PersistentVariantRow>, grants: Record<string, PersistentGrantRow>, presence: Record<string, PresenceRow>, memory: Record<string, PersistentMemoryRow>, selfEdits: Record<string, PersistentSelfEditRow>, selfEditConfig: Record<string, Record<string, PersistentSelfEditConfigEntry>>, approvals: Record<string, PersistentApprovalRow>, semanticCache: Record<string, PersistentSemanticCacheRow> }} PersistentDb
 * @typedef {{ directory: string, authorize: (projectSessionId: string) => void, actor: string|null|undefined, now: () => string, localNodeId: string|null, tx: (<T>(fn: (db: PersistentDb) => { value: T, changed?: boolean }) => T), runOf: (db: PersistentDb, id: string) => PersistentRun, append: (db: PersistentDb, run: PersistentRun, view: PersistentAppendView, receipt?: { binding: { adapter: string } }) => string, once: (<T>(db: PersistentDb, id: string, method: string, operation: string|undefined, args: unknown, apply: () => { value: T, changed?: boolean }) => { value: T, changed?: boolean }), subscribe: (listener: () => void) => () => void, runStoreSeq: () => number|null }} PersistentCore
 * @typedef {{ projectSessionId: string, repo: string, pr: number, wakeOnMessages?: boolean, connector?: string, connectorOptions?: unknown }} PersistentCompletionTarget
 * @typedef {{ state?: string, status: string, sessionId?: string, turn?: number|null, evidence?: { observed?: { exitCode?: unknown } }|null }} ObservedInfo
 * @typedef {{ version: string|null, revision: string|null }} BuildIdentity
 * @typedef {{ proposalId: string, projectSessionId: string, runId: string, kind: string, target: string, value: unknown, baseValue: unknown, config: unknown }} SelfEditCandidate
 * @typedef {{ exactResult?: { ok?: boolean }|null, esperado?: unknown, output?: unknown, judgePassed?: boolean|null, judgeScore?: number, judgeMin?: number, judge?: { passed?: boolean }|null, ok?: boolean, diferencias?: unknown[] } & Record<string, unknown>} RawEvalCase
 * @typedef {{ ok?: number, total?: number, casos?: RawEvalCase[] } & Record<string, unknown>} RawEvalSuiteResult
 * @typedef {{ cases?: RawEvalCase[], suites?: Record<string, RawEvalSuiteResult>, casesTotal?: number, total?: number, casesPass?: number, passed?: number, exactFailures?: number, score?: number, resultado?: string, suite?: string } & Record<string, unknown>} RawEvalOutcome
 * @typedef {(candidate: SelfEditCandidate) => Promise<RawEvalOutcome>} SelfEvalRunner
 * @typedef {{ directory: string, authorize: (projectSessionId: string) => void, observe?: (projectSessionId: string, sessionId: string) => Promise<ObservedInfo>, observeOpenCode?: (projectSessionId: string, sessionId: string, messageId: string) => Promise<ObservedInfo>, completionTarget?: PersistentCompletionTarget|null, findRackSession?: (projectSessionId: string, idempotencyKey: string, followupId: string) => string|null|undefined, resumeWorker?: (projectId: string, sessionId: string, turn: number|undefined, text: string, runId: string) => Promise<{ accepted?: boolean, sessionId?: string }|null|undefined>, actor?: string|null, telemetry?: unknown, onChange?: () => void, memoryWorkspaceFor?: (projectSessionId: string) => string|null|undefined, selfEditWorkspaceFor?: (projectSessionId: string) => string|null|undefined, runSelfEvals?: SelfEvalRunner, defaultBudget?: BudgetConfigInput, nodeId?: string, runStore?: import('./runs/store-core.mjs').RunStoreOption, buildIdentity?: () => BuildIdentity, now?: () => string }} PersistentRunsOptions
 * @typedef {Error & { code: string, holderId: string|null }} CodedError
 * @typedef {{ projectSessionId: string }} SetupArgs
 * @typedef {{ runId: string }} RunIdArgs
 * @typedef {{ runId: string, projectSessionId: string, checkpointIndex: number, count: number, budget?: VariantBudget|null, baseKey?: string, participantId?: string }} SpawnVariantsArgs
 * @typedef {{ runId: string, checkpointIndex: number }} ListVariantsArgs
 * @typedef {{ runId: string, projectSessionId: string, checkpointIndex: number, index: number, turnCount?: number, wallMs?: number }} MarkVariantExhaustedArgs
 * @typedef {{ exhausted: boolean, alreadyExhausted: boolean, index: number, checkpointIndex: number, exhaustReason?: string, turnCount?: number, wallMs?: number }} MarkVariantExhaustedResult
 * @typedef {{ runId: string, projectSessionId: string, checkpointIndex: number, winnerIndex: number, participantId?: string }} SelectVariantArgs
 * @typedef {{ runId: string, sessionId: string, messageId: string }} FollowArgs
 * @typedef {{ projectSessionId: string, priority?: number, wake?: unknown, budget?: BudgetConfigInput }} OpenArgs
 * @typedef {{ runId: string, budget: BudgetConfigInput, participantId?: string }} SetBudgetArgs
 * @typedef {{ runId: string, projectSessionId?: string }} MarkBudgetPausedArgs
 * @typedef {{ runId: string, halted: boolean, participantId?: string, reason?: string }} SetHaltedArgs
 * @typedef {{ projectSessionId: string, task: string, access: string, role: string, artifactHash?: string }} LookupSemanticCacheArgs
 * @typedef {{ hit: false, key: string, reason: string } | { hit: true, key: string, eventId: string, runId: string, receiptEventId: string, artifactRef: string|null, expiresAt: string|null }} LookupSemanticCacheResult
 * @typedef {{ cached: false, key: string, reason: string } | { cached: true, key: string, eventId: string, runId: string, artifactRef: string|null, expiresAt: string|null }} StoreSemanticCacheResult
 * @typedef {{ projectSessionId: string, task: string, access: string, role: string, eventId: string, artifactHash?: string, ttlMs?: number }} StoreSemanticCacheArgs
 * @typedef {{ projectSessionId: string, participantId?: string, runId?: string, role?: RunRole, meta?: { clientName?: string, cursor?: string } }} HeartbeatPresenceArgs
 * @typedef {{ projectSessionId: string, runId?: string }} ListPresenceArgs
 * @typedef {{ runId: string, participantId: string, role: RunRole, byParticipantId?: string }} GrantRunArgs
 * @typedef {{ runId: string, participantId: string, byParticipantId?: string }} RevokeGrantArgs
 * @typedef {{ runId: string, participantId?: string, expectedHolderId?: string|null }} TakeoverRunArgs
 * @typedef {{ runId: string, after?: string, limit?: number }} InboxArgs
 * @typedef {{ runId: string, eventId?: string }} RunSnapshotArgs
 * @typedef {{ sourceRunId: string, atEventId: string, projectSessionId?: string, participantId?: string, priority?: number, wake?: unknown }} ForkRunArgs
 * @typedef {{ packet: unknown, participantId?: string, nodeId?: string|null }} ImportSyncPacketArgs
 * @typedef {{ runId: string, toNodeId: string, expectedEpoch: number, expectedWriterNodeId?: string|null, participantId?: string }} FailoverSyncArgs
 * @typedef {{ runId: string, text: string, to?: string, replyTo?: string, participantId?: string }} SendArgs
 * @typedef {{ runId: string, eventId: string, commentId: number, draftSha256: string, criterion: string, rationale?: string, reference?: string, verification?: string, participantId?: string }} AcceptDecisionArgs
 * @typedef {{ eventId: string, text: string }} ReplyWorkerArgs
 * @typedef {{ runId: string, text: string, eventId?: string, type?: string, tags?: string[], actor?: string, scope?: string }} WriteMemoryArgs
 * @typedef {{ query?: string, projectSessionId?: string, runId?: string, scope?: string, limit?: number, includeSuperseded?: boolean }} SearchMemoryArgs
 * @typedef {{ factId: string, projectSessionId?: string, runId?: string }} GetMemoryArgs
 * @typedef {import('./memory.mjs').MemoryEntry} MemoryEntry
 * @typedef {{ factId: string, text: string, type: string, kind: string, score: number, createdAt: string, superseded: boolean, supersededBy: string|null, provenance: { runId: string, eventId: string|null, projectSessionId: string, actor: string, scope: string, at: string } }} SearchMemoryItem
 * @typedef {{ factId: string, kind: string, runId: string|null, projectSessionId: string|null, eventId: string|null }} DanglingMemoryItem
 * @typedef {{ factId: string, supersededBy: string, by?: string }} SupersedeMemoryArgs
 * @typedef {{ runId: string, projectSessionId?: string }} RunIdOrArgs
 * @typedef {{ runId: string, kind: string, target: string, value: unknown, rationale: string, projectSessionId?: string, participantId?: string, supersedes?: string }} ProposeSelfEditArgs
 * @typedef {{ runId?: string, projectSessionId?: string, state?: string }} ListSelfEditsArgs
 * @typedef {{ proposalId: string, participantId?: string, system?: boolean, runEvals?: SelfEvalRunner, suite?: string, minScore?: number }} EvaluateSelfEditArgs
 * @typedef {{ proposalId: string, participantId?: string, system?: boolean, runEvals?: SelfEvalRunner, suite?: string, epsilon?: number }} ReevaluateSelfEditArgs
 * @typedef {{ proposalId: string, participantId?: string }} ApplySelfEditArgs
 * @typedef {{ proposalId: string, participantId?: string, reason?: string }} RollbackSelfEditArgs
 * @typedef {{ projectSessionId: string, actionKind: string, targetKey: unknown, runId?: string|null, ttlMs?: number, participantId?: string }} RequestApprovalArgs
 * @typedef {{ approvalId: string, decision: string, participantId?: string }} DecideApprovalArgs
 * @typedef {{ projectSessionId: string, runId?: string, state?: string }} ListApprovalsArgs
 * @typedef {{ projectSessionId: string, actionKind: string, targetKey: unknown, runId?: string|null, followupId?: string|null, participantId?: string }} ConsumeApprovalArgs
 * @typedef {{ allowed: true } | { allowed: false, reason: string|null, runId: string, projectSessionId: string }} AssertBudgetSpendableResult
 * @typedef {import('./runs/approvals.mjs').ApprovalView} ApprovalView
 * @typedef {import('./runs/approvals.mjs').ApprovalBlockedReason} ApprovalBlockedReason
 * @typedef {{ blocked: ApprovalBlockedReason } | (ApprovalView & { alreadyDecided?: boolean })} DecideApprovalResult
 * @typedef {{ blocked: ApprovalBlockedReason } | ApprovalView} ConsumeApprovalResult
 * @typedef {{ proposalId: string, runId: string, projectSessionId: string, kind: string, target: string, state: string, evalResult: SelfEditEvalResult|null, alreadyEvaluated: boolean, alreadyEvaluating: boolean } & Record<string, unknown>} SelfEditView
 * @typedef {{ state: 'pending' } | { state: 'terminal', eventId: string, status?: string, exitCode: number|null, tokensReported: number|null }} ObserveResult
 * @typedef {{ runId: string, projectSessionId: string, kind: string, target: string }} SelfEditMeta
 * @typedef {{ kind: 'done', view: SelfEditView } | { kind: 'evaluating', view: SelfEditView } | { kind: 'claimed', candidate: SelfEditCandidate, meta: SelfEditMeta }} EvaluateClaim
 * @typedef {{ proposalId: string, runId: string, projectSessionId: string, kind: string, target: string, state: string, rolledBack: boolean, alreadyRolledBack: boolean, acceptanceScore: number|null, reevalResult: SelfEditEvalResult|null }} ReevaluateView
 * @typedef {{ kind: 'rolled-back', view: ReevaluateView } | { kind: 'claimed', candidate: SelfEditCandidate, acceptanceScore: number, meta: SelfEditMeta }} ReevaluateClaim
 * @typedef {{ eventId: string, detail?: string }} EvidenceArgs
 * @typedef {{ runId: string, projectSessionId: string, sessionId: string, turn?: number, messageId?: string }} ObserveArgs
 * @typedef {{ idempotencyKey?: string, kind?: string, sessionId?: string, turn?: number, messageId?: string }} FollowupTarget
 * @typedef {{ name: string, sessionId?: string, messageId?: string, turn?: number }} FollowupEvent
 */

// Re-exported so existing importers of persistent-runs.mjs see no change.
export { RUN_ROLES, variantBaseKey, variantIdempotencyKey, PRESENCE_TTL_MS, RUN_MEMORY_SUMMARY_MAX_BYTES };

const terminal = new Set(['completed', 'failed', 'cancelled']);
/** @param {number} ms @returns {Promise<void>} */
const sleepMs = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });


// Multiplayer (§7.1 smallest honest slice): several users/agents share ONE
// rack and its runs through this single-host store — presence heartbeats, a
// per-run role-grant table and a CAS holder claim are additive tables/fields
// in runs.json, written by the same lock+tx as everything else. This is NOT
// a CRDT/replication engine: there is exactly one writer at a time (the file
// lock) and one host's journal; multi-host sync stays residual (§7.13). The
// run journal (inbox/events) is already the shared mission state — presence
// and grants are coordination metadata over it, not a second sync store.
// Transitional authorization rule (see roleOf): a run with NO grants keeps
// today's behavior exactly (any project-authorized participant acts as
// before); once ANY grant exists for a run, non-granted participants are
// viewers. The first grant act (legacy mode, project-authorized grantor)
// seeds the grantor as owner, so enforced mode always starts with an owner.
// Sandbox-safety approvals (§7.10 smallest honest slice): one-time-use human
// approvals for policy actions that returned approve-required. Rows live in
// this store's additive `approvals` table under the same lock+tx; there is
// no standing-approval issuance in this slice. Semantics: an approval is
// per-action-use — consumeApproval marks consumedAt inside its tx and the
// same request can never authorize a second dispatch (state stays
// 'approved' with consumedAt set, so the audit history stays readable).
// Identity: requestKey = hash([projectSessionId, actionKind, targetKeyHash,
// requester]) — targetKey is hashed at rest (ids/codes only, never raw
// target text) and a runId-scoped approval only consumes for that run
// (resolved from an explicit runId or a followupId at consume time).
export const DEFAULT_APPROVAL_TTL_MS = 15 * 60 * 1000;
export const APPROVAL_KINDS = Object.freeze([
  'delegate', 'send', 'publish', 'merge', 'spend', 'shell', 'file-write',
]);


/**
 * @param {BuildIdentity|null|undefined} build
 * @param {string|null} nodeId
 * @returns {{ version: string|null, revision: string|null, nodeId?: string }}
 */
function hubIdentityOf(build, nodeId) {
  /** @param {unknown} v @returns {string|null} */
  const str = (v) => (typeof v === 'string' && v ? v.slice(0, 128) : null);
  return { version: str(build?.version), revision: str(build?.revision), ...(nodeId ? { nodeId } : {}) };
}

/**
 * @param {unknown[]} events
 * @param {string} projectSessionId
 * @returns {string}
 */
function stateHashOf(events, projectSessionId) {
  // stateHashForEvents infers its projectSessionId parameter as null-only
  // from its null default; the stored value is threaded through here.
  return Reflect.apply(stateHashForEvents, null, [events, projectSessionId]);
}

/** @param {PersistentRunsOptions} options */
export function createPersistentRuns({ directory, authorize, observe, observeOpenCode, completionTarget, findRackSession, resumeWorker, actor, telemetry, onChange, memoryWorkspaceFor, selfEditWorkspaceFor, runSelfEvals, defaultBudget, nodeId, runStore, buildIdentity = silkaBuildIdentity, now = () => new Date().toISOString() }) {
  // Optional node identity for cross-node sync (run-sync.mjs): when unset the
  // instance is a legacy local-first store — no writer gate ever fires and
  // runs carry no writer fields, exactly as before this slice.
  if (nodeId !== undefined && (typeof nodeId !== 'string' || !syncNodeIdPattern.test(nodeId))) throw input();
  const localNodeId = nodeId ?? null;
  if (typeof buildIdentity !== 'function') throw input();
  // Per-project default budget (connector settings.defaultBudget, injected by
  // run-connector): validated once here with the same field-named rules as a
  // per-run budget; a run opened without an explicit budget inherits it.
  const defaultRunBudget = normalizeBudget(defaultBudget, 'defaultBudget');
  if (memoryWorkspaceFor !== undefined && typeof memoryWorkspaceFor !== 'function') throw input();
  if (selfEditWorkspaceFor !== undefined && typeof selfEditWorkspaceFor !== 'function') throw input();
  if (runSelfEvals !== undefined && typeof runSelfEvals !== 'function') throw input();
  // Opt-in injected sink (default shared no-op emitter: one enabled check per
  // instrumented step, no now()/I/O when unset). See telemetry.mjs.
  const emit = resolveTelemetryEmitter(telemetry, { now });
  // Store core (runs/store-core.mjs): tx/run lookup/journal append+once and
  // the change-listener registry live there behind this one context object;
  // the methods below consume it only as core.* and method-domain factories
  // receive it explicitly. Construction order is preserved (see store-core).
  const storeCore = createStoreCore({ directory, authorize, actor, now, localNodeId, runStore, onChange });
  // Local typed adapters over the store core: the core's published Db/Run
  // shapes (store-core.mjs) are narrower than the tables this module owns,
  // so the wrappers re-expose the same primitives under the persistent
  // shapes above without touching the core itself.
  /**
   * @template T
   * @param {(db: PersistentDb) => { value: T, changed?: boolean }} fn
   * @returns {T}
   */
  function txPersistent(fn) {
    return storeCore.tx((db) => fn(/** @type {PersistentDb} */ (db)));
  }
  /**
   * @param {PersistentDb} db
   * @param {string} id
   * @returns {PersistentRun}
   */
  function runOfPersistent(db, id) {
    return storeCore.runOf(db, id);
  }
  /**
   * @param {PersistentDb} db
   * @param {PersistentRun} run
   * @param {PersistentAppendView} view
   * @param {{ binding: { adapter: string } }} [receipt]
   * @returns {string}
   */
  function appendPersistent(db, run, view, receipt) {
    return storeCore.append(db, run, view, receipt);
  }
  /**
   * @template T
   * @param {PersistentDb} db
   * @param {string} id
   * @param {string} method
   * @param {string|undefined} operation
   * @param {unknown} args
   * @param {() => { value: T, changed?: boolean }} apply
   * @returns {{ value: T, changed?: boolean }}
   */
  function oncePersistent(db, id, method, operation, args, apply) {
    return storeCore.once(db, id, method, operation, args, apply);
  }
  /**
   * @param {import('./runs/spend-marking.mjs').SpendDb} db
   * @param {import('./runs/spend-marking.mjs').SpendRun} run
   * @param {{ source: string, to: string, text: string }} view
   * @returns {string}
   */
  function appendForSpend(db, run, view) {
    return appendPersistent(/** @type {PersistentDb} */ (db), run, view);
  }
  /** @type {PersistentCore} */
  const core = {
    directory: storeCore.directory,
    authorize: storeCore.authorize,
    actor: storeCore.actor,
    now: storeCore.now,
    localNodeId: storeCore.localNodeId,
    tx: txPersistent,
    runOf: runOfPersistent,
    append: appendPersistent,
    once: oncePersistent,
    subscribe: (listener) => storeCore.subscribe(listener),
    runStoreSeq: () => storeCore.runStoreSeq(),
  };
  const schedulerMethods = createSchedulerMethods({
    tx: (fn) => txPersistent((db) => fn(db)),
    runOf: (db, id) => runOfPersistent(/** @type {PersistentDb} */ (db), id),
    authorize: storeCore.authorize,
    actor: actor ?? undefined,
    now,
    localNodeId,
  });
  // Run-memory helpers. Workspace resolution happens BEFORE the write tx
  // (the resolver may take the project registry lock; lock order is always
  // runs -> memory, never nested the other way). The memory append/mark
  // itself runs INSIDE the runs tx: if it throws (broken ledger), the tx
  // aborts and no index row is committed — writes fail closed, never a
  // reported success. Cross-store atomicity is still impossible: a crash
  // after the memory append but before the runs commit lands leaves an
  // unindexed fact. Search reports both directions as dangling
  // (index-without-fact / fact-without-index) instead of dropping either.
  /** @param {string} projectSessionId @returns {string} */
  function resolveMemoryWorkspace(projectSessionId) {
    if (!memoryWorkspaceFor) throw fail('E_POLICY', 'Run memory is not configured for this store.');
    const workspace = memoryWorkspaceFor(projectSessionId);
    if (typeof workspace !== 'string' || !workspace) {
      throw fail('E_POLICY', 'Run memory is not configured for this project.');
    }
    return workspace;
  }
  /** @param {string} runId @returns {string} */
  function projectOfRun(runId) {
    return core.tx((db) => ({ value: core.runOf(db, runId).projectId }));
  }
  /** @param {string} projectSessionId @returns {boolean} */
  function authorizeProjectOrNull(projectSessionId) {
    try { authorize(projectSessionId); return true; }
    catch (err) {
      const coded = /** @type {CodedError} */ (err);
      if (['E_NOT_FOUND', 'E_SCOPE'].includes(coded.code)) return false;
      throw err;
    }
  }
  const unavailableSearch = () => ({ state: 'unavailable', items: [], dangling: [] });
  // --- Self-improving slice (§7.5 smallest honest slice): proposals to patch
  // OWN prompts/tools/harness CONFIG only (allowlist in self-edit.mjs), gated
  // by the eval suite, applied versioned against the live value (baseHash)
  // and reversible. No self-edit of evals/gates/grading/self-edit code ever:
  // parseSelfEditTarget throws E_POLICY for those targets at proposal time.
  // Store additions are additive tables like grants/variants:
  //   selfEdits      proposalId -> proposal row (state machine below)
  //   selfEditConfig projectSessionId -> { [prompt target]: {value,
  //                    proposalId, appliedAt} } — the recorded prompt override
  //                    the envelope builders read; file-backed targets
  //                    (routing/recipe) keep their truth in the workspace file
  //                    their existing consumers already read.
  // States: proposed -> evaluating -> accepted|rejected; accepted + applied
  // (appliedAt) -> rolled-back (terminal). Eval transitions happen exactly
  // once: claim token + single final tx, long-running evals outside the tx.
  // Roles: propose editor+, apply/rollback coordinator+ with the holder gate
  // (mirror acceptDecision), evaluate coordinator+ OR system (an unbound
  // in-process instance — actor unset — passing system:true with no
  // participant claim; a bound connector actor can never self-assert it).
  /** @type {Map<string, Promise<unknown>>} */
  const inflightEvals = new Map();
  /** @type {Map<string, Promise<unknown>>} */
  const inflightReevals = new Map();
  /**
   * @param {string} projectSessionId
   * @param {SelfEditDef} def
   * @returns {string|null}
   */
  function resolveSelfEditWorkspace(projectSessionId, def) {
    if (def.surface === 'prompt') return null;
    const resolver = selfEditWorkspaceFor ?? memoryWorkspaceFor;
    if (!resolver) throw fail('E_POLICY', 'Self-edit workspace resolution is not configured.');
    const workspace = resolver(projectSessionId);
    if (typeof workspace !== 'string' || !workspace) {
      throw fail('E_POLICY', 'Self-edit workspace is not configured for this project.');
    }
    return workspace;
  }
  /**
   * @param {PersistentDb} db
   * @param {SelfEditDef} def
   * @param {string} projectSessionId
   * @param {string|null} workspace
   * @returns {{ value: unknown, absent: boolean }}
   */
  function effectiveAt(db, def, projectSessionId, workspace) {
    if (def.surface === 'prompt') {
      const entry = db.selfEditConfig[projectSessionId]?.[def.target];
      return entry
        ? { value: cloneSelfEditValue(entry.value), absent: false }
        : { value: DEFAULT_RESULT_FORMAT, absent: true };
    }
    if (def.surface === 'routing') return readRoutingLeaf(workspace, def);
    return readAutomaticMemory(workspace);
  }
  /**
   * @param {PersistentDb} db
   * @param {SelfEditDef} def
   * @param {string} projectSessionId
   * @param {string|null} workspace
   * @param {unknown} value
   * @param {boolean} absent
   * @param {string|null} proposalId
   * @param {string} at
   * @returns {void}
   */
  function writeSurfaceValue(db, def, projectSessionId, workspace, value, absent, proposalId, at) {
    if (def.surface === 'prompt') {
      /** @type {Record<string, PersistentSelfEditConfigEntry>} */
      const config = db.selfEditConfig[projectSessionId] ?? {};
      if (absent) delete config[def.target];
      else config[def.target] = { value: cloneSelfEditValue(value), proposalId, appliedAt: at };
      if (Object.keys(config).length) db.selfEditConfig[projectSessionId] = config;
      else delete db.selfEditConfig[projectSessionId];
      return;
    }
    if (def.surface === 'routing') {
      writeRoutingLeaf(workspace, def, absent ? null : value);
      return;
    }
    writeAutomaticMemory(workspace, value, absent);
  }
  /**
   * @param {PersistentDb} db
   * @param {PersistentSelfEditRow} row
   * @returns {string|null}
   */
  function previousAppliedProposalId(db, row) {
    const candidates = Object.values(db.selfEdits)
      .filter((other) => other.id !== row.id && other.projectSessionId === row.projectSessionId
        && other.target === row.target && other.appliedAt && !other.rolledBackAt)
      .sort((a, b) => String(b.appliedAt).localeCompare(String(a.appliedAt)));
    return candidates[0]?.id ?? null;
  }
  /**
   * @param {PersistentDb} db
   * @param {PersistentSelfEditRow} row
   * @returns {SelfEditCandidate}
   */
  function candidateFor(db, row) {
    const def = parseSelfEditTarget(row.kind, row.target);
    /** @type {Record<string, unknown>} */
    let config;
    if (def.surface === 'prompt') {
      config = Object.fromEntries(Object.entries(db.selfEditConfig[row.projectSessionId] ?? {})
        .map(([key, entry]) => [key, cloneSelfEditValue(entry.value)]));
      config[def.target] = cloneSelfEditValue(row.patch.value);
    } else if (def.surface === 'routing') {
      config = { role: def.role, size: def.size, field: def.field,
        value: cloneSelfEditValue(row.patch.value), baseValue: cloneSelfEditValue(row.baseValue) };
    } else {
      config = { automaticMemory: cloneSelfEditValue(row.patch.value) };
    }
    return { proposalId: row.id, projectSessionId: row.projectSessionId, runId: row.runId,
      kind: row.kind, target: row.target, value: cloneSelfEditValue(row.patch.value),
      baseValue: cloneSelfEditValue(row.baseValue), config };
  }
  /**
   * @param {PersistentDb} db
   * @param {PersistentRun} run
   * @param {{ system?: boolean, participantId?: string }} evalArgs
   * @returns {string|null}
   */
  function assertCanEvaluate(db, run, evalArgs) {
    if (evalArgs.system === true && evalArgs.participantId === undefined && actor == null) return 'system';
    const caller = callerOf(evalArgs.participantId, actor);
    assertRole(db, run, caller, 'coordinator');
    return effectiveOf(caller);
  }
  /**
   * @param {PersistentDb} db
   * @param {PersistentSelfEditRow} row
   * @param {string|null} workspace
   * @param {{ by: string|null, reason: string, at: string }} opts
   * @returns {void}
   */
  function restorePreviousInTx(db, row, workspace, { by, reason, at }) {
    const def = parseSelfEditTarget(row.kind, row.target);
    writeSurfaceValue(db, def, row.projectSessionId, workspace,
      row.previousValue, row.previousAbsent, row.previousProposalId, at);
    row.state = 'rolled-back';
    row.rolledBackAt = at;
    row.rolledBackBy = by;
    row.rollbackReason = reason;
    row.rollbackOf = row.previousProposalId ?? null;
    const run = recordOf(db.runs, row.runId);
    if (run) {
      row.rollbackEventId = core.append(db, run, { source: 'participant', to: 'coordinator',
        text: `self-edit:rolled-back:${row.id}:${row.target}` });
    }
  }
  // Eval normalization reuses the evals grading path (composeCaseVerdict +
  // exact from evals/, loaded lazily so importing this store has no harness
  // side effects): any case shape carrying deterministic results is composed
  // through composeCaseVerdict, so a judge pass can never override a failed
  // exact check (deterministic-checks-first, §7.3). Suites-shaped results
  // (runEvaluation) carry per-case `diferencias` for exact failures.
  let harnessPromise = null;
  function loadEvalsHarness() {
    harnessPromise ??= Promise.all([
      import('../../evals/lib/runner.mjs'),
      import('../../evals/graders/exact.mjs'),
      import('../../evals/models.mjs'),
    ]).then(([runner, exactModule, models]) => ({ runner, exact: exactModule.exact, models }));
    return harnessPromise;
  }
  /**
   * @param {RawEvalOutcome} raw
   * @param {{ suite: string, minScore: number }} opts
   * @returns {Promise<SelfEditEvalResult>}
   */
  async function normalizeEvalOutcome(raw, { suite, minScore }) {
    const { runner, exact } = await loadEvalsHarness();
    /**
     * @param {number} score
     * @param {number} casesPass
     * @param {number} casesTotal
     * @param {number} exactFailures
     * @param {boolean} gatePass
     * @returns {SelfEditEvalResult}
     */
    const finish = (score, casesPass, casesTotal, exactFailures, gatePass) => ({
      suite, score, casesPass, casesTotal, exactFailures,
      gate: gatePass && exactFailures === 0 && score >= minScore ? 'pass' : 'fail',
    });
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw input();
    if (Array.isArray(raw.cases)) {
      let passed = 0;
      let exactFailures = 0;
      for (const testCase of raw.cases) {
        if (!testCase || typeof testCase !== 'object') throw input();
        let exactResult = testCase.exactResult ?? null;
        if (!exactResult && testCase.esperado && Object.hasOwn(testCase, 'output')) {
          exactResult = exact(testCase.output, testCase.esperado);
        }
        let judgePassed = testCase.judgePassed ?? null;
        if (judgePassed === null && typeof testCase.judgeScore === 'number') {
          judgePassed = testCase.judgeScore >= (testCase.judgeMin ?? 1);
        }
        if (judgePassed === null && testCase.judge && typeof testCase.judge === 'object') {
          judgePassed = testCase.judge.passed === true;
        }
        const ok = (exactResult || judgePassed !== null)
          ? runner.composeCaseVerdict({ exactResult, judgePassed })
          : testCase.ok === true;
        if (exactResult?.ok === false) exactFailures += 1;
        if (ok) passed += 1;
      }
      const total = raw.cases.length;
      return finish(total ? passed / total : 0, passed, total, exactFailures, true);
    }
    if (raw.suites && typeof raw.suites === 'object' && !Array.isArray(raw.suites)) {
      let passed = 0;
      let total = 0;
      let exactFailures = 0;
      for (const suiteResult of Object.values(raw.suites)) {
        if (!suiteResult || typeof suiteResult !== 'object') throw input();
        const okCount = /** @type {number} */ (suiteResult.ok);
        const suiteTotal = /** @type {number} */ (suiteResult.total);
        if (!integer(okCount) || !integer(suiteTotal) || suiteTotal < 0 || okCount < 0 || okCount > suiteTotal) throw input();
        passed += okCount;
        total += suiteTotal;
        for (const testCase of suiteResult.casos ?? []) {
          if (Array.isArray(testCase?.diferencias) && testCase.diferencias.length) exactFailures += 1;
        }
      }
      if (!total) throw input();
      const gatePass = raw.resultado === undefined || raw.resultado === 'ok';
      return finish(passed / total, passed, total, exactFailures, gatePass);
    }
    const total = /** @type {number} */ (raw.casesTotal ?? raw.total);
    const passed = raw.casesPass ?? raw.passed;
    const exactFailures = raw.exactFailures ?? 0;
    if (!integer(total) || total <= 0 || !integer(exactFailures) || exactFailures < 0) throw input();
    if (passed !== undefined && (!integer(passed) || passed < 0 || passed > total)) throw input();
    if (passed === undefined && (typeof raw.score !== 'number' || !Number.isFinite(raw.score) || raw.score < 0 || raw.score > 1)) throw input();
    const score = passed !== undefined ? passed / total : /** @type {number} */ (raw.score);
    return finish(score, passed ?? Math.round(score * total), total, exactFailures, true);
  }
  // Default runner: the existing evals harness with its fake model, exactly
  // like `npm run evals`. Importable without side effects (lazy above). The
  // fake model does not consume candidate config — production callers that
  // need candidate-aware scoring inject runSelfEvals / per-call runEvals.
  /**
   * @param {SelfEditCandidate} _candidate
   * @param {{ minScore: number }} opts
   * @returns {Promise<RawEvalOutcome>}
   */
  async function defaultSelfEvalRunner(_candidate, { minScore }) {
    const { runner, models } = await loadEvalsHarness();
    const casesDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'evals', 'cases');
    return runner.runEvaluation({ casosDir: casesDir, piso: minScore, modelo: models.getModel('fake') });
  }
  /**
   * @param {{ candidate: SelfEditCandidate, runEvals?: SelfEvalRunner|null, suite?: string, minScore: number }} opts
   * @returns {Promise<SelfEditEvalResult>}
   */
  async function runEvalOutcome({ candidate, runEvals, suite, minScore }) {
    const runnerFn = runEvals ?? runSelfEvals;
    const usingDefault = !runnerFn;
    try {
      const raw = usingDefault
        ? await defaultSelfEvalRunner(candidate, { minScore })
        : await runnerFn(candidate);
      return await normalizeEvalOutcome(raw, {
        suite: suite ?? raw?.suite ?? (usingDefault ? 'evals-harness' : 'custom'), minScore,
      });
    } catch (err) {
      const coded = /** @type {CodedError} */ (err);
      return { suite: suite ?? (usingDefault ? 'evals-harness' : 'custom'), score: 0,
        casesPass: 0, casesTotal: 0, exactFailures: 0, gate: 'fail',
        error: redactSecrets(String(coded.message ?? err)).slice(0, 200) };
    }
  }
  /**
   * @param {string} runId
   * @param {FollowupTarget} target
   * @param {FollowupEvent} [event]
   * @param {RunRole} [minRole]
   * @returns {{ followupId: string }}
   */
  function registerFollowup(runId, target, event, minRole) {
    if (!completionTarget) throw fail('E_POLICY', 'The local profile has no follow-up target.');
    const { projectSessionId, repo, pr } = completionTarget;
    const startedAt = emit.enabled ? performance.now() : 0;
    let createdRow = false;
    const value = core.tx((db) => {
      const run = core.runOf(db, runId);
      // Delegation/send-turn reservations are the editor-gated delegate path
      // (multiplayer matrix); OpenCode follow() passes no minRole (system).
      // A configured non-writer node cannot reserve new work (single writer).
      if (minRole) { assertRole(db, run, callerOf(undefined, actor), minRole); assertWriter(run, localNodeId); }
      if (run.projectId !== projectSessionId) throw unavailable();
      const id = hash([projectSessionId, target]);
      const row = recordOf(db.followups, id);
      if (row && (row.runId !== runId || row.repo !== repo || row.pr !== pr)) {
        throw fail('E_CONFLICT', 'The follow-up is already bound to another run or target.');
      }
      if (row) return { value: { followupId: id } };
      db.followups[id] = /** @type {PersistentFollowup} */ ({ id, runId, projectSessionId, repo, pr, ...target });
      createdRow = true;
      return { value: { followupId: id }, changed: true };
    });
    if (event && emit.enabled) {
      emit(event.name, { runId, projectSessionId, ...(event.sessionId ? { sessionId: event.sessionId } : {}),
        ...(event.turn != null ? { turn: event.turn } : {}), followupId: value.followupId,
        outcome: createdRow ? 'created' : 'reused',
        attributes: { created: createdRow, ...(event.messageId ? { messageId: event.messageId } : {}) } }, startedAt);
    }
    return value;
  }
  // Variant rows live in their own table keyed by followup id; the followup
  // row itself keeps the plain {idempotencyKey} target shape so the existing
  // delegation/followup machinery (expectedFollowupId, ledger adoption)
  // treats variants exactly like first delegations.
  /**
   * @param {PersistentDb} db
   * @param {string} runId
   * @param {number} checkpointIndex
   * @returns {PersistentVariantRow[]}
   */
  function variantRowsOf(db, runId, checkpointIndex) {
    return Object.values(db.variants)
      .filter((row) => row.runId === runId && row.checkpointIndex === checkpointIndex)
      .sort((a, b) => a.index - b.index);
  }
  /**
   * @param {PersistentDb} db
   * @param {string} runId
   * @param {number} checkpointIndex
   * @returns {PersistentOperationValue|null}
   */
  function variantSelectionOf(db, runId, checkpointIndex) {
    return recordOf(db.operations, hash(['variant-select', runId, checkpointIndex]))?.value ?? null;
  }
  // --- Per-run budgets + exact-hash cache (COST-BUDGETS). Spend is derived
  // live from the journal receipts on every read (budget.mjs deriveSpend):
  // there is no counter store to drift. The only durable budget state is the
  // config on the run record (`budget`) and the first-marking pause record
  // (`budgetPause` + one journal event). A pause never touches receipts;
  // resume is a coordinator+ setBudget raise that no longer exhausts, which
  // clears the pause and appends the resume event in the same tx.
  return {
    // Process-local change subscription for this store directory (any
    // instance in this process writing commits notifies). Returns an
    // unsubscribe function. See watch-wake.mjs for cross-process wakeups.
    /** @param {() => void} listener @returns {() => void} */
    subscribe(listener) {
      return core.subscribe(listener);
    },
    // Durable log sequence of this store (log backend only; null for the
    // file backend, which has no sequence). Read-only recovery load.
    runStoreSeq() {
      return core.runStoreSeq();
    },
    /** @param {SetupArgs} args */
    setup(args) {
      fields(args, ['projectSessionId']);
      const { projectSessionId } = args;
      assertUuid(projectSessionId);
      authorize(projectSessionId);
      return core.tx((db) => {
        const old = setupOf(db, projectSessionId);
        if (old) {
          const queued = queueDotMessage(db, /** @type {PersistentRun} */ (db.runs[old.runId]), old.eventId, completionTarget);
          return { value: old, changed: queued };
        }
        const runId = randomUUID();
        /** @type {PersistentRun} */
        const run = db.runs[runId] = { id: runId, projectId: projectSessionId, events: [], createdAt: now() };
        seedWriter(run, localNodeId);
        const eventId = core.append(db, run, { source: 'system', kind: 'project-ready', to: 'dot',
          text: 'Persistent Runs is configured for this project.' });
        const setup = db.setups[projectSessionId] = { runId, eventId };
        queueDotMessage(db, run, eventId, completionTarget);
        return { value: setup, changed: true };
      });
    },
    /** @param {SetupArgs} args */
    findSetup(args) {
      fields(args, ['projectSessionId']);
      const { projectSessionId } = args;
      assertUuid(projectSessionId);
      authorize(projectSessionId);
      return core.tx((db) => ({ value: setupOf(db, projectSessionId) ?? null }));
    },
    /**
     * @param {string} runId
     * @param {string} projectSessionId
     * @param {string} idempotencyKey
     * @returns {{ followupId: string }}
     */
    reserveDelegation(runId, projectSessionId, idempotencyKey) {
      if (projectSessionId !== completionTarget?.projectSessionId) throw unavailable();
      if (typeof idempotencyKey !== 'string' || !/^[A-Za-z0-9_.:-]{1,128}$/.test(idempotencyKey)) throw input();
      return registerFollowup(runId, { idempotencyKey }, { name: 'run.delegation_reserved' }, 'editor');
    },
    // A send-turn reservation binds the exact turn the send will create.
    // The target shape carries sessionId+turn (plus the kind marker), so its
    // hash cannot collide with first-delegation ({idempotencyKey}) or
    // OpenCode ({sessionId, messageId}) rows; reserving the same
    // (run, session, turn) again returns the same row via registerFollowup.
    /**
     * @param {string} runId
     * @param {string} projectSessionId
     * @param {string} sessionId
     * @param {number} turn
     * @returns {{ followupId: string }}
     */
    reserveSendTurn(runId, projectSessionId, sessionId, turn) {
      if (projectSessionId !== completionTarget?.projectSessionId) throw unavailable();
      if (typeof sessionId !== 'string' || !session.test(sessionId)
          || !integer(turn) || turn < 1) throw input();
      return registerFollowup(runId, { kind: 'send-turn', sessionId, turn },
        { name: 'run.send_turn_reserved', sessionId, turn }, 'editor');
    },
    // Reserve N sibling variant follow-ups for one checkpoint. Idempotent:
    // replaying with the same shape returns the same rows (created=false);
    // a different count/baseKey/budget for an already-spawned checkpoint is
    // E_CONFLICT. Session creation stays with the existing delegate path,
    // called once per variant idempotency key.
    /** @param {SpawnVariantsArgs} args */
    spawnVariants(args) {
      fields(args, ['runId', 'projectSessionId', 'checkpointIndex', 'count', 'budget', 'baseKey', 'participantId'],
        ['runId', 'projectSessionId', 'checkpointIndex', 'count']);
      const { runId, projectSessionId, checkpointIndex, count } = args;
      assertUuid(runId);
      if (projectSessionId !== completionTarget?.projectSessionId) throw unavailable();
      if (!integer(checkpointIndex) || checkpointIndex < 0
          || !integer(count) || count < 2 || count > 8) throw input();
      const budget = variantBudgetOf(args.budget);
      const baseKey = args.baseKey ?? variantBaseKey(runId, checkpointIndex);
      if (typeof baseKey !== 'string' || !variantKeyPattern.test(baseKey)
          || variantIdempotencyKey(baseKey, 7).length > 128) throw input();
      const { repo, pr } = /** @type {PersistentCompletionTarget} */ (completionTarget);
      const startedAt = emit.enabled ? performance.now() : 0;
      const value = core.tx((db) => {
        const run = core.runOf(db, runId);
        if (run.projectId !== projectSessionId) throw unavailable();
        assertRole(db, run, callerOf(args.participantId, actor), 'editor');
        assertWriter(run, localNodeId);
        const existing = variantRowsOf(db, runId, checkpointIndex);
        if (existing.length) {
          const first = /** @type {PersistentVariantRow} */ (existing[0]);
          if (first.count !== count || first.baseKey !== baseKey
              || !sameVariantBudget(first.budget, budget)) {
            throw fail('E_CONFLICT', 'This checkpoint already spawned variants with a different shape.');
          }
        }
        const alreadySpawned = existing.length === count;
        /** @type {Array<{ index: number, idempotencyKey: string, followupId: string, created: boolean, budget: VariantBudget, exhausted: boolean }>} */
        const variants = [];
        let anyCreated = false;
        for (let index = 0; index < count; index += 1) {
          const idempotencyKey = variantIdempotencyKey(baseKey, index);
          const followupId = hash([projectSessionId, { idempotencyKey }]);
          const followup = recordOf(db.followups, followupId);
          if (followup && (followup.runId !== runId || followup.repo !== repo || followup.pr !== pr)) {
            throw fail('E_CONFLICT', 'The variant follow-up is already bound to another run or target.');
          }
          let created = false;
          if (!followup) {
            db.followups[followupId] = /** @type {PersistentFollowup} */ ({ id: followupId, runId, projectSessionId, repo, pr, idempotencyKey });
            created = true;
          }
          const row = recordOf(db.variants, followupId);
          if (!row) {
            db.variants[followupId] = { id: followupId, runId, checkpointIndex, index, count,
              baseKey, idempotencyKey, projectSessionId, budget: { ...budget }, spawnedAt: now() };
            created = true;
          } else if (row.runId !== runId || row.checkpointIndex !== checkpointIndex || row.index !== index) {
            throw fail('E_CONFLICT', 'The variant follow-up is already bound to another checkpoint or index.');
          }
          anyCreated ||= created;
          variants.push({ index, idempotencyKey, followupId, created, budget: { ...budget },
            exhausted: Boolean(row?.exhaustedAt) });
        }
        return { value: { runId, checkpointIndex, count, baseKey, alreadySpawned, variants },
          changed: anyCreated };
      });
      const resolved = value.variants.map((variant) => ({
        ...variant,
        sessionId: findRackSession
          ? findRackSession(projectSessionId, variant.idempotencyKey, variant.followupId) ?? null
          : null,
      }));
      if (emit.enabled) {
        for (const variant of resolved) {
          emit('run.variant_spawned', { runId, projectSessionId,
            ...(variant.sessionId ? { sessionId: variant.sessionId } : {}),
            followupId: variant.followupId, outcome: variant.created ? 'created' : 'reused',
            attributes: { checkpointIndex, variantIndex: variant.index, variantCount: count,
              created: variant.created } }, startedAt);
        }
      }
      return { ...value, variants: resolved };
    },
    /** @param {ListVariantsArgs} args */
    listVariants(args) {
      fields(args, ['runId', 'checkpointIndex']);
      const { runId, checkpointIndex } = args;
      assertUuid(runId);
      if (!integer(checkpointIndex) || checkpointIndex < 0) throw input();
      const { variants, selection } = core.tx((db) => {
        const run = core.runOf(db, runId);
        return { value: {
          variants: variantRowsOf(db, runId, checkpointIndex).map((row) => ({ ...row, budget: { ...row.budget } })),
          selection: variantSelectionOf(db, runId, checkpointIndex) ? { ...variantSelectionOf(db, runId, checkpointIndex) } : null,
        }, projectSessionId: run.projectId };
      });
      return {
        runId, checkpointIndex,
        variants: variants.map((row) => ({
          index: row.index, followupId: row.id, idempotencyKey: row.idempotencyKey,
          checkpointIndex: row.checkpointIndex, count: row.count, baseKey: row.baseKey,
          budget: row.budget, spawnedAt: row.spawnedAt,
          exhausted: Boolean(row.exhaustedAt),
          ...(row.exhaustedAt ? { exhaustedAt: row.exhaustedAt, exhaustReason: row.exhaustReason } : {}),
          sessionId: findRackSession
            ? findRackSession(row.projectSessionId, row.idempotencyKey, row.id) ?? null
            : null,
        })),
        selection,
      };
    },
    // Authoritative budget claim: recorded only when the observed counts
    // actually exceed the stored budget (turns first, then wall-clock).
    // Idempotent: replaying returns the stored marking; within budget is a
    // no-op that records nothing. First marking emits run.variant_exhausted.
    /** @param {MarkVariantExhaustedArgs} args */
    markVariantExhausted(args) {
      fields(args, ['runId', 'projectSessionId', 'checkpointIndex', 'index', 'turnCount', 'wallMs'],
        ['runId', 'projectSessionId', 'checkpointIndex', 'index']);
      const { runId, projectSessionId, checkpointIndex, index, turnCount, wallMs } = args;
      assertUuid(runId);
      if (projectSessionId !== completionTarget?.projectSessionId) throw unavailable();
      if (!integer(checkpointIndex) || checkpointIndex < 0
          || !integer(index) || index < 0 || index > 7
          || (turnCount !== undefined && (!integer(turnCount) || turnCount < 0))
          || (wallMs !== undefined && (!integer(wallMs) || wallMs < 0))) throw input();
      const startedAt = emit.enabled ? performance.now() : 0;
      /** @type {{ followupId: string, reason: string }|undefined} */
      let marking;
      const value = core.tx(/** @type {(db: PersistentDb) => { value: MarkVariantExhaustedResult, changed?: boolean }} */ ((db) => {
        const run = core.runOf(db, runId);
        if (run.projectId !== projectSessionId) throw unavailable();
        const row = variantRowsOf(db, runId, checkpointIndex).find((r) => r.index === index);
        if (!row) throw unavailable();
        if (row.exhaustedAt) {
          return { value: { exhausted: true, alreadyExhausted: true, index, checkpointIndex,
            exhaustReason: row.exhaustReason } };
        }
        const budget = /** @type {VariantBudget} */ (row.budget ?? {});
        const reason = budget.maxTurns != null && turnCount != null && turnCount > budget.maxTurns
          ? 'turns'
          : budget.maxWallMs != null && wallMs != null && wallMs > budget.maxWallMs ? 'wall-clock' : null;
        if (!reason) return { value: { exhausted: false, alreadyExhausted: false, index, checkpointIndex } };
        row.exhaustedAt = now();
        row.exhaustReason = reason;
        if (turnCount != null) row.exhaustedTurnCount = turnCount;
        if (wallMs != null) row.exhaustedWallMs = wallMs;
        marking = { followupId: row.id, reason };
        return { value: { exhausted: true, alreadyExhausted: false, index, checkpointIndex,
          exhaustReason: reason,
          ...(turnCount != null ? { turnCount } : {}), ...(wallMs != null ? { wallMs } : {}) },
          changed: true };
      }));
      if (emit.enabled && marking) {
        emit('run.variant_exhausted', { runId, projectSessionId, followupId: marking.followupId,
          outcome: 'exhausted',
          attributes: { checkpointIndex, variantIndex: index, exhaustReason: marking.reason,
            ...(turnCount != null ? { turnCount } : {}), ...(wallMs != null ? { wallMs } : {}) } }, startedAt);
      }
      return value;
    },
    // Send guard threaded into delegation.send: only tracked variant
    // follow-ups are checked; every other session (followupId undefined or a
    // plain delegation/send-turn row) passes untouched.
    /** @param {unknown} followupId @returns {boolean} */
    assertVariantSendable(followupId) {
      if (typeof followupId !== 'string') return true;
      return core.tx((db) => {
        const row = recordOf(db.variants, followupId);
        if (row?.exhaustedAt) {
          throw fail('E_BUDGET_EXHAUSTED', 'This variant exhausted its budget and cannot receive further turns.');
        }
        return { value: true };
      });
    },
    // One-time winner claim (operations-table pattern of acceptDecision):
    // key hash(['variant-select', runId, checkpointIndex]); identical replay
    // returns the same winner, a different winner is E_CONFLICT, and an
    // exhausted variant can never be selected. Emits only on first claim.
    /** @param {SelectVariantArgs} args */
    selectVariant(args) {
      fields(args, ['runId', 'projectSessionId', 'checkpointIndex', 'winnerIndex', 'participantId'],
        ['runId', 'projectSessionId', 'checkpointIndex', 'winnerIndex']);
      const { runId, projectSessionId, checkpointIndex, winnerIndex } = args;
      assertUuid(runId);
      if (projectSessionId !== completionTarget?.projectSessionId) throw unavailable();
      if (!integer(checkpointIndex) || checkpointIndex < 0
          || !integer(winnerIndex) || winnerIndex < 0 || winnerIndex > 7) throw input();
      const startedAt = emit.enabled ? performance.now() : 0;
      /** @type {{ winnerIndex: number, followupId: string, checkpointIndex: number, selectedAt: string }|undefined} */
      let claimed;
      const value = core.tx((db) => {
        const run = core.runOf(db, runId);
        if (run.projectId !== projectSessionId) throw unavailable();
        // Variant selection is a coordinator claim: role + live-holder gate.
        const caller = callerOf(args.participantId, actor);
        assertRole(db, run, caller, 'coordinator');
        assertHolder(db, run, caller, Date.parse(now()), localNodeId);
        assertWriter(run, localNodeId);
        const rows = variantRowsOf(db, runId, checkpointIndex);
        if (!rows.length) throw unavailable();
        const winner = rows.find((r) => r.index === winnerIndex);
        if (!winner) throw input();
        if (winner.exhaustedAt) {
          throw fail('E_BUDGET_EXHAUSTED', 'An exhausted variant cannot be selected.');
        }
        const key = hash(['variant-select', runId, checkpointIndex]);
        const fingerprint = hash([winnerIndex, winner.id]);
        const old = recordOf(db.operations, key);
        if (old) {
          if (old.fingerprint !== fingerprint) {
            throw fail('E_CONFLICT', 'A different variant was already selected for this checkpoint.');
          }
          return { value: { ...old.value, alreadySelected: true } };
        }
        const selection = { winnerIndex, followupId: winner.id, checkpointIndex, selectedAt: now() };
        db.operations[key] = { fingerprint, value: selection };
        claimed = selection;
        return { value: { ...selection, alreadySelected: false }, changed: true };
      });
      if (emit.enabled && claimed) {
        emit('run.variant_selected', { runId, projectSessionId, followupId: claimed.followupId,
          outcome: 'selected',
          attributes: { checkpointIndex, winnerIndex, created: true } }, startedAt);
      }
      return value;
    },
    /** @param {FollowArgs} args @returns {{ followupId: string }} */
    follow(args) {
      fields(args, ['runId', 'sessionId', 'messageId']);
      if (!observeOpenCode) throw fail('E_POLICY', 'OpenCode observation is not configured.');
      const { runId, sessionId, messageId } = args;
      if (typeof sessionId !== 'string' || !openCodeSessionId.test(sessionId)
        || typeof messageId !== 'string' || !openCodeMessageId.test(messageId)) throw input();
      return registerFollowup(runId, { sessionId, messageId },
        { name: 'run.followup_registered', sessionId, messageId });
    },
    /** @param {Record<string, unknown>} [args] */
    followups(args = {}) {
      fields(args, []);
      if (!completionTarget) throw fail('E_POLICY', 'The local profile has no follow-up target.');
      const { projectSessionId, repo, pr } = completionTarget;
      authorize(projectSessionId);
      const rows = core.tx((db) => ({ value: Object.values(db.followups).filter((row) =>
        row.projectSessionId === projectSessionId && row.repo === repo && row.pr === pr
        && (!row.eventId || completionTarget.wakeOnMessages === true)) }));
      // Destination reporting (connectors slice, additive): the listing
      // names the delivery connector id (default 'github' for pre-connector
      // profiles) per row and on the target, so operators/agents can see
      // WHERE a follow-up will be delivered. connectorOptions (e.g. a
      // webhook URL) are deliberately stripped here: this listing is an
      // agent-facing surface and destinations are operator plumbing —
      // agents see the connector id, never URLs or credentials.
      const connector = completionTarget.connector ?? 'github';
      const targets = rows.map(({ id, runId, idempotencyKey, sessionId, messageId, turn, eventId }) => {
        if (eventId) return { id, runId, projectSessionId, eventId, connector };
        const resolved = idempotencyKey ? (/** @type {(projectSessionId: string, idempotencyKey: string, followupId: string) => string|null|undefined} */ (findRackSession))(projectSessionId, idempotencyKey, id) : sessionId;
        return { id, runId, projectSessionId, connector, sessionId: resolved ?? null,
          ...(messageId ? { messageId } : { turn: turn ?? 1 }) };
      });
      const { connectorOptions: _stripped, ...listingTarget } = completionTarget;
      return { target: { ...listingTarget, connector }, targets };
    },
    /**
     * @param {OpenArgs} args
     * @param {string|undefined} operation
     */
    open(args, operation) {
      fields(args, ['projectSessionId', 'priority', 'wake', 'budget'], ['projectSessionId']);
      const { projectSessionId } = args;
      assertUuid(projectSessionId);
      authorize(projectSessionId);
      // Scheduler seed (additive, validated at open time with field-named
      // errors): honored on creation; an operation-id replay returns the
      // existing run under the existing once() semantics (use
      // setSchedulerConfig to seed a run that already exists).
      const config = (args.priority !== undefined || args.wake !== undefined)
        ? normalizeSchedulerConfig({ priority: args.priority, wake: args.wake }) : null;
      // Budget seed: explicit arg wins; otherwise the per-project default
      // injected at construction (connector settings.defaultBudget).
      const budget = args.budget !== undefined
        ? normalizeBudget(args.budget) : { ...defaultRunBudget };
      return core.tx((db) => core.once(db, projectSessionId, 'open', operation, [], () => {
        const runId = randomUUID();
        /** @type {PersistentRun} */
        const run = { id: runId, projectId: projectSessionId, events: [], createdAt: now() };
        seedWriter(run, localNodeId);
        if (config) run.schedulerConfig = { priority: config.priority, wake: config.wake };
        if (hasBudget(budget)) run.budget = { ...budget };
        db.runs[runId] = run;
        return { value: { runId }, changed: true };
      }));
    },
    /** @param {import('./runs/scheduler-methods.mjs').ListSchedulerRunsArgs} args @returns {import('./runs/scheduler-methods.mjs').ListSchedulerRunsResult} */
    listSchedulerRuns(args) { return schedulerMethods.listSchedulerRuns(args); },
    /** @param {import('./runs/scheduler-methods.mjs').SetSchedulerConfigArgs} args @returns {import('./runs/scheduler-methods.mjs').SetSchedulerConfigResult} */
    setSchedulerConfig(args) { return schedulerMethods.setSchedulerConfig(args); },
    // --- Per-run budgets (COST-BUDGETS). budgetState is a live derivation
    // from journal receipts (see budgetStateOf); setBudget is coordinator+
    // with the holder gate (mirror setSchedulerConfig) and is the resume op:
    // a raise that no longer exhausts clears budgetPause + appends the
    // resume event in the same tx. markBudgetPaused is the supervisor's
    // first-marking claim (idempotent; no-op within budget).
    /** @param {RunIdArgs} args @returns {import('./runs/spend-marking.mjs').BudgetState} */
    budgetState(args) {
      fields(args, ['runId'], ['runId']);
      assertUuid(args.runId);
      return core.tx((db) => ({ value: budgetStateOf(db, core.runOf(db, args.runId), now) }));
    },
    /** @param {SetBudgetArgs} args */
    setBudget(args) {
      fields(args, ['runId', 'budget', 'participantId'], ['runId', 'budget']);
      assertUuid(args.runId);
      const budget = normalizeBudget(args.budget);
      const caller = callerOf(args.participantId, actor);
      const startedAt = emit.enabled ? performance.now() : 0;
      /** @type {{ reason: string|null, projectSessionId: string }|undefined} */
      let resumedInfo;
      const value = core.tx((db) => {
        const run = core.runOf(db, args.runId);
        assertRole(db, run, caller, 'coordinator');
        assertHolder(db, run, caller, Date.parse(now()), localNodeId);
        assertWriter(run, localNodeId);
        const changedBudget = JSON.stringify(run.budget ?? {}) !== JSON.stringify(budget);
        const previousReason = run.budgetPause?.reason ?? null;
        const next = changedBudget ? budget : (run.budget ?? {});
        if (hasBudget(next)) run.budget = { ...next }; else delete run.budget;
        let view = budgetStateOf(db, run, now);
        let resumed = false;
        let changed = changedBudget;
        if (run.budgetPause && !view.exhausted) {
          delete run.budgetPause;
          core.append(db, run, { source: 'participant', to: 'coordinator',
            text: `budget:resumed:${previousReason ?? 'turns'}` });
          resumed = true;
          changed = true;
          resumedInfo = { reason: previousReason, projectSessionId: run.projectId };
          view = budgetStateOf(db, run, now);
        }
        return { value: { resumed, ...view }, changed };
      });
      if (emit.enabled && resumedInfo) {
        emit('budget.resumed', { runId: args.runId, projectSessionId: resumedInfo.projectSessionId,
          outcome: 'resumed',
          attributes: { ...(resumedInfo.reason ? { dimension: resumedInfo.reason } : {}) } }, startedAt);
      }
      return value;
    },
    /** @param {MarkBudgetPausedArgs} args */
    markBudgetPaused(args) {
      fields(args, ['runId', 'projectSessionId'], ['runId']);
      assertUuid(args.runId);
      if (args.projectSessionId !== undefined) assertUuid(args.projectSessionId);
      const startedAt = emit.enabled ? performance.now() : 0;
      /** @type {import('./runs/spend-marking.mjs').BudgetMarking|null|undefined} */
      let marking;
      const value = core.tx((db) => {
        const run = core.runOf(db, args.runId);
        if (args.projectSessionId !== undefined && run.projectId !== args.projectSessionId) throw unavailable();
        const view = budgetStateOf(db, run, now);
        if (!view.exhausted) {
          return { value: { ...view, paused: view.paused, alreadyPaused: view.paused } };
        }
        marking = markBudgetPausedInTx(db, run, view, now, appendForSpend);
        const after = budgetStateOf(db, run, now);
        return { value: { ...after, alreadyPaused: !marking }, changed: Boolean(marking) };
      });
      emitBudgetMarking(marking ?? null, startedAt, emit);
      return value;
    },
    // --- Durable operator halt (RACK-DASHBOARD §7.12): an additive `halted`
    // field on the run record ({at, by, reason?}), absent = not halted (the
    // lazy-migration pattern of schedulerConfig/budgetPause: runs opened
    // before this slice read back unhalted with no write). Halting stops
    // mission ADVANCEMENT only: the supervisor pass/peek report state
    // 'halted' and delegate/publish/select nothing, while the journal,
    // receipts and hub sessions are untouched (hub sessions are the hub's
    // domain — this is not a process kill). Resume deletes the field and
    // appends the counterpart journal event in the same tx. Authorization
    // mirrors setBudget/setSchedulerConfig: coordinator+ with the holder
    // gate (legacy mode — no grants — passes for any project-authorized
    // caller, per the transitional rule in roleOf).
    /** @param {RunIdArgs} args @returns {import('./runs/halt-view.mjs').HaltView} */
    haltState(args) {
      fields(args, ['runId'], ['runId']);
      assertUuid(args.runId);
      return core.tx((db) => ({ value: haltViewOf(core.runOf(db, args.runId)) }));
    },
    /** @param {SetHaltedArgs} args */
    setHalted(args) {
      fields(args, ['runId', 'halted', 'participantId', 'reason'], ['runId', 'halted']);
      assertUuid(args.runId);
      if (typeof args.halted !== 'boolean') throw input();
      /** @type {string|undefined} */
      let reason;
      if (args.reason !== undefined) {
        if (typeof args.reason !== 'string' || !args.reason.trim() || args.reason.length > 256
            || /[\u0000-\u001f\u007f]/.test(args.reason)) throw input();
        reason = args.reason.trim();
      }
      const caller = callerOf(args.participantId, actor);
      const startedAt = emit.enabled ? performance.now() : 0;
      let transition = null;
      const value = core.tx((db) => {
        const run = core.runOf(db, args.runId);
        assertRole(db, run, caller, 'coordinator');
        assertHolder(db, run, caller, Date.parse(now()), localNodeId);
        assertWriter(run, localNodeId);
        if (Boolean(run.halted) === args.halted) {
          return { value: { ...haltViewOf(run), changed: false } };
        }
        if (args.halted) {
          run.halted = { at: now(), by: effectiveOf(caller), ...(reason ? { reason } : {}) };
          core.append(db, run, { source: 'participant', to: 'coordinator',
            text: `run:halted:${reason ?? 'operator'}` });
        } else {
          const previousReason = run.halted?.reason;
          delete run.halted;
          core.append(db, run, { source: 'participant', to: 'coordinator',
            text: `run:resumed:${previousReason ?? 'operator'}` });
        }
        transition = { projectSessionId: run.projectId };
        return { value: { ...haltViewOf(run), changed: true }, changed: true };
      });
      if (emit.enabled && transition) {
        emit(args.halted ? 'run.halted' : 'run.resumed', { runId: args.runId,
          projectSessionId: (/** @type {{ projectSessionId: string }} */ (transition)).projectSessionId,
          outcome: args.halted ? 'halted' : 'resumed',
          attributes: { halted: args.halted } }, startedAt);
      }
      return value;
    },
    // Dispatch guard threaded into delegation delegate/send (the
    // assertVariantSendable pattern): only followups bound to a budgeted run
    // are checked. Within budget (or no budget) passes untouched — normal
    // delegations are never double-gated by the spend policy. Exhausted
    // runs pause durably (first marking) and refuse with E_BUDGET_EXHAUSTED
    // before any hub call; the delegation reservation stays retryable.
    /** @param {unknown} followupId @returns {boolean} */
    assertBudgetSpendable(followupId) {
      if (typeof followupId !== 'string') return true;
      const startedAt = emit.enabled ? performance.now() : 0;
      /** @type {import('./runs/spend-marking.mjs').BudgetMarking|null|undefined} */
      let marking;
      /** @type {{ allowed: true } | { allowed: false, reason: string|null, runId: string, projectSessionId: string }} */
      let result;
      try {
        result = core.tx(/** @type {(db: PersistentDb) => { value: AssertBudgetSpendableResult, changed?: boolean }} */ ((db) => {
          const followup = recordOf(db.followups, followupId);
          if (!followup?.runId) return { value: { allowed: true } };
          const run = recordOf(db.runs, followup.runId);
          if (!run || !hasBudget(run.budget)) return { value: { allowed: true } };
          const view = budgetStateOf(db, run, now);
          if (!view.exhausted) return { value: { allowed: true } };
          marking = markBudgetPausedInTx(db, run, view, now, appendForSpend);
          return { value: { allowed: false, reason: view.exhaustReason, runId: run.id,
            projectSessionId: run.projectId }, changed: Boolean(marking) };
        }));
      } catch (err) {
        const coded = /** @type {CodedError} */ (err);
        if (coded.code === 'E_NOT_FOUND' || coded.code === 'E_SCOPE') return true;
        throw err;
      }
      emitBudgetMarking(marking ?? null, startedAt, emit);
      if (result.allowed) return true;
      const decision = evaluateSafetyPolicy({
        kind: 'spend', runId: result.runId, projectSessionId: result.projectSessionId,
      });
      const err = /** @type {CodedError & { safetyReasons?: string[], safetyDecision?: import('./safety-policy.mjs').SafetyDecision }} */ (fail('E_BUDGET_EXHAUSTED',
        `Run budget exhausted (${result.reason}); raise the budget to resume.`));
      err.safetyReasons = [...decision.reasons];
      err.safetyDecision = decision;
      throw err;
    },
    // --- Exact-hash semantic cache (see budget.mjs note). Rows live in the
    // additive semanticCache table; a hit requires the original receipt to
    // still be terminal completed/exit 0 and, when an artifact ref was
    // recorded, the caller-verified artifactHash to match it. Failures are
    // never stored (store returns cached:false, no write).
    /** @param {LookupSemanticCacheArgs} args @returns {LookupSemanticCacheResult} */
    lookupSemanticCache(args) {
      fields(args, ['projectSessionId', 'task', 'access', 'role', 'artifactHash'],
        ['projectSessionId', 'task', 'access', 'role']);
      const { projectSessionId, task, access, role } = args;
      assertUuid(projectSessionId);
      if (!['plan', 'implement', 'review'].includes(role)
          || !['read-only', 'workspace-write'].includes(access)
          || (role === 'review' && access !== 'read-only')
          || typeof task !== 'string' || !task.trim() || task.length > 12000
          || (args.artifactHash !== undefined
            && (typeof args.artifactHash !== 'string' || !sha256Hex.test(args.artifactHash)))) throw input();
      authorize(projectSessionId);
      const key = semanticCacheKey({ projectSessionId, task, access, role });
      const startedAt = emit.enabled ? performance.now() : 0;
      /** @type {{ hit: boolean, reason?: string, runId?: string }|undefined} */
      let emitInfo;
      const value = core.tx(/** @type {(db: PersistentDb) => { value: LookupSemanticCacheResult, changed?: boolean }} */ ((db) => {
        const row = recordOf(db.semanticCache, key);
        /** @param {string} reason @returns {{ value: { hit: boolean, key: string, reason: string } }} */
        const miss = (reason) => {
          emitInfo = { hit: false, reason };
          return { value: { hit: false, key, reason } };
        };
        if (!row || row.projectSessionId !== projectSessionId) return miss('absent');
        if (row.expiresAt && Date.parse(now()) > Date.parse(row.expiresAt)) return miss('expired');
        const event = recordOf(db.events, row.eventId);
        const receipt = event?.receipt;
        if (!event || event.runId !== row.runId || event.view?.source !== 'runtime' || !receipt
            || receipt.status !== 'completed' || receipt.exitCode !== 0) return miss('receipt-not-successful');
        if (row.artifactRef && args.artifactHash !== row.artifactRef) return miss('artifact-mismatch');
        emitInfo = { hit: true, runId: row.runId };
        return { value: { hit: true, key, eventId: row.eventId, runId: row.runId,
          receiptEventId: row.eventId, artifactRef: row.artifactRef ?? null,
          expiresAt: row.expiresAt ?? null } };
      }));
      if (emit.enabled && emitInfo) {
        emit(emitInfo.hit ? 'cache.hit' : 'cache.miss', {
          ...(emitInfo.runId ? { runId: emitInfo.runId } : {}), projectSessionId,
          ...(emitInfo.hit && 'eventId' in value ? { eventId: value.eventId } : {}),
          outcome: emitInfo.hit ? 'hit' : 'miss',
          attributes: { cacheKey: key } }, startedAt);
      }
      return value;
    },
    /** @param {StoreSemanticCacheArgs} args @returns {StoreSemanticCacheResult} */
    storeSemanticCache(args) {
      fields(args, ['projectSessionId', 'task', 'access', 'role', 'eventId', 'artifactHash', 'ttlMs'],
        ['projectSessionId', 'task', 'access', 'role', 'eventId']);
      const { projectSessionId, task, access, role } = args;
      assertUuid(projectSessionId);
      assertUuid(args.eventId);
      if (!['plan', 'implement', 'review'].includes(role)
          || !['read-only', 'workspace-write'].includes(access)
          || (role === 'review' && access !== 'read-only')
          || typeof task !== 'string' || !task.trim() || task.length > 12000
          || (args.artifactHash !== undefined
            && (typeof args.artifactHash !== 'string' || !sha256Hex.test(args.artifactHash)))
          || (args.ttlMs !== undefined && (!integer(args.ttlMs) || args.ttlMs < 1))) throw input();
      const key = semanticCacheKey({ projectSessionId, task, access, role });
      return core.tx(/** @type {(db: PersistentDb) => { value: StoreSemanticCacheResult, changed?: boolean }} */ ((db) => {
        const event = recordOf(db.events, args.eventId);
        if (!event) throw unavailable();
        const run = core.runOf(db, event.runId);
        if (run.projectId !== projectSessionId) throw unavailable();
        const receipt = event.receipt;
        if (event.view?.source !== 'runtime' || !receipt
            || receipt.status !== 'completed' || receipt.exitCode !== 0) {
          return { value: { cached: false, key, reason: 'receipt-not-successful' } };
        }
        const atMs = Date.parse(now());
        const row = {
          key, projectSessionId, runId: run.id, eventId: args.eventId,
          artifactRef: args.artifactHash ?? null,
          cachedAt: now(),
          expiresAt: args.ttlMs !== undefined ? new Date(atMs + args.ttlMs).toISOString() : null,
        };
        db.semanticCache[key] = row;
        return { value: { cached: true, key, eventId: args.eventId, runId: run.id,
          artifactRef: row.artifactRef, expiresAt: row.expiresAt }, changed: true };
      }));
    },
    /** @param {import('./runs/scheduler-methods.mjs').UpdateSchedulerStateArgs} args @returns {import('./runs/scheduler-methods.mjs').UpdateSchedulerStateResult} */
    updateSchedulerState(args) { return schedulerMethods.updateSchedulerState(args); },
    // --- Multiplayer: presence / grants / takeover (see slice note above).
    // Presence rows are ephemeral-by-TTL (PRESENCE_TTL_MS=60s, expiry from the
    // injected now()) and live in this store's `presence` table; expiry is
    // lazy — reads/writes prune expired rows for the project and emit the
    // expiry transition exactly once (the row is gone afterwards). Meta is a
    // closed {clientName?, cursor?} display bag: cursor is an opaque bounded
    // token surfaced verbatim, clientName is redacted like other strings.
    // Shared mission state needs no new engine: it is this same journal.
    /** @param {HeartbeatPresenceArgs} args */
    heartbeatPresence(args) {
      fields(args, ['participantId', 'projectSessionId', 'runId', 'role', 'meta'], ['projectSessionId']);
      const { projectSessionId } = args;
      assertUuid(projectSessionId);
      if (args.runId !== undefined) assertUuid(args.runId);
      if (args.role !== undefined && !RUN_ROLES.includes(args.role)) throw input();
      /** @type {{ clientName?: string, cursor?: string }|undefined} */
      let meta;
      if (args.meta !== undefined) {
        const bag = args.meta;
        if (!bag || typeof bag !== 'object' || Array.isArray(bag)
            || Object.keys(bag).some((key) => !['clientName', 'cursor'].includes(key))) throw input();
        meta = {};
        if (bag.clientName !== undefined) {
          if (typeof bag.clientName !== 'string' || !bag.clientName.trim() || bag.clientName.length > 128
              || /[\u0000-\u001f\u007f]/.test(bag.clientName)) throw input();
          meta.clientName = redactSecrets(bag.clientName.trim());
        }
        if (bag.cursor !== undefined) {
          if (typeof bag.cursor !== 'string' || !token.test(bag.cursor)) throw input();
          meta.cursor = bag.cursor;
        }
      }
      const caller = callerOf(args.participantId, actor);
      const effective = effectiveOf(caller);
      if (!effective) throw input();
      authorize(projectSessionId); // write: foreign project fails typed, like runs
      const startedAt = emit.enabled ? performance.now() : 0;
      /** @type {PresenceRow[]} */
      const expired = [];
      let firstSeen = false;
      const value = core.tx((db) => {
        if (args.runId !== undefined) {
          const run = core.runOf(db, args.runId);
          if (run.projectId !== projectSessionId) throw unavailable();
        }
        const at = now();
        prunePresence(db, projectSessionId, Date.parse(at), expired);
        const key = hash(['presence', projectSessionId, effective, args.runId ?? null]);
        const old = recordOf(db.presence, key);
        firstSeen = !old; // absent, or pruned as expired above (emitted below)
        const metaValue = meta ?? old?.meta;
        const row = {
          participantId: caller.claimed ?? old?.participantId ?? effective,
          effectiveParticipantId: effective, actor: caller.actor,
          selfAsserted: caller.selfAsserted,
          projectSessionId, runId: args.runId ?? null,
          role: args.role ?? old?.role ?? null, lastSeenAt: at,
          ...(metaValue ? { meta: { ...metaValue } } : {}),
        };
        db.presence[key] = row;
        return { value: { ...presenceView(row), firstSeen }, changed: true };
      });
      if (emit.enabled) {
        for (const row of expired) {
          emit('presence.heartbeat', { projectSessionId, ...(row.runId ? { runId: row.runId } : {}),
            outcome: 'expired',
            attributes: { participantId: row.participantId, effectiveParticipantId: row.effectiveParticipantId } }, startedAt);
        }
        if (firstSeen) {
          emit('presence.heartbeat', { projectSessionId, ...(args.runId ? { runId: args.runId } : {}),
            outcome: 'first-seen',
            attributes: { participantId: value.participantId, effectiveParticipantId: effective } }, startedAt);
        }
      }
      return value;
    },
    // Read: foreign/unknown project or run reports evidence-style
    // unavailable with no rows. Only rows inside the TTL are returned;
    // project-scoped rows (runId null) are visible beside run-scoped ones.
    /** @param {ListPresenceArgs} args */
    listPresence(args) {
      fields(args, ['projectSessionId', 'runId'], ['projectSessionId']);
      const { projectSessionId, runId } = args;
      assertUuid(projectSessionId);
      if (runId !== undefined) assertUuid(runId);
      const none = { state: 'unavailable', projectSessionId, runId: runId ?? null, participants: [] };
      if (!authorizeProjectOrNull(projectSessionId)) return none;
      if (runId !== undefined) {
        /** @type {PersistentRun} */
        let run;
        try { run = core.tx((db) => ({ value: core.runOf(db, runId) })); }
        catch (err) {
          const coded = /** @type {CodedError} */ (err);
          if (['E_NOT_FOUND', 'E_SCOPE'].includes(coded.code)) return none;
          throw err;
        }
        if (run.projectId !== projectSessionId) return none;
      }
      const startedAt = emit.enabled ? performance.now() : 0;
      /** @type {PresenceRow[]} */
      const expired = [];
      const value = core.tx((db) => {
        prunePresence(db, projectSessionId, Date.parse(now()), expired);
        const participants = Object.values(db.presence)
          .filter((row) => row.projectSessionId === projectSessionId
            && (runId === undefined || row.runId === runId || row.runId === null))
          .sort((a, b) => String(a.effectiveParticipantId).localeCompare(String(b.effectiveParticipantId))
            || String(a.runId ?? '').localeCompare(String(b.runId ?? '')))
          .map(presenceView);
        return { value: { state: 'found', projectSessionId, runId: runId ?? null, participants },
          changed: expired.length > 0 };
      });
      if (emit.enabled) {
        for (const row of expired) {
          emit('presence.heartbeat', { projectSessionId, ...(row.runId ? { runId: row.runId } : {}),
            outcome: 'expired',
            attributes: { participantId: row.participantId, effectiveParticipantId: row.effectiveParticipantId } }, startedAt);
        }
      }
      return value;
    },
    // Per-run role grant. Bootstrap: with no grants for the run (legacy
    // mode) any project-authorized, identified grantor may grant, and the act
    // seeds the grantor as owner (a self-grant must therefore ask for owner).
    // Afterwards only owners grant/revoke. Re-granting the same role changes
    // nothing (created:false, no write). The granted participantId is the
    // EFFECTIVE id (session actor when bound), never a display claim.
    /**
     * @param {GrantRunArgs} args
     * @param {string|undefined} operation
     */
    grantRun(args, operation) {
      fields(args, ['runId', 'participantId', 'role', 'byParticipantId'], ['runId', 'participantId', 'role']);
      const { runId, participantId, role } = args;
      assertUuid(runId);
      if (typeof participantId !== 'string' || !token.test(participantId)
          || !RUN_ROLES.includes(role)) throw input();
      const caller = callerOf(args.byParticipantId, actor);
      const startedAt = emit.enabled ? performance.now() : 0;
      /** @type {{ runId: string, projectSessionId: string, participantId: string, role: RunRole, grantedBy: string|null, created: boolean, seededOwner: boolean }|undefined} */
      let granted;
      const value = core.tx((db) => {
        const run = core.runOf(db, runId);
        return core.once(db, runId, 'grant', operation, [participantId, role, caller.id ?? caller.claimed ?? null], () => {
          const grants = grantsOf(db, runId);
          let seededOwner = false;
          if (!grants.length) {
            if (!caller.id) throw fail('E_POLICY', 'Granting a role requires an identified caller participant.');
            if (participantId === caller.id && role !== 'owner') {
              throw fail('E_CONFLICT', 'The first grant seeds its grantor as owner; grant yourself owner first.');
            }
            seededOwner = true;
          } else {
            const mine = caller.id ? grants.find((row) => row.participantId === caller.id) : undefined;
            if (!mine || mine.role !== 'owner') {
              throw fail('E_FORBIDDEN', 'Only a run owner can grant roles.');
            }
          }
          let created = false;
          let changed = false;
          /**
           * @param {string} pid
           * @param {RunRole} grantRole
           * @returns {void}
           */
          const put = (pid, grantRole) => {
            const key = hash(['grant', runId, pid]);
            const old = recordOf(db.grants, key);
            if (old?.role === grantRole) return;
            db.grants[key] = { id: key, projectSessionId: run.projectId, runId,
              participantId: pid, role: grantRole, grantedBy: caller.id, grantedAt: now() };
            changed = true;
            if (pid === participantId) created = true;
          };
          if (seededOwner && caller.id && participantId !== caller.id) put(caller.id, 'owner');
          put(participantId, role);
          granted = { runId, projectSessionId: run.projectId, participantId, role,
            grantedBy: caller.id, created, seededOwner };
          return { value: { ...granted }, changed };
        });
      });
      if (emit.enabled && granted) {
        emit('run.granted', { runId, projectSessionId: value.projectSessionId, outcome: 'granted',
          attributes: { participantId, role, grantedBy: granted.grantedBy ?? undefined, created: granted.created } }, startedAt);
      }
      return value;
    },
    /**
     * @param {RevokeGrantArgs} args
     * @param {string|undefined} operation
     */
    revokeGrant(args, operation) {
      fields(args, ['runId', 'participantId', 'byParticipantId'], ['runId', 'participantId']);
      const { runId, participantId } = args;
      assertUuid(runId);
      if (typeof participantId !== 'string' || !token.test(participantId)) throw input();
      const caller = callerOf(args.byParticipantId, actor);
      const startedAt = emit.enabled ? performance.now() : 0;
      /** @type {{ role: RunRole, projectSessionId: string }|undefined} */
      let revokedInfo;
      const value = core.tx((db) => {
        const run = core.runOf(db, runId);
        return core.once(db, runId, 'revoke', operation, [participantId, caller.id ?? caller.claimed ?? null], () => {
          const grants = grantsOf(db, runId);
          const key = hash(['grant', runId, participantId]);
          const target = recordOf(db.grants, key);
          // Legacy mode has nothing to revoke; enforced mode is owner-only.
          if (!grants.length || !target) {
            return { value: { runId, projectSessionId: run.projectId, participantId,
              role: target?.role ?? null, revoked: false } };
          }
          const mine = caller.id ? grants.find((row) => row.participantId === caller.id) : undefined;
          if (!mine || mine.role !== 'owner') throw fail('E_FORBIDDEN', 'Only a run owner can revoke roles.');
          if (target.role === 'owner' && grants.filter((row) => row.role === 'owner').length === 1) {
            throw fail('E_CONFLICT', 'The last owner of a run cannot be revoked.');
          }
          delete db.grants[key];
          revokedInfo = { role: target.role, projectSessionId: run.projectId };
          return { value: { runId, projectSessionId: run.projectId, participantId,
            role: target.role, revoked: true }, changed: true };
        });
      });
      if (emit.enabled && revokedInfo) {
        emit('run.revoked', { runId, projectSessionId: revokedInfo.projectSessionId, outcome: 'revoked',
          attributes: { participantId, role: revokedInfo.role, grantedBy: caller.id ?? undefined } }, startedAt);
      }
      return value;
    },
    /** @param {RunIdArgs} args */
    listGrants(args) {
      fields(args, ['runId'], ['runId']);
      assertUuid(args.runId);
      return core.tx((db) => {
        const run = core.runOf(db, args.runId);
        return { value: {
          runId: run.id, projectSessionId: run.projectId,
          grants: grantsOf(db, run.id)
            .sort((a, b) => a.participantId.localeCompare(b.participantId))
            .map((row) => ({ participantId: row.participantId, role: row.role,
              grantedBy: row.grantedBy ?? null, grantedAt: row.grantedAt })),
          holder: { holderId: run.holderId ?? null, holderSince: run.holderSince ?? null,
            live: holderLive(db, run, Date.parse(now())) },
        } };
      });
    },
    // CAS takeover of the run's coordinator holder (owner-only in enforced
    // mode; legacy-authorized in legacy mode). Succeeds when there is no
    // holder, the holder has expired by TTL, expectedHolderId matches a live
    // holder, or the caller already is the holder (refresh). A live holder
    // with a missing/mismatched expectedHolderId denies with E_HELD and zero
    // writes (only a denied telemetry event). A transfer appends exactly one
    // participant takeover event (ids in text, to the coordinator) — the
    // inbox view fields stay within the existing event shape.
    /**
     * @param {TakeoverRunArgs} args
     * @param {string|undefined} operation
     */
    takeoverRun(args, operation) {
      fields(args, ['runId', 'participantId', 'expectedHolderId'], ['runId']);
      const { runId } = args;
      assertUuid(runId);
      const expected = args.expectedHolderId ?? null;
      if (expected !== null && (typeof expected !== 'string'
          || (!token.test(expected) && !syncNodeHolderPattern.test(expected)))) throw input();
      const caller = callerOf(args.participantId, actor);
      const effective = effectiveOf(caller);
      if (!effective) throw input();
      const startedAt = emit.enabled ? performance.now() : 0;
      /** @type {{ previousHolderId: string|null, alreadyHolder: boolean, storedHolderId: string, projectSessionId: string }|undefined} */
      let claimed;
      /** @type {{ runId: string, projectSessionId: string, holderId: string, previousHolderId: string|null, holderSince: string, eventId: string|null, alreadyHolder: boolean }} */
      let value;
      try {
        value = core.tx((db) => {
          const run = core.runOf(db, runId);
          return core.once(db, runId, 'takeover', operation, [effective, expected], () => {
            assertRole(db, run, caller, 'owner');
            const at = now();
            const current = run.holderId ?? null;
            const live = current !== null && holderLive(db, run, Date.parse(at));
            const stored = storedHolderId(effective, localNodeId);
            const currentParts = holderParts(current);
            const alreadyHolder = current !== null && currentParts.participantId === effective
              && (currentParts.nodeId === null || localNodeId === null || currentParts.nodeId === localNodeId);
            const allowed = !current || !live || expected === current
              || (alreadyHolder && expected === null);
            if (!allowed) throw heldError(run);
            run.holderId = stored;
            run.holderSince = at;
            /** @type {string|null} */
            let eventId = null;
            if (!alreadyHolder) {
              eventId = core.append(db, run, { source: 'participant', to: 'coordinator',
                text: `takeover:${current ?? '-'}->${stored}` });
            }
            claimed = { previousHolderId: current, alreadyHolder, storedHolderId: stored, projectSessionId: run.projectId };
            return { value: { runId, projectSessionId: run.projectId, holderId: stored,
              previousHolderId: current, holderSince: at, eventId, alreadyHolder }, changed: true };
          });
        });
      } catch (err) {
        const coded = /** @type {CodedError} */ (err);
        if (emit.enabled && coded.code === 'E_HELD') {
          emit('run.takeover_denied', { runId, outcome: 'denied', errorCode: 'E_HELD',
            attributes: { participantId: effective, holderId: coded.holderId ?? undefined,
              previousHolderId: coded.holderId ?? undefined } }, startedAt);
        }
        throw err;
      }
      if (emit.enabled && claimed && !claimed.alreadyHolder) {
        emit('run.takeover_claimed', { runId, projectSessionId: claimed.projectSessionId, outcome: 'claimed',
          attributes: { participantId: effective,
            previousHolderId: claimed.previousHolderId ?? undefined, holderId: claimed.storedHolderId } }, startedAt);
      }
      return value;
    },
    /** @param {InboxArgs} args */
    inbox(args) {
      fields(args, ['runId', 'after', 'limit'], ['runId']);
      const { runId, after, limit = 12 } = args;
      if (!integer(limit) || limit < 1) throw input();
      return core.tx((db) => {
        const run = core.runOf(db, runId);
        const from = position(after, run.id, run.events.length);
        const end = Math.min(run.events.length, from + Math.min(limit, 100));
        return { value: {
          items: run.events.slice(from, end).map((key) => (/** @type {PersistentEventRecord} */ (db.events[key])).view),
          nextCursor: Buffer.from(run.id + ':' + end).toString('base64url'),
          hasMore: end < run.events.length,
        } };
      });
    },
    // --- Time travel (§7.4 smallest honest slice): snapshot + fork over
    // the existing journal. run-snapshots.mjs owns the canonical projection
    // and replay derivation; these store methods own the read/copy under the
    // same tx+lock as every other run mutation. No new store, no new
    // persistence format, and the journal stays append-only: a fork copy is
    // a new run row with remapped event ids (global eventId uniqueness is
    // what keeps evidence/decision lookups unambiguous), never a rewrite of
    // the source. Editing means fork + a corrective participant event on
    // the fork through send/acceptDecision — there is intentionally no
    // replace/edit-history operation.
    // Snapshot is a read (no role gate, like inbox/evidence): full event
    // records up to the cursor, deep-copied so callers cannot mutate the
    // store through the result. stateHash is the run-id-independent
    // canonical projection hash from run-snapshots.mjs, so a fork taken at
    // this cursor hashes identically to this snapshot.
    /** @param {RunSnapshotArgs} args */
    runSnapshot(args) {
      fields(args, ['runId', 'eventId'], ['runId']);
      assertUuid(args.runId);
      if (args.eventId !== undefined) assertUuid(args.eventId);
      return core.tx((db) => {
        const run = core.runOf(db, args.runId);
        let end = run.events.length;
        if (args.eventId !== undefined) {
          const idx = run.events.indexOf(args.eventId);
          if (idx < 0) throw unavailable();
          end = idx + 1;
        }
        const keys = run.events.slice(0, end);
        const events = keys.map((key) => {
          const record = recordOf(db.events, key);
          if (!record) throw fail('E_STATE', 'The run store is invalid.');
          return JSON.parse(JSON.stringify(record));
        });
        return { value: {
          runId: run.id, projectSessionId: run.projectId,
          atEventId: keys.length ? /** @type {string} */ (keys[keys.length - 1]) : null,
          includedEventIds: [...keys],
          stateHash: stateHashOf(events, run.projectId),
          capturedAt: now(), events,
          ...(run.forkedFrom ? { forkedFrom: { ...run.forkedFrom } } : {}),
        } };
      });
    },
    // Fork: new run whose journal is the source prefix up to atEventId with
    // event ids remapped per copy (replyTo remapped with them; receipts
    // copied with binding intact but a fresh receiptId and the new runId).
    // Provenance rides on the run record as forkedFrom {runId, eventId,
    // stateHash, at, eventCount}; the fork's snapshot at birth hashes
    // identically to the source snapshot at the cursor. Grants are carried
    // onto the fork (same roles, so an enforced source cannot be laundered
    // into a legacy fork); the holder claim is not. Mission follow-up rows
    // for the default `mission:<runId>:cp:<i>` keys are re-keyed to the
    // fork run id so a supervisor for the fork sees those checkpoints as
    // launched (their sessions still resolve under the source keys, and
    // delivery records are not copied — see run-snapshots.mjs residuals).
    // Variant rows, custom idempotency keys, attempts, operations, memory
    // index and scheduler state are NOT copied. Authorization: coordinator
    // on the source (legacy mode passes, per the transitional rule) with no
    // holder gate, because the source is not modified; the project is the
    // source project (a mismatched projectSessionId arg is unavailable).
    // Foreign/unknown source fails unavailable before any write.
    /**
     * @param {ForkRunArgs} args
     * @param {string|undefined} operation
     */
    forkRun(args, operation) {
      fields(args, ['sourceRunId', 'atEventId', 'projectSessionId', 'participantId', 'priority', 'wake'],
        ['sourceRunId', 'atEventId']);
      assertUuid(args.sourceRunId);
      assertUuid(args.atEventId);
      if (args.projectSessionId !== undefined) assertUuid(args.projectSessionId);
      const config = (args.priority !== undefined || args.wake !== undefined)
        ? normalizeSchedulerConfig({ priority: args.priority, wake: args.wake }) : null;
      const caller = callerOf(args.participantId, actor);
      const startedAt = emit.enabled ? performance.now() : 0;
      /** @type {{ eventCount: number }|undefined} */
      let createdInfo;
      const value = core.tx((db) => {
        const source = core.runOf(db, args.sourceRunId);
        if (args.projectSessionId !== undefined && args.projectSessionId !== source.projectId) throw unavailable();
        assertRole(db, source, caller, 'coordinator');
        const idx = source.events.indexOf(args.atEventId);
        if (idx < 0) throw unavailable();
        const prefixKeys = source.events.slice(0, idx + 1);
        const prefixRecords = prefixKeys.map((key) => {
          const record = recordOf(db.events, key);
          if (!record) throw fail('E_STATE', 'The run store is invalid.');
          return record;
        });
        const stateHash = stateHashOf(
          prefixRecords.map((r) => JSON.parse(JSON.stringify(r))), source.projectId);
        return core.once(db, args.sourceRunId, 'fork', operation,
          [args.atEventId, args.projectSessionId ?? null,
            caller.id ?? caller.claimed ?? null, config], () => {
            const newRunId = randomUUID();
            /** @type {Map<string, string>} */
            const idMap = new Map();
            /** @type {string[]} */
            const included = [];
            for (const key of prefixKeys) {
              const copy = JSON.parse(JSON.stringify(recordOf(db.events, key)));
              const newId = randomUUID();
              idMap.set(key, newId);
              if (copy.view) {
                copy.view.eventId = newId;
                if (copy.view.replyTo && idMap.has(copy.view.replyTo)) {
                  copy.view.replyTo = idMap.get(copy.view.replyTo);
                }
              }
              copy.runId = newRunId;
              if (copy.receipt) {
                if (Object.hasOwn(copy.receipt, 'runId')) copy.receipt.runId = newRunId;
                if (copy.receipt.receiptId) copy.receipt.receiptId = randomUUID();
              }
              db.events[newId] = copy;
              included.push(newId);
            }
            const forkedFrom = { runId: source.id, eventId: args.atEventId, stateHash,
              at: now(), eventCount: prefixKeys.length };
            /** @type {PersistentRun} */
            const run = { id: newRunId, projectId: source.projectId,
              events: [...included], forkedFrom, createdAt: now() };
            seedWriter(run, localNodeId);
            if (config) run.schedulerConfig = { priority: config.priority, wake: config.wake };
            else if (source.schedulerConfig) {
              run.schedulerConfig = JSON.parse(JSON.stringify(source.schedulerConfig));
            }
            // Budget CONFIG carries to the fork (like grants); a pause record
            // does not — the fork re-derives spend from its copied journal.
            if (source.budget) run.budget = { ...source.budget };
            db.runs[newRunId] = run;
            for (const row of grantsOf(db, source.id)) {
              const key = hash(['grant', newRunId, row.participantId]);
              db.grants[key] = { ...row, id: key, runId: newRunId };
            }
            for (const row of Object.values(db.followups)) {
              if (row.runId !== source.id || typeof row.idempotencyKey !== 'string') continue;
              if (/:v\d+$/.test(row.idempotencyKey)) continue; // variants not copied
              const prefix = `mission:${source.id}:`;
              if (!row.idempotencyKey.startsWith(prefix)) continue; // custom keys not re-keyed
              const newKey = `mission:${newRunId}:${row.idempotencyKey.slice(prefix.length)}`;
              const newFollowupId = hash([source.projectId, { idempotencyKey: newKey }]);
              if (recordOf(db.followups, newFollowupId)) continue;
              db.followups[newFollowupId] = /** @type {PersistentFollowup} */ ({ id: newFollowupId, runId: newRunId,
                projectSessionId: source.projectId, repo: row.repo, pr: row.pr,
                idempotencyKey: newKey });
            }
            createdInfo = { eventCount: prefixKeys.length };
            return { value: { runId: newRunId, sourceRunId: source.id,
              atEventId: args.atEventId, projectSessionId: source.projectId,
              eventCount: prefixKeys.length, includedEventIds: included, stateHash,
              forkedFrom: { ...forkedFrom } }, changed: true };
          });
      });
      if (emit.enabled && createdInfo) {
        emit('run.forked', { runId: value.runId, projectSessionId: value.projectSessionId,
          ...(value.includedEventIds.length
            ? { eventId: /** @type {string} */ (value.includedEventIds[value.includedEventIds.length - 1]) } : {}),
          outcome: 'forked',
          attributes: { sourceRunId: args.sourceRunId, atEventId: args.atEventId,
            eventCount: value.eventCount } }, startedAt);
      }
      return value;
    },
    /** @param {RunIdArgs} args */
    writerState(args) {
      fields(args, ['runId'], ['runId']);
      assertUuid(args.runId);
      return core.tx((db) => {
        const run = core.runOf(db, args.runId);
        const writer = writerOf(run);
        return { value: {
          runId: run.id, projectSessionId: run.projectId,
          writerNodeId: writer.writerNodeId, writeEpoch: writer.writeEpoch,
          nodeId: localNodeId,
          isLocalWriter: localNodeId === null ? null
            : (!writer.writerNodeId || writer.writerNodeId === localNodeId),
        } };
      });
    },
    // Export-side read for run-sync.mjs: everything a sync packet needs
    // beyond the journal snapshot (writer/epoch, createdAt, run config,
    // grants, raw follow-up rows for this run, variant descriptors),
    // deep-copied in one tx. The live holder claim is deliberately NOT
    // carried: presence is local and TTL-bound, unlike journal state.
    /** @param {RunIdArgs} args */
    syncPacketState(args) {
      fields(args, ['runId'], ['runId']);
      assertUuid(args.runId);
      return core.tx((db) => {
        const run = core.runOf(db, args.runId);
        const events = run.events.map((key) => {
          const record = recordOf(db.events, key);
          if (!record) throw fail('E_STATE', 'The run store is invalid.');
          return JSON.parse(JSON.stringify(record));
        });
        /** @type {Map<number, PersistentVariantRow[]>} */
        const variantsByCheckpoint = new Map();
        for (const row of Object.values(db.variants).filter((r) => r.runId === run.id)) {
          const list = variantsByCheckpoint.get(row.checkpointIndex) ?? [];
          list.push(row);
          variantsByCheckpoint.set(row.checkpointIndex, list);
        }
        const variants = [...variantsByCheckpoint.entries()]
          .sort((a, b) => a[0] - b[0])
          .map(([checkpointIndex, rows]) => {
            const sorted = [...rows].sort((a, b) => a.index - b.index);
            const first = /** @type {PersistentVariantRow} */ (sorted[0]);
            const selection = variantSelectionOf(db, run.id, checkpointIndex);
            return {
              checkpointIndex, count: first.count, baseKey: first.baseKey,
              budget: { ...first.budget }, spawnedAt: first.spawnedAt ?? null,
              exhausted: sorted.filter((r) => r.exhaustedAt).map((r) => ({
                index: r.index, exhaustReason: r.exhaustReason, exhaustedAt: r.exhaustedAt ?? null,
                ...(r.exhaustedTurnCount != null ? { exhaustedTurnCount: r.exhaustedTurnCount } : {}),
                ...(r.exhaustedWallMs != null ? { exhaustedWallMs: r.exhaustedWallMs } : {}),
              })),
              selection: selection ? { winnerIndex: selection.winnerIndex, selectedAt: selection.selectedAt ?? null } : null,
            };
          });
        const writer = writerOf(run);
        return { value: {
          runId: run.id, projectSessionId: run.projectId,
          createdAt: run.createdAt ?? null,
          writerNodeId: writer.writerNodeId, writeEpoch: writer.writeEpoch,
          halted: run.halted ? JSON.parse(JSON.stringify(run.halted)) : null,
          budget: run.budget ? { ...run.budget } : null,
          schedulerConfig: run.schedulerConfig ? JSON.parse(JSON.stringify(run.schedulerConfig)) : null,
          forkedFrom: run.forkedFrom ? { ...run.forkedFrom } : null,
          atEventId: run.events.length ? /** @type {string} */ (run.events[run.events.length - 1]) : null,
          includedEventIds: [...run.events],
          stateHash: stateHashOf(events, run.projectId),
          capturedAt: now(), events,
          followups: Object.values(db.followups)
            .filter((row) => row.runId === run.id)
            .sort((a, b) => String(a.id).localeCompare(String(b.id)))
            .map((row) => JSON.parse(JSON.stringify(row))),
          grants: grantsOf(db, run.id)
            .sort((a, b) => a.participantId.localeCompare(b.participantId))
            .map((row) => ({
              participantId: row.participantId, role: row.role,
              grantedBy: row.grantedBy ?? null, grantedAt: row.grantedAt ?? null,
            })),
          variants,
        } };
      });
    },
    // Import one sync packet in ONE tx (run-sync.mjs is the thin wrapper).
    // Merge rule, from the journal's nature: the packet journal must agree
    // with the local journal on the canonical projection (run-snapshots)
    // for their whole overlap — event ids are NOT the join key, because a
    // forked lineage remaps them while hashing identically. The first
    // canonical mismatch refuses E_CONFLICT with its divergence index and
    // zero writes; a packet that is a canonical prefix of the local journal
    // is an idempotent no-op. Suffix events adopt through their existing
    // one-time claims only: receipts register their observe() attempts key,
    // decisions land through the acceptDecision operations claim (identical
    // replay is impossible without the journal event, a different claim is
    // E_CONFLICT), follow-ups through the registerFollowup hash shape,
    // variants through the spawn/select claim shapes. Event ids and receipt
    // ids are PRESERVED (unlike forkRun): the run identity is the same run
    // on both machines, and the publish marker keys on the receipt event
    // id, so preserving it keeps corpus-wide exactly-once reconcile intact.
    // Fresh creation carries the packet's writer/epoch (importing does not
    // confer writer; failoverSync does) and its grants, so enforced mode
    // cannot be laundered into legacy by a node move. A higher packet epoch
    // is adopted only with a clean prefix — that is how a failover
    // propagates to the old writer's store, after which its coordinator
    // actions fail E_HELD held-by-node.
    /** @param {ImportSyncPacketArgs} args */
    importSyncPacket(args) {
      fields(args, ['packet', 'participantId', 'nodeId'], ['packet']);
      if (args.nodeId !== undefined && args.nodeId !== null
          && (typeof args.nodeId !== 'string' || !syncNodeIdPattern.test(args.nodeId))) throw input();
      const packet = validateSyncPacket(/** @type {SyncPacketRaw} */ (args.packet));
      const caller = callerOf(args.participantId, actor);
      const packetEpoch = packet.sync.writeEpoch;
      const packetWriterNodeId = packet.sync.writerNodeId ?? null;
      return core.tx((db) => {
        authorize(packet.projectSessionId);
        let run = recordOf(db.runs, packet.runId);
        const fresh = !run;
        if (run && run.projectId !== packet.projectSessionId) throw unavailable();
        if (run) {
          assertRole(db, run, caller, 'coordinator');
        } else if (packet.grants.length) {
          const effective = effectiveOf(caller);
          const grant = effective ? packet.grants.find((g) => g.participantId === effective) : undefined;
          if (((/** @type {Record<string, number>} */ (runRoleRank))[grant?.role ?? ''] ?? -1) < runRoleRank.coordinator) {
            throw fail('E_FORBIDDEN', `Participant ${effective ?? 'unknown'} (${grant?.role ?? 'viewer'}) cannot perform this action; coordinator is required.`);
          }
        }
        const targetRecords = fresh ? [] : (/** @type {PersistentRun} */ (run)).events.map((key) => {
          const record = recordOf(db.events, key);
          if (!record) throw fail('E_STATE', 'The run store is invalid.');
          return record;
        });
        const targetCanon = canonicalProjection(targetRecords);
        const packetCanon = canonicalProjection(packet.events);
        let common = 0;
        const limit = Math.min(targetCanon.length, packetCanon.length);
        while (common < limit && JSON.stringify(targetCanon[common]) === JSON.stringify(packetCanon[common])) common += 1;
        if (common < limit) {
          throw syncConflict('Sync packet diverges from the local journal.', { divergenceIndex: common });
        }
        const appending = packet.events.length > common;
        if (!fresh && appending) {
          const targetWriter = writerOf(/** @type {PersistentRun} */ (run));
          if (packetEpoch < targetWriter.writeEpoch) {
            throw syncConflict('Sync packet write epoch is stale.', {
              divergenceIndex: common, actualEpoch: targetWriter.writeEpoch,
              actualWriterNodeId: targetWriter.writerNodeId,
            });
          }
          if (packetEpoch === targetWriter.writeEpoch && packetWriterNodeId && targetWriter.writerNodeId
              && packetWriterNodeId !== targetWriter.writerNodeId) {
            throw syncConflict('Sync packet was written by a different writer at the same epoch (split-brain).', {
              divergenceIndex: common, actualEpoch: targetWriter.writeEpoch,
              actualWriterNodeId: targetWriter.writerNodeId,
            });
          }
        }
        let changed = false;
        if (fresh) {
          run = /** @type {PersistentRun} */ ({
            id: packet.runId, projectId: packet.projectSessionId, events: [],
            createdAt: packet.runMeta.createdAt ?? now(),
            writerNodeId: packetWriterNodeId, writeEpoch: packetEpoch,
          });
          if (packet.runMeta.schedulerConfig) {
            const config = normalizeSchedulerConfig(packet.runMeta.schedulerConfig);
            run.schedulerConfig = { priority: config.priority, wake: config.wake };
          }
          if (packet.runMeta.budget && hasBudget(packet.runMeta.budget)) run.budget = { ...(/** @type {BudgetConfig} */ (packet.runMeta.budget)) };
          if (packet.runMeta.halted) run.halted = JSON.parse(JSON.stringify(packet.runMeta.halted));
          if (packet.forkedFrom) run.forkedFrom = { ...packet.forkedFrom };
          db.runs[run.id] = run;
          for (const grant of packet.grants) {
            const key = hash(['grant', run.id, grant.participantId]);
            db.grants[key] = { id: key, projectSessionId: run.projectId, runId: run.id,
              participantId: grant.participantId, role: /** @type {RunRole} */ (grant.role),
              grantedBy: grant.grantedBy ?? null, grantedAt: grant.grantedAt ?? now() };
          }
          changed = true;
        }
        run = /** @type {PersistentRun} */ (run ?? undefined);
        /** @type {Map<string, string>} */
        const idMap = new Map();
        for (let i = 0; i < common; i += 1) idMap.set((/** @type {SyncEventRecord} */ (packet.events[i])).view.eventId, (/** @type {PersistentEventRecord} */ (targetRecords[i])).view.eventId);
        /**
         * @param {string|null|undefined} replyTo
         * @param {number} index
         * @returns {string|undefined}
         */
        const mapReply = (replyTo, index) => {
          if (replyTo === undefined || replyTo === null) return undefined;
          const mapped = idMap.get(replyTo);
          if (!mapped) throw syncConflict('Sync packet event replies to an event outside the packet prefix.', { divergenceIndex: index });
          return mapped;
        };
        let appendedCount = 0;
        for (let i = common; i < packet.events.length; i += 1) {
          const record = /** @type {SyncEventRecord} */ (packet.events[i]);
          const view = record.view;
          const targetId = view.eventId;
          if (recordOf(db.events, targetId)) {
            throw syncConflict('Sync packet event id already exists at a different journal position.', { divergenceIndex: i });
          }
          if (view.source === 'runtime') {
            const receipt = JSON.parse(JSON.stringify(record.receipt));
            const external = receipt.binding.adapter === 'opencode';
            const attemptKey = hash(external
              ? ['opencode', packet.projectSessionId, receipt.binding.sessionId, receipt.binding.messageId]
              : [packet.projectSessionId, receipt.binding.sessionId, receipt.binding.turn]);
            const attempt = recordOf(db.attempts, attemptKey);
            if (attempt && attempt.runId !== run.id) {
              throw syncConflict('Sync packet receipt turn already belongs to another run.', { divergenceIndex: i });
            }
            if (attempt?.eventId && attempt.eventId !== targetId) {
              throw syncConflict('Sync packet receipt turn was already claimed by another event.', { divergenceIndex: i });
            }
            if (typeof receipt.receiptId !== 'string' || !uuid.test(receipt.receiptId)) receipt.receiptId = randomUUID();
            if (attempt?.attemptId) receipt.attemptId = attempt.attemptId;
            else if (typeof receipt.attemptId !== 'string' || !uuid.test(receipt.attemptId)) receipt.attemptId = randomUUID();
            if (Object.hasOwn(receipt, 'runId')) receipt.runId = run.id;
            if (Object.hasOwn(receipt, 'projectId')) receipt.projectId = packet.projectSessionId;
            const newView = JSON.parse(JSON.stringify(view));
            const mappedReply = mapReply(newView.replyTo, i);
            if (mappedReply !== undefined) newView.replyTo = mappedReply; else delete newView.replyTo;
            db.events[targetId] = {
              runId: run.id, at: record.at,
              actor: record.actor ?? (receipt.binding.adapter === 'opencode' ? 'opencode' : 'rack'),
              view: newView, receipt,
            };
            db.attempts[attemptKey] = attempt
              ? { ...attempt, eventId: targetId }
              : { runId: run.id, attemptId: receipt.attemptId, eventId: targetId };
          } else if (view.decision) {
            const decision = view.decision;
            // Decisions adopt ONLY through the acceptDecision claim shape:
            // by construction that claim appends text = stored criterion,
            // so a packet whose text differs cannot be honored faithfully.
            if (view.text !== decision.criterion) {
              throw syncConflict('Sync decision event text does not match its criterion; refusing to adopt outside the acceptDecision claim.', { divergenceIndex: i });
            }
            if (view.to !== undefined && view.to !== 'coordinator') {
              throw syncConflict('Sync decision event is not addressed to the coordinator; refusing to adopt outside the acceptDecision claim.', { divergenceIndex: i });
            }
            const replyTarget = view.replyTo ? idMap.get(view.replyTo) : undefined;
            const targetReceipt = replyTarget ? recordOf(db.events, replyTarget) : undefined;
            if (!targetReceipt || targetReceipt.runId !== run.id || targetReceipt.view?.source !== 'runtime' || !targetReceipt.receipt) {
              throw syncConflict('Sync decision does not bind to a known runtime receipt.', { divergenceIndex: i });
            }
            const stored = {
              criterion: decision.criterion,
              ...(decision.rationale !== undefined ? { rationale: decision.rationale } : {}),
              ...(decision.reference !== undefined ? { reference: decision.reference } : {}),
              ...(decision.verification !== undefined ? { verification: decision.verification } : {}),
            };
            const key = hash(['decision-accept', run.id, replyTarget]);
            const fingerprint = hash([decision.commentId, decision.draftSha256, stored.criterion,
              stored.rationale ?? null, stored.reference ?? null, stored.verification ?? null]);
            if (recordOf(db.operations, key)) {
              throw syncConflict('Sync decision receipt already has an accepted decision claim.', { divergenceIndex: i });
            }
            db.events[targetId] = /** @type {PersistentEventRecord} */ ({
              runId: run.id, at: record.at,
              ...(record.actor !== undefined ? { actor: record.actor } : {}),
              view: { eventId: targetId, source: 'participant', to: 'coordinator', replyTo: replyTarget,
                text: stored.criterion,
                decision: { commentId: decision.commentId, draftSha256: decision.draftSha256, ...stored,
                  acceptedAt: decision.acceptedAt ?? now() } },
            });
            db.operations[key] = { fingerprint, value: { eventId: targetId, accepted: true, alreadyAccepted: false, queued: false } };
          } else {
            const newView = JSON.parse(JSON.stringify(view));
            const mappedReply = mapReply(newView.replyTo, i);
            if (mappedReply !== undefined) newView.replyTo = mappedReply; else delete newView.replyTo;
            db.events[targetId] = /** @type {PersistentEventRecord} */ ({
              runId: run.id, at: record.at,
              ...(record.actor !== undefined ? { actor: record.actor } : {}),
              view: newView,
            });
            if (newView.source === 'participant' && newView.to === 'dot') queueDotMessage(db, run, targetId, completionTarget);
          }
          run.events.push(targetId);
          idMap.set(targetId, targetId);
          appendedCount += 1;
        }
        // Follow-ups adopt through the registerFollowup claim shapes (the
        // hash input is the target shape, so ids are stable across nodes
        // when the run identity is preserved; repo/pr come from the LOCAL
        // completion target and a mismatch with the packet's refuses).
        let followupsAdopted = 0;
        let followupsSkipped = 0;
        const classes = packet.followups.map((followup) => syncFollowupClass(followup));
        if (classes.some((cls) => cls !== 'dot') && !completionTarget) {
          throw fail('E_POLICY', 'Sync import of follow-ups requires a configured follow-up target.');
        }
        const followupTarget = /** @type {PersistentCompletionTarget} */ (completionTarget);
        for (let idx = 0; idx < packet.followups.length; idx += 1) {
          const followup = /** @type {SyncFollowup} */ (packet.followups[idx]);
          const cls = /** @type {SyncFollowupClass} */ (classes[idx]);
          if (cls === 'dot') {
            const mapped = idMap.get(/** @type {string} */ (followup.eventId));
            if (!mapped || completionTarget?.wakeOnMessages !== true || completionTarget.projectSessionId !== run.projectId) {
              followupsSkipped += 1;
              continue;
            }
            const id = hash(['dot-message', packet.projectSessionId, run.id, mapped]);
            if (!recordOf(db.followups, id)) {
              db.followups[id] = { id, runId: run.id, projectSessionId: packet.projectSessionId,
                repo: completionTarget.repo, pr: completionTarget.pr, eventId: mapped };
              followupsAdopted += 1;
              changed = true;
            }
            continue;
          }
          if ((followup.repo !== undefined && followup.repo !== followupTarget.repo)
              || (followup.pr !== undefined && followup.pr !== followupTarget.pr)) {
            throw syncConflict('Sync follow-up target does not match the local follow-up target.');
          }
          const targetShape = cls === 'send-turn'
            ? { kind: 'send-turn', sessionId: followup.sessionId, turn: followup.turn }
            : cls === 'opencode'
              ? { sessionId: followup.sessionId, messageId: followup.messageId }
              : { idempotencyKey: followup.idempotencyKey };
          const id = hash([packet.projectSessionId, targetShape]);
          const row = recordOf(db.followups, id);
          if (row && (row.runId !== run.id || row.repo !== followupTarget.repo || row.pr !== followupTarget.pr)) {
            throw syncConflict('Sync follow-up is already bound to another run or target.');
          }
          if (!row) {
            db.followups[id] = /** @type {PersistentFollowup} */ ({ id, runId: run.id, projectSessionId: packet.projectSessionId,
              repo: followupTarget.repo, pr: followupTarget.pr, ...targetShape });
            followupsAdopted += 1;
            changed = true;
          }
        }
        // Variants adopt through the spawnVariants/selectVariant claim
        // shapes, including budget-validated exhaustion markings.
        let variantsChanged = 0;
        for (const variant of packet.variants) {
          if (!completionTarget) throw fail('E_POLICY', 'Sync import of variants requires a configured follow-up target.');
          const budget = variantBudgetOf(/** @type {VariantBudget} */ (variant.budget));
          const existing = variantRowsOf(db, run.id, variant.checkpointIndex);
          const existingFirst = /** @type {PersistentVariantRow} */ (existing[0]);
          if (existing.length && (existingFirst.count !== variant.count || existingFirst.baseKey !== variant.baseKey
              || !sameVariantBudget(existingFirst.budget, budget))) {
            throw syncConflict('Sync variant checkpoint already spawned with a different shape.');
          }
          for (let vi = 0; vi < variant.count; vi += 1) {
            const idempotencyKey = variantIdempotencyKey(variant.baseKey, vi);
            const followupId = hash([packet.projectSessionId, { idempotencyKey }]);
            const followup = recordOf(db.followups, followupId);
            if (followup && (followup.runId !== run.id || followup.repo !== completionTarget.repo || followup.pr !== completionTarget.pr)) {
              throw syncConflict('Sync variant follow-up is already bound to another run or target.');
            }
            if (!followup) {
              db.followups[followupId] = /** @type {PersistentFollowup} */ ({ id: followupId, runId: run.id, projectSessionId: packet.projectSessionId,
                repo: completionTarget.repo, pr: completionTarget.pr, idempotencyKey });
              followupsAdopted += 1;
              changed = true;
            }
            const variantRow = recordOf(db.variants, followupId);
            if (!variantRow) {
              db.variants[followupId] = { id: followupId, runId: run.id, checkpointIndex: variant.checkpointIndex, index: vi,
                count: variant.count, baseKey: variant.baseKey, idempotencyKey, projectSessionId: packet.projectSessionId,
                budget: { ...budget }, spawnedAt: variant.spawnedAt ?? now() };
              variantsChanged += 1;
              changed = true;
            } else if (variantRow.runId !== run.id || variantRow.checkpointIndex !== variant.checkpointIndex || variantRow.index !== vi) {
              throw syncConflict('Sync variant follow-up is already bound to another checkpoint or index.');
            }
          }
          for (const exhausted of variant.exhausted ?? []) {
            const variantRow = variantRowsOf(db, run.id, variant.checkpointIndex).find((r) => r.index === exhausted.index);
            if (!variantRow) throw syncConflict('Sync variant exhaustion refers to an unknown variant.');
            if (variantRow.exhaustedAt) {
              if (variantRow.exhaustReason !== exhausted.exhaustReason) {
                throw syncConflict('Sync variant exhaustion conflicts with the local marking.');
              }
              continue;
            }
            const variantBudget = /** @type {VariantBudget} */ (variantRow.budget ?? {});
            const reason = variantBudget.maxTurns != null && exhausted.exhaustedTurnCount != null
                && exhausted.exhaustedTurnCount > variantBudget.maxTurns ? 'turns'
              : variantBudget.maxWallMs != null && exhausted.exhaustedWallMs != null
                && exhausted.exhaustedWallMs > variantBudget.maxWallMs ? 'wall-clock' : null;
            if (reason !== exhausted.exhaustReason) {
              throw syncConflict('Sync variant exhaustion does not validate against the local budget.');
            }
            variantRow.exhaustedAt = exhausted.exhaustedAt ?? now();
            variantRow.exhaustReason = reason;
            if (exhausted.exhaustedTurnCount != null) variantRow.exhaustedTurnCount = exhausted.exhaustedTurnCount;
            if (exhausted.exhaustedWallMs != null) variantRow.exhaustedWallMs = exhausted.exhaustedWallMs;
            variantsChanged += 1;
            changed = true;
          }
          if (variant.selection) {
            const winner = variantRowsOf(db, run.id, variant.checkpointIndex).find((r) => r.index === (/** @type {{ winnerIndex: number }} */ (variant.selection)).winnerIndex);
            if (!winner) throw syncConflict('Sync variant selection refers to an unknown variant.');
            if (winner.exhaustedAt) throw syncConflict('Sync variant selection names an exhausted variant.');
            const key = hash(['variant-select', run.id, variant.checkpointIndex]);
            const fingerprint = hash([variant.selection.winnerIndex, winner.id]);
            const old = recordOf(db.operations, key);
            if (!old) {
              db.operations[key] = { fingerprint, value: { winnerIndex: variant.selection.winnerIndex, followupId: winner.id,
                checkpointIndex: variant.checkpointIndex, selectedAt: variant.selection.selectedAt ?? now() } };
              variantsChanged += 1;
              changed = true;
            } else if (old.fingerprint !== fingerprint) {
              throw syncConflict('Sync variant selection conflicts with the local selection.');
            }
          }
        }
        let writerAdopted = false;
        if (!fresh && packetEpoch > writerOf(run).writeEpoch) {
          run.writerNodeId = packetWriterNodeId;
          run.writeEpoch = packetEpoch;
          writerAdopted = true;
          changed = true;
        }
        if (appendedCount > 0) changed = true;
        const writer = writerOf(run);
        return { value: {
          runId: run.id, projectSessionId: run.projectId, fresh,
          alreadyImported: !fresh && appendedCount === 0 && !writerAdopted && followupsAdopted === 0 && variantsChanged === 0,
          appendedCount, followupsAdopted, followupsSkipped, variantsChanged,
          eventCount: run.events.length,
          atEventId: run.events.length ? /** @type {string} */ (run.events[run.events.length - 1]) : null,
          stateHash: stateHashOf(run.events.map((key) => recordOf(db.events, key)), run.projectId),
          writerNodeId: writer.writerNodeId, writeEpoch: writer.writeEpoch,
          divergenceIndex: null,
        }, changed };
      });
    },
    // Writer failover CAS: expectedEpoch (and optionally expected writer)
    // must match the durable (writerNodeId, writeEpoch) inside the same tx,
    // then the epoch increments and exactly one journal event records the
    // transfer. A stale epoch refuses E_CONFLICT with zero writes — that is
    // what makes a stale writer's store fail closed once the failover
    // packet reaches it (importSyncPacket adopts the higher epoch).
    /** @param {FailoverSyncArgs} args @returns {FailoverSyncResult} */
    failoverSync(args) {
      fields(args, ['runId', 'toNodeId', 'expectedEpoch', 'expectedWriterNodeId', 'participantId'],
        ['runId', 'toNodeId', 'expectedEpoch']);
      assertUuid(args.runId);
      if (typeof args.toNodeId !== 'string' || !syncNodeIdPattern.test(args.toNodeId)) throw input();
      if (!integer(args.expectedEpoch) || args.expectedEpoch < 0) throw input();
      if (args.expectedWriterNodeId !== undefined && args.expectedWriterNodeId !== null
          && (typeof args.expectedWriterNodeId !== 'string' || !syncNodeIdPattern.test(args.expectedWriterNodeId))) throw input();
      const caller = callerOf(args.participantId, actor);
      return core.tx(/** @type {(db: PersistentDb) => { value: FailoverSyncResult, changed?: boolean }} */ ((db) => {
        const run = core.runOf(db, args.runId);
        assertRole(db, run, caller, 'coordinator');
        const current = writerOf(run);
        if (args.expectedWriterNodeId !== undefined && args.expectedWriterNodeId !== null
            && args.expectedWriterNodeId !== current.writerNodeId) {
          throw syncConflict('Sync failover expected writer does not match the current writer.', {
            actualEpoch: current.writeEpoch, actualWriterNodeId: current.writerNodeId,
          });
        }
        if (args.expectedEpoch !== current.writeEpoch) {
          throw syncConflict('Sync failover epoch is stale.', {
            actualEpoch: current.writeEpoch, actualWriterNodeId: current.writerNodeId,
          });
        }
        if (current.writerNodeId === args.toNodeId) {
          return { value: { runId: run.id, projectSessionId: run.projectId, writerNodeId: current.writerNodeId,
            previousWriterNodeId: current.writerNodeId, writeEpoch: current.writeEpoch, previousEpoch: current.writeEpoch,
            eventId: null, alreadyWriter: true } };
        }
        const previousEpoch = current.writeEpoch;
        run.writerNodeId = args.toNodeId;
        run.writeEpoch = previousEpoch + 1;
        const eventId = core.append(db, run, { source: 'participant', to: 'coordinator',
          text: `sync:failover:${current.writerNodeId ?? '-'}->${args.toNodeId}:epoch${run.writeEpoch}` });
        return { value: { runId: run.id, projectSessionId: run.projectId, writerNodeId: run.writerNodeId,
          previousWriterNodeId: current.writerNodeId, writeEpoch: run.writeEpoch, previousEpoch,
          eventId, alreadyWriter: false }, changed: true };
      }));
    },
    /**
     * @param {SendArgs} args
     * @param {string|undefined} operation
     */
    send(args, operation) {
      fields(args, ['runId', 'text', 'to', 'replyTo', 'participantId'], ['runId', 'text']);
      const { runId, text, to, replyTo } = args;
      if (typeof text !== 'string' || !text.trim() || text.length > 12000
          || (to !== undefined && (typeof to !== 'string' || !token.test(to)))) throw input();
      if (replyTo !== undefined) assertUuid(replyTo);
      const startedAt = emit.enabled ? performance.now() : 0;
      /** @type {string|undefined} */
      let sentEventId;
      /** @type {string|undefined} */
      let sentProjectId;
      const value = core.tx((db) => {
        const run = core.runOf(db, runId);
        sentProjectId = run.projectId;
        assertRole(db, run, callerOf(args.participantId, actor), 'editor');
        assertWriter(run, localNodeId);
        if (replyTo !== undefined && recordOf(db.events, replyTo)?.runId !== runId) throw unavailable();
        return core.once(db, runId, 'send', operation, [text, to ?? null, replyTo ?? null], () => {
          const eventId = core.append(db, run, { source: 'participant', text: redactSecrets(text),
            ...(to ? { to } : {}), ...(replyTo ? { replyTo } : {}) });
          sentEventId = eventId;
          if (to === 'dot') queueDotMessage(db, run, eventId, completionTarget);
          return { value: { eventId }, changed: true };
        });
      });
      if (emit.enabled) {
        emit('run.sent', { runId, projectSessionId: sentProjectId,
          eventId: sentEventId ?? value.eventId, outcome: sentEventId ? 'created' : 'replayed',
          attributes: { created: Boolean(sentEventId) } }, startedAt);
      }
      return value;
    },
    // One-time decision gate: a coordinator decision binds to one exact
    // runtime receipt. The intrinsic key hash([runId, eventId]) in the
    // operations table (the replyWorker pattern) makes acceptance one-time
    // with or without a client operation id: an identical replay returns the
    // stored acceptance, a different payload is E_CONFLICT. Acceptance is
    // coordinator-side, so nothing is queued for Dot (queued stays false).
    /**
     * @param {AcceptDecisionArgs} args
     * @param {string|undefined} operation
     */
    acceptDecision(args, operation) {
      fields(args, ['runId', 'eventId', 'commentId', 'draftSha256', 'criterion', 'rationale', 'reference', 'verification', 'participantId'],
        ['runId', 'eventId', 'commentId', 'draftSha256', 'criterion']);
      const { runId, eventId, commentId, draftSha256, criterion, rationale, reference, verification } = args;
      assertUuid(runId);
      assertUuid(eventId);
      if (!integer(commentId) || commentId < 1
          || typeof draftSha256 !== 'string' || !sha256Hex.test(draftSha256)
          || operation !== undefined && (typeof operation !== 'string' || !token.test(operation))) throw input();
      for (const value of [criterion, rationale, reference, verification]) {
        if (value !== undefined && (typeof value !== 'string' || !value.trim() || value.length > 12000)) throw input();
      }
      const stored = {
        criterion: redactSecrets(criterion),
        ...(rationale !== undefined ? { rationale: redactSecrets(rationale) } : {}),
        ...(reference !== undefined ? { reference: redactSecrets(reference) } : {}),
        ...(verification !== undefined ? { verification: redactSecrets(verification) } : {}),
      };
      const startedAt = emit.enabled ? performance.now() : 0;
      /** @type {{ eventId: string|undefined, projectSessionId: string, created: boolean }|undefined} */
      let acceptance;
      const value = core.tx((db) => {
        const run = core.runOf(db, runId);
        const target = recordOf(db.events, eventId);
        if (!target || target.runId !== runId || target.view?.source !== 'runtime' || !target.receipt) throw unavailable();
        // Acceptance is the coordinator action the holder claim protects.
        const caller = callerOf(args.participantId, actor);
        assertRole(db, run, caller, 'coordinator');
        assertHolder(db, run, caller, Date.parse(now()), localNodeId);
        assertWriter(run, localNodeId);
        const key = hash(['decision-accept', runId, eventId]);
        const fingerprint = hash([commentId, draftSha256, stored.criterion,
          stored.rationale ?? null, stored.reference ?? null, stored.verification ?? null]);
        const old = recordOf(db.operations, key);
        if (old) {
          if (old.fingerprint !== fingerprint) {
            throw fail('E_CONFLICT', 'This receipt already has a different accepted decision.');
          }
          acceptance = { eventId: old.value.eventId, projectSessionId: run.projectId, created: false };
          return { value: { ...old.value, alreadyAccepted: true } };
        }
        const decision = { commentId, draftSha256, ...stored, acceptedAt: now() };
        const acceptanceEventId = core.append(db, run, { source: 'participant', to: 'coordinator',
          replyTo: eventId, text: stored.criterion, decision });
        const accepted = { eventId: acceptanceEventId, accepted: true, alreadyAccepted: false, queued: false };
        db.operations[key] = { fingerprint, value: accepted };
        acceptance = { eventId: acceptanceEventId, projectSessionId: run.projectId, created: true };
        return { value: accepted, changed: true };
      });
      if (emit.enabled && acceptance) {
        emit(acceptance.created ? 'run.decision_accepted' : 'run.decision_replayed',
          { runId, projectSessionId: acceptance.projectSessionId, eventId: acceptance.eventId,
            outcome: acceptance.created ? 'accepted' : 'replayed',
            attributes: { receiptEventId: eventId, commentId, created: acceptance.created } }, startedAt);
      }
      return value;
    },
    /** @param {ReplyWorkerArgs} args @returns {Promise<ReplyWorkerResult>} */
    async replyWorker(args) {
      fields(args, ['eventId', 'text']);
      const { eventId } = args;
      assertUuid(eventId);
      if (typeof args.text !== 'string' || !args.text.trim() || args.text.length > 12000) throw input();
      const text = redactSecrets(args.text);
      const startedAt = emit.enabled ? performance.now() : 0;
      /** @type {{ runId: string, projectSessionId: string, sessionId: string, turn: number|undefined }|undefined} */
      let replyInfo;
      /**
       * @param {ReplyWorkerResult} value
       * @param {string} outcome
       * @returns {ReplyWorkerResult}
       */
      const finish = (value, outcome) => {
        if (emit.enabled && replyInfo) {
          emit('run.reply_dispatched', { runId: replyInfo.runId, projectSessionId: replyInfo.projectSessionId,
            sessionId: replyInfo.sessionId, turn: replyInfo.turn, eventId: value.eventId, outcome,
            attributes: { state: value.state } }, startedAt);
        }
        return value;
      };
      const claim = core.tx(/** @type {(db: PersistentDb) => { value: ReplyWorkerClaim, changed?: boolean }} */ ((db) => {
        const question = recordOf(db.events, eventId);
        if (!question || question.view.source !== 'participant' || question.view.to !== 'dot') throw unavailable();
        const run = core.runOf(db, question.runId);
        assertRole(db, run, callerOf(undefined, actor), 'editor');
        assertWriter(run, localNodeId);
        const origin = recordOf(db.events, /** @type {string} */ (question.view.replyTo));
        const receipt = origin?.receipt;
        if (origin?.runId !== run.id || !receipt || receipt.binding?.adapter !== 'agent-rack'
            || receipt.rackStatus !== 'completed' || receipt.exitCode !== 0 || !resumeWorker) throw unavailable();
        const { sessionId, turn } = /** @type {{ sessionId: string, turn?: number }} */ (receipt.binding);
        // Exhausted variants receive no further turns (delegation.send has
        // the same guard for direct sends; this covers the reply path).
        const exhaustedVariant = Object.values(db.variants).find((row) => row.runId === run.id
          && row.exhaustedAt && findRackSession?.(run.projectId, row.idempotencyKey, row.id) === sessionId);
        if (exhaustedVariant) {
          throw fail('E_BUDGET_EXHAUSTED', 'This variant exhausted its budget and cannot receive further turns.');
        }
        if (emit.enabled) replyInfo = { runId: run.id, projectSessionId: run.projectId, sessionId, turn };
        const key = hash(['worker-reply', origin.view.eventId]);
        const fingerprint = hash([eventId, text]);
        const old = recordOf(db.operations, key);
        if (old) {
          if (old.fingerprint !== fingerprint) throw fail('E_CONFLICT', 'This turn already has a different reply.');
          return { value: { result: old.value } };
        }
        const answer = core.append(db, run, { source: 'participant', text, to: 'worker', replyTo: eventId });
        const result = { eventId: answer, state: 'dispatch_unknown' };
        db.operations[key] = { fingerprint, value: result };
        return { value: { key, projectId: run.projectId, runId: run.id, sessionId, turn, result }, changed: true };
      }));
      if (!('key' in claim)) return finish(claim.result, 'replayed');
      // Never resend an ambiguous request: the hub may already have accepted it.
      try {
        const result = await (/** @type {(projectId: string, sessionId: string, turn: number|undefined, text: string, runId: string) => Promise<{ accepted?: boolean, sessionId?: string }|null|undefined>} */ (resumeWorker))(claim.projectId, claim.sessionId, claim.turn, text, claim.runId);
        if (result?.accepted !== true || result.sessionId !== claim.sessionId) {
          return finish(claim.result, claim.result.state);
        }
      } catch (err) {
        // This specific error is raised before dispatch by the existing send path.
        const coded = /** @type {CodedError} */ (err);
        if (coded.code !== 'E_STALE_TURN') return finish(claim.result, claim.result.state);
        return finish(core.tx((db) => {
          const value = { ...claim.result, state: 'stale' };
          (/** @type {PersistentOperation} */ (db.operations[claim.key])).value = value;
          return { value, changed: true };
        }), 'stale');
      }
      return finish(core.tx((db) => {
        const value = { ...claim.result, state: 'sent' };
        (/** @type {PersistentOperation} */ (db.operations[claim.key])).value = value;
        return { value, changed: true };
      }), 'sent');
    },
    // Write one run fact: memory-store append + index row, in that order,
    // inside the runs tx (see lock/crash-window note above). With an
    // operation id, an identical replay returns the same fact (once())
    // without a second memory append.
    /**
     * @param {WriteMemoryArgs} args
     * @param {string|undefined} operation
     */
    writeMemory(args, operation) {
      fields(args, ['runId', 'eventId', 'text', 'type', 'tags', 'actor', 'scope'], ['runId', 'text']);
      const { runId, eventId } = args;
      assertUuid(runId);
      if (eventId !== undefined) assertUuid(eventId);
      const type = args.type ?? 'aprendizaje';
      if (!MEMORY_TYPES.includes(type)) throw input();
      if (typeof args.text !== 'string' || !args.text.trim() || args.text.length > 8000) throw input();
      if (args.tags !== undefined && (!Array.isArray(args.tags) || args.tags.length > 32
          || args.tags.some((tag) => typeof tag !== 'string' || tag.length > 256))) throw input();
      const actorArg = args.actor !== undefined ? cleanActorScope(args.actor) : undefined;
      if (args.scope !== undefined
          && (typeof args.scope !== 'string' || !memoryScopePattern.test(args.scope.trim()))) throw input();
      const text = redactSecrets(args.text.trim());
      const projectSessionId = projectOfRun(runId);
      const workspace = resolveMemoryWorkspace(projectSessionId);
      const startedAt = emit.enabled ? performance.now() : 0;
      /** @type {{ projectSessionId: string, eventId: string|null }|undefined} */
      let createdInfo;
      const value = core.tx((db) => {
        const run = core.runOf(db, runId);
        if (run.projectId !== projectSessionId) throw unavailable();
        /** @type {PersistentEventRecord|undefined} */
        let sourceEvent;
        if (eventId !== undefined) {
          sourceEvent = recordOf(db.events, eventId);
          if (!sourceEvent || sourceEvent.runId !== runId) throw unavailable();
        }
        // Provenance actor is the fact author: explicit arg, else this
        // store's configured actor (the cited event's own actor stays
        // resolvable through that event).
        const actorValue = cleanActorScope(actorArg ?? actor ?? sourceEvent?.actor ?? 'tú');
        const scopeValue = args.scope !== undefined ? args.scope.trim() : actorValue;
        return core.once(db, runId, 'memory-write', operation,
          [text, type, eventId ?? null, actorValue, scopeValue, args.tags ?? []], () => {
            const at = now();
            const entry = addMemory(workspace, {
              type, text, tags: args.tags ?? [], author: actorValue,
              source: memorySource({ runId, projectSessionId: run.projectId,
                eventId: eventId ?? null, actor: actorValue, scope: scopeValue, at }),
            });
            if (recordOf(db.memory, entry.id)) {
              throw fail('E_STATE', 'Memory fact id collided with an indexed fact; the append landed unindexed.');
            }
            db.memory[entry.id] = { factId: entry.id, runId, projectSessionId: run.projectId,
              eventId: eventId ?? null, kind: 'fact', actor: actorValue, scope: scopeValue, createdAt: at };
            createdInfo = { projectSessionId: run.projectId, eventId: eventId ?? null };
            return { value: { factId: entry.id, runId, projectSessionId: run.projectId,
              eventId: eventId ?? null, kind: 'fact', createdAt: at }, changed: true };
          });
      });
      const result = { ...value, replayed: !createdInfo };
      if (emit.enabled) {
        emit('run.memory_written', { runId, projectSessionId,
          ...(result.eventId ? { eventId: result.eventId } : {}),
          outcome: createdInfo ? 'created' : 'replayed',
          attributes: { created: Boolean(createdInfo) } }, startedAt);
      }
      return result;
    },
    // Lexical search over indexed facts in the local memory store. Reads
    // never throw for a foreign/missing project or run: they return the
    // evidence-style {state:'unavailable'} shape (no leak). Rows whose fact
    // is missing, and run-memory facts with no index row, are reported in
    // `dangling` — never silently dropped, never a crash.
    /** @param {SearchMemoryArgs} [args] */
    searchMemory(args = {}) {
      fields(args, ['query', 'projectSessionId', 'runId', 'scope', 'limit', 'includeSuperseded'], ['query']);
      const { query, projectSessionId, runId, scope, limit = 10, includeSuperseded = false } = args;
      if (typeof query !== 'string' || !query.trim() || query.length > 512
          || !integer(limit) || limit < 1 || limit > 100
          || typeof includeSuperseded !== 'boolean'
          || (scope !== undefined && (typeof scope !== 'string' || !memoryScopePattern.test(scope.trim())))
          || (projectSessionId !== undefined && (typeof projectSessionId !== 'string' || !uuid.test(projectSessionId)))
          || (runId !== undefined && (typeof runId !== 'string' || !uuid.test(runId)))) throw input();
      const queryTokens = lexicalTokens(query);
      if (!queryTokens.length) throw input();

      /** @type {string|null} */
      let onlyProject = null;
      /** @type {string|null} */
      let onlyRun = null;
      if (runId !== undefined) {
        /** @type {PersistentRun} */
        let run;
        try { run = core.tx((db) => ({ value: core.runOf(db, runId) })); }
        catch (err) {
          const coded = /** @type {CodedError} */ (err);
          if (['E_NOT_FOUND', 'E_SCOPE'].includes(coded.code)) return unavailableSearch();
          throw err;
        }
        if (projectSessionId !== undefined && projectSessionId !== run.projectId) return unavailableSearch();
        onlyProject = run.projectId;
        onlyRun = runId;
      } else if (projectSessionId !== undefined) {
        if (!authorizeProjectOrNull(projectSessionId)) return unavailableSearch();
        onlyProject = projectSessionId;
      }
      if (!memoryWorkspaceFor) return unavailableSearch();

      const rowsAll = core.tx((db) => ({ value: Object.values(db.memory).map((row) => ({ ...row })) }));
      /** @type {PersistentMemoryRow[]} */
      let rows;
      if (onlyRun) rows = rowsAll.filter((row) => row.runId === onlyRun);
      else if (onlyProject) rows = rowsAll.filter((row) => row.projectSessionId === onlyProject);
      else {
        /** @type {Map<string, boolean>} */
        const authCache = new Map();
        rows = rowsAll.filter((row) => {
          if (!authCache.has(row.projectSessionId)) {
            authCache.set(row.projectSessionId, authorizeProjectOrNull(row.projectSessionId));
          }
          return authCache.get(row.projectSessionId);
        });
      }
      const scopeValue = scope !== undefined ? scope.trim() : undefined;
      if (scopeValue) rows = rows.filter((row) => row.scope === scopeValue);

      const projectsToScan = new Set(rows.map((row) => row.projectSessionId));
      if (onlyProject) projectsToScan.add(onlyProject);
      /** @type {Map<string, Map<string, MemoryEntry>>} */
      const entriesByProject = new Map();
      for (const project of projectsToScan) {
        /** @type {string} */
        let workspace;
        try { workspace = resolveMemoryWorkspace(project); }
        catch (err) {
          const coded = /** @type {CodedError} */ (err);
          if (coded.code === 'E_POLICY') { entriesByProject.set(project, new Map()); continue; }
          throw err;
        }
        entriesByProject.set(project, new Map(readMemory(workspace).map((e) => [e.id, e])));
      }

      /** @type {SearchMemoryItem[]} */
      const items = [];
      /** @type {DanglingMemoryItem[]} */
      const dangling = [];
      for (const row of rows) {
        const entry = entriesByProject.get(row.projectSessionId)?.get(row.factId);
        if (!entry) {
          dangling.push({ factId: row.factId, kind: 'index-without-fact', runId: row.runId,
            projectSessionId: row.projectSessionId, eventId: row.eventId ?? null });
          continue;
        }
        const superseded = isSuperseded(row, entry);
        if (!includeSuperseded
            && !(entry.status === 'vigente' && !row.supersededBy && !entry.replacedBy)) continue;
        const factTokens = new Set(lexicalTokens(entry.text));
        const matched = queryTokens.filter((queryToken) => factTokens.has(queryToken)).length;
        if (!matched) continue;
        items.push({
          factId: row.factId, text: entry.text, type: entry.type, kind: row.kind,
          score: matched / queryTokens.length, createdAt: row.createdAt,
          superseded, supersededBy: supersededByOf(row, entry),
          provenance: { runId: row.runId, eventId: row.eventId ?? null,
            projectSessionId: row.projectSessionId, actor: row.actor, scope: row.scope, at: row.createdAt },
        });
      }
      // Orphan scan: run-memory facts in authorized workspaces with no index
      // row (the crash window between the two stores). Only facts whose
      // parsed provenance matches the authorized scope are reported.
      const indexedIds = new Set(rowsAll.map((row) => row.factId));
      for (const project of projectsToScan) {
        for (const entry of entriesByProject.get(project)?.values() ?? []) {
          if (indexedIds.has(entry.id)) continue;
          const parsed = parseMemorySource(entry.source);
          if (!parsed || parsed.projectSessionId !== project) continue;
          if (onlyRun && parsed.runId !== onlyRun) continue;
          if (onlyProject && parsed.projectSessionId !== onlyProject) continue;
          if (scopeValue && parsed.scope !== scopeValue) continue;
          dangling.push({ factId: entry.id, kind: 'fact-without-index', runId: parsed.runId,
            projectSessionId: parsed.projectSessionId, eventId: parsed.eventId });
        }
      }
      items.sort((a, b) => (b.score - a.score)
        || String(b.createdAt).localeCompare(String(a.createdAt))
        || a.factId.localeCompare(b.factId));
      dangling.sort((a, b) => a.factId.localeCompare(b.factId) || a.kind.localeCompare(b.kind));
      return { state: 'found', items: items.slice(0, limit), dangling };
    },
    // Fetch one indexed fact by id — including superseded facts, which stay
    // resolvable forever (nothing is ever hard-deleted). Foreign/missing
    // ids report evidence-style unavailable; an indexed id whose fact is
    // gone reports dangling.
    /** @param {GetMemoryArgs} args */
    getMemory(args) {
      fields(args, ['factId', 'projectSessionId', 'runId'], ['factId']);
      const { factId, projectSessionId, runId } = args;
      if (typeof factId !== 'string' || !memoryFactId.test(factId)) throw input();
      if (projectSessionId !== undefined && (typeof projectSessionId !== 'string' || !uuid.test(projectSessionId))) throw input();
      if (runId !== undefined && (typeof runId !== 'string' || !uuid.test(runId))) throw input();
      const row = core.tx((db) => ({ value: recordOf(db.memory, factId) }));
      if (!row) return { state: 'unavailable', factId };
      if (projectSessionId !== undefined && projectSessionId !== row.projectSessionId) {
        return { state: 'unavailable', factId };
      }
      if (runId !== undefined && runId !== row.runId) return { state: 'unavailable', factId };
      if (!authorizeProjectOrNull(row.projectSessionId) || !memoryWorkspaceFor) {
        return { state: 'unavailable', factId };
      }
      /** @type {string} */
      let workspace;
      try { workspace = resolveMemoryWorkspace(row.projectSessionId); }
      catch (err) {
        const coded = /** @type {CodedError} */ (err);
        if (coded.code === 'E_POLICY') return { state: 'unavailable', factId };
        throw err;
      }
      const entry = readMemory(workspace).find((item) => item.id === factId);
      if (!entry) return { state: 'dangling', factId, kind: 'index-without-fact' };
      return { state: 'found', fact: {
        factId, text: entry.text, type: entry.type, status: entry.status, tags: entry.tags,
        kind: row.kind, superseded: isSuperseded(row, entry),
        supersededBy: supersededByOf(row, entry),
        provenance: { runId: row.runId, eventId: row.eventId ?? null,
          projectSessionId: row.projectSessionId, actor: row.actor, scope: row.scope, at: row.createdAt },
      } };
    },
    // Supersession is the only forgetting: mark the old fact replaced in
    // both stores. The row and the fact stay resolvable by id. Replaying
    // the same supersession is a no-op; a different one is E_CONFLICT.
    /** @param {SupersedeMemoryArgs} args */
    supersedeMemory(args) {
      fields(args, ['factId', 'supersededBy', 'by'], ['factId', 'supersededBy']);
      const { factId, supersededBy } = args;
      if (typeof factId !== 'string' || !memoryFactId.test(factId)
          || typeof supersededBy !== 'string' || !memoryFactId.test(supersededBy)) throw input();
      const by = args.by !== undefined ? cleanActorScope(args.by) : undefined;
      const existing = core.tx((db) => ({ value: recordOf(db.memory, factId) }));
      if (!existing) throw unavailable();
      /** @type {string|null} */
      let workspace;
      try { workspace = resolveMemoryWorkspace(existing.projectSessionId); }
      catch (err) {
        const coded = /** @type {CodedError} */ (err);
        if (coded.code !== 'E_POLICY') throw err;
        workspace = null; // policy is re-checked after authorization inside
      }
      const startedAt = emit.enabled ? performance.now() : 0;
      /** @type {{ projectSessionId: string, eventId: string|null }|undefined} */
      let marked;
      const value = core.tx((db) => {
        const row = recordOf(db.memory, factId);
        if (!row) throw unavailable();
        authorize(row.projectSessionId);
        const target = recordOf(db.memory, supersededBy);
        if (!target || target.projectSessionId !== row.projectSessionId) throw unavailable();
        if (row.supersededBy) {
          if (row.supersededBy === supersededBy) {
            return { value: { factId, supersededBy, superseded: true, alreadySuperseded: true } };
          }
          throw fail('E_CONFLICT', 'This fact already has a different superseding fact.');
        }
        if (!workspace) throw fail('E_POLICY', 'Run memory is not configured for this project.');
        setMemoryStatus(workspace, factId, 'reemplazada',
          { by: by ?? actor ?? 'tú', replacedBy: supersededBy });
        row.supersededBy = supersededBy;
        row.supersededAt = now();
        marked = { projectSessionId: row.projectSessionId, eventId: row.eventId ?? null };
        return { value: { factId, supersededBy, superseded: true, alreadySuperseded: false }, changed: true };
      });
      if (emit.enabled && marked) {
        emit('run.memory_superseded', { runId: existing.runId, projectSessionId: marked.projectSessionId,
          ...(marked.eventId ? { eventId: marked.eventId } : {}), outcome: 'superseded' }, startedAt);
      }
      return value;
    },
    // Deterministic summary of one run from its own events, stored as a
    // kind:'summary' fact. Idempotent per run state hash: summarizing an
    // unchanged run returns the same fact; a changed run writes a new
    // summary and supersedes the previous one(s).
    /** @param {string|RunIdOrArgs} runIdOrArgs */
    summarizeRun(runIdOrArgs) {
      const args = typeof runIdOrArgs === 'string' ? { runId: runIdOrArgs } : runIdOrArgs;
      fields(args, ['runId', 'projectSessionId'], ['runId']);
      const { runId } = args;
      assertUuid(runId);
      if (args.projectSessionId !== undefined) assertUuid(args.projectSessionId);
      const projectSessionId = projectOfRun(runId);
      if (args.projectSessionId !== undefined && args.projectSessionId !== projectSessionId) {
        throw unavailable();
      }
      const workspace = resolveMemoryWorkspace(projectSessionId);
      const startedAt = emit.enabled ? performance.now() : 0;
      /** @type {{ created: boolean, eventId: string|null }|undefined} */
      let outcome;
      const value = core.tx((db) => {
        const run = core.runOf(db, runId);
        const records = /** @type {PersistentEventRecord[]} */ (run.events.map((id) => recordOf(db.events, id)).filter(Boolean));
        const stateHash = hash([runId, run.projectId, records.map((r) => [
          r.view.eventId, r.view.source, r.view.kind ?? null, r.view.text ?? null,
          r.view.to ?? null, r.view.replyTo ?? null, r.view.decision ?? null,
          r.receipt ? [r.receipt.status ?? null, r.receipt.exitCode ?? null] : null,
        ])]);
        const summaries = Object.values(db.memory)
          .filter((row) => row.runId === runId && row.kind === 'summary');
        const current = summaries.find((row) => row.stateHash === stateHash && !row.supersededBy);
        if (current) {
          const entry = readMemory(workspace).find((item) => item.id === current.factId);
          if (entry && entry.status !== 'reemplazada' && !entry.replacedBy) {
            outcome = { created: false, eventId: current.eventId ?? null };
            return { value: { factId: current.factId, runId, projectSessionId: run.projectId,
              kind: 'summary', eventId: current.eventId ?? null,
              sourceEventIds: [...(current.sourceEventIds ?? [])], stateHash,
              created: false, supersededFactId: null,
              textBytes: Buffer.byteLength(entry.text, 'utf8') } };
          }
        }
        const actorValue = cleanActorScope(actor ?? 'tú');
        const at = now();
        const lastEventId = run.events.length ? /** @type {string} */ (run.events[run.events.length - 1]) : null;
        const text = deriveRunSummary(runId, run.projectId, records);
        const entry = addMemory(workspace, {
          type: 'aprendizaje', text, tags: [`run:${runId}`], author: actorValue,
          source: memorySource({ runId, projectSessionId: run.projectId,
            eventId: lastEventId, actor: actorValue, scope: actorValue, at }),
        });
        if (recordOf(db.memory, entry.id)) {
          throw fail('E_STATE', 'Memory fact id collided with an indexed fact; the append landed unindexed.');
        }
        db.memory[entry.id] = { factId: entry.id, runId, projectSessionId: run.projectId,
          eventId: lastEventId, sourceEventIds: [...run.events], kind: 'summary',
          actor: actorValue, scope: actorValue, createdAt: at, stateHash };
        /** @type {string|null} */
        let supersededFactId = null;
        const entriesNow = readMemory(workspace);
        for (const prev of summaries) {
          if (prev.supersededBy || prev.factId === entry.id) continue;
          if (entriesNow.some((item) => item.id === prev.factId)) {
            setMemoryStatus(workspace, prev.factId, 'reemplazada',
              { by: actorValue, replacedBy: entry.id });
          }
          prev.supersededBy = entry.id;
          prev.supersededAt = at;
          supersededFactId = prev.factId;
        }
        outcome = { created: true, eventId: lastEventId };
        return { value: { factId: entry.id, runId, projectSessionId: run.projectId,
          kind: 'summary', eventId: lastEventId, sourceEventIds: [...run.events],
          stateHash, created: true, supersededFactId,
          textBytes: Buffer.byteLength(text, 'utf8') }, changed: true };
      });
      if (emit.enabled && outcome) {
        emit('run.memory_summarized', { runId, projectSessionId,
          ...(outcome.eventId ? { eventId: outcome.eventId } : {}),
          outcome: outcome.created ? 'created' : 'reused',
          attributes: { created: outcome.created } }, startedAt);
      }
      return value;
    },
    // Derived run-memory state for the mission supervisor pass: indexed,
    // resolvable, non-superseded fact count plus the latest summary. Like
    // inbox it is run-scoped and throws unavailable for a foreign run.
    /** @param {string|RunIdOrArgs} runIdOrArgs */
    memoryState(runIdOrArgs) {
      const args = typeof runIdOrArgs === 'string' ? { runId: runIdOrArgs } : runIdOrArgs;
      fields(args, ['runId', 'projectSessionId'], ['runId']);
      const { runId } = args;
      assertUuid(runId);
      if (args.projectSessionId !== undefined) assertUuid(args.projectSessionId);
      const projectSessionId = projectOfRun(runId);
      if (args.projectSessionId !== undefined && args.projectSessionId !== projectSessionId) {
        throw unavailable();
      }
      const workspace = resolveMemoryWorkspace(projectSessionId);
      const rows = core.tx((db) => ({ value: Object.values(db.memory)
        .filter((row) => row.runId === runId).map((row) => ({ ...row })) }));
      /** @type {Map<string, MemoryEntry>} */
      const entries = new Map(readMemory(workspace).map((e) => [e.id, e]));
      let factsCount = 0;
      let danglingCount = 0;
      /** @type {PersistentMemoryRow|null} */
      let latestSummary = null;
      for (const row of rows) {
        const entry = entries.get(row.factId);
        if (!entry) { danglingCount += 1; continue; }
        if (entry.status === 'vigente' && !row.supersededBy && !entry.replacedBy) {
          factsCount += 1;
          if (row.kind === 'summary'
              && (!latestSummary || String(row.createdAt) > String(latestSummary.createdAt))) {
            latestSummary = row;
          }
        }
      }
      return { state: 'found', runId, projectSessionId, factsCount,
        lastSummaryEventId: latestSummary?.eventId ?? null,
        summaryFactId: latestSummary?.factId ?? null, danglingCount };
    },
    // --- Self-improving (§7.5): propose/evaluate/apply/rollback/reevaluate.
    // See the slice note by assertCanEvaluate for states, roles and the
    // eval-composition rule. Proposals are editor+; evaluation is
    // coordinator+ or system; apply/rollback are coordinator+ with the
    // holder gate (mirror acceptDecision). MCP exposes propose/list/apply/
    // rollback only: evaluate needs an in-process runner, which the bridge
    // does not configure with a candidate-aware scorer this slice.
    /**
     * @param {ProposeSelfEditArgs} args
     * @param {string|undefined} operation
     */
    proposeSelfEdit(args, operation) {
      fields(args, ['runId', 'projectSessionId', 'kind', 'target', 'value', 'rationale', 'participantId', 'supersedes'],
        ['runId', 'kind', 'target', 'value', 'rationale']);
      const { runId, kind, target } = args;
      assertUuid(runId);
      if (args.projectSessionId !== undefined) assertUuid(args.projectSessionId);
      const def = parseSelfEditTarget(kind, target); // E_POLICY/E_INPUT before any write
      const value = validateSelfEditValue(def, args.value);
      if (Buffer.byteLength(JSON.stringify(value), 'utf8') > SELF_EDIT_VALUE_MAX_BYTES) throw input();
      const rationale = validateSelfEditRationale(args.rationale);
      if (args.supersedes !== undefined && (typeof args.supersedes !== 'string' || !uuid.test(args.supersedes))) throw input();
      const caller = callerOf(args.participantId, actor);
      const effective = effectiveOf(caller);
      if (!effective) throw input();
      const startedAt = emit.enabled ? performance.now() : 0;
      /** @type {{ projectSessionId: string }|undefined} */
      let createdInfo;
      const valueOut = core.tx((db) => {
        const run = core.runOf(db, runId);
        if (args.projectSessionId !== undefined && args.projectSessionId !== run.projectId) throw unavailable();
        assertRole(db, run, caller, 'editor');
        return core.once(db, runId, 'self-edit-propose', operation,
          [kind, target, value, rationale, args.supersedes ?? null, effective], () => {
            if (args.supersedes !== undefined) {
              const prior = recordOf(db.selfEdits, args.supersedes);
              if (!prior || prior.projectSessionId !== run.projectId) throw unavailable();
              if (prior.target !== target) throw input();
            }
            const workspace = resolveSelfEditWorkspace(run.projectId, def);
            const base = effectiveAt(db, def, run.projectId, workspace);
            const at = now();
            const id = randomUUID();
            db.selfEdits[id] = {
              id, projectSessionId: run.projectId, runId, kind, target,
              patch: { key: target, value: cloneSelfEditValue(value) },
              rationale,
              author: { id: effective, actor: caller.actor, claimed: caller.claimed, selfAsserted: caller.selfAsserted },
              baseHash: hash(base.value), baseValue: cloneSelfEditValue(base.value), baseAbsent: base.absent,
              createdAt: at, state: 'proposed',
              supersedes: args.supersedes ?? null,
              evalResult: null, evalClaimId: null,
              appliedAt: null, appliedBy: null, previousValue: null, previousAbsent: false,
              previousHash: null, previousProposalId: null,
              rolledBackAt: null, rolledBackBy: null, rollbackReason: null, rollbackOf: null,
            };
            createdInfo = { projectSessionId: run.projectId };
            return { value: { proposalId: id, runId, projectSessionId: run.projectId, kind, target,
              state: 'proposed', createdAt: at, baseHash: (/** @type {PersistentSelfEditRow} */ (db.selfEdits[id])).baseHash,
              authorId: effective, supersedes: args.supersedes ?? null }, changed: true };
          });
      });
      if (emit.enabled && createdInfo) {
        emit('selfedit.proposed', { runId, projectSessionId: createdInfo.projectSessionId,
          outcome: 'proposed',
          attributes: { proposalId: valueOut.proposalId, kind, target } }, startedAt);
      }
      return valueOut;
    },
    /** @param {ListSelfEditsArgs} [args] */
    listSelfEdits(args = {}) {
      fields(args, ['runId', 'projectSessionId', 'state'], []);
      if (args.runId === undefined && args.projectSessionId === undefined) throw input();
      if (args.runId !== undefined) assertUuid(args.runId);
      if (args.projectSessionId !== undefined) assertUuid(args.projectSessionId);
      if (args.state !== undefined && !['proposed', 'evaluating', 'accepted', 'rejected', 'rolled-back'].includes(args.state)) throw input();
      /** @type {string|null} */
      let resolvedProject = args.projectSessionId ?? null;
      return core.tx((db) => {
        if (args.runId !== undefined) {
          const run = core.runOf(db, args.runId);
          if (resolvedProject !== null && resolvedProject !== run.projectId) throw unavailable();
          resolvedProject = run.projectId;
        } else {
          authorize(/** @type {string} */ (resolvedProject));
        }
        const proposals = Object.values(db.selfEdits)
          .filter((row) => row.projectSessionId === resolvedProject
            && (args.runId === undefined || row.runId === args.runId)
            && (args.state === undefined || row.state === args.state))
          .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)) || a.id.localeCompare(b.id))
          .map((row) => JSON.parse(JSON.stringify(row)));
        return { value: { projectSessionId: resolvedProject, runId: args.runId ?? null, proposals } };
      });
    },
    /**
     * @param {string} projectSessionId
     * @param {string} target
     */
    effectiveSelfEditValue(projectSessionId, target) {
      assertUuid(projectSessionId);
      authorize(projectSessionId);
      const def = selfEditDefForTarget(target);
      const workspace = resolveSelfEditWorkspace(projectSessionId, def);
      return core.tx((db) => ({ value: cloneSelfEditValue(effectiveAt(db, def, projectSessionId, workspace).value) }));
    },
    /** @param {string} projectSessionId */
    effectiveSelfEditConfig(projectSessionId) {
      assertUuid(projectSessionId);
      authorize(projectSessionId);
      return core.tx((db) => ({ value: Object.fromEntries(
        Object.entries(db.selfEditConfig[projectSessionId] ?? {})
          .map(([key, entry]) => [key, cloneSelfEditValue(entry.value)])) }));
    },
    /**
     * @param {string|EvaluateSelfEditArgs} argsOrId
     * @param {Omit<EvaluateSelfEditArgs, 'proposalId'>} [maybeOptions]
     */
    async evaluateSelfEdit(argsOrId, maybeOptions) {
      const args = /** @type {EvaluateSelfEditArgs} */ (typeof argsOrId === 'string'
        ? { proposalId: argsOrId, ...(maybeOptions ?? {}) } : (argsOrId ?? {}));
      fields(args, ['proposalId', 'participantId', 'system', 'runEvals', 'suite', 'minScore'], ['proposalId']);
      const { proposalId } = args;
      assertUuid(proposalId);
      if (args.system !== undefined && typeof args.system !== 'boolean') throw input();
      if (args.runEvals !== undefined && typeof args.runEvals !== 'function') throw input();
      if (args.suite !== undefined && (typeof args.suite !== 'string' || !args.suite.trim() || args.suite.length > 64)) throw input();
      const minScore = args.minScore ?? SELF_EDIT_DEFAULT_MIN_SCORE;
      if (typeof minScore !== 'number' || !Number.isFinite(minScore) || minScore < 0 || minScore > 1) throw input();
      /**
       * @param {PersistentSelfEditRow} row
       * @param {Record<string, unknown>} [extra]
       * @returns {SelfEditView}
       */
      const viewOf = (row, extra = {}) => ({
        proposalId: row.id, runId: row.runId, projectSessionId: row.projectSessionId,
        kind: row.kind, target: row.target, state: row.state,
        evalResult: row.evalResult ? { ...row.evalResult } : null,
        alreadyEvaluated: false, alreadyEvaluating: false, ...extra,
      });
      const inflight = inflightEvals.get(proposalId);
      if (inflight) {
        // Shared with the in-flight caller only after this caller's own
        // role check (a claim without running the runner again).
        core.tx((db) => {
          const row = recordOf(db.selfEdits, proposalId);
          if (!row) throw unavailable();
          assertCanEvaluate(db, core.runOf(db, row.runId), args);
          return { value: true };
        });
        return inflight;
      }
      const promise = (async () => {
        const claimToken = randomUUID();
        const claim = core.tx(/** @type {(db: PersistentDb) => { value: EvaluateClaim, changed?: boolean }} */ ((db) => {
          const row = recordOf(db.selfEdits, proposalId);
          if (!row) throw unavailable();
          const run = core.runOf(db, row.runId);
          const evaluator = assertCanEvaluate(db, run, args);
          if (row.state === 'accepted' || row.state === 'rejected') {
            return { value: { kind: 'done', view: viewOf(row, { alreadyEvaluated: true }) } };
          }
          if (row.state === 'rolled-back') {
            throw fail('E_CONFLICT', 'A rolled-back proposal cannot be evaluated.');
          }
          if (row.state === 'evaluating') {
            return { value: { kind: 'evaluating', view: viewOf(row, { alreadyEvaluating: true }) } };
          }
          row.state = 'evaluating';
          row.evaluatingAt = now();
          row.evalClaimId = claimToken;
          row.evaluator = evaluator;
          return { value: { kind: 'claimed', candidate: candidateFor(db, row),
            meta: { runId: row.runId, projectSessionId: row.projectSessionId, kind: row.kind, target: row.target } },
          changed: true };
        }));
        if (claim.kind === 'done') return claim.view;
        if (claim.kind === 'evaluating') {
          // Another instance/process claimed it: bounded poll for its result
          // instead of running the evals a second time.
          const deadline = Date.now() + 10_000;
          for (;;) {
            const current = core.tx((db) => {
              const row = recordOf(db.selfEdits, proposalId);
              if (!row) throw unavailable();
              return { value: viewOf(row, {
                alreadyEvaluated: row.state === 'accepted' || row.state === 'rejected',
                alreadyEvaluating: row.state === 'evaluating',
              }) };
            });
            if (current.state !== 'evaluating') return current;
            if (Date.now() >= deadline) return current;
            await sleepMs(10);
          }
        }
        const startedAt = emit.enabled ? performance.now() : 0;
        const outcome = await runEvalOutcome({ candidate: claim.candidate, runEvals: args.runEvals,
          suite: args.suite, minScore });
        /** @type {{ score: number, gate: string, projectSessionId: string, kind: string, target: string, runId: string }|undefined} */
        let finalized;
        const valueOut = core.tx((db) => {
          const row = recordOf(db.selfEdits, proposalId);
          if (!row) throw unavailable();
          if (row.evalClaimId !== claimToken || row.state !== 'evaluating') {
            return { value: viewOf(row, { alreadyEvaluated: row.state === 'accepted' || row.state === 'rejected' }) };
          }
          row.evalResult = { ...outcome, at: now() };
          row.state = outcome.gate === 'pass' ? 'accepted' : 'rejected';
          row.evaluatedAt = row.evalResult.at;
          row.evalClaimId = null;
          finalized = { score: outcome.score, gate: outcome.gate, projectSessionId: row.projectSessionId,
            kind: row.kind, target: row.target, runId: row.runId };
          return { value: viewOf(row), changed: true };
        });
        if (emit.enabled && finalized) {
          emit('selfedit.evaluated', { runId: finalized.runId, projectSessionId: finalized.projectSessionId,
            outcome: 'evaluated',
            attributes: { proposalId, kind: finalized.kind, score: finalized.score } }, startedAt);
          emit(finalized.gate === 'pass' ? 'selfedit.accepted' : 'selfedit.rejected',
            { runId: finalized.runId, projectSessionId: finalized.projectSessionId,
              outcome: finalized.gate === 'pass' ? 'accepted' : 'rejected',
              attributes: { proposalId, kind: finalized.kind, score: finalized.score } }, startedAt);
        }
        return valueOut;
      })();
      inflightEvals.set(proposalId, promise);
      try { return await promise; } finally { inflightEvals.delete(proposalId); }
    },
    /** @param {ApplySelfEditArgs} args */
    applySelfEdit(args) {
      fields(args, ['proposalId', 'participantId'], ['proposalId']);
      const { proposalId } = args;
      assertUuid(proposalId);
      const caller = callerOf(args.participantId, actor);
      const meta = core.tx((db) => {
        const row = recordOf(db.selfEdits, proposalId);
        if (!row) throw unavailable();
        return { value: { projectSessionId: row.projectSessionId, runId: row.runId, kind: row.kind, target: row.target } };
      });
      const def = parseSelfEditTarget(meta.kind, meta.target);
      const workspace = resolveSelfEditWorkspace(meta.projectSessionId, def);
      const startedAt = emit.enabled ? performance.now() : 0;
      /** @type {{ projectSessionId: string, runId: string, kind: string, target: string }|undefined} */
      let appliedInfo;
      const valueOut = core.tx((db) => {
        const row = recordOf(db.selfEdits, proposalId);
        if (!row) throw unavailable();
        const run = core.runOf(db, row.runId);
        assertRole(db, run, caller, 'coordinator');
        assertHolder(db, run, caller, Date.parse(now()), localNodeId);
        if (row.appliedAt) {
          return { value: { proposalId: row.id, runId: row.runId, projectSessionId: row.projectSessionId,
            kind: row.kind, target: row.target, state: row.state, applied: true, alreadyApplied: true,
            appliedAt: row.appliedAt, previousHash: row.previousHash } };
        }
        if (row.state !== 'accepted') {
          throw fail('E_CONFLICT', 'Only an accepted proposal can be applied.');
        }
        const current = effectiveAt(db, def, row.projectSessionId, workspace);
        if (hash(current.value) !== row.baseHash) {
          throw fail('E_CONFLICT', 'The live value drifted since the proposal was made; refusing to blind-apply.');
        }
        const at = now();
        const previousProposalId = previousAppliedProposalId(db, row);
        writeSurfaceValue(db, def, row.projectSessionId, workspace, row.patch.value, false, row.id, at);
        row.previousValue = cloneSelfEditValue(current.value);
        row.previousAbsent = current.absent;
        row.previousHash = hash(current.value);
        row.previousProposalId = previousProposalId;
        row.appliedAt = at;
        row.appliedBy = effectiveOf(caller);
        row.appliedFromHash = hash(row.patch.value);
        row.applyEventId = core.append(db, run, { source: 'participant', to: 'coordinator',
          text: `self-edit:applied:${row.id}:${row.target}` });
        appliedInfo = { projectSessionId: row.projectSessionId, runId: row.runId, kind: row.kind, target: row.target };
        return { value: { proposalId: row.id, runId: row.runId, projectSessionId: row.projectSessionId,
          kind: row.kind, target: row.target, state: row.state, applied: true, alreadyApplied: false,
          appliedAt: at, previousHash: row.previousHash }, changed: true };
      });
      if (emit.enabled && appliedInfo) {
        emit('selfedit.applied', { runId: appliedInfo.runId, projectSessionId: appliedInfo.projectSessionId,
          outcome: 'applied',
          attributes: { proposalId, kind: appliedInfo.kind, target: appliedInfo.target } }, startedAt);
      }
      return valueOut;
    },
    /** @param {RollbackSelfEditArgs} args */
    rollbackSelfEdit(args) {
      fields(args, ['proposalId', 'participantId', 'reason'], ['proposalId']);
      const { proposalId } = args;
      assertUuid(proposalId);
      if (args.reason !== undefined && (typeof args.reason !== 'string' || args.reason.length > 256)) throw input();
      const caller = callerOf(args.participantId, actor);
      const meta = core.tx((db) => {
        const row = recordOf(db.selfEdits, proposalId);
        if (!row) throw unavailable();
        return { value: { projectSessionId: row.projectSessionId, runId: row.runId, kind: row.kind, target: row.target } };
      });
      const def = parseSelfEditTarget(meta.kind, meta.target);
      const workspace = resolveSelfEditWorkspace(meta.projectSessionId, def);
      const startedAt = emit.enabled ? performance.now() : 0;
      /** @type {{ projectSessionId: string }|undefined} */
      let rolledInfo;
      const valueOut = core.tx((db) => {
        const row = recordOf(db.selfEdits, proposalId);
        if (!row) throw unavailable();
        const run = core.runOf(db, row.runId);
        assertRole(db, run, caller, 'coordinator');
        assertHolder(db, run, caller, Date.parse(now()), localNodeId);
        if (row.state === 'rolled-back' && row.rolledBackAt) {
          return { value: { proposalId: row.id, runId: row.runId, projectSessionId: row.projectSessionId,
            kind: row.kind, target: row.target, state: 'rolled-back', rolledBack: true,
            alreadyRolledBack: true, rolledBackAt: row.rolledBackAt } };
        }
        if (!row.appliedAt) throw fail('E_CONFLICT', 'Only an applied proposal can be rolled back.');
        const current = effectiveAt(db, def, row.projectSessionId, workspace);
        if (row.appliedFromHash && hash(current.value) !== row.appliedFromHash) {
          throw fail('E_CONFLICT', 'The live value drifted since this proposal was applied; refusing to clobber it.');
        }
        const at = now();
        restorePreviousInTx(db, row, workspace, {
          by: effectiveOf(caller), reason: args.reason ? redactSecrets(args.reason.trim()) : 'manual', at,
        });
        rolledInfo = { projectSessionId: row.projectSessionId };
        return { value: { proposalId: row.id, runId: row.runId, projectSessionId: row.projectSessionId,
          kind: row.kind, target: row.target, state: row.state, rolledBack: true,
          alreadyRolledBack: false, rolledBackAt: at }, changed: true };
      });
      if (emit.enabled && rolledInfo) {
        emit('selfedit.rolled_back', { runId: meta.runId, projectSessionId: rolledInfo.projectSessionId,
          outcome: 'rolled-back',
          attributes: { proposalId, kind: meta.kind, target: meta.target } }, startedAt);
      }
      return valueOut;
    },
    /**
     * @param {string|ReevaluateSelfEditArgs} argsOrId
     * @param {Omit<ReevaluateSelfEditArgs, 'proposalId'>} [maybeOptions]
     */
    async reevaluateSelfEdit(argsOrId, maybeOptions) {
      const args = /** @type {ReevaluateSelfEditArgs} */ (typeof argsOrId === 'string'
        ? { proposalId: argsOrId, ...(maybeOptions ?? {}) } : (argsOrId ?? {}));
      fields(args, ['proposalId', 'participantId', 'system', 'runEvals', 'suite', 'epsilon'], ['proposalId']);
      const { proposalId } = args;
      assertUuid(proposalId);
      if (args.system !== undefined && typeof args.system !== 'boolean') throw input();
      if (args.runEvals !== undefined && typeof args.runEvals !== 'function') throw input();
      if (args.suite !== undefined && (typeof args.suite !== 'string' || !args.suite.trim() || args.suite.length > 64)) throw input();
      const epsilon = args.epsilon ?? SELF_EDIT_DEFAULT_EPSILON;
      if (typeof epsilon !== 'number' || !Number.isFinite(epsilon) || epsilon < 0 || epsilon > 1) throw input();
      const inflight = inflightReevals.get(proposalId);
      if (inflight) return inflight;
      const promise = (async () => {
        const claimToken = randomUUID();
        const meta = core.tx((db) => ({ value: recordOf(db.selfEdits, proposalId) ?? null }));
        if (!meta) throw unavailable();
        const def = parseSelfEditTarget(meta.kind, meta.target);
        const workspace = resolveSelfEditWorkspace(meta.projectSessionId, def);
        const claim = core.tx(/** @type {(db: PersistentDb) => { value: ReevaluateClaim, changed?: boolean }} */ ((db) => {
          const row = recordOf(db.selfEdits, proposalId);
          if (!row) throw unavailable();
          const run = core.runOf(db, row.runId);
          const evaluator = assertCanEvaluate(db, run, args);
          if (row.state === 'rolled-back') {
            return { value: { kind: 'rolled-back', view: {
              proposalId: row.id, runId: row.runId, projectSessionId: row.projectSessionId,
              kind: row.kind, target: row.target, state: row.state, rolledBack: true,
              alreadyRolledBack: true, acceptanceScore: row.evalResult?.score ?? null,
              reevalResult: row.reevalResult ? { ...row.reevalResult } : null } } };
          }
          if (!row.appliedAt) throw fail('E_CONFLICT', 'Only an applied proposal can be reevaluated.');
          if (!row.evalResult) throw fail('E_CONFLICT', 'The applied proposal has no acceptance score.');
          row.reevalClaimId = claimToken;
          row.reevaluator = evaluator;
          return { value: { kind: 'claimed', candidate: candidateFor(db, row), acceptanceScore: row.evalResult.score,
            meta: { runId: row.runId, projectSessionId: row.projectSessionId, kind: row.kind, target: row.target } },
          changed: true };
        }));
        if (claim.kind === 'rolled-back') return claim.view;
        const runnerFn = args.runEvals ?? runSelfEvals;
        // Score-drop rollback needs a measured score: a runner failure aborts
        // the re-evaluation (claim cleared) instead of rolling back blind.
        /** @type {SelfEditEvalResult} */
        let outcome;
        try {
          const raw = runnerFn ? await runnerFn(claim.candidate) : await defaultSelfEvalRunner(claim.candidate, { minScore: SELF_EDIT_DEFAULT_MIN_SCORE });
          outcome = await normalizeEvalOutcome(raw, {
            suite: args.suite ?? raw?.suite ?? (runnerFn ? 'custom' : 'evals-harness'),
            minScore: SELF_EDIT_DEFAULT_MIN_SCORE,
          });
        } catch (err) {
          core.tx((db) => {
            const row = recordOf(db.selfEdits, proposalId);
            if (row?.reevalClaimId === claimToken) { row.reevalClaimId = null; return { value: true, changed: true }; }
            return { value: true };
          });
          throw fail('E_STATE', `Re-evaluation runner failed: ${redactSecrets(String((/** @type {CodedError} */ (err)).message ?? err)).slice(0, 200)}`);
        }
        const startedAt = emit.enabled ? performance.now() : 0;
        /** @type {{ projectSessionId: string }|undefined} */
        let rolledInfo;
        const claimedAcceptanceScore = claim.acceptanceScore;
        const valueOut = core.tx((db) => {
          const row = recordOf(db.selfEdits, proposalId);
          if (!row) throw unavailable();
          const acceptanceScore = row.evalResult?.score ?? claimedAcceptanceScore;
          if (row.state === 'rolled-back' || row.reevalClaimId !== claimToken) {
            return { value: { proposalId: row.id, runId: row.runId, projectSessionId: row.projectSessionId,
              kind: row.kind, target: row.target, state: row.state,
              rolledBack: row.state === 'rolled-back', alreadyRolledBack: row.state === 'rolled-back',
              acceptanceScore, reevalResult: row.reevalResult ? { ...row.reevalResult } : null } };
          }
          const at = now();
          const reevalResult = { ...outcome, at, epsilon, acceptanceScore };
          row.reevalResult = reevalResult;
          const shouldRollback = outcome.score < acceptanceScore - epsilon;
          if (shouldRollback) {
            restorePreviousInTx(db, row, workspace, { by: row.reevaluator ?? 'system', reason: 'auto-eval-drop', at });
            rolledInfo = { projectSessionId: row.projectSessionId };
          }
          row.reevalClaimId = null;
          return { value: { proposalId: row.id, runId: row.runId, projectSessionId: row.projectSessionId,
            kind: row.kind, target: row.target, state: row.state, rolledBack: shouldRollback,
            alreadyRolledBack: false, acceptanceScore, reevalResult: { ...reevalResult } }, changed: true };
        });
        if (emit.enabled && rolledInfo) {
          emit('selfedit.rolled_back', { runId: claim.meta.runId, projectSessionId: rolledInfo.projectSessionId,
            outcome: 'rolled-back',
            attributes: { proposalId, kind: claim.meta.kind, target: claim.meta.target } }, startedAt);
        }
        return valueOut;
      })();
      inflightReevals.set(proposalId, promise);
      try { return await promise; } finally { inflightReevals.delete(proposalId); }
    },
    // Idempotent per requestKey while a live (pending or approved-unconsumed,
    // unexpired) row exists: replay returns that row with created:false.
    // After denied/expired/consumed, a fresh request is a new row (a new
    // human-review cycle), never a resurrection of the terminal row.
    /** @param {RequestApprovalArgs} args */
    requestApproval(args) {
      fields(args, ['projectSessionId', 'runId', 'actionKind', 'targetKey', 'ttlMs', 'participantId'],
        ['projectSessionId', 'actionKind', 'targetKey']);
      const { projectSessionId, actionKind } = args;
      assertUuid(projectSessionId);
      if (args.runId != null) assertUuid(args.runId);
      if (!APPROVAL_KINDS.includes(actionKind)) throw input();
      const ttlMs = args.ttlMs ?? DEFAULT_APPROVAL_TTL_MS;
      if (!integer(ttlMs) || ttlMs < 1 || ttlMs > 24 * 60 * 60 * 1000) throw input();
      const targetKeyHash = approvalTargetHash(args.targetKey);
      const caller = callerOf(args.participantId, actor);
      const requester = effectiveOf(caller);
      if (!requester) throw fail('E_POLICY', 'An approval request requires an identified requester.');
      authorize(projectSessionId);
      const startedAt = emit.enabled ? performance.now() : 0;
      let created = false;
      const value = core.tx((db) => {
        let run = null;
        if (args.runId != null) {
          run = core.runOf(db, args.runId);
          if (run.projectId !== projectSessionId) throw unavailable();
          assertRole(db, run, caller, 'editor');
        }
        const at = now();
        const atMs = Date.parse(at);
        const key = approvalRequestKey(projectSessionId, actionKind, targetKeyHash, requester);
        let changed = false;
        for (const row of Object.values(db.approvals)) {
          if (row.requestKey === key && expireApprovalRow(row, atMs)) changed = true;
        }
        const live = Object.values(db.approvals)
          .filter((row) => row.requestKey === key && !row.consumedAt
            && ['pending', 'approved'].includes(row.state))
          .sort((a, b) => String(b.requestedAt).localeCompare(String(a.requestedAt)))[0];
        if (live) return { value: { ...approvalView(live), created: false }, changed };
        const expiresAt = new Date(atMs + ttlMs).toISOString();
        const row = {
          id: randomUUID(), requestKey: key, projectSessionId, runId: args.runId ?? null,
          actionKind, targetKeyHash, requestedBy: requester, requestedByClaimed: caller.claimed ?? null,
          requestedAt: at, state: 'pending', decidedBy: null, decidedAt: null,
          ttlMs, expiresAt, consumedAt: null,
        };
        db.approvals[row.id] = row;
        created = true;
        return { value: { ...approvalView(row), created: true }, changed: true };
      });
      if (emit.enabled) {
        emit('safety.approval_requested', {
          ...(args.runId ? { runId: args.runId } : {}), projectSessionId, outcome: created ? 'created' : 'replayed',
          attributes: { approvalId: value.approvalId, actionKind, created },
        }, startedAt);
      }
      return value;
    },
    // Coordinator+ decides (multiplayer matrix; legacy mode passes like every
    // coordinator action). An identical replay returns the same row; a
    // different decision on a decided row is E_CONFLICT. Expired rows flip
    // to 'expired' (persisted via the marker return) and fail typed.
    /** @param {DecideApprovalArgs} args @returns {DecideApprovalResult} */
    decideApproval(args) {
      fields(args, ['approvalId', 'decision', 'participantId'], ['approvalId', 'decision']);
      assertUuid(args.approvalId);
      if (!['approved', 'denied'].includes(args.decision)) throw input();
      const caller = callerOf(args.participantId, actor);
      const startedAt = emit.enabled ? performance.now() : 0;
      let decidedNow = null;
      const value = core.tx(/** @type {(db: PersistentDb) => { value: DecideApprovalResult, changed?: boolean }} */ ((db) => {
        const row = recordOf(db.approvals, args.approvalId);
        if (!row) throw unavailable();
        authorize(row.projectSessionId);
        let run = null;
        if (row.runId) {
          run = core.runOf(db, row.runId);
          assertRole(db, run, caller, 'coordinator');
        } else if (!effectiveOf(caller)) {
          throw fail('E_POLICY', 'Deciding a project approval requires an identified coordinator.');
        }
        const at = now();
        if (expireApprovalRow(row, Date.parse(at))) {
          return { value: { ...approvalBlocked('expired') }, changed: true };
        }
        if (row.state === 'expired') return { value: { ...approvalBlocked('expired') } };
        if (row.state === 'pending') {
          row.state = args.decision;
          row.decidedBy = effectiveOf(caller);
          row.decidedAt = at;
          decidedNow = { ...approvalView(row) };
          return { value: { ...approvalView(row), alreadyDecided: false }, changed: true };
        }
        if (row.state !== args.decision) {
          throw fail('E_CONFLICT', 'This approval was already decided differently.');
        }
        return { value: { ...approvalView(row), alreadyDecided: true } };
      }));
      if ('blocked' in value && value.blocked) throwApprovalBlocked(value.blocked);
      if (emit.enabled && decidedNow) {
        emit('safety.approval_decided', {
          ...((/** @type {ApprovalView} */ (decidedNow)).runId ? { runId: (/** @type {ApprovalView} */ (decidedNow)).runId } : {}),
          projectSessionId: (/** @type {ApprovalView} */ (decidedNow)).projectSessionId, outcome: (/** @type {ApprovalView} */ (decidedNow)).state,
          attributes: { approvalId: (/** @type {ApprovalView} */ (decidedNow)).approvalId, actionKind: (/** @type {ApprovalView} */ (decidedNow)).actionKind },
        }, startedAt);
      }
      return value;
    },
    /** @param {ListApprovalsArgs} args */
    listApprovals(args) {
      fields(args, ['projectSessionId', 'runId', 'state'], ['projectSessionId']);
      const { projectSessionId, runId } = args;
      assertUuid(projectSessionId);
      if (runId !== undefined) assertUuid(runId);
      if (args.state !== undefined && !['pending', 'approved', 'denied', 'expired'].includes(args.state)) throw input();
      const none = { projectSessionId, runId: runId ?? null, approvals: [] };
      if (!authorizeProjectOrNull(projectSessionId)) return none;
      if (runId !== undefined) {
        /** @type {PersistentRun} */
        let run;
        try { run = core.tx((db) => ({ value: core.runOf(db, runId) })); }
        catch (err) {
          const coded = /** @type {CodedError} */ (err);
          if (['E_NOT_FOUND', 'E_SCOPE'].includes(coded.code)) return none;
          throw err;
        }
        if (run.projectId !== projectSessionId) return none;
      }
      return core.tx((db) => {
        const atMs = Date.parse(now());
        let changed = false;
        for (const row of Object.values(db.approvals)) {
          if (row.projectSessionId === projectSessionId && expireApprovalRow(row, atMs)) changed = true;
        }
        const approvals = Object.values(db.approvals)
          .filter((row) => row.projectSessionId === projectSessionId
            && (runId === undefined || row.runId === runId || row.runId === null)
            && (args.state === undefined || row.state === args.state))
          .sort((a, b) => String(a.requestedAt).localeCompare(String(b.requestedAt))
            || String(a.id).localeCompare(String(b.id)))
          .map(approvalView);
        return { value: { projectSessionId, runId: runId ?? null, approvals }, changed };
      });
    },
    // One-time consumption, checked-and-marked inside this tx (the host
    // calls it immediately before dispatch; a crash between consume and
    // dispatch loses the approval fail-closed, never replays it).
    /** @param {ConsumeApprovalArgs} args @returns {ConsumeApprovalResult} */
    consumeApproval(args) {
      fields(args, ['projectSessionId', 'runId', 'followupId', 'actionKind', 'targetKey', 'participantId'],
        ['projectSessionId', 'actionKind', 'targetKey']);
      const { projectSessionId, actionKind } = args;
      assertUuid(projectSessionId);
      if (args.runId != null) assertUuid(args.runId);
      if (args.followupId != null && (typeof args.followupId !== 'string' || !args.followupId)) throw input();
      if (!APPROVAL_KINDS.includes(actionKind)) throw input();
      const targetKeyHash = approvalTargetHash(args.targetKey);
      const caller = callerOf(args.participantId, actor);
      const requester = effectiveOf(caller);
      if (!requester) throw fail('E_POLICY', 'Consuming an approval requires an identified requester.');
      authorize(projectSessionId);
      const startedAt = emit.enabled ? performance.now() : 0;
      let consumedNow = null;
      const value = core.tx(/** @type {(db: PersistentDb) => { value: ConsumeApprovalResult, changed?: boolean }} */ ((db) => {
        let resolvedRunId = args.runId ?? null;
        if (args.followupId != null) {
          const followup = recordOf(db.followups, args.followupId);
          if (followup && followup.projectSessionId === projectSessionId && followup.runId) {
            resolvedRunId ??= followup.runId;
          }
        }
        if (resolvedRunId) {
          const run = core.runOf(db, resolvedRunId);
          if (run.projectId !== projectSessionId) return { value: { ...approvalBlocked('required') } };
          assertRole(db, run, caller, 'editor');
        }
        const at = now();
        const atMs = Date.parse(at);
        const key = approvalRequestKey(projectSessionId, actionKind, targetKeyHash, requester);
        let changed = false;
        const candidates = Object.values(db.approvals)
          .filter((row) => row.requestKey === key)
          .sort((a, b) => String(b.requestedAt).localeCompare(String(a.requestedAt)));
        for (const row of candidates) {
          if (expireApprovalRow(row, atMs)) changed = true;
        }
        const row = candidates.find((candidate) => !candidate.consumedAt
          && ['pending', 'approved'].includes(candidate.state)) ?? candidates[0];
        if (!row) return { value: { ...approvalBlocked('required') }, changed };
        if (row.runId && resolvedRunId && row.runId !== resolvedRunId) {
          return { value: { ...approvalBlocked('required') }, changed };
        }
        if (row.state === 'denied') return { value: { ...approvalBlocked('denied') }, changed };
        if (row.state === 'expired') return { value: { ...approvalBlocked('expired') }, changed };
        if (row.state !== 'approved' || row.consumedAt) {
          return { value: { ...approvalBlocked('required') }, changed };
        }
        row.consumedAt = at;
        consumedNow = { ...approvalView(row) };
        return { value: { ...approvalView(row) }, changed: true };
      }));
      if ('blocked' in value && value.blocked) throwApprovalBlocked(value.blocked);
      if (emit.enabled && consumedNow) {
        emit('safety.approval_consumed', {
          ...((/** @type {ApprovalView} */ (consumedNow)).runId ? { runId: (/** @type {ApprovalView} */ (consumedNow)).runId } : {}),
          projectSessionId: (/** @type {ApprovalView} */ (consumedNow)).projectSessionId, outcome: 'consumed',
          attributes: { approvalId: (/** @type {ApprovalView} */ (consumedNow)).approvalId, actionKind: (/** @type {ApprovalView} */ (consumedNow)).actionKind },
        }, startedAt);
      }
      return value;
    },
    /** @param {EvidenceArgs} args */
    evidence(args) {
      fields(args, ['eventId', 'detail'], ['eventId']);
      const { eventId, detail = 'both' } = args;
      assertUuid(eventId);
      if (!['execution', 'verification', 'both'].includes(detail)) throw input();
      return core.tx((db) => {
        const event = recordOf(db.events, eventId);
        const none = { value: { state: 'unavailable', eventId } };
        if (!event) return none;
        try { core.runOf(db, event.runId); }
        catch (err) { if (['E_NOT_FOUND', 'E_SCOPE'].includes((/** @type {CodedError} */ (err)).code)) return none; throw err; }
        if (!event.receipt) return none;
        const { receipt } = event;
        // Additive only: surface a decision accepted for this exact receipt.
        const accepted = recordOf(db.operations, hash(['decision-accept', event.runId, eventId]));
        const acceptedEventId = accepted?.value?.eventId;
        const acceptance = acceptedEventId ? recordOf(db.events, acceptedEventId) : undefined;
        const decision = acceptance && acceptance.runId === event.runId && acceptance.view?.decision
          && acceptance.view.replyTo === eventId
          ? { state: 'accepted', eventId: acceptance.view.eventId, ...acceptance.view.decision } : undefined;
        return { value: { eventId, state: 'found',
          ...(detail !== 'verification' ? { execution: receipt } : {}),
          ...(detail !== 'execution' ? { verification: { state: 'not_verified' } } : {}),
          ...(decision ? { decision } : {}) } };
      });
    },
    /** @param {ObserveArgs} args @returns {Promise<ObserveResult>} */
    async observe(args) {
      fields(args, ['runId', 'projectSessionId', 'sessionId', 'turn', 'messageId'], ['runId', 'projectSessionId', 'sessionId']);
      const { runId, projectSessionId, sessionId, turn, messageId } = args;
      assertUuid(projectSessionId);
      const external = Object.hasOwn(args, 'messageId');
      if (typeof sessionId !== 'string' || (external
        ? !openCodeSessionId.test(sessionId) || typeof messageId !== 'string' || !openCodeMessageId.test(messageId) || Object.hasOwn(args, 'turn')
        : !session.test(sessionId) || !integer(turn) || /** @type {number} */ (turn) < 1)) throw input();
      const key = hash(external ? ['opencode', projectSessionId, sessionId, messageId] : [projectSessionId, sessionId, turn]);
      // A nonzero exit over a completed Rack claim is a failure, whatever Rack
      // reported. Older receipts without a status normalize the same way here.
      /** @param {PersistentReceipt|undefined} receipt @returns {string|undefined} */
      const statusOf = (receipt) => receipt?.status
        ?? (receipt?.rackStatus === 'completed' && integer(receipt?.exitCode) && receipt?.exitCode !== 0 ? 'failed' : receipt?.rackStatus);
      // Terminal tool result (UPSTREAM-VISIBILITY): additive exitCode +
      // tokensReported read back from the stored receipt (the single source
      // of truth). Unreported renders explicit null in this MCP-shaped
      // result — never 0, never display text — while the STORED receipt
      // keeps the legacy absent-field shape (see the minting site below).
      /**
       * @param {PersistentEventRecord} old
       * @returns {{ state: 'terminal', eventId: string, status: string|undefined, exitCode: number|null, tokensReported: number|null }}
       */
      const resultOf = (old) => ({ state: 'terminal', eventId: old.view.eventId, status: statusOf(old.receipt),
        exitCode: old.receipt?.exitCode ?? null, tokensReported: tokensReportedOf(old.receipt) });
      /**
       * @param {PersistentDb} db
       * @returns {{ run: PersistentRun, attempt: PersistentAttempt|undefined, old: PersistentEventRecord|undefined }}
       */
      function binding(db) {
        const run = core.runOf(db, runId);
        if (run.projectId !== projectSessionId) throw unavailable();
        const attempt = recordOf(db.attempts, key);
        if (attempt && attempt.runId !== runId) throw fail('E_CONFLICT', 'That turn already belongs to another run.');
        const old = attempt?.eventId ? db.events[attempt.eventId] : undefined;
        if (attempt?.eventId && !old) throw fail('E_STATE', 'The receipt for that attempt could not be read.');
        return { run, attempt, old };
      }
      const startedAt = emit.enabled ? performance.now() : 0;
      const existing = core.tx((db) => ({ value: binding(db).old }));
      if (existing) {
        if (emit.enabled) {
          emit('run.observe_terminal', { runId, projectSessionId, sessionId, ...(external ? {} : { turn }),
            eventId: existing.view.eventId, outcome: 'replayed',
            attributes: { ...(external ? { messageId } : {}), status: statusOf(existing.receipt),
              execution: (/** @type {PersistentReceipt} */ (existing.receipt)).execution, exitCode: (/** @type {PersistentReceipt} */ (existing.receipt)).exitCode } }, startedAt);
        }
        return resultOf(existing);
      }
      /** @type {ObservedInfo} */
      let observed;
      /** @type {boolean} */
      let atTarget;
      /** @type {number|null} */
      let exitCode = null;
      if (external) {
        if (!observeOpenCode) throw fail('E_POLICY', 'OpenCode observation is not configured.');
        observed = await observeOpenCode(projectSessionId, sessionId, /** @type {string} */ (messageId));
        if (observed?.state !== 'pending' && (observed?.state !== 'terminal' || !terminal.has(observed.status))) {
          throw fail('E_STATUS', 'OpenCode did not confirm the turn.');
        }
        atTarget = true;
      } else {
        observed = await (/** @type {(projectSessionId: string, sessionId: string) => Promise<ObservedInfo>} */ (observe))(projectSessionId, sessionId);
        if (observed?.sessionId === sessionId && observed.status === 'interrupted') {
          throw fail('E_LAUNCH_INTERRUPTED', 'The launch receipt survived, but completion is unverified. Review the worktree before starting new work.');
        }
        if (observed?.sessionId !== sessionId || (observed.turn != null && (!integer(observed.turn) || observed.turn < 1))
            || (observed.turn ?? 1) > /** @type {number} */ (turn) || ['unavailable', 'launch-unknown'].includes(observed.status)) {
          throw fail('E_STATUS', 'Silka did not confirm that turn.');
        }
        atTarget = observed.turn === turn;
        const exit = observed.evidence?.observed?.exitCode;
        exitCode = integer(exit) ? /** @type {number} */ (exit) : null;
      }
      const finished = atTarget && terminal.has(observed.status);
      const effective = observed.status === 'completed' && exitCode !== null && exitCode !== 0 ? 'failed' : observed.status;
      const execution = exitCode === null ? 'terminal_unknown' : 'exited';
      /** @type {{ kind: string, eventId?: string, status?: string, execution?: string, exitCode?: number|null }|undefined} */
      let observedOutcome;
      const value = core.tx(/** @type {(db: PersistentDb) => { value: ObserveResult, changed?: boolean }} */ ((db) => {
        const { run, attempt: bound, old } = binding(db);
        if (old) {
          if (emit.enabled) {
            observedOutcome = { kind: 'replayed', eventId: old.view.eventId, status: statusOf(old.receipt),
              execution: (/** @type {PersistentReceipt} */ (old.receipt)).execution, exitCode: (/** @type {PersistentReceipt} */ (old.receipt)).exitCode };
          }
          return { value: resultOf(old) };
        }
        if (!atTarget) {
          if (emit.enabled) observedOutcome = { kind: 'pending' };
          return { value: { state: 'pending' } };
        }
        const attempt = bound ?? { runId, attemptId: randomUUID() };
        if (!finished) {
          if (!bound) { assertWriter(run, localNodeId); db.attempts[key] = attempt; }
          if (emit.enabled) observedOutcome = { kind: 'pending' };
          return { value: { state: 'pending' }, changed: !bound };
        }
        // Tokens-as-reported: stored only when the observed info actually
        // carried a complete usage report (see budget.mjs). Absent stays
        // absent on BOTH receipt shapes (full + view) — never 0, never
        // estimated — so every pre-existing stored receipt stays
        // byte-identical and still validates. This per-delegation field is
        // the source deriveSpend sums; the run-level spend at budget
        // marking is the separate `spentTokensReported` telemetry name.
        const tokensReported = tokensReportedOf(observed);
        const receipt = {
          receiptId: randomUUID(), projectId: run.projectId, runId,
          taskId: hash(external ? ['opencode', projectSessionId, sessionId] : [projectSessionId, sessionId]), attemptId: attempt.attemptId,
          binding: external ? { adapter: 'opencode', sessionId, messageId } : { adapter: 'agent-rack', sessionId, turn },
          observedAt: now(), status: effective, ...(external ? {} : { rackStatus: observed.status }), execution, exitCode,
          ...(tokensReported !== null ? { tokensReported } : {}),
          // §6.4: which hub build minted this receipt (and on which sync
          // node, when the store has one), so a receipt alone is diagnosable.
          hub: hubIdentityOf(buildIdentity(), localNodeId),
        };
        const text = (external ? 'Terminal status in OpenCode: ' : 'Terminal status in Rack: ') + effective
          + (effective !== observed.status ? ' (reported ' + observed.status + ')' : '')
          + (exitCode === null ? '; exit code not confirmed.' : '; exit code ' + exitCode + '.');
        // Minting a new receipt is a journal write: only the writer node may.
        assertWriter(run, localNodeId);
        const eventId = core.append(db, run, { source: 'runtime', text,
          receipt: { execution, exitCode, verification: 'not_verified',
            ...(tokensReported !== null ? { tokensReported } : {}) } }, receipt);
        db.attempts[key] = { ...attempt, eventId };
        if (emit.enabled) observedOutcome = { kind: 'terminal', eventId, status: effective, execution, exitCode };
        return { value: { state: 'terminal', eventId, status: effective, exitCode, tokensReported }, changed: true };
      }));
      if (emit.enabled && observedOutcome) {
        if (observedOutcome.kind === 'pending') {
          emit('run.observe_pending', { runId, projectSessionId, sessionId, ...(external ? {} : { turn }),
            outcome: 'pending', attributes: { ...(external ? { messageId } : {}) } }, startedAt);
        } else {
          emit('run.observe_terminal', { runId, projectSessionId, sessionId, ...(external ? {} : { turn }),
            eventId: observedOutcome.eventId, outcome: observedOutcome.kind,
            attributes: { ...(external ? { messageId } : {}), status: observedOutcome.status,
              execution: observedOutcome.execution, exitCode: observedOutcome.exitCode } }, startedAt);
        }
      }
      return value;
    },
  };
}
