import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { completionTarget, runFollowupPass } from './run-followup.mjs';
import { connectorRegistryForTarget } from './connectors.mjs';
import {
  FALLBACK_POLL_MS, RECONNECT_DELAY_MS, createCoalescingWake, createStoreWatchWake,
} from './watch-wake.mjs';
import { silkaConfigDir } from './paths.mjs';
import {
  createJsonlTelemetrySink, resolveTelemetryEmitter, resolveTelemetryFile, telemetryFileFromConfig,
} from './telemetry.mjs';
import { variantIdempotencyKey } from './persistent-runs.mjs';
import { runFeatureEnabled } from './feature-flags.mjs';
import { diffRunStates, replayRun, replaySummary } from './run-snapshots.mjs';

// Mission supervisor: ONE loop per run advancing a checkpoint sequence from
// durable state alone. No in-memory mission state is carried between passes:
// a fresh instance (or process) re-derives everything from the run inbox,
// follow-up reservations, accepted decisions and delivery records.
//
// State derivation per checkpoint i (in inbox order, checkpoints are
// sequential: cp i+1 launches only after cp i is published + decided):
//   launched   follow-up row for hash([project, {idempotencyKey}]) exists,
//              idempotencyKey = checkpoint key or mission:<runId>:cp:<i>
//   receipt    runtime inbox event whose evidence binds the row's session
//              (ordinal fallback while the session is still unresolved)
//   published  delivery record <directory>/<followupId>.json is phase=sent
//              for that exact receipt event (or the publish pass just ran)
//   decision   inbox decision event with replyTo === receipt eventId
//   verified   injected verify() (last checkpoint only); default requires a
//              completed receipt plus a recorded sha256 artifact hash
//   variants   checkpoint.variants {count 2..8, budget?}: N sibling rows keyed
//              base+':v'+i through the same reserve/delegate path (siblings,
//              SILKA_DEPTH unchanged); budget-exceeded variants are marked
//              exhausted and excluded, then the first verify-passing variant
//              in index order is claimed once as winner (see variantPass)
//   memory     optional additive dep {summarizeRun?, memoryState?}: the
//              complete pass stores the final run summary through it and
//              every pass exposes derived state as result.memory; without
//              the dep (or when it throws) the pass shape/state is exactly
//              as before — a mission never dies because memory did
//   budgets    optional per-run budget on the run record (persistent-runs
//              budgetState, fetched per pass; unsupported adapters degrade
//              to no-budget): before any NEW delegation (incl. variant and
//              retry delegates) an exhausted budget marks the durable pause
//              and returns state paused-budget with zero dispatch. Publish/
//              decision/verify of already-launched work are never gated —
//              pausing them would strand receipts. Checkpoint retries
//              (opt-in, last checkpoint): a verification failure delegates
//              base+':retry'+attempt with routing attempt escalated
//              cheap-first, bounded by retries and budget; without retries
//              the historical terminal needs-correction is unchanged.
//   halt       durable operator halt on the run record (persistent-runs
//              haltState/setHalted, fetched per pass through the same call
//              adapter; a missing route degrades to not-halted exactly like
//              budgets): while halted, pass and peek stop BEFORE any
//              delegate/publish/select-variant/variant-spawn and report
//              state 'halted' (noop). Journal and receipts are preserved;
//              clearing the halt resumes from derived state alone. This is
//              mission-advancement halting, never worker process killing.
//   cache      optional per-checkpoint semanticCache (opt-in): before
//              delegating, an exact normalized-text cache hit returns the
//              prior receipt reference (state cache-hit) instead of
//              launching; a successful settle stores the receipt. Cache
//              hits never fabricate a receipt/decision for this run.
//
// Pass -> resulting state (one action per pass; noop is first-class):
//   cp0 not launched / decision accepted -> delegate -> waiting-worker|advanced
//   launched, not published, worker runs -> noop     -> waiting-worker
//   launched, not published, worker done -> publish  -> published
//   published, non-last, no decision    -> noop     -> waiting-decision
//   published, last, verify passes      -> noop     -> complete
//   published, last, verify fails       -> noop     -> needs-correction
// Atomicity comes from the existing claims only: the delegation ledger
// (deterministic idempotency key), the delivery claim in watchCompletion,
// and the one-time decision operation. The supervisor never fabricates a
// decision and never polls Dot; decisions arrive externally via
// silka_run_accept_decision.

/**
 * @typedef {Error & { code: string }} SupervisorError
 * @typedef {{ [key: string]: unknown }} LooseObject
 * @typedef {(args: LooseObject) => Promise<unknown>} RunsMethod
 * @typedef {{ followups: RunsMethod, observe: RunsMethod, inbox: RunsMethod, evidence: RunsMethod, spawnVariants: RunsMethod, listVariants: RunsMethod, selectVariant: RunsMethod, markVariantExhausted: RunsMethod, memoryState: RunsMethod, summarizeRun: RunsMethod, listSchedulerRuns: RunsMethod, updateSchedulerState: RunsMethod, setSchedulerConfig: RunsMethod, budgetState: RunsMethod, setBudget: RunsMethod, markBudgetPaused: RunsMethod, haltState: RunsMethod, setHalted: RunsMethod, lookupSemanticCache: RunsMethod, storeSemanticCache: RunsMethod, heartbeatPresence: RunsMethod, listPresence: RunsMethod, grantRun: RunsMethod, revokeGrant: RunsMethod, listGrants: RunsMethod, takeoverRun: RunsMethod, writerState: RunsMethod, runSnapshot: RunsMethod, forkRun: RunsMethod, subscribe?: (listener: () => void) => (() => void), [key: string]: unknown }} RunsStore
 * @typedef {(name: string, args: LooseObject) => Promise<unknown>} CallFn
 * @typedef {{ maxTurns?: number, maxWallMs?: number }} VariantBudget
 * @typedef {{ workspace?: string, role?: string, access?: string, task?: string, acceptance?: string, idempotencyKey?: string, variants?: { count?: number, budget?: unknown }, retries?: number, semanticCache?: boolean, [key: string]: unknown }} CheckpointInput
 * @typedef {{ role: string, access: string, task: string, acceptance: string, idempotencyKey: string, workspace?: string, variants?: { count: number, budget: VariantBudget }, retries?: number, semanticCache?: boolean, delegateFields: { role: string, access: string, task: string, acceptance: string, idempotencyKey: string, workspace?: string } }} NormalizedCheckpoint
 * @typedef {{ status?: string, exitCode?: number | null, artifactHash?: unknown, artifact?: unknown, binding?: LooseObject | null, [key: string]: unknown }} ReceiptExecution
 * @typedef {{ execution?: ReceiptExecution | null, verification?: LooseObject | null, artifactHash?: unknown, [key: string]: unknown }} EvidenceLike
 * @typedef {{ projectSessionId: string, runId: string, checkpointIndex: number, checkpoint: NormalizedCheckpoint, receiptEventId: string, evidence: EvidenceLike, sessionId?: string | null, followupId?: string, variantIndex?: number, statusEvidence?: unknown }} VerifyCtx
 * @typedef {{ passed: boolean, reason?: string }} VerifyResult
 * @typedef {(ctx: VerifyCtx) => (Promise<VerifyResult | boolean> | VerifyResult | boolean)} VerifyFn
 * @typedef {{ summarizeRun?: (args: { runId: string, projectSessionId: string }) => Promise<{ factId?: unknown, eventId?: unknown, [key: string]: unknown } | null | undefined>, memoryState?: (args: { runId: string, projectSessionId: string }) => Promise<{ factsCount: number, lastSummaryEventId?: unknown, summaryFactId?: unknown, [key: string]: unknown } | null | undefined> }} MemoryDep
 * @typedef {{ sessionId?: string, reused?: boolean, agent?: string, model?: unknown, [key: string]: unknown }} DelegateResult
 * @typedef {(fields: LooseObject, beforeLaunch?: () => (Promise<unknown> | unknown)) => Promise<DelegateResult | undefined>} DelegateFn
 * @typedef {(runId: string, projectSessionId: string, idempotencyKey: string) => (Promise<unknown> | unknown)} ReserveDelegationFn
 * @typedef {{ projectSessionId: string, repo: string, pr: number, wakeOnMessages: boolean, connector: string, connectorOptions: LooseObject }} CompletionTarget
 * @typedef {{ id: string, state?: string, code?: string, commentId?: unknown, eventId?: string, [key: string]: unknown }} PublishRow
 * @typedef {{ projectSessionId: string, runId: string, checkpoints?: unknown, target?: unknown, directory?: string, delegate: DelegateFn, reserveDelegation?: ReserveDelegationFn, publisher?: unknown, verify?: VerifyFn, readStatusEvidence?: (ctx: LooseObject) => Promise<unknown>, publishPass?: (args: LooseObject) => Promise<PublishRow[]>, call?: CallFn, runs?: RunsStore, telemetry?: unknown, now?: unknown, memory?: MemoryDep, nodeId?: string, budget?: boolean, halt?: boolean, connector?: unknown, connectors?: unknown, connectorRegistry?: unknown }} SupervisorDeps
 * @typedef {{ exhausted?: boolean, budget?: LooseObject, spend?: { turns?: number | null, wallMs?: number | null, tokensReported?: number | null, tokensState?: string | null }, [key: string]: unknown }} BudgetState
 * @typedef {{ halted?: boolean, halt?: { at?: unknown, by?: unknown } | null, [key: string]: unknown }} HaltState
 * @typedef {{ writerNodeId?: string | null, writeEpoch?: number, [key: string]: unknown }} WriterState
 * @typedef {{ id: string, runId: string, sessionId?: string | null, [key: string]: unknown }} FollowupRow
 * @typedef {{ eventId: string, source: string, decision?: unknown, replyTo?: string, [key: string]: unknown }} InboxItem
 * @typedef {{ eventId: string, execution: ReceiptExecution | null | undefined, evidence: EvidenceLike, sessionId: string | null, status: unknown }} ReceiptInfo
 * @typedef {{ items: InboxItem[], byId: Map<string, FollowupRow>, receipts: ReceiptInfo[], decisions: Map<string, InboxItem>, sentIds: Set<string> }} SnapshotData
 * @typedef {{ attempt: number, key: string, followupId: string, row: FollowupRow | null, sessionId: string | null, receipt: ReceiptInfo | null, published: boolean }} AttemptInfo
 * @typedef {{ index: number, cp: NormalizedCheckpoint, followupId: string, row: FollowupRow | null, sessionId: string | null, receipt: ReceiptInfo | null, published: boolean, attempt: number, attempts: AttemptInfo[], attemptsUsed: number, decision: InboxItem | null }} DerivedCp
 * @typedef {{ index: number, followupId: string, sessionId?: string | null, exhausted?: boolean, idempotencyKey: string, budget?: VariantBudget | null, spawnedAt?: string, _receipt?: ReceiptInfo | null, _receiptEventId?: string, [key: string]: unknown }} VariantRow
 * @typedef {{ winnerIndex: number, [key: string]: unknown }} VariantSelection
 * @typedef {{ state: string, action: string, runId: string, projectSessionId: string, reason?: string, checkpointIndex?: number, followupId?: string, sessionId?: string | null, receiptEventId?: string, commentId?: unknown, halted?: boolean, halt?: { at: unknown, by: unknown }, writerNodeId?: string | null, writeEpoch?: number, memory?: unknown, [key: string]: unknown }} PassResult
 * @typedef {PassResult & { ready: boolean, active: boolean, terminal: boolean }} PeekResult
 * @typedef {{ settled?: false, result: PassResult } | { settled: true, winnerIndex: number }} VariantOutcome
 * @typedef {{ hit?: unknown, eventId: string, runId?: string, key?: string, [key: string]: unknown }} CacheHit
 * @typedef {{ wait: (opts: { timeoutMs: number, sleep?: unknown, timers?: unknown, signal?: AbortSignal }) => Promise<string>, clearPending?: () => void, notify?: () => void }} WakeGateLike
 * @typedef {{ once?: boolean, sleep?: unknown, intervalMs?: number, fallbackMs?: number, wake?: WakeGateLike, timers?: unknown, signal?: AbortSignal, onPass?: (result: PassResult) => (Promise<unknown> | unknown), onFallbackPickup?: (result: PassResult) => void, maxPasses?: number }} SupervisorWatchOpts
 * @typedef {{ pass: () => Promise<PassResult>, peek: () => Promise<PeekResult>, watch: (opts?: SupervisorWatchOpts) => Promise<PassResult | undefined> }} Supervisor
 * @typedef {{ call: CallFn, close: () => Promise<unknown>, [key: string]: unknown }} SupervisorConnection
 * @typedef {{ telemetryFile?: string, telemetry?: unknown, now?: unknown, directory?: string, connectorRegistry?: unknown, connector?: unknown, connectors?: unknown, webhook?: unknown, github?: unknown, chat?: unknown, voice?: unknown, fallbackMs?: number, intervalMs?: number, reconnectDelayMs?: number, connect?: () => Promise<SupervisorConnection>, publisher?: unknown, verify?: VerifyFn, onPass?: (result: PassResult) => (Promise<unknown> | unknown), readStatusEvidence?: (ctx: LooseObject) => Promise<unknown>, once?: boolean, wake?: WakeGateLike, runsDirectory?: string, quiet?: boolean, sleep?: unknown, timers?: unknown, signal?: AbortSignal, onFallbackPickup?: (result: PassResult) => void, [key: string]: unknown }} WatchMissionOpts
 */

const completionTargetTyped = /** @type {(value: unknown) => CompletionTarget} */ (/** @type {object} */ (completionTarget));
const runFollowupPassTyped = /** @type {(opts: LooseObject) => Promise<PublishRow[]>} */ (/** @type {object} */ (runFollowupPass));
const createStoreWatchWakeTyped = /** @type {(opts: { directory: string, onError?: (err: unknown) => void }) => { wake: WakeGateLike, error: unknown, close: () => void }} */ (/** @type {object} */ (createStoreWatchWake));

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const sha256Hex = /^[0-9a-f]{64}$/;
const keyPattern = /^[A-Za-z0-9_.:-]{1,128}$/;
const aliasPattern = /^[a-z][a-z0-9-]{0,63}$/;
/** @type {(code: string, message: string) => SupervisorError} */
const fail = (code, message) => Object.assign(new Error(message), { code });
/** @type {() => SupervisorError} */
const input = () => fail('E_INPUT', 'Invalid mission supervisor arguments.');
/** @type {(value: unknown) => string} */
const hashOf = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

/** @type {(runId: string, index: number) => string} */
export const missionIdempotencyKey = (runId, index) => `mission:${runId}:cp:${index}`;
// Verify-failure retry of the last checkpoint (attempt>=1, retries-bounded):
// a fresh deterministic key so the delegation ledger treats it as a new
// launch while a restarted supervisor re-derives the same attempt sequence.
/** @type {(baseKey: string, attempt: number) => string} */
export const missionRetryKey = (baseKey, attempt) => `${baseKey}:retry${attempt}`;
// Mirrors persistent-runs registerFollowup: id = hash([projectSessionId, target]).
/** @type {(projectSessionId: string, idempotencyKey: string) => string} */
export const expectedFollowupId = (projectSessionId, idempotencyKey) =>
  hashOf([projectSessionId, { idempotencyKey }]);

/**
 * @param {unknown} budget
 * @returns {VariantBudget}
 */
function normalizeVariantBudget(budget) {
  if (budget === undefined) return {};
  if (!budget || typeof budget !== 'object' || Array.isArray(budget)
      || Object.keys(budget).some((k) => !['maxTurns', 'maxWallMs'].includes(k))) throw input();
  const budgetObj = /** @type {LooseObject} */ (budget);
  /** @type {VariantBudget} */
  const normalized = {};
  for (const key of ['maxTurns', 'maxWallMs']) {
    if (budgetObj[key] !== undefined) {
      if (!Number.isSafeInteger(budgetObj[key]) || /** @type {number} */ (budgetObj[key]) < 1) throw input();
      /** @type {Record<string, number>} */ (normalized)[key] = /** @type {number} */ (budgetObj[key]);
    }
  }
  return normalized;
}

/**
 * @param {string} runId
 * @param {unknown} checkpoints
 * @returns {NormalizedCheckpoint[]}
 */
function normalizeCheckpoints(runId, checkpoints) {
  if (!Array.isArray(checkpoints) || checkpoints.length < 1 || checkpoints.length > 32) throw input();
  const cps = /** @type {CheckpointInput[]} */ (checkpoints);
  return cps.map((cp, index) => {
    if (!cp || typeof cp !== 'object' || Array.isArray(cp)
        || Object.keys(cp).some((k) => !['workspace', 'role', 'access', 'task', 'acceptance', 'idempotencyKey', 'variants', 'retries', 'semanticCache'].includes(k))) throw input();
    // retries (COST-BUDGETS): bounded verify-failure re-delegations of the
    // LAST checkpoint, each escalating the routing attempt (cheap-first).
    // Default 0 keeps the historical terminal needs-correction exactly.
    if (cp.retries !== undefined && (!Number.isSafeInteger(cp.retries) || cp.retries < 0 || cp.retries > 8)) throw input();
    const retries = cp.retries ?? 0;
    // semanticCache: opt-in exact-hash lookup before delegating this
    // checkpoint (and store on successful settle). Boolean true only.
    if (cp.semanticCache !== undefined && cp.semanticCache !== true) throw input();
    if (cp.semanticCache === true && cp.variants !== undefined) throw input();
    const role = cp.role ?? 'implement';
    const access = cp.access ?? (role === 'review' ? 'read-only' : 'workspace-write');
    if (!['plan', 'implement', 'review'].includes(role)
        || !['read-only', 'workspace-write'].includes(access)
        || (role === 'review' && access !== 'read-only')
        || (cp.workspace !== undefined && (typeof cp.workspace !== 'string' || !aliasPattern.test(cp.workspace)))
        || typeof cp.task !== 'string' || !cp.task.trim() || cp.task.length > 12000
        || typeof cp.acceptance !== 'string' || !cp.acceptance.trim() || cp.acceptance.length > 3000) throw input();
    const idempotencyKey = cp.idempotencyKey ?? missionIdempotencyKey(runId, index);
    if (!keyPattern.test(idempotencyKey)) throw input();
    if (retries > 0 && !keyPattern.test(`${idempotencyKey}:retry${retries}`)) throw input();
    // Best-of-N variants (§7.6 slice): the checkpoint delegate fields stay
    // single-task; variants only multiply the idempotency key (base + ':v'+i)
    // through the existing delegate/reserve path. Depth is unchanged:
    // variants are siblings of the checkpoint, never a delegation level.
    /** @type {{ count: number, budget: VariantBudget } | undefined} */
    let variants;
    if (cp.variants !== undefined) {
      const raw = cp.variants;
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)
          || Object.keys(raw).some((k) => !['count', 'budget'].includes(k))
          || !Number.isSafeInteger(raw.count) || /** @type {number} */ (raw.count) < 2 || /** @type {number} */ (raw.count) > 8
          || variantIdempotencyKey(idempotencyKey, 7).length > 128) throw input();
      variants = { count: /** @type {number} */ (raw.count), budget: normalizeVariantBudget(raw.budget) };
    }
    /** @type {NormalizedCheckpoint['delegateFields']} */
    const fields = { role, access, task: /** @type {string} */ (cp.task), acceptance: /** @type {string} */ (cp.acceptance), idempotencyKey,
      ...(cp.workspace ? { workspace: cp.workspace } : {}) };
    return { ...fields, ...(variants ? { variants } : {}),
      ...(retries ? { retries } : {}),
      ...(cp.semanticCache === true ? { semanticCache: true } : {}),
      delegateFields: fields };
  });
}

/**
 * @param {{ evidence?: EvidenceLike | null, statusEvidence?: unknown }} ctx
 * @returns {VerifyResult}
 */
export function defaultMissionVerify({ evidence, statusEvidence }) {
  const seObj = /** @type {LooseObject | null | undefined} */ (statusEvidence);
  const execution = evidence?.execution;
  if (!execution || execution.status !== 'completed') {
    return { passed: false, reason: 'final receipt is not completed' };
  }
  if (execution.exitCode !== null && execution.exitCode !== undefined && execution.exitCode !== 0) {
    return { passed: false, reason: 'final receipt exit code is not zero' };
  }
  const artifact = [/** @type {LooseObject | null | undefined} */ (seObj?.verification)?.artifact, evidence?.verification?.artifact,
    execution.artifactHash, execution.artifact, evidence?.artifactHash]
    .find((value) => typeof value === 'string' && sha256Hex.test(value));
  if (!artifact) return { passed: false, reason: 'no artifact hash recorded' };
  return { passed: true };
}

/**
 * @param {RunsStore} runs
 * @returns {CallFn}
 */
export function callFromRuns(runs) {
  /** @type {Record<string, (args: LooseObject) => unknown>} */
  const routes = {
    silka_run_followups: (args) => runs.followups(args),
    silka_run_observe: (args) => runs.observe(args),
    silka_run_inbox: (args) => runs.inbox(args),
    silka_run_evidence: (args) => runs.evidence(args),
    silka_run_spawn_variants: (args) => runs.spawnVariants(args),
    silka_run_variants: (args) => runs.listVariants(args),
    silka_run_select_variant: (args) => runs.selectVariant(args),
    silka_run_mark_variant_exhausted: (args) => runs.markVariantExhausted(args),
    silka_run_memory_state: (args) => runs.memoryState(args),
    silka_run_summarize_run: (args) => runs.summarizeRun(args),
    // Multi-mission scheduler state (mission-scheduler.mjs) rides the same
    // adapter: discovery/config/state over the one persistent-runs store.
    silka_run_list_scheduler_runs: (args) => runs.listSchedulerRuns(args),
    silka_run_update_scheduler_state: (args) => runs.updateSchedulerState(args),
    silka_run_set_scheduler_config: (args) => runs.setSchedulerConfig(args),
    // Per-run budgets + exact-hash cache (COST-BUDGETS): store methods over
    // the same adapter; older bridges without them degrade to no-budget.
    silka_run_budget_state: (args) => runs.budgetState(args),
    silka_run_set_budget: (args) => runs.setBudget(args),
    silka_run_mark_budget_paused: (args) => runs.markBudgetPaused(args),
    // Durable operator halt (rack-view): same adapter; an older store
    // without haltState degrades fetchHalt to not-halted (see below).
    silka_run_halt_state: (args) => runs.haltState(args),
    silka_run_set_halted: (args) => runs.setHalted(args),
    silka_run_semantic_cache_lookup: (args) => runs.lookupSemanticCache(args),
    silka_run_semantic_cache_store: (args) => runs.storeSemanticCache(args),
    // Multiplayer (persistent-runs): presence/grants/takeover ride the same
    // adapter; a held run surfaces E_HELD from the coordinator claims below.
    silka_run_heartbeat_presence: (args) => runs.heartbeatPresence(args),
    silka_run_list_presence: (args) => runs.listPresence(args),
    silka_run_grant: (args) => runs.grantRun(args),
    silka_run_revoke_grant: (args) => runs.revokeGrant(args),
    silka_run_list_grants: (args) => runs.listGrants(args),
    silka_run_takeover: (args) => runs.takeoverRun(args),
    // Time travel (§7.4): snapshot/fork are store methods; replay/diff are
    // pure derivations over snapshots taken server-side here, so the bridge
    // never ships event texts back for recomputation. Replay/diff results
    // carry ids/hashes only (replaySummary strips the event records).
    // Cross-node writer state (run-sync): read-only; the supervisor only
    // fetches it when deps.nodeId is configured (see fetchWriter).
    silka_run_writer_state: (args) => runs.writerState(args),
    silka_run_snapshot: (args) => runs.runSnapshot(args),
    silka_run_fork: (args) => runs.forkRun(args),
    silka_run_replay: async (args) => replaySummary(await replayRun(
      { runs, runId: args.runId },
      { uptoEventId: args.atEventId, checkpointCount: args.checkpointCount })),
    silka_run_diff: (args) => diffRunStates(
      runs.runSnapshot({ runId: args.runIdA, ...(args.atEventIdA ? { eventId: args.atEventIdA } : {}) }),
      runs.runSnapshot({ runId: args.runIdB, ...(args.atEventIdB ? { eventId: args.atEventIdB } : {}) })),
  };
  return async (name, args) => {
    const route = routes[name];
    if (!route) throw fail('E_INPUT', 'Unsupported run call: ' + name);
    return route(args);
  };
}

/**
 * @param {Partial<SupervisorDeps>} [depsIn]
 * @returns {Supervisor}
 */
export function createMissionSupervisor(depsIn = {}) {
  const deps = /** @type {SupervisorDeps} */ (depsIn);
  const { projectSessionId, runId, checkpoints, target, directory, delegate, reserveDelegation,
    publisher, verify, readStatusEvidence, publishPass } = deps;
  if (typeof projectSessionId !== 'string' || !uuid.test(projectSessionId)
      || typeof runId !== 'string' || !uuid.test(runId)
      || typeof delegate !== 'function') throw input();
  const plan = normalizeCheckpoints(runId, checkpoints);
  const call = /** @type {CallFn} */ (deps.call ?? (deps.runs ? callFromRuns(deps.runs) : undefined));
  if (typeof call !== 'function') throw input();
  const destination = target === undefined ? undefined : completionTargetTyped(target);
  if (!publishPass && (!destination || typeof directory !== 'string' || !directory)) throw input();
  // Opt-in injected sink (default shared no-op when unset): supervisor.pass
  // events are emitted here, where action/state/duration are already known.
  const emit = resolveTelemetryEmitter(deps.telemetry, { now: deps.now });
  const memory = deps.memory;
  if (memory !== undefined && (!memory || typeof memory !== 'object' || Array.isArray(memory)
      || (memory.summarizeRun !== undefined && typeof memory.summarizeRun !== 'function')
      || (memory.memoryState !== undefined && typeof memory.memoryState !== 'function'))) throw input();
  // Cross-node writer identity (run-sync): only when configured does the
  // supervisor fetch writer state and report held on a non-writer node.
  // Unset keeps the historical local-first pass byte-identical (no fetch).
  if (deps.nodeId !== undefined && (typeof deps.nodeId !== 'string'
      || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(deps.nodeId))) throw input();

  /**
   * @param {Set<string>} [sentIds]
   * @returns {Promise<SnapshotData>}
   */
  async function snapshot(sentIds = new Set()) {
    /** @type {InboxItem[]} */
    const items = [];
    /** @type {unknown} */
    let after;
    for (let page = 0; page < 1000; page += 1) {
      const result = /** @type {{ items?: unknown, hasMore?: unknown, nextCursor?: unknown } | null} */ (await call('silka_run_inbox', { runId, ...(after ? { after } : {}), limit: 100 }));
      if (!Array.isArray(result?.items)) throw fail('E_STATE', 'Run inbox is unavailable.');
      items.push(.../** @type {InboxItem[]} */ (result.items));
      if (!result.hasMore) break;
      after = result.nextCursor;
      if (page === 999) throw fail('E_STATE', 'Run inbox is too large.');
    }
    const listing = /** @type {{ targets?: unknown } | null} */ (await call('silka_run_followups', {}));
    const rows = /** @type {FollowupRow[]} */ ((listing?.targets ?? [])).filter((row) => row.runId === runId);
    const byId = new Map(rows.map((row) => [row.id, row]));
    /** @type {ReceiptInfo[]} */
    const receipts = [];
    for (const item of items) {
      if (item.source !== 'runtime') continue;
      const evidence = /** @type {EvidenceLike} */ (await call('silka_run_evidence', { eventId: item.eventId }));
      const execution = evidence?.execution;
      const binding = /** @type {LooseObject | null | undefined} */ (execution?.binding);
      receipts.push({ eventId: item.eventId, execution, evidence,
        sessionId: /** @type {string | null} */ (binding?.sessionId ?? null), status: execution?.status ?? null });
    }
    const decisions = new Map(items.filter((item) => item.decision && item.replyTo)
      .map((item) => [/** @type {string} */ (item.replyTo), item]));
    return { items, byId, receipts, decisions, sentIds };
  }

  /**
   * @param {SnapshotData} snap
   * @param {number} index
   * @returns {DerivedCp}
   */
  function derive(snap, index) {
    const cp = /** @type {NormalizedCheckpoint} */ (plan[index]);
    // Ordinal fallback (session still unresolved): variant receipts belong
    // to their own checkpoint flow, so exclude them from the pool and shift
    // the position by the number of variant checkpoints before this one.
    /** @type {Set<string> | null} */
    let variantSessions = null;
    let poolIndex = index;
    for (let j = 0; j < plan.length; j += 1) {
      const planJ = /** @type {NormalizedCheckpoint} */ (plan[j]);
      if (!planJ.variants) continue;
      if (j < index) poolIndex -= 1;
      variantSessions ??= new Set();
      for (let i = 0; i < planJ.variants.count; i += 1) {
        const resolved = snap.byId.get(expectedFollowupId(projectSessionId,
          variantIdempotencyKey(planJ.idempotencyKey, i)))?.sessionId;
        if (resolved) variantSessions.add(resolved);
      }
    }
    const pool = variantSessions
      ? snap.receipts.filter((r) => !variantSessions.has(/** @type {string} */ (r.sessionId))) : snap.receipts;
    // Retry attempts (last checkpoint only, bounded by cp.retries): attempt 0
    // is the original key; attempt n>=1 is base+':retry'+n. The CURRENT
    // attempt is the last one with a launched row — earlier attempts'
    // receipts stay in the journal as history and are never re-verified.
    /** @type {AttemptInfo[]} */
    const attempts = [];
    /** @type {Set<ReceiptInfo>} */
    const assigned = new Set();
    for (let attempt = 0; attempt <= (cp.retries ?? 0); attempt += 1) {
      const key = attempt === 0 ? cp.idempotencyKey : missionRetryKey(cp.idempotencyKey, attempt);
      const attFollowupId = expectedFollowupId(projectSessionId, key);
      const attRow = snap.byId.get(attFollowupId) ?? null;
      const attSessionId = /** @type {string | null} */ (attRow?.sessionId ?? null);
      let attReceipt = attSessionId ? snap.receipts.find((r) => r.sessionId === attSessionId) : undefined;
      if (!attReceipt && !attSessionId) {
        const ordinal = pool[poolIndex + attempt];
        if (ordinal && !assigned.has(ordinal)) attReceipt = ordinal;
      }
      if (attReceipt) assigned.add(attReceipt);
      let attPublished = false;
      if (attReceipt && attRow) {
        if (snap.sentIds.has(attRow.id)) attPublished = true;
        else if (directory) {
          try {
            const record = JSON.parse(fs.readFileSync(path.join(directory, attRow.id + '.json'), 'utf8'));
            attPublished = record?.phase === 'sent' && record?.eventId === attReceipt.eventId;
          } catch { attPublished = false; }
        }
      }
      attempts.push({ attempt, key, followupId: attFollowupId, row: attRow,
        sessionId: attSessionId, receipt: attReceipt ?? null, published: attPublished });
    }
    const current = /** @type {AttemptInfo} */ ([...attempts].reverse().find((a) => a.row) ?? attempts[0]);
    const receipt = current.receipt;
    return { index, cp, followupId: current.followupId, row: current.row, sessionId: current.sessionId,
      receipt, published: current.published, attempt: current.attempt, attempts,
      attemptsUsed: attempts.filter((a) => a.row).length,
      decision: receipt ? snap.decisions.get(receipt.eventId) ?? null : null };
  }

  /**
   * @returns {Promise<PublishRow[]>}
   */
  async function publish() {
    if (publishPass) {
      return publishPass({ target: destination, directory, call, publisher, projectSessionId, runId,
        telemetry: deps.telemetry, now: deps.now });
    }
    // Connector passthrough (connectors slice): an explicit resolved
    // connector / registry in deps wins in runFollowupPass; a legacy
    // publisher keeps serving github targets exactly as before.
    return runFollowupPassTyped({ target: destination, directory, call, publisher,
      connector: deps.connector, connectors: deps.connectors, connectorRegistry: deps.connectorRegistry,
      telemetry: deps.telemetry, now: deps.now });
  }

  /**
   * @param {VerifyCtx} ctx
   * @returns {Promise<VerifyResult>}
   */
  async function runVerify(ctx) {
    if (readStatusEvidence) {
      try { ctx.statusEvidence = await readStatusEvidence(ctx); } catch { ctx.statusEvidence = undefined; }
    }
    if (!verify) return defaultMissionVerify(ctx);
    const raw = await verify(ctx);
    if (typeof raw === 'boolean') return { passed: raw, reason: raw ? undefined : 'verification failed' };
    return { passed: raw?.passed === true, reason: raw?.passed === true ? undefined : raw?.reason };
  }

  /**
   * @param {DerivedCp} d
   * @returns {Promise<VerifyResult>}
   */
  async function verifyLast(d) {
    const receipt = /** @type {ReceiptInfo} */ (d.receipt);
    return runVerify({
      projectSessionId, runId, checkpointIndex: d.index, checkpoint: d.cp,
      receiptEventId: receipt.eventId, evidence: receipt.evidence,
      sessionId: d.sessionId ?? receipt.sessionId,
    });
  }

  /**
   * @param {string} followupId
   * @param {string} receiptEventId
   * @param {Set<string>} sentIds
   * @returns {boolean}
   */
  function isPublished(followupId, receiptEventId, sentIds) {
    if (sentIds.has(followupId)) return true;
    if (directory) {
      try {
        const record = JSON.parse(fs.readFileSync(path.join(directory, followupId + '.json'), 'utf8'));
        return record?.phase === 'sent' && record?.eventId === receiptEventId;
      } catch { return false; }
    }
    return false;
  }

  /**
   * @returns {number}
   */
  function currentMs() {
    const value = deps.now ? /** @type {() => unknown} */ (deps.now)() : new Date().toISOString();
    const parsed = typeof value === 'number' ? value : Date.parse(/** @type {string} */ (value));
    return Number.isFinite(parsed) ? parsed : Date.now();
  }

  // Budget + cache reads (COST-BUDGETS). Budget state is fetched through the
  // same call adapter; an adapter without the route (older bridge or a
  // pre-budget harness) degrades to no-budget for this supervisor instance,
  // exactly like the memory dep — a no-budget run is byte-identical to
  // before. deps.budget===false disables the fetch explicitly.
  let budgetUnsupported = false;
  /**
   * @returns {Promise<BudgetState | null>}
   */
  async function fetchBudget() {
    if (deps.budget === false || budgetUnsupported) return null;
    try {
      const state = await call('silka_run_budget_state', { runId });
      if (!state || typeof state !== 'object' || Array.isArray(state)) throw new Error('budget unavailable');
      return /** @type {BudgetState} */ (state);
    } catch (err) {
      // Only a missing-route adapter degrades to no-budget; a real store
      // failure fails the pass closed instead of silently overspending.
      const errObj = /** @type {{ code?: unknown, message?: unknown } | null | undefined} */ (err);
      const missingRoute = errObj?.code === 'E_INPUT' || errObj?.code === 'E_POLICY'
        || /silka_run_budget_state|unexpected call|not enabled|Unsupported run call/i.test(String(errObj?.message ?? ''));
      if (!missingRoute) throw err;
      budgetUnsupported = true;
      return null;
    }
  }
  /** @type {(budget: BudgetState | null | undefined) => boolean} */
  const budgetExhausted = (budget) => Boolean(budget?.exhausted);
  /** @type {(budget: BudgetState | null | undefined) => LooseObject} */
  const budgetSummary = (budget) => (budget ? {
    budget: { ...budget.budget },
    spentTurns: budget.spend?.turns ?? null,
    spentWallMs: budget.spend?.wallMs ?? null,
    spentTokensReported: budget.spend?.tokensReported ?? null,
    tokensState: budget.spend?.tokensState ?? null,
  } : {});
  // Halt fetch mirrors fetchBudget: only a missing-route adapter degrades
  // to not-halted; a real store failure fails the pass closed. The halt is
  // checked before every advancing action in passInner/peekInner (including
  // variant spawning), so a halted pass performs reads only.
  let haltUnsupported = false;
  /**
   * @returns {Promise<HaltState | null>}
   */
  async function fetchHalt() {
    if (deps.halt === false || haltUnsupported) return null;
    try {
      const state = await call('silka_run_halt_state', { runId });
      if (!state || typeof state !== 'object' || Array.isArray(state)) throw new Error('halt unavailable');
      return /** @type {HaltState} */ (state);
    } catch (err) {
      const errObj = /** @type {{ code?: unknown, message?: unknown } | null | undefined} */ (err);
      const missingRoute = errObj?.code === 'E_INPUT' || errObj?.code === 'E_POLICY'
        || /silka_run_halt_state|haltState|unexpected call|not enabled|Unsupported run call|not a function/i.test(String(errObj?.message ?? ''));
      if (!missingRoute) throw err;
      haltUnsupported = true;
      return null;
    }
  }
  /** @type {(halt: HaltState | null | undefined) => PassResult} */
  const haltedResult = (halt) => ({
    state: 'halted', action: 'noop', runId, projectSessionId, reason: 'halted', halted: true,
    halt: { at: halt?.halt?.at ?? null, by: halt?.halt?.by ?? null },
  });
  // Writer fetch mirrors fetchHalt (missing route degrades; a real store
  // failure fails the pass closed). The durable enforcement lives in the
  // store claims (assertWriter): this fetch only lets pass/peek report a
  // clean held noop — the same E_HELD surface selectVariant already uses —
  // instead of throwing mid-delegate on a stale node. A race between peek
  // and pass still fails closed at the claim with typed E_HELD.
  let writerUnsupported = false;
  /**
   * @returns {Promise<WriterState | null>}
   */
  async function fetchWriter() {
    if (!deps.nodeId || writerUnsupported) return null;
    try {
      const state = await call('silka_run_writer_state', { runId });
      if (!state || typeof state !== 'object' || Array.isArray(state)) throw new Error('writer state unavailable');
      return /** @type {WriterState} */ (state);
    } catch (err) {
      const errObj = /** @type {{ code?: unknown, message?: unknown } | null | undefined} */ (err);
      const missingRoute = errObj?.code === 'E_INPUT' || errObj?.code === 'E_POLICY'
        || /silka_run_writer_state|writerState|unexpected call|not enabled|Unsupported run call|not a function/i.test(String(errObj?.message ?? ''));
      if (!missingRoute) throw err;
      writerUnsupported = true;
      return null;
    }
  }
  /** @type {(writer: WriterState | null | undefined) => boolean} */
  const heldByWriter = (writer) => Boolean(deps.nodeId && writer?.writerNodeId && writer.writerNodeId !== deps.nodeId);
  /** @type {(writer: WriterState, extra?: LooseObject) => PassResult} */
  const heldWriterResult = (writer, extra = {}) => ({
    state: 'held', action: 'noop', runId, projectSessionId, reason: 'held-by-node',
    writerNodeId: writer.writerNodeId ?? null, writeEpoch: writer.writeEpoch ?? 0, ...extra,
  });
  /**
   * @param {BudgetState | null} budget
   * @returns {Promise<BudgetState | null>}
   */
  async function markPaused(budget) {
    try {
      await call('silka_run_mark_budget_paused', { runId, projectSessionId });
    } catch { /* derived pause still reported; next pass retries the marking */ }
    return budget;
  }
  // Cache lookup/store are only ever called for checkpoints that opted in
  // (cp.semanticCache), so pre-cache harnesses never see the routes.
  /**
   * @param {NormalizedCheckpoint} cp
   * @returns {Promise<CacheHit | null>}
   */
  async function cacheLookup(cp) {
    try {
      const hit = /** @type {CacheHit | null} */ (await call('silka_run_semantic_cache_lookup', {
        projectSessionId, task: cp.task, access: cp.access, role: cp.role,
      }));
      return hit?.hit ? hit : null;
    } catch { return null; }
  }
  /**
   * @param {NormalizedCheckpoint} cp
   * @param {string} receiptEventId
   * @param {unknown} evidence
   * @returns {Promise<void>}
   */
  async function cacheStore(cp, receiptEventId, evidence) {
    const ev = /** @type {EvidenceLike} */ (evidence);
    const artifact = [ev?.verification?.artifact, ev?.execution?.artifactHash,
      ev?.execution?.artifact, ev?.artifactHash]
      .find((value) => typeof value === 'string' && sha256Hex.test(value));
    try {
      await call('silka_run_semantic_cache_store', {
        projectSessionId, task: cp.task, access: cp.access, role: cp.role, eventId: receiptEventId,
        ...(artifact ? { artifactHash: artifact } : {}),
      });
    } catch { /* a cache store failure never breaks the pass that earned it */ }
  }

  // Variant checkpoint pass (one action per pass, publish is the usual
  // reconciliation sync): ensure the deterministic reservations exist,
  // delegate the lowest missing variant through the existing delegate path,
  // mark budget-exceeded variants exhausted (turns from status evidence,
  // wall from spawnedAt), publish/observe, then — once every non-exhausted
  // variant is terminal — verify in index order and claim the FIRST passing
  // variant exactly once. After selection the winner receipt plays the
  // checkpoint receipt role (decision for non-last, complete for last).
  /**
   * @param {number} index
   * @param {BudgetState | null} budget
   * @returns {Promise<VariantOutcome>}
   */
  async function variantPass(index, budget) {
    const cp = /** @type {NormalizedCheckpoint} */ (plan[index]);
    const variantPlan = /** @type {{ count: number, budget: VariantBudget }} */ (cp.variants);
    /** @type {(state: string, action: string, extra?: LooseObject) => PassResult} */
    const vbase = (state, action, extra = {}) => ({
      state, action, runId, projectSessionId, checkpointIndex: index, ...extra,
    });
    /** @type {{ variants?: unknown, selection?: unknown } | null} */
    let listing = /** @type {{ variants?: unknown, selection?: unknown } | null} */ (await call('silka_run_variants', { runId, checkpointIndex: index }));
    if (!Array.isArray(listing?.variants) || listing.variants.length < variantPlan.count) {
      await call('silka_run_spawn_variants', { runId, projectSessionId, checkpointIndex: index,
        count: variantPlan.count, budget: variantPlan.budget, baseKey: cp.idempotencyKey });
      listing = /** @type {{ variants?: unknown, selection?: unknown } | null} */ (await call('silka_run_variants', { runId, checkpointIndex: index }));
    }
    const variants = /** @type {VariantRow[]} */ ([.../** @type {VariantRow[]} */ (listing?.variants ?? [])]).sort((a, b) => a.index - b.index);
    /** @type {VariantSelection | null} */
    let selection = /** @type {VariantSelection | null} */ (listing?.selection ?? null);
    /** @type {(extra?: LooseObject) => LooseObject} */
    const summary = (extra = {}) => ({
      variants: variants.map((v) => ({
        index: v.index, followupId: v.followupId, sessionId: v.sessionId ?? null,
        exhausted: Boolean(v.exhausted),
        ...(v._receiptEventId ? { receiptEventId: v._receiptEventId } : {}),
      })), ...extra,
    });

    const missing = variants.find((v) => !v.sessionId && !v.exhausted);
    if (missing) {
      if (budgetExhausted(budget)) {
        await markPaused(budget);
        return { result: vbase('paused-budget', 'noop', {
          reason: 'budget-exhausted', variantIndex: missing.index,
          followupId: missing.followupId, ...budgetSummary(budget), ...summary() }) };
      }
      const beforeLaunch = reserveDelegation
        ? () => reserveDelegation(runId, projectSessionId, missing.idempotencyKey) : undefined;
      const launched = await delegate(
        { ...cp.delegateFields, idempotencyKey: missing.idempotencyKey }, beforeLaunch);
      return { result: vbase(index === 0 ? 'waiting-worker' : 'advanced', 'delegate', {
        variantIndex: missing.index, followupId: missing.followupId,
        ...(launched?.sessionId ? { sessionId: launched.sessionId } : {}),
        ...(launched?.reused ? { reused: true } : {}), ...summary() }) };
    }

    if (!selection) {
      for (const v of variants) {
        if (!v.sessionId || v.exhausted) continue;
        const variantBudget = v.budget ?? variantPlan.budget ?? {};
        if (variantBudget.maxTurns == null && variantBudget.maxWallMs == null) continue;
        /** @type {unknown} */
        let statusEvidence;
        if (readStatusEvidence) {
          try {
            statusEvidence = await readStatusEvidence({ projectSessionId, runId,
              checkpointIndex: index, variantIndex: v.index, checkpoint: cp,
              sessionId: v.sessionId, followupId: v.followupId });
          } catch { statusEvidence = undefined; }
        }
        const seObj = /** @type {LooseObject | null | undefined} */ (statusEvidence);
        const turnCount = seObj?.turn ?? seObj?.turnCount;
        const spawnedMs = v.spawnedAt ? Date.parse(v.spawnedAt) : NaN;
        const wallMs = Number.isFinite(spawnedMs) ? Math.max(0, currentMs() - spawnedMs) : undefined;
        const exceeded = (variantBudget.maxTurns != null && Number.isSafeInteger(turnCount) && /** @type {number} */ (turnCount) > variantBudget.maxTurns)
          || (variantBudget.maxWallMs != null && wallMs !== undefined && wallMs > variantBudget.maxWallMs);
        if (!exceeded) continue;
        const marked = /** @type {{ exhausted?: unknown, alreadyExhausted?: unknown } | null} */ (await call('silka_run_mark_variant_exhausted', { runId, projectSessionId,
          checkpointIndex: index, index: v.index,
          ...(Number.isSafeInteger(turnCount) ? { turnCount } : {}),
          ...(wallMs !== undefined ? { wallMs } : {}) }));
        if (marked?.exhausted && !marked.alreadyExhausted) {
          return { result: vbase('waiting-worker', 'noop', {
            reason: 'variant-exhausted', variantIndex: v.index,
            followupId: v.followupId, sessionId: v.sessionId, ...summary() }) };
        }
        v.exhausted = true;
      }
    }

    const rows = await publish();
    const sentIds = new Set((Array.isArray(rows) ? rows : [])
      .filter((row) => row.state === 'sent').map((row) => row.id));
    const snap2 = await snapshot(sentIds);
    for (const v of variants) {
      const receipt = v.sessionId ? snap2.receipts.find((r) => r.sessionId === v.sessionId) : undefined;
      v._receipt = receipt ?? null;
      if (receipt) v._receiptEventId = receipt.eventId;
    }
    if (!selection) {
      const relisted = /** @type {{ selection?: unknown } | null} */ (await call('silka_run_variants', { runId, checkpointIndex: index }));
      selection = /** @type {VariantSelection | null} */ (relisted?.selection ?? null);
    }

    if (!selection) {
      const pending = variants.filter((v) => !v.exhausted && !v._receipt);
      if (pending.length) {
        return { result: vbase('waiting-worker', 'noop', {
          reason: 'worker-running', ...summary({ pendingVariants: pending.map((v) => v.index) }) }) };
      }
      for (const v of variants) {
        if (v.exhausted || !v._receipt) continue;
        const verdict = await runVerify({
          projectSessionId, runId, checkpointIndex: index, variantIndex: v.index, checkpoint: cp,
          receiptEventId: v._receipt.eventId, evidence: v._receipt.evidence,
          sessionId: v.sessionId ?? v._receipt.sessionId, followupId: v.followupId,
        });
        if (verdict.passed) {
          try {
            await call('silka_run_select_variant', { runId, projectSessionId,
              checkpointIndex: index, winnerIndex: v.index });
          } catch (err) {
            // Multiplayer holder claim: a live holder other than this
            // supervisor's participant blocks the coordinator selection.
            // Report held (noop) instead of advancing or throwing — the
            // scheduler records no advance for a noop pass, and the next
            // pass retries once the holder releases/expires the claim.
            const errObj = /** @type {{ code?: unknown, holderId?: unknown, holderSince?: unknown } | null | undefined} */ (err);
            if (errObj?.code === 'E_HELD') {
              return { result: vbase('held', 'noop', {
                reason: 'held-by-holder', holderId: errObj.holderId ?? null,
                ...(errObj.holderSince ? { holderSince: errObj.holderSince } : {}),
                winnerIndex: v.index, ...summary() }) };
            }
            throw err;
          }
          return { result: vbase('selected', 'select-variant', {
            winnerIndex: v.index, followupId: v.followupId, sessionId: v.sessionId,
            receiptEventId: v._receipt.eventId, ...summary() }) };
        }
      }
      return { result: vbase('needs-correction', 'noop', {
        reason: 'no-variant-passed', ...summary() }) };
    }

    const winner = variants.find((v) => v.index === selection.winnerIndex);
    if (!winner?._receipt) {
      return { result: vbase('waiting-worker', 'noop', {
        reason: 'worker-running', winnerIndex: selection.winnerIndex, ...summary() }) };
    }
    if (!isPublished(winner.followupId, winner._receipt.eventId, sentIds)) {
      const row = (Array.isArray(rows) ? rows : []).find((r) => r.id === winner.followupId);
      return { result: vbase('unpublished', 'noop', {
        reason: 'publish-unresolved', winnerIndex: winner.index,
        ...(row?.code ? { code: row.code } : {}), ...summary() }) };
    }
    if (index < plan.length - 1) {
      if (!snap2.decisions.get(winner._receipt.eventId)) {
        return { result: vbase('waiting-decision', 'noop', {
          reason: 'decision-pending', winnerIndex: winner.index,
          followupId: winner.followupId, sessionId: winner.sessionId,
          receiptEventId: winner._receipt.eventId, ...summary() }) };
      }
      return { settled: true, winnerIndex: winner.index };
    }
    return { result: vbase('complete', 'noop', {
      verified: true, winnerIndex: winner.index, followupId: winner.followupId,
      sessionId: winner.sessionId, receiptEventId: winner._receipt.eventId, ...summary() }) };
  }

  /** @type {(d: DerivedCp, state: string, action: string, extra?: LooseObject) => PassResult} */
  const base = (d, state, action, extra = {}) => ({
    state, action, runId, projectSessionId, checkpointIndex: d.index,
    followupId: d.followupId, sessionId: d.sessionId,
    ...(d.receipt ? { receiptEventId: d.receipt.eventId } : {}),
    ...extra,
  });

  /**
   * @returns {Promise<PassResult>}
   */
  async function passInner() {
    const snap = await snapshot();
    const budget = await fetchBudget();
    const halt = await fetchHalt();
    if (halt?.halted) return haltedResult(halt);
    const writer = await fetchWriter();
    if (heldByWriter(writer)) return heldWriterResult(/** @type {WriterState} */ (writer), { checkpointIndex: 0 });
    for (let index = 0; index < plan.length; index += 1) {
      if (/** @type {NormalizedCheckpoint} */ (plan[index]).variants) {
        const outcome = await variantPass(index, budget);
        if (outcome.settled) continue;
        return outcome.result;
      }
      const d = derive(snap, index);
      if (!d.row) {
        // Cache first (spends nothing): an exact-normalized-task hit returns
        // the prior receipt reference instead of launching. The checkpoint
        // does not auto-settle on a foreign receipt (no fabricated receipt
        // or decision) — the coordinator consumes the hit explicitly.
        if (d.cp.semanticCache) {
          const hit = await cacheLookup(d.cp);
          if (hit) {
            return base(d, 'cache-hit', 'noop', {
              reason: 'semantic-cache-hit', receiptEventId: hit.eventId,
              ...(hit.runId ? { cachedRunId: hit.runId } : {}),
              ...(hit.key ? { cacheKey: hit.key } : {}),
            });
          }
        }
        if (budgetExhausted(budget)) {
          await markPaused(budget);
          return base(d, 'paused-budget', 'noop', {
            reason: 'budget-exhausted', ...budgetSummary(budget) });
        }
        const beforeLaunch = reserveDelegation
          ? () => reserveDelegation(runId, projectSessionId, d.cp.idempotencyKey) : undefined;
        const launched = await delegate({ ...d.cp.delegateFields }, beforeLaunch);
        return base(d, index === 0 ? 'waiting-worker' : 'advanced', 'delegate', {
          ...(launched?.sessionId ? { sessionId: launched.sessionId } : {}),
          ...(launched?.reused ? { reused: true } : {}),
        });
      }
      if (!d.published) {
        const rows = await publish();
        const sentIds = new Set((Array.isArray(rows) ? rows : [])
          .filter((row) => row.state === 'sent').map((row) => row.id));
        const next = derive(await snapshot(sentIds), index);
        if (!next.receipt) {
          return base(next, 'waiting-worker', 'noop', { reason: 'worker-running' });
        }
        if (next.published) {
          const row = (Array.isArray(rows) ? rows : []).find((r) => r.id === next.followupId);
          return base(next, 'published', 'publish', {
            ...(row?.commentId ? { commentId: row.commentId } : {}),
            ...(row?.eventId ? { receiptEventId: row.eventId } : {}),
          });
        }
        const row = (Array.isArray(rows) ? rows : []).find((r) => r.id === next.followupId);
        return base(next, 'unpublished', 'noop', {
          reason: 'publish-unresolved', ...(row?.code ? { code: row.code } : {}),
        });
      }
      if (index < plan.length - 1) {
        if (!d.decision) return base(d, 'waiting-decision', 'noop', { reason: 'decision-pending' });
        if (d.cp.semanticCache && d.receipt) {
          await cacheStore(d.cp, d.receipt.eventId, d.receipt.evidence);
        }
        continue; // settled: the next checkpoint is this pass's business
      }
      const verdict = await verifyLast(d);
      if (verdict.passed) {
        if (d.cp.semanticCache && d.receipt) {
          await cacheStore(d.cp, d.receipt.eventId, d.receipt.evidence);
        }
        return base(d, 'complete', 'noop', { verified: true });
      }
      // Verify failure: with cp.retries left, delegate the next attempt
      // (escalated routing attempt) instead of stopping. Budget exhaustion
      // blocks the escalation delegate and pauses durably. With no retries
      // left this is the historical terminal needs-correction, unchanged.
      const retries = d.cp.retries ?? 0;
      const nextAttempt = d.attemptsUsed;
      if (retries > 0 && nextAttempt <= retries) {
        if (budgetExhausted(budget)) {
          await markPaused(budget);
          return base(d, 'paused-budget', 'noop', {
            reason: 'budget-exhausted', attempt: nextAttempt, ...budgetSummary(budget) });
        }
        const retryKey = missionRetryKey(d.cp.idempotencyKey, nextAttempt);
        const beforeLaunch = reserveDelegation
          ? () => reserveDelegation(runId, projectSessionId, retryKey) : undefined;
        const launched = await delegate({ ...d.cp.delegateFields, idempotencyKey: retryKey,
          attempt: nextAttempt }, beforeLaunch);
        if (emit.enabled) {
          emit('route.escalated', { runId, projectSessionId,
            ...(launched?.sessionId ? { sessionId: launched.sessionId } : {}),
            followupId: expectedFollowupId(projectSessionId, retryKey), outcome: 'escalated',
            attributes: { checkpointIndex: index, attempt: nextAttempt,
              ...(launched?.agent ? { agent: launched.agent } : {}),
              ...(launched?.model ? { model: launched.model } : {}) } });
        }
        return base(d, index === 0 ? 'waiting-worker' : 'advanced', 'delegate', {
          attempt: nextAttempt,
          ...(launched?.sessionId ? { sessionId: launched.sessionId } : {}),
          ...(launched?.agent ? { agent: launched.agent } : {}),
          ...(launched?.model ? { model: launched.model } : {}),
          ...(launched?.reused ? { reused: true } : {}),
        });
      }
      return base(d, 'needs-correction', 'noop', {
        verified: false, ...(verdict.reason ? { reason: verdict.reason } : {}),
      });
    }
    // Unreachable: the loop always returns at the first unsettled checkpoint
    // or at the last one. Kept as a defensive terminal answer.
    return { state: 'waiting-decision', action: 'noop', runId, projectSessionId, reason: 'decision-pending' };
  }

  // Read-only derivation for schedulers (additive; pass/watch unchanged):
  // peek() predicts the action the next pass would take — delegate when the
  // current checkpoint has no follow-up row (or a variant is unlaunched),
  // publish when a receipt exists but its delivery record is not sent (or a
  // variant winner is unpublished), select-variant when every candidate is
  // terminal and verify picks one — and reports ready/active/terminal for
  // backpressure and fairness math. It never delegates, publishes, spawns,
  // selects or observes: snapshot reads plus the same injected verify used
  // by the last-checkpoint pass (which may read status evidence but writes
  // nothing). A launched checkpoint without a receipt reads waiting-worker
  // (not ready): discovering that completion still takes a real pass, which
  // is exactly the observe-on-pass behavior the scheduler's discovery tick
  // (and the labeled 30s fallback) provides.
  /**
   * @returns {Promise<PeekResult>}
   */
  async function peekInner() {
    const snap = await snapshot();
    const budget = await fetchBudget();
    const halt = await fetchHalt();
    if (halt?.halted) {
      // Halt precedes checkpoint derivation, so checkpointIndex is the
      // conventional 0; ready/active/terminal carry the scheduler meaning.
      return {
        state: 'halted', action: 'noop', runId, projectSessionId, checkpointIndex: 0,
        ready: false, active: false, terminal: false, reason: 'halted', halted: true,
      };
    }
    const writer = await fetchWriter();
    if (heldByWriter(writer)) {
      // Non-writer node: never a scheduler candidate (ready false), so a
      // stale node's scheduler idles this mission instead of spinning.
      return {
        ...heldWriterResult(/** @type {WriterState} */ (writer), { checkpointIndex: 0 }),
        ready: false, active: false, terminal: false,
      };
    }
    let started = false;
    /** @type {(index: number, state: string, action: string, extra?: LooseObject) => PeekResult} */
    const out = (index, state, action, extra = {}) => ({
      state, action, runId, projectSessionId, checkpointIndex: index,
      ready: ['delegate', 'publish', 'select-variant'].includes(action),
      active: started && state !== 'complete' && state !== 'needs-correction',
      terminal: state === 'complete' || state === 'needs-correction',
      ...extra,
    });
    for (let index = 0; index < plan.length; index += 1) {
      if (/** @type {NormalizedCheckpoint} */ (plan[index]).variants) {
        const cp = /** @type {NormalizedCheckpoint} */ (plan[index]);
        const variantPlan = /** @type {{ count: number, budget: VariantBudget }} */ (cp.variants);
        const listing = /** @type {{ variants?: unknown, selection?: unknown } | null} */ (await call('silka_run_variants', { runId, checkpointIndex: index }));
        const variants = /** @type {VariantRow[]} */ ([.../** @type {VariantRow[]} */ (listing?.variants ?? [])]).sort((a, b) => a.index - b.index);
        if (variants.length) started = true;
        if (budgetExhausted(budget)) {
          const miss = variants.find((v) => !v.sessionId && !v.exhausted);
          if (variants.length < variantPlan.count || miss) {
            return out(index, 'paused-budget', 'noop', {
              reason: 'budget-exhausted', active: false, ...budgetSummary(budget),
              ...(miss ? { variantIndex: miss.index } : {}) });
          }
        }
        if (variants.length < variantPlan.count) {
          return out(index, 'waiting-worker', 'delegate', { active: started });
        }
        const missing = variants.find((v) => !v.sessionId && !v.exhausted);
        if (missing) return out(index, 'waiting-worker', 'delegate', { variantIndex: missing.index });
        const selection = /** @type {VariantSelection | null} */ (listing?.selection ?? null);
        if (selection) {
          const winner = variants.find((v) => v.index === selection.winnerIndex);
          const receipt = winner?.sessionId
            ? snap.receipts.find((r) => r.sessionId === winner.sessionId) : undefined;
          if (!receipt) return out(index, 'waiting-worker', 'noop', { reason: 'worker-running' });
          const winnerRow = /** @type {VariantRow} */ (winner);
          if (!isPublished(winnerRow.followupId, receipt.eventId, new Set())) {
            return out(index, 'unpublished', 'publish', { winnerIndex: winnerRow.index });
          }
          if (index < plan.length - 1) {
            if (!snap.decisions.get(receipt.eventId)) {
              return out(index, 'waiting-decision', 'noop', { reason: 'decision-pending' });
            }
            continue;
          }
          const verdict = await runVerify({
            projectSessionId, runId, checkpointIndex: index, variantIndex: winnerRow.index, checkpoint: cp,
            receiptEventId: receipt.eventId, evidence: receipt.evidence,
            sessionId: winnerRow.sessionId ?? receipt.sessionId, followupId: winnerRow.followupId,
          });
          return out(index, verdict.passed ? 'complete' : 'needs-correction', 'noop', { verified: verdict.passed });
        }
        const pending = variants.filter((v) => !v.exhausted
          && !snap.receipts.find((r) => r.sessionId === v.sessionId));
        if (pending.length) return out(index, 'waiting-worker', 'noop', { reason: 'worker-running' });
        for (const v of variants) {
          if (v.exhausted) continue;
          const receipt = /** @type {ReceiptInfo} */ (snap.receipts.find((r) => r.sessionId === v.sessionId));
          const verdict = await runVerify({
            projectSessionId, runId, checkpointIndex: index, variantIndex: v.index, checkpoint: cp,
            receiptEventId: receipt.eventId, evidence: receipt.evidence,
            sessionId: v.sessionId ?? receipt.sessionId, followupId: v.followupId,
          });
          if (verdict.passed) {
            return out(index, 'selected', 'select-variant', { winnerIndex: v.index, active: true });
          }
        }
        return out(index, 'needs-correction', 'noop', { reason: 'no-variant-passed' });
      }
      const d = derive(snap, index);
      if (!d.row) {
        if (budgetExhausted(budget)) {
          return out(index, 'paused-budget', 'noop', {
            reason: 'budget-exhausted', active: false, followupId: d.followupId,
            ...budgetSummary(budget) });
        }
        return out(index, index === 0 ? 'waiting-worker' : 'advanced', 'delegate', {
          active: started, followupId: d.followupId,
        });
      }
      started = true;
      if (!d.published) {
        if (!d.receipt) return out(index, 'waiting-worker', 'noop', { reason: 'worker-running', followupId: d.followupId });
        return out(index, 'published', 'publish', { followupId: d.followupId, receiptEventId: d.receipt.eventId });
      }
      if (index < plan.length - 1) {
        if (!d.decision) return out(index, 'waiting-decision', 'noop', { reason: 'decision-pending', followupId: d.followupId });
        continue; // settled: next checkpoint decides
      }
      const verdict = await verifyLast(d);
      if (!verdict.passed && (d.cp.retries ?? 0) > 0 && d.attemptsUsed <= (d.cp.retries ?? 0)) {
        const nextAttempt = d.attemptsUsed;
        if (budgetExhausted(budget)) {
          return out(index, 'paused-budget', 'noop', {
            reason: 'budget-exhausted', attempt: nextAttempt, active: false,
            followupId: d.followupId, ...budgetSummary(budget) });
        }
        return out(index, index === 0 ? 'waiting-worker' : 'advanced', 'delegate', {
          attempt: nextAttempt,
          followupId: expectedFollowupId(projectSessionId,
            missionRetryKey(d.cp.idempotencyKey, nextAttempt)),
        });
      }
      return out(index, verdict.passed ? 'complete' : 'needs-correction', 'noop', {
        verified: verdict.passed, followupId: d.followupId,
        active: false,
      });
    }
    return { state: 'waiting-decision', action: 'noop', runId, projectSessionId,
      ready: false, active: started, terminal: false, reason: 'decision-pending' };
  }

  async function peek() {
    return peekInner();
  }

  // One supervisor.pass event per pass: action + derived state + duration
  // from the already-computed pass result; a throwing pass emits errorCode
  // and rethrows unchanged. Disabled sink: one enabled check, no fields built.
  /**
   * @returns {Promise<PassResult>}
   */
  async function pass() {
    const startedAt = emit.enabled ? performance.now() : 0;
    try {
      const result = await passInner();
      // Additive run-memory exposure (see header): on complete the final
      // summary is stored through the dep (idempotent per run state), and
      // derived state rides along as result.memory. Any failure degrades
      // to {state:'unavailable'} — the pass result itself never changes.
      if (memory) {
        try {
          /** @type {LooseObject | undefined} */
          let info;
          if (result.state === 'complete' && typeof memory.summarizeRun === 'function') {
            const summary = await memory.summarizeRun({ runId, projectSessionId });
            if (summary) {
              info = { summaryFactId: summary.factId ?? null,
                lastSummaryEventId: summary.eventId ?? null };
            }
          }
          if (typeof memory.memoryState === 'function') {
            const state = await memory.memoryState({ runId, projectSessionId });
            if (state) {
              info = { ...(info ?? {}), factsCount: state.factsCount,
                ...(state.lastSummaryEventId ? { lastSummaryEventId: state.lastSummaryEventId } : {}),
                ...(state.summaryFactId ? { summaryFactId: state.summaryFactId } : {}) };
            }
          }
          if (info) result.memory = info;
        } catch { result.memory = { state: 'unavailable' }; }
      }
      if (emit.enabled) {
        emit('supervisor.pass', { runId, projectSessionId,
          ...(result.sessionId ? { sessionId: result.sessionId } : {}),
          ...(result.receiptEventId ? { eventId: result.receiptEventId } : {}),
          ...(result.followupId ? { followupId: result.followupId } : {}),
          outcome: result.state,
          attributes: { action: result.action, state: result.state,
            ...(result.checkpointIndex != null ? { checkpointIndex: result.checkpointIndex } : {}),
            ...(result.commentId ? { commentId: result.commentId } : {}) } }, startedAt);
      }
      return result;
    } catch (err) {
      if (emit.enabled) {
        const errCode = /** @type {{ code?: unknown } | null | undefined} */ (err)?.code;
        emit('supervisor.pass', { runId, projectSessionId, outcome: 'error',
          errorCode: typeof errCode === 'string' ? errCode : 'E_RUNTIME' }, startedAt);
      }
      throw err;
    }
  }

  // Event-driven watch loop: between passes it waits on a wake gate (idle =
  // zero passes) instead of sleeping a fixed interval. Wake sources, in
  // order: an injected `wake` gate; else this supervisor's own co-located
  // runs instance (deps.runs.subscribe, process-local — see watch-wake.mjs);
  // else nothing. The fallback timeout (fallbackMs, or legacy intervalMs when
  // given, else the labeled 30s safety net) is raced against the gate via
  // injectable `sleep`/`timers`; a fallback pass whose result changed marks
  // watch.fallback_pickup so event-coverage gaps stay visible. `signal`
  // (AbortSignal) stops the loop between passes. Legacy sleep injection
  // still works: a sleep that resolves immediately reads as the fallback.
  /**
   * @param {SupervisorWatchOpts} [opts]
   * @returns {Promise<PassResult | undefined>}
   */
  async function watch({ once = false, sleep, intervalMs, fallbackMs, wake, timers, signal, onPass, onFallbackPickup, maxPasses = Infinity } = {}) {
    const timeoutMs = fallbackMs ?? intervalMs ?? FALLBACK_POLL_MS;
    if (typeof timeoutMs !== 'number' || Number.isNaN(timeoutMs) || timeoutMs < 0) throw input();
    const wakeGate = /** @type {WakeGateLike & { notify: () => void }} */ (wake ?? createCoalescingWake());
    if (typeof wakeGate.wait !== 'function') throw input();
    /** @type {(() => void) | undefined} */
    let unsubscribe;
    if (!wake && typeof deps.runs?.subscribe === 'function') {
      unsubscribe = deps.runs.subscribe(() => wakeGate.notify());
    }
    /** @type {PassResult | undefined} */
    let result;
    let passes = 0;
    let wakeKind = 'initial';
    /** @type {string | undefined} */
    let previousJson;
    try {
      do {
        if (signal?.aborted) break;
        wakeGate.clearPending?.();
        result = await pass();
        passes += 1;
        const resultJson = JSON.stringify(result);
        if (wakeKind === 'fallback' && previousJson !== undefined && resultJson !== previousJson) {
          if (emit.enabled) {
            emit('watch.fallback_pickup', { runId, projectSessionId, outcome: 'fallback',
              attributes: { via: 'fallback-poll', state: result.state } });
          }
          onFallbackPickup?.(result);
        }
        previousJson = resultJson;
        if (onPass) await onPass(result);
        if (once || passes >= maxPasses) break;
        if (result.state === 'complete' || result.state === 'needs-correction') break;
        if (signal?.aborted) break;
        wakeKind = await wakeGate.wait({ timeoutMs, sleep, timers, signal });
      } while (wakeKind !== 'aborted');
      return result;
    } finally {
      unsubscribe?.();
    }
  }

  return { pass, watch, peek };
}

/**
 * @param {SupervisorDeps} deps
 * @returns {Promise<PassResult>}
 */
export async function superviseMissionPass(deps) {
  return createMissionSupervisor(deps).pass();
}

/**
 * @param {unknown} config
 * @returns {{ runId: string, checkpoints: unknown }}
 */
export function missionFromProfile(config) {
  const mission = /** @type {LooseObject | null | undefined} */ (config)?.mission;
  const missionObj = /** @type {LooseObject} */ (mission);
  if (!mission || typeof mission !== 'object' || Array.isArray(mission)
      || Object.keys(missionObj).some((k) => !['runId', 'checkpoints'].includes(k))
      || typeof missionObj.runId !== 'string' || !uuid.test(missionObj.runId)) {
    throw fail('E_INPUT', 'The profile requires mission: {runId, checkpoints}.');
  }
  return /** @type {{ runId: string, checkpoints: unknown }} */ (mission);
}

// Event-driven mission watcher, same topology as watchRunFollowups: the
// watcher process spawns the bridge child that owns the store, so the wake
// source is fs.watch on the local run store files (plus the labeled 30s safety-net
// fallback, printed at startup). opts.wake injects a gate for co-located
// use/tests; opts.runsDirectory overrides the watched store directory;
// opts.sleep/intervalMs keep legacy meaning as the fallback timer seam;
// opts.signal stops the loop. Reconnect-on-error and its cadence, terminal
// stops, dedupe logging and --once are unchanged.
/**
 * @param {string} profile
 * @param {WatchMissionOpts} [opts]
 * @returns {Promise<PassResult | undefined>}
 */
export async function watchMission(profile, opts = {}) {
  const config = /** @type {LooseObject} */ (JSON.parse(fs.readFileSync(profile, 'utf8')));
  const target = completionTargetTyped(config.runCompletion);
  const { runId, checkpoints } = missionFromProfile(config);
  // Telemetry opt-in (unchanged behavior otherwise): an injected sink via
  // opts.telemetry, else a JSONL file from opts.telemetryFile or the profile
  // (telemetryFile / telemetry:{file}, resolved relative to the profile).
  /** @type {string | undefined} */
  const telemetryFile = opts.telemetryFile ?? telemetryFileFromConfig(config);
  /** @type {unknown} */
  const telemetry = opts.telemetry
    ?? (telemetryFile ? createJsonlTelemetrySink(resolveTelemetryFile(profile, telemetryFile)) : undefined);
  const emit = resolveTelemetryEmitter(telemetry, { now: opts.now });
  const directory = opts.directory ?? path.join(silkaConfigDir(), 'persistent-runs', 'delivery');
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  // Connector composition root (same rule as watchRunFollowups): explicit
  // opts pass through; a webhook profile target with none builds the
  // registry here with the real fetch transport injected explicitly, and
  // chat/voice targets resolve through connectorRegistryForTarget too.
  /** @type {unknown} */
  const effectiveConnectorRegistry = opts.connectorRegistry
    ?? (!opts.connector && !opts.connectors && (opts.webhook || opts.github || opts.chat || opts.voice
        || ['webhook', 'chat', 'voice'].includes(target.connector ?? 'github'))
      ? connectorRegistryForTarget(target, /** @type {Parameters<typeof connectorRegistryForTarget>[1]} */ ({ telemetry, now: opts.now, webhook: opts.webhook, github: opts.github, chat: opts.chat, voice: opts.voice }))
      : undefined);
  const fallbackMs = opts.fallbackMs ?? opts.intervalMs ?? FALLBACK_POLL_MS;
  const reconnectDelayMs = opts.reconnectDelayMs ?? opts.intervalMs ?? RECONNECT_DELAY_MS;
  for (const value of [fallbackMs, reconnectDelayMs]) {
    if (typeof value !== 'number' || Number.isNaN(value) || value < 0) throw input();
  }
  /** @type {() => Promise<SupervisorConnection>} */
  const connect = /** @type {() => Promise<SupervisorConnection>} */ (opts.connect ?? (async () => {
    const env = Object.fromEntries(Object.entries(process.env)
      .filter(([key]) => !/^(?:(?:GH|GITHUB)_(?:ENTERPRISE_)?TOKEN|SILKA_CHAT_TOKEN|SILKA_VOICE_TOKEN)$/i.test(key)));
    const { connectProjectClient } = await import('./project-reconnect.mjs');
    return connectProjectClient(profile, { env });
  }));
  /** @type {SupervisorConnection | undefined} */
  let connection;
  /** @type {Map<unknown, string>} */
  const shown = new Map();
  /** @type {(result: PassResult) => Promise<boolean>} */
  const onPass = async (result) => {
    const line = JSON.stringify(result);
    if (shown.get(result.checkpointIndex) !== line) {
      shown.set(result.checkpointIndex, line);
      (opts.onPass ?? ((r) => console.log(JSON.stringify(r))))(result);
      return true;
    }
    return false;
  };
  /** @type {() => Promise<PassResult>} */
  const runPass = async () => {
    connection ??= await connect();
    const conn = /** @type {SupervisorConnection} */ (connection);
    const supervisor = createMissionSupervisor({
      projectSessionId: target.projectSessionId, runId, checkpoints, target, directory,
      call: connection.call, publisher: opts.publisher, verify: opts.verify,
      // Cross-node writer identity (run-sync): additive profile field; unset
      // keeps the historical local-first watcher exactly.
      ...(typeof config.nodeId === 'string' ? { nodeId: config.nodeId } : {}),
      connector: opts.connector, connectors: opts.connectors, connectorRegistry: effectiveConnectorRegistry,
      telemetry, now: opts.now,
      // Run memory over the bridge: older bridges without these tools make
      // the dep throw, which pass() degrades to memory unavailable. Wired
      // only while SILKA_RUN_MEMORY is on in this watcher process: while
      // off, passes carry no memory field and make no memory RPCs (the
      // keep-four supervisor core path is unchanged either way).
      ...(runFeatureEnabled('memory') ? { memory: {
        summarizeRun: /** @type {NonNullable<MemoryDep['summarizeRun']>} */ ((args) => conn.call('silka_run_summarize_run', args)),
        memoryState: /** @type {NonNullable<MemoryDep['memoryState']>} */ ((args) => conn.call('silka_run_memory_state', args)),
      } } : {}),
      delegate: /** @type {DelegateFn} */ ((args) => conn.call('silka_delegate',
        { projectSessionId: target.projectSessionId, runId, ...args })),
      readStatusEvidence: opts.readStatusEvidence ?? (async ({ sessionId }) => {
        try {
          return await conn.call('silka_delegation_status',
            { projectSessionId: target.projectSessionId, sessionId });
        } catch { return undefined; }
      }),
    });
    return supervisor.pass();
  };
  if (opts.once) {
    try {
      const result = await runPass();
      await onPass(result);
      return result;
    } finally { await connection?.close().catch(() => {}); }
  }
  if (opts.wake !== undefined && (typeof opts.wake?.wait !== 'function' || typeof opts.wake?.notify !== 'function')) throw input();
  /** @type {{ wake: WakeGateLike, error: unknown, close: () => void } | null} */
  let storeWatch = null;
  let wakeGate = opts.wake;
  if (!wakeGate) {
    storeWatch = createStoreWatchWakeTyped({
      directory: opts.runsDirectory ?? path.join(silkaConfigDir(), 'persistent-runs'),
      onError: (err) => {
        const e = /** @type {{ message?: unknown } | null | undefined} */ (err);
        if (!opts.quiet) console.error(`[silka watch-mission] store watch unavailable (${e?.message ?? err}); safety-net poll every ${fallbackMs}ms`);
      },
    });
    wakeGate = storeWatch.wake;
    if (!opts.quiet && !storeWatch.error) {
      console.error(`[silka watch-mission] event-driven wake via fs.watch on the run store (runs.json/runs.log/runs.snapshot.json); safety-net poll every ${fallbackMs}ms (fallback only); reconnect retry every ${reconnectDelayMs}ms on error`);
    }
  } else if (!opts.quiet) {
    console.error(`[silka watch-mission] event-driven wake via injected gate; safety-net poll every ${fallbackMs}ms (fallback only); reconnect retry every ${reconnectDelayMs}ms on error`);
  }
  let wakeKind = 'initial';
  /** @type {PassResult | undefined} */
  let result;
  try {
    do {
      if (opts.signal?.aborted) break;
      wakeGate.clearPending?.();
      let failed = false;
      try {
        result = await runPass();
        const changed = await onPass(result);
        if (wakeKind === 'fallback' && changed) {
          if (emit.enabled) {
            emit('watch.fallback_pickup', { runId, projectSessionId: target.projectSessionId,
              outcome: 'fallback', attributes: { via: 'fallback-poll', state: result.state } });
          }
          if (opts.onFallbackPickup) opts.onFallbackPickup(result);
          else if (!opts.quiet) console.error('[silka watch-mission] fallback poll picked up work the event wake missed');
        }
        if (result.state === 'complete' || result.state === 'needs-correction') return result;
      } catch {
        failed = true;
        await connection?.close().catch(() => {});
        connection = undefined;
      }
      if (opts.signal?.aborted) break;
      wakeKind = await /** @type {WakeGateLike} */ (wakeGate).wait({
        timeoutMs: failed ? reconnectDelayMs : fallbackMs,
        sleep: opts.sleep, timers: opts.timers, signal: opts.signal,
      });
    } while (wakeKind !== 'aborted');
    return result;
  } finally {
    storeWatch?.close();
    await connection?.close().catch(() => {});
  }
}
