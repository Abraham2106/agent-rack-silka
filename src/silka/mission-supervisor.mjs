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

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const sha256Hex = /^[0-9a-f]{64}$/;
const keyPattern = /^[A-Za-z0-9_.:-]{1,128}$/;
const aliasPattern = /^[a-z][a-z0-9-]{0,63}$/;
const fail = (code, message) => Object.assign(new Error(message), { code });
const input = () => fail('E_INPUT', 'Invalid mission supervisor arguments.');
const hashOf = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

export const missionIdempotencyKey = (runId, index) => `mission:${runId}:cp:${index}`;
// Verify-failure retry of the last checkpoint (attempt>=1, retries-bounded):
// a fresh deterministic key so the delegation ledger treats it as a new
// launch while a restarted supervisor re-derives the same attempt sequence.
export const missionRetryKey = (baseKey, attempt) => `${baseKey}:retry${attempt}`;
// Mirrors persistent-runs registerFollowup: id = hash([projectSessionId, target]).
export const expectedFollowupId = (projectSessionId, idempotencyKey) =>
  hashOf([projectSessionId, { idempotencyKey }]);

function normalizeVariantBudget(budget) {
  if (budget === undefined) return {};
  if (!budget || typeof budget !== 'object' || Array.isArray(budget)
      || Object.keys(budget).some((k) => !['maxTurns', 'maxWallMs'].includes(k))) throw input();
  const normalized = {};
  for (const key of ['maxTurns', 'maxWallMs']) {
    if (budget[key] !== undefined) {
      if (!Number.isSafeInteger(budget[key]) || budget[key] < 1) throw input();
      normalized[key] = budget[key];
    }
  }
  return normalized;
}

function normalizeCheckpoints(runId, checkpoints) {
  if (!Array.isArray(checkpoints) || checkpoints.length < 1 || checkpoints.length > 32) throw input();
  return checkpoints.map((cp, index) => {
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
    let variants;
    if (cp.variants !== undefined) {
      const raw = cp.variants;
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)
          || Object.keys(raw).some((k) => !['count', 'budget'].includes(k))
          || !Number.isSafeInteger(raw.count) || raw.count < 2 || raw.count > 8
          || variantIdempotencyKey(idempotencyKey, 7).length > 128) throw input();
      variants = { count: raw.count, budget: normalizeVariantBudget(raw.budget) };
    }
    const fields = { role, access, task: cp.task, acceptance: cp.acceptance, idempotencyKey,
      ...(cp.workspace ? { workspace: cp.workspace } : {}) };
    return { ...fields, ...(variants ? { variants } : {}),
      ...(retries ? { retries } : {}),
      ...(cp.semanticCache === true ? { semanticCache: true } : {}),
      delegateFields: fields };
  });
}

export function defaultMissionVerify({ evidence, statusEvidence }) {
  const execution = evidence?.execution;
  if (!execution || execution.status !== 'completed') {
    return { passed: false, reason: 'final receipt is not completed' };
  }
  if (execution.exitCode !== null && execution.exitCode !== undefined && execution.exitCode !== 0) {
    return { passed: false, reason: 'final receipt exit code is not zero' };
  }
  const artifact = [statusEvidence?.verification?.artifact, evidence?.verification?.artifact,
    execution.artifactHash, execution.artifact, evidence?.artifactHash]
    .find((value) => typeof value === 'string' && sha256Hex.test(value));
  if (!artifact) return { passed: false, reason: 'no artifact hash recorded' };
  return { passed: true };
}

export function callFromRuns(runs) {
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

export function createMissionSupervisor(deps = {}) {
  const { projectSessionId, runId, checkpoints, target, directory, delegate, reserveDelegation,
    publisher, verify, readStatusEvidence, publishPass } = deps;
  if (typeof projectSessionId !== 'string' || !uuid.test(projectSessionId)
      || typeof runId !== 'string' || !uuid.test(runId)
      || typeof delegate !== 'function') throw input();
  const plan = normalizeCheckpoints(runId, checkpoints);
  const call = deps.call ?? (deps.runs ? callFromRuns(deps.runs) : undefined);
  if (typeof call !== 'function') throw input();
  const destination = target === undefined ? undefined : completionTarget(target);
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

  async function snapshot(sentIds = new Set()) {
    const items = [];
    let after;
    for (let page = 0; page < 1000; page += 1) {
      const result = await call('silka_run_inbox', { runId, ...(after ? { after } : {}), limit: 100 });
      if (!Array.isArray(result?.items)) throw fail('E_STATE', 'Run inbox is unavailable.');
      items.push(...result.items);
      if (!result.hasMore) break;
      after = result.nextCursor;
      if (page === 999) throw fail('E_STATE', 'Run inbox is too large.');
    }
    const listing = await call('silka_run_followups', {});
    const rows = (listing?.targets ?? []).filter((row) => row.runId === runId);
    const byId = new Map(rows.map((row) => [row.id, row]));
    const receipts = [];
    for (const item of items) {
      if (item.source !== 'runtime') continue;
      const evidence = await call('silka_run_evidence', { eventId: item.eventId });
      const execution = evidence?.execution;
      receipts.push({ eventId: item.eventId, execution, evidence,
        sessionId: execution?.binding?.sessionId ?? null, status: execution?.status ?? null });
    }
    const decisions = new Map(items.filter((item) => item.decision && item.replyTo)
      .map((item) => [item.replyTo, item]));
    return { items, byId, receipts, decisions, sentIds };
  }

  function derive(snap, index) {
    const cp = plan[index];
    // Ordinal fallback (session still unresolved): variant receipts belong
    // to their own checkpoint flow, so exclude them from the pool and shift
    // the position by the number of variant checkpoints before this one.
    let variantSessions = null;
    let poolIndex = index;
    for (let j = 0; j < plan.length; j += 1) {
      if (!plan[j].variants) continue;
      if (j < index) poolIndex -= 1;
      variantSessions ??= new Set();
      for (let i = 0; i < plan[j].variants.count; i += 1) {
        const resolved = snap.byId.get(expectedFollowupId(projectSessionId,
          variantIdempotencyKey(plan[j].idempotencyKey, i)))?.sessionId;
        if (resolved) variantSessions.add(resolved);
      }
    }
    const pool = variantSessions
      ? snap.receipts.filter((r) => !variantSessions.has(r.sessionId)) : snap.receipts;
    // Retry attempts (last checkpoint only, bounded by cp.retries): attempt 0
    // is the original key; attempt n>=1 is base+':retry'+n. The CURRENT
    // attempt is the last one with a launched row — earlier attempts'
    // receipts stay in the journal as history and are never re-verified.
    const attempts = [];
    const assigned = new Set();
    for (let attempt = 0; attempt <= (cp.retries ?? 0); attempt += 1) {
      const key = attempt === 0 ? cp.idempotencyKey : missionRetryKey(cp.idempotencyKey, attempt);
      const attFollowupId = expectedFollowupId(projectSessionId, key);
      const attRow = snap.byId.get(attFollowupId) ?? null;
      const attSessionId = attRow?.sessionId ?? null;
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
    const current = [...attempts].reverse().find((a) => a.row) ?? attempts[0];
    const receipt = current.receipt;
    return { index, cp, followupId: current.followupId, row: current.row, sessionId: current.sessionId,
      receipt, published: current.published, attempt: current.attempt, attempts,
      attemptsUsed: attempts.filter((a) => a.row).length,
      decision: receipt ? snap.decisions.get(receipt.eventId) ?? null : null };
  }

  async function publish() {
    if (publishPass) {
      return publishPass({ target: destination, directory, call, publisher, projectSessionId, runId,
        telemetry: deps.telemetry, now: deps.now });
    }
    // Connector passthrough (connectors slice): an explicit resolved
    // connector / registry in deps wins in runFollowupPass; a legacy
    // publisher keeps serving github targets exactly as before.
    return runFollowupPass({ target: destination, directory, call, publisher,
      connector: deps.connector, connectors: deps.connectors, connectorRegistry: deps.connectorRegistry,
      telemetry: deps.telemetry, now: deps.now });
  }

  async function runVerify(ctx) {
    if (readStatusEvidence) {
      try { ctx.statusEvidence = await readStatusEvidence(ctx); } catch { ctx.statusEvidence = undefined; }
    }
    if (!verify) return defaultMissionVerify(ctx);
    const raw = await verify(ctx);
    if (typeof raw === 'boolean') return { passed: raw, reason: raw ? undefined : 'verification failed' };
    return { passed: raw?.passed === true, reason: raw?.passed === true ? undefined : raw?.reason };
  }

  async function verifyLast(d) {
    return runVerify({
      projectSessionId, runId, checkpointIndex: d.index, checkpoint: d.cp,
      receiptEventId: d.receipt.eventId, evidence: d.receipt.evidence,
      sessionId: d.sessionId ?? d.receipt.sessionId,
    });
  }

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

  function currentMs() {
    const value = deps.now ? deps.now() : new Date().toISOString();
    const parsed = typeof value === 'number' ? value : Date.parse(value);
    return Number.isFinite(parsed) ? parsed : Date.now();
  }

  // Budget + cache reads (COST-BUDGETS). Budget state is fetched through the
  // same call adapter; an adapter without the route (older bridge or a
  // pre-budget harness) degrades to no-budget for this supervisor instance,
  // exactly like the memory dep — a no-budget run is byte-identical to
  // before. deps.budget===false disables the fetch explicitly.
  let budgetUnsupported = false;
  async function fetchBudget() {
    if (deps.budget === false || budgetUnsupported) return null;
    try {
      const state = await call('silka_run_budget_state', { runId });
      if (!state || typeof state !== 'object' || Array.isArray(state)) throw new Error('budget unavailable');
      return state;
    } catch (err) {
      // Only a missing-route adapter degrades to no-budget; a real store
      // failure fails the pass closed instead of silently overspending.
      const missingRoute = err?.code === 'E_INPUT' || err?.code === 'E_POLICY'
        || /silka_run_budget_state|unexpected call|not enabled|Unsupported run call/i.test(String(err?.message ?? ''));
      if (!missingRoute) throw err;
      budgetUnsupported = true;
      return null;
    }
  }
  const budgetExhausted = (budget) => Boolean(budget?.exhausted);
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
  async function fetchHalt() {
    if (deps.halt === false || haltUnsupported) return null;
    try {
      const state = await call('silka_run_halt_state', { runId });
      if (!state || typeof state !== 'object' || Array.isArray(state)) throw new Error('halt unavailable');
      return state;
    } catch (err) {
      const missingRoute = err?.code === 'E_INPUT' || err?.code === 'E_POLICY'
        || /silka_run_halt_state|haltState|unexpected call|not enabled|Unsupported run call|not a function/i.test(String(err?.message ?? ''));
      if (!missingRoute) throw err;
      haltUnsupported = true;
      return null;
    }
  }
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
  async function fetchWriter() {
    if (!deps.nodeId || writerUnsupported) return null;
    try {
      const state = await call('silka_run_writer_state', { runId });
      if (!state || typeof state !== 'object' || Array.isArray(state)) throw new Error('writer state unavailable');
      return state;
    } catch (err) {
      const missingRoute = err?.code === 'E_INPUT' || err?.code === 'E_POLICY'
        || /silka_run_writer_state|writerState|unexpected call|not enabled|Unsupported run call|not a function/i.test(String(err?.message ?? ''));
      if (!missingRoute) throw err;
      writerUnsupported = true;
      return null;
    }
  }
  const heldByWriter = (writer) => Boolean(deps.nodeId && writer?.writerNodeId && writer.writerNodeId !== deps.nodeId);
  const heldWriterResult = (writer, extra = {}) => ({
    state: 'held', action: 'noop', runId, projectSessionId, reason: 'held-by-node',
    writerNodeId: writer.writerNodeId ?? null, writeEpoch: writer.writeEpoch ?? 0, ...extra,
  });
  async function markPaused(budget) {
    try {
      await call('silka_run_mark_budget_paused', { runId, projectSessionId });
    } catch { /* derived pause still reported; next pass retries the marking */ }
    return budget;
  }
  // Cache lookup/store are only ever called for checkpoints that opted in
  // (cp.semanticCache), so pre-cache harnesses never see the routes.
  async function cacheLookup(cp) {
    try {
      const hit = await call('silka_run_semantic_cache_lookup', {
        projectSessionId, task: cp.task, access: cp.access, role: cp.role,
      });
      return hit?.hit ? hit : null;
    } catch { return null; }
  }
  async function cacheStore(cp, receiptEventId, evidence) {
    const artifact = [evidence?.verification?.artifact, evidence?.execution?.artifactHash,
      evidence?.execution?.artifact, evidence?.artifactHash]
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
  async function variantPass(index, budget) {
    const cp = plan[index];
    const vbase = (state, action, extra = {}) => ({
      state, action, runId, projectSessionId, checkpointIndex: index, ...extra,
    });
    let listing = await call('silka_run_variants', { runId, checkpointIndex: index });
    if (!Array.isArray(listing?.variants) || listing.variants.length < cp.variants.count) {
      await call('silka_run_spawn_variants', { runId, projectSessionId, checkpointIndex: index,
        count: cp.variants.count, budget: cp.variants.budget, baseKey: cp.idempotencyKey });
      listing = await call('silka_run_variants', { runId, checkpointIndex: index });
    }
    const variants = [...(listing?.variants ?? [])].sort((a, b) => a.index - b.index);
    let selection = listing?.selection ?? null;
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
        const variantBudget = v.budget ?? cp.variants.budget ?? {};
        if (variantBudget.maxTurns == null && variantBudget.maxWallMs == null) continue;
        let statusEvidence;
        if (readStatusEvidence) {
          try {
            statusEvidence = await readStatusEvidence({ projectSessionId, runId,
              checkpointIndex: index, variantIndex: v.index, checkpoint: cp,
              sessionId: v.sessionId, followupId: v.followupId });
          } catch { statusEvidence = undefined; }
        }
        const turnCount = statusEvidence?.turn ?? statusEvidence?.turnCount;
        const spawnedMs = v.spawnedAt ? Date.parse(v.spawnedAt) : NaN;
        const wallMs = Number.isFinite(spawnedMs) ? Math.max(0, currentMs() - spawnedMs) : undefined;
        const exceeded = (variantBudget.maxTurns != null && Number.isSafeInteger(turnCount) && turnCount > variantBudget.maxTurns)
          || (variantBudget.maxWallMs != null && wallMs !== undefined && wallMs > variantBudget.maxWallMs);
        if (!exceeded) continue;
        const marked = await call('silka_run_mark_variant_exhausted', { runId, projectSessionId,
          checkpointIndex: index, index: v.index,
          ...(Number.isSafeInteger(turnCount) ? { turnCount } : {}),
          ...(wallMs !== undefined ? { wallMs } : {}) });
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
      const relisted = await call('silka_run_variants', { runId, checkpointIndex: index });
      selection = relisted?.selection ?? null;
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
            if (err?.code === 'E_HELD') {
              return { result: vbase('held', 'noop', {
                reason: 'held-by-holder', holderId: err.holderId ?? null,
                ...(err.holderSince ? { holderSince: err.holderSince } : {}),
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

  const base = (d, state, action, extra = {}) => ({
    state, action, runId, projectSessionId, checkpointIndex: d.index,
    followupId: d.followupId, sessionId: d.sessionId,
    ...(d.receipt ? { receiptEventId: d.receipt.eventId } : {}),
    ...extra,
  });

  async function passInner() {
    const snap = await snapshot();
    const budget = await fetchBudget();
    const halt = await fetchHalt();
    if (halt?.halted) return haltedResult(halt);
    const writer = await fetchWriter();
    if (heldByWriter(writer)) return heldWriterResult(writer, { checkpointIndex: 0 });
    for (let index = 0; index < plan.length; index += 1) {
      if (plan[index].variants) {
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
        ...heldWriterResult(writer, { checkpointIndex: 0 }),
        ready: false, active: false, terminal: false,
      };
    }
    let started = false;
    const out = (index, state, action, extra = {}) => ({
      state, action, runId, projectSessionId, checkpointIndex: index,
      ready: ['delegate', 'publish', 'select-variant'].includes(action),
      active: started && state !== 'complete' && state !== 'needs-correction',
      terminal: state === 'complete' || state === 'needs-correction',
      ...extra,
    });
    for (let index = 0; index < plan.length; index += 1) {
      if (plan[index].variants) {
        const cp = plan[index];
        const listing = await call('silka_run_variants', { runId, checkpointIndex: index });
        const variants = [...(listing?.variants ?? [])].sort((a, b) => a.index - b.index);
        if (variants.length) started = true;
        if (budgetExhausted(budget)) {
          const miss = variants.find((v) => !v.sessionId && !v.exhausted);
          if (variants.length < cp.variants.count || miss) {
            return out(index, 'paused-budget', 'noop', {
              reason: 'budget-exhausted', active: false, ...budgetSummary(budget),
              ...(miss ? { variantIndex: miss.index } : {}) });
          }
        }
        if (variants.length < cp.variants.count) {
          return out(index, 'waiting-worker', 'delegate', { active: started });
        }
        const missing = variants.find((v) => !v.sessionId && !v.exhausted);
        if (missing) return out(index, 'waiting-worker', 'delegate', { variantIndex: missing.index });
        const selection = listing?.selection ?? null;
        if (selection) {
          const winner = variants.find((v) => v.index === selection.winnerIndex);
          const receipt = winner?.sessionId
            ? snap.receipts.find((r) => r.sessionId === winner.sessionId) : undefined;
          if (!receipt) return out(index, 'waiting-worker', 'noop', { reason: 'worker-running' });
          if (!isPublished(winner.followupId, receipt.eventId, new Set())) {
            return out(index, 'unpublished', 'publish', { winnerIndex: winner.index });
          }
          if (index < plan.length - 1) {
            if (!snap.decisions.get(receipt.eventId)) {
              return out(index, 'waiting-decision', 'noop', { reason: 'decision-pending' });
            }
            continue;
          }
          const verdict = await runVerify({
            projectSessionId, runId, checkpointIndex: index, variantIndex: winner.index, checkpoint: cp,
            receiptEventId: receipt.eventId, evidence: receipt.evidence,
            sessionId: winner.sessionId ?? receipt.sessionId, followupId: winner.followupId,
          });
          return out(index, verdict.passed ? 'complete' : 'needs-correction', 'noop', { verified: verdict.passed });
        }
        const pending = variants.filter((v) => !v.exhausted
          && !snap.receipts.find((r) => r.sessionId === v.sessionId));
        if (pending.length) return out(index, 'waiting-worker', 'noop', { reason: 'worker-running' });
        for (const v of variants) {
          if (v.exhausted) continue;
          const receipt = snap.receipts.find((r) => r.sessionId === v.sessionId);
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
        emit('supervisor.pass', { runId, projectSessionId, outcome: 'error',
          errorCode: typeof err?.code === 'string' ? err.code : 'E_RUNTIME' }, startedAt);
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
  async function watch({ once = false, sleep, intervalMs, fallbackMs, wake, timers, signal, onPass, onFallbackPickup, maxPasses = Infinity } = {}) {
    const timeoutMs = fallbackMs ?? intervalMs ?? FALLBACK_POLL_MS;
    if (typeof timeoutMs !== 'number' || Number.isNaN(timeoutMs) || timeoutMs < 0) throw input();
    const wakeGate = wake ?? createCoalescingWake();
    if (typeof wakeGate.wait !== 'function') throw input();
    let unsubscribe;
    if (!wake && typeof deps.runs?.subscribe === 'function') {
      unsubscribe = deps.runs.subscribe(() => wakeGate.notify());
    }
    let result;
    let passes = 0;
    let wakeKind = 'initial';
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

export async function superviseMissionPass(deps) {
  return createMissionSupervisor(deps).pass();
}

export function missionFromProfile(config) {
  const mission = config?.mission;
  if (!mission || typeof mission !== 'object' || Array.isArray(mission)
      || Object.keys(mission).some((k) => !['runId', 'checkpoints'].includes(k))
      || typeof mission.runId !== 'string' || !uuid.test(mission.runId)) {
    throw fail('E_INPUT', 'The profile requires mission: {runId, checkpoints}.');
  }
  return mission;
}

// Event-driven mission watcher, same topology as watchRunFollowups: the
// watcher process spawns the bridge child that owns the store, so the wake
// source is fs.watch on the local run store files (plus the labeled 30s safety-net
// fallback, printed at startup). opts.wake injects a gate for co-located
// use/tests; opts.runsDirectory overrides the watched store directory;
// opts.sleep/intervalMs keep legacy meaning as the fallback timer seam;
// opts.signal stops the loop. Reconnect-on-error and its cadence, terminal
// stops, dedupe logging and --once are unchanged.
export async function watchMission(profile, opts = {}) {
  const config = JSON.parse(fs.readFileSync(profile, 'utf8'));
  const target = completionTarget(config.runCompletion);
  const { runId, checkpoints } = missionFromProfile(config);
  // Telemetry opt-in (unchanged behavior otherwise): an injected sink via
  // opts.telemetry, else a JSONL file from opts.telemetryFile or the profile
  // (telemetryFile / telemetry:{file}, resolved relative to the profile).
  const telemetryFile = opts.telemetryFile ?? telemetryFileFromConfig(config);
  const telemetry = opts.telemetry
    ?? (telemetryFile ? createJsonlTelemetrySink(resolveTelemetryFile(profile, telemetryFile)) : undefined);
  const emit = resolveTelemetryEmitter(telemetry, { now: opts.now });
  const directory = opts.directory ?? path.join(silkaConfigDir(), 'persistent-runs', 'delivery');
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  // Connector composition root (same rule as watchRunFollowups): explicit
  // opts pass through; a webhook profile target with none builds the
  // registry here with the real fetch transport injected explicitly, and
  // chat/voice targets resolve through connectorRegistryForTarget too.
  const effectiveConnectorRegistry = opts.connectorRegistry
    ?? (!opts.connector && !opts.connectors && (opts.webhook || opts.github || opts.chat || opts.voice
        || ['webhook', 'chat', 'voice'].includes(target.connector ?? 'github'))
      ? connectorRegistryForTarget(target, { telemetry, now: opts.now, webhook: opts.webhook, github: opts.github, chat: opts.chat, voice: opts.voice })
      : undefined);
  const fallbackMs = opts.fallbackMs ?? opts.intervalMs ?? FALLBACK_POLL_MS;
  const reconnectDelayMs = opts.reconnectDelayMs ?? opts.intervalMs ?? RECONNECT_DELAY_MS;
  for (const value of [fallbackMs, reconnectDelayMs]) {
    if (typeof value !== 'number' || Number.isNaN(value) || value < 0) throw input();
  }
  const connect = opts.connect ?? (async () => {
    const env = Object.fromEntries(Object.entries(process.env)
      .filter(([key]) => !/^(?:(?:GH|GITHUB)_(?:ENTERPRISE_)?TOKEN|SILKA_CHAT_TOKEN|SILKA_VOICE_TOKEN)$/i.test(key)));
    const { connectProjectClient } = await import('./project-reconnect.mjs');
    return connectProjectClient(profile, { env });
  });
  let connection;
  const shown = new Map();
  const onPass = async (result) => {
    const line = JSON.stringify(result);
    if (shown.get(result.checkpointIndex) !== line) {
      shown.set(result.checkpointIndex, line);
      (opts.onPass ?? ((r) => console.log(JSON.stringify(r))))(result);
      return true;
    }
    return false;
  };
  const runPass = async () => {
    connection ??= await connect();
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
        summarizeRun: (args) => connection.call('silka_run_summarize_run', args),
        memoryState: (args) => connection.call('silka_run_memory_state', args),
      } } : {}),
      delegate: (args) => connection.call('silka_delegate',
        { projectSessionId: target.projectSessionId, runId, ...args }),
      readStatusEvidence: opts.readStatusEvidence ?? (async ({ sessionId }) => {
        try {
          return await connection.call('silka_delegation_status',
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
  let storeWatch = null;
  let wakeGate = opts.wake;
  if (!wakeGate) {
    storeWatch = createStoreWatchWake({
      directory: opts.runsDirectory ?? path.join(silkaConfigDir(), 'persistent-runs'),
      onError: (err) => {
        if (!opts.quiet) console.error(`[silka watch-mission] store watch unavailable (${err?.message ?? err}); safety-net poll every ${fallbackMs}ms`);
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
      wakeKind = await wakeGate.wait({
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
