import fs from 'node:fs';
import path from 'node:path';
import {
  callFromRuns, defaultMissionVerify, expectedFollowupId, missionIdempotencyKey, missionRetryKey,
} from './mission-supervisor.mjs';
import { computeEffectivePriority } from './mission-scheduler-config.mjs';
import { PRESENCE_TTL_MS } from './persistent-runs.mjs';
import { deriveSpend, evaluateBudget, normalizeBudget, tokensReportedOf } from './budget.mjs';
import { deriveRunState } from './run-snapshots.mjs';
import { assembleTraces, summarizeTrace } from './trace.mjs';
import {
  createJsonlTelemetrySink, resolveTelemetryEmitter, resolveTelemetryFile, telemetryFileFromConfig,
} from './telemetry.mjs';
import {
  FALLBACK_POLL_MS, createCoalescingWake, createStoreWatchWake, subscribeRunsToWake,
} from './watch-wake.mjs';
import { silkaConfigDir } from './paths.mjs';
import { completionTarget } from './run-followup.mjs';
import { requireRunsProfile } from './connector-profile.mjs';
import { createRackDashboardServer, rackDashboardHtml } from './rack-dashboard.mjs';

/**
 * @typedef {Error & { code: string }} RackError
 * @typedef {{ [key: string]: unknown }} LooseObject
 * @typedef {import('./mission-supervisor.mjs').VerifyResult} VerifyResult
 * @typedef {{ eventId: string, source: string, at?: unknown, text?: string, receipt?: LooseObject | null, decision?: LooseObject | null, replyTo?: string, [key: string]: unknown }} JournalView
 * @typedef {{ at: unknown, view: JournalView, receipt: LooseObject | null }} JournalRecord
 * @typedef {{ runId?: string, id?: string, projectSessionId?: string | null, projectId?: string | null, checkpointCount?: number, checkpoints?: unknown, events?: unknown, journal?: unknown, receipts?: unknown, decisions?: unknown, followups?: unknown, grants?: unknown, participants?: unknown, presence?: unknown, budgetState?: LooseObject | null, budget?: LooseObject | null, spend?: LooseObject | null, createdAt?: unknown, lastActivityAt?: unknown, haltState?: LooseObject | null, halt?: LooseObject | null, halted?: boolean, holder?: LooseObject | null, holderId?: string | null, holderSince?: unknown, schedulerState?: LooseObject | null, state?: unknown, derivedState?: unknown, pendingFollowups?: number, priority?: number, schedulerConfig?: LooseObject | null, lastVerdict?: VerifyResult | null, [key: string]: unknown }} RunDescriptor
 * @typedef {(name: string, args: LooseObject) => Promise<unknown>} RpcCall
 * @typedef {(projectId: string) => (boolean | Promise<boolean>)} AuthorizeFn
 * @typedef {{ nowMs: number, presenceTtlMs: number, checkpointCounts?: unknown, verify?: unknown }} MissionCtx
 * @typedef {{ participantId: string, role?: string, lastSeenAgoMs: number }} RackParticipant
 * @typedef {{ eventId: string, sessionId: unknown, turn: unknown, status: unknown, execution: unknown, exitCode: unknown, tokensReported: number | null }} RackReceipt
 * @typedef {{ runId: string, projectSessionId: string | null, state: string, priority: number, effectivePriority: number, holderId?: string, participants: RackParticipant[], checkpoints: { settled: number, total: number | null }, receipts: RackReceipt[], budget: LooseObject, spend: LooseObject, pendingFollowups: number, halted: boolean, lastActivityAt: string | null }} RackMission
 * @typedef {{ mission: RackMission, lastActivityMs: number | null }} BuiltMission
 * @typedef {{ generatedAt: string, missions: RackMission[], totals: { missions: number, activeWorkers: number, errors: number, halted: number }, traces: Array<{ runId?: string | null, steps?: number, errors?: number, span?: { totalMs?: number } | null }> }} RackSnapshot
 * @typedef {{ verb: string, runId: string | null, config: string | null, json: boolean, watch: boolean, quiet: boolean, intervalMs: number | undefined, htmlFile: string | null, port: number | undefined, telemetryFile: string | undefined, participantId: string | undefined, reason: string | undefined }} RackArgs
 * @typedef {{ runs?: unknown, call?: RpcCall, connect?: (opts: { profile: string | null, config: LooseObject | null }) => Promise<LooseObject>, print?: (line: string) => void, log?: (line: string) => void, profile?: string | null, config?: LooseObject | null, projectSessionId?: string | null, checkpointCounts?: Record<string, number>, telemetryFile?: string, telemetry?: unknown, now?: unknown, telemetryEvents?: unknown[], presenceTtlMs?: number, authorize?: AuthorizeFn, verify?: unknown, abortSignal?: AbortSignal, signal?: AbortSignal, runsDirectory?: string, wake?: unknown, fallbackMs?: number, sleep?: unknown, timers?: unknown, maxRenders?: number }} RackDeps
 */

// Build terminal and dashboard views from the same authorized run snapshot.
// Derive status from the journal and distinguish unavailable evidence from
// an empty result. A durable halt prevents future scheduling and persists
// across restarts. It cannot cancel a worker that is already running.

/** @type {(code: string, message: string) => RackError} */
const fail = (code, message) => Object.assign(new Error(message), { code });
/** @type {(message?: string) => RackError} */
const input = (message = 'Invalid rack view arguments.') => fail('E_INPUT', message);
/** @type {(value: unknown) => unknown} */
const clone = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));

const KNOWN_STATES = new Set([
  'waiting-worker', 'waiting-decision', 'waiting-verification', 'ready', 'paused-budget', 'held',
  'complete', 'needs-correction', 'unknown', 'halted', 'advanced',
]);

// The supervisor's reason for a launched worker that has not finished.
const WORKER_RUNNING = 'worker-running';
// The most retries normalizeCheckpoints accepts.
const MAX_RETRIES = 8;

/** @param {unknown} now @returns {number} */
function nowMsOf(now) {
  const value = typeof now === 'function' ? /** @type {() => unknown} */ (now)() : now;
  const parsed = value instanceof Date ? value.getTime()
    : typeof value === 'number' ? value : value ? Date.parse(/** @type {string} */ (value)) : NaN;
  return Number.isFinite(parsed) ? parsed : Date.now();
}
/** @param {unknown} value @returns {number | null} */
function parseMs(value) {
  if (value instanceof Date) return value.getTime();
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value) {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}
/** @type {(ms: number) => string} */
const isoOf = (ms) => new Date(ms).toISOString();
/** @param {unknown} err @returns {boolean} */
const isUnavailable = (err) => ['E_NOT_FOUND', 'E_SCOPE'].includes(/** @type {string} */ (/** @type {{ code?: unknown } | null | undefined} */ (err)?.code));
/** @param {unknown} err @returns {boolean} */
const isMissingRoute = (err) => {
  const e = /** @type {{ code?: unknown, message?: unknown } | null | undefined} */ (err);
  return e?.code === 'E_INPUT' || e?.code === 'E_POLICY'
    || /silka_run_|haltState|runSnapshot|unexpected call|not enabled|Unsupported run call|not a function/i
      .test(String(e?.message ?? ''));
};

/** @param {string} projectId @param {AuthorizeFn} authorize @returns {Promise<boolean>} */
async function authorized(projectId, authorize) {
  try {
    return (await authorize(projectId)) !== false;
  } catch (err) {
    if (isUnavailable(err)) return false;
    throw err;
  }
}

/** @param {unknown} source @param {unknown} callOpt @returns {RpcCall} */
function rpcForSource(source, callOpt) {
  if (typeof callOpt === 'function') return /** @type {RpcCall} */ (callOpt);
  const src = /** @type {{ call?: unknown, [key: string]: unknown } | null} */ (source);
  if (src && typeof src.call === 'function') {
    return (name, args) => /** @type {(n: string, a: LooseObject) => Promise<unknown>} */ (src.call)(name, args);
  }
  if (src && typeof src === 'object' && !Array.isArray(src)) {
    return /** @type {(n: string, a: LooseObject) => Promise<unknown>} */ (callFromRuns(/** @type {Parameters<typeof callFromRuns>[0]} */ (src)));
  }
  throw input('rackSnapshot needs run descriptors, a persistent-runs store, or a call adapter.');
}

/** @param {RpcCall} rpc @param {string} name @param {LooseObject} args @returns {Promise<unknown>} */
async function optionalRpc(rpc, name, args) {
  try {
    return await rpc(name, args);
  } catch (err) {
    if (isUnavailable(err) || isMissingRoute(err)) return null;
    throw err;
  }
}

/** @param {unknown} raw @returns {JournalRecord[]} */
function normalizeRecords(raw) {
  /** @type {JournalRecord[]} */
  const records = [];
  for (const rec of Array.isArray(raw) ? raw : []) {
    if (!rec || typeof rec !== 'object') continue;
    const recObj = /** @type {LooseObject} */ (rec);
    const viewRaw = recObj.view ?? recObj;
    if (!viewRaw || typeof viewRaw !== 'object') continue;
    const view = /** @type {JournalView} */ (viewRaw);
    if (typeof view.eventId !== 'string' || !view.eventId
        || typeof view.source !== 'string') continue;
    const receipt = recObj.view ? (/** @type {LooseObject | null} */ (recObj.receipt ?? null))
      : (recObj.execution && typeof recObj.execution === 'object' ? /** @type {LooseObject} */ (recObj.execution) : null);
    records.push({ at: recObj.at ?? view.at ?? null, view, receipt });
  }
  return records;
}

/** @param {LooseObject} r @returns {LooseObject} */
function explicitReceiptFull(r) {
  const binding = /** @type {LooseObject | null | undefined} */ (r.binding);
  return {
    status: r.status ?? null,
    execution: r.execution ?? null,
    exitCode: r.exitCode ?? null,
    binding: {
      sessionId: binding?.sessionId ?? r.sessionId ?? null,
      turn: binding?.turn ?? r.turn ?? null,
    },
    ...(r.artifactHash ? { artifactHash: r.artifactHash } : {}),
    ...(r.tokensReported != null ? { tokensReported: r.tokensReported } : {}),
    ...(r.usage ? { usage: r.usage } : {}),
  };
}

/** @param {RunDescriptor} descriptor @returns {JournalRecord[]} */
function synthesizeRecords(descriptor) {
  const raw = descriptor.events ?? descriptor.journal;
  if (Array.isArray(raw)) return normalizeRecords(raw);
  /** @type {JournalRecord[]} */
  const records = [];
  for (const rRaw of Array.isArray(descriptor.receipts) ? descriptor.receipts : []) {
    if (!rRaw || typeof rRaw !== 'object') continue;
    const r = /** @type {LooseObject & { eventId: string }} */ (rRaw);
    if (typeof r.eventId !== 'string') continue;
    const full = explicitReceiptFull(r);
    records.push({
      at: r.at ?? null,
      view: {
        eventId: r.eventId, source: 'runtime', text: '',
        receipt: {
          execution: full.execution, exitCode: full.exitCode, verification: 'not_verified',
          ...(r.artifactHash ? { artifact: r.artifactHash } : {}),
          ...(full.tokensReported != null ? { tokensReported: full.tokensReported } : {}),
        },
      },
      receipt: full,
    });
  }
  for (const d of Array.isArray(descriptor.decisions) ? descriptor.decisions : []) {
    const eventId = d?.eventId ?? d?.decisionEventId;
    const replyTo = d?.replyTo ?? d?.replyToEventId;
    if (typeof eventId !== 'string' || typeof replyTo !== 'string') continue;
    records.push({
      at: d.at ?? null,
      view: { eventId, source: 'participant', text: '', replyTo, decision: d.decision ?? { commentId: 1 } },
      receipt: null,
    });
  }
  return records;
}

/** @param {RunDescriptor} descriptor @param {string} runId @param {unknown} counts @returns {number | null} */
function checkpointCountOf(descriptor, runId, counts) {
  if (Number.isSafeInteger(descriptor.checkpointCount)) return /** @type {number} */ (descriptor.checkpointCount);
  if (Array.isArray(descriptor.checkpoints)) return descriptor.checkpoints.length;
  const cpObj = /** @type {LooseObject | null | undefined} */ (descriptor.checkpoints);
  if (cpObj && Number.isSafeInteger(cpObj.total)) return /** @type {number} */ (cpObj.total);
  const countsObj = /** @type {Record<string, unknown> | Map<string, unknown> | null | undefined} */ (counts);
  const fromMap = countsObj instanceof Map ? countsObj.get(runId) : countsObj?.[runId];
  if (Number.isSafeInteger(fromMap)) return /** @type {number} */ (fromMap);
  if (Array.isArray(fromMap)) return fromMap.length;
  const fmObj = /** @type {LooseObject | null | undefined} */ (fromMap);
  if (fmObj && Number.isSafeInteger(fmObj.total)) return /** @type {number} */ (fmObj.total);
  if (fmObj && Array.isArray(fmObj.checkpoints)) return fmObj.checkpoints.length;
  return null;
}

/** @param {string} runId @param {unknown} counts @returns {unknown} */
function checkpointPlanOf(runId, counts) {
  const countsObj = /** @type {Record<string, unknown> | Map<string, unknown> | null | undefined} */ (counts);
  const entry = countsObj instanceof Map ? countsObj.get(runId) : countsObj?.[runId];
  return Array.isArray(entry) ? entry : /** @type {LooseObject | null | undefined} */ (entry)?.checkpoints;
}

/** @param {RunDescriptor} descriptor @returns {LooseObject[] | null} */
function followupRowsOf(descriptor) {
  const raw = descriptor.followups;
  if (Array.isArray(raw)) return /** @type {LooseObject[]} */ (raw);
  const rawObj = /** @type {{ targets?: unknown } | null | undefined} */ (raw);
  if (rawObj && Array.isArray(rawObj.targets)) return /** @type {LooseObject[]} */ (rawObj.targets);
  return null;
}

/** @param {RunDescriptor} descriptor @returns {LooseObject[]} */
function grantRowsOf(descriptor) {
  if (Array.isArray(descriptor.grants)) return /** @type {LooseObject[]} */ (descriptor.grants);
  const grantsObj = /** @type {{ grants?: unknown } | null | undefined} */ (descriptor.grants);
  if (grantsObj && Array.isArray(grantsObj.grants)) return /** @type {LooseObject[]} */ (grantsObj.grants);
  return [];
}

/**
 * @param {RunDescriptor} descriptor @param {number} nowMs @param {number} ttlMs
 * @returns {{ participants: RackParticipant[], freshIds: Set<string> }}
 */
function buildParticipants(descriptor, nowMs, ttlMs) {
  const rows = /** @type {unknown[]} */ (Array.isArray(descriptor.participants) ? descriptor.participants
    : Array.isArray(descriptor.presence) ? descriptor.presence : []);
  /** @type {Map<string, string>} */
  const grantRole = new Map();
  for (const g of grantRowsOf(descriptor)) {
    if (g?.participantId && typeof g.role === 'string') grantRole.set(/** @type {string} */ (g.participantId), g.role);
  }
  /** @type {Map<string, { row: LooseObject, seenMs: number }>} */
  const byId = new Map();
  for (const rowRaw of rows) {
    if (!rowRaw || typeof rowRaw !== 'object') continue;
    const row = /** @type {LooseObject} */ (rowRaw);
    const participantId = row.effectiveParticipantId ?? row.participantId;
    if (typeof participantId !== 'string' || !participantId) continue;
    const seenMs = parseMs(row.lastSeenAt)
      ?? (Number.isFinite(row.lastSeenAgoMs) ? nowMs - /** @type {number} */ (row.lastSeenAgoMs) : null);
    if (seenMs === null) continue;
    const ago = nowMs - seenMs;
    if (ago > ttlMs) continue;
    const prev = byId.get(participantId);
    if (prev && prev.seenMs >= seenMs) continue;
    byId.set(participantId, { row, seenMs });
  }
  /** @type {RackParticipant[]} */
  const list = [...byId.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([participantId, { row, seenMs }]) => {
      const role = /** @type {string | undefined} */ (grantRole.get(participantId) ?? row.role ?? undefined);
      return {
        participantId,
        ...(role ? { role } : {}),
        lastSeenAgoMs: Math.max(0, nowMs - seenMs),
      };
    });
  return { participants: list, freshIds: new Set(list.map((p) => p.participantId)) };
}

/** @param {JournalRecord[]} records @returns {RackReceipt[]} */
function buildReceipts(records) {
  /** @type {RackReceipt[]} */
  const receipts = [];
  for (const record of records) {
    if (record.view.source !== 'runtime') continue;
    const full = record.receipt;
    const viewReceipt = record.view.receipt;
    const fullBinding = /** @type {LooseObject | null | undefined} */ (full?.binding);
    receipts.push({
      eventId: record.view.eventId,
      sessionId: fullBinding?.sessionId ?? full?.sessionId ?? viewReceipt?.sessionId ?? null,
      turn: fullBinding?.turn ?? full?.turn ?? viewReceipt?.turn ?? null,
      status: full?.status ?? null,
      execution: full?.execution ?? viewReceipt?.execution ?? null,
      exitCode: full?.exitCode ?? viewReceipt?.exitCode ?? null,
      // Per-receipt upstream report beside exitCode (null = unreported,
      // like the aggregate spend below; rendering decides 200 vs
      // 'unmeasurable', this layer never invents a number).
      tokensReported: tokensReportedOf(full) ?? tokensReportedOf(viewReceipt),
    });
  }
  return receipts;
}

/**
 * @param {RunDescriptor} descriptor @param {JournalRecord[]} records @param {number} nowMs
 * @returns {{ spend: LooseObject, budget: LooseObject }}
 */
function buildBudget(descriptor, records, nowMs) {
  const loaded = descriptor.budgetState && descriptor.budgetState.spend && descriptor.budgetState.dimensions
    ? descriptor.budgetState : null;
  if (loaded) {
    return {
      spend: /** @type {LooseObject} */ (clone(loaded.spend)),
      budget: {
        budget: clone(loaded.budget ?? descriptor.budget ?? {}),
        dimensions: clone(loaded.dimensions),
        exhausted: loaded.exhausted === true,
        exhaustReason: loaded.exhaustReason ?? null,
        paused: loaded.paused === true,
        pause: loaded.pause ? clone(loaded.pause) : null,
      },
    };
  }
  const startedAtMs = parseMs(descriptor.createdAt)
    ?? records.map((r) => parseMs(r.at)).find((v) => v !== null) ?? NaN;
  // An explicit descriptor spend (array/fake sources without a store
  // budgetState) wins over re-derivation; missing fields fall back to the
  // deriveSpend defaults so tokens stay null/unmeasurable, never invented.
  const spendAll = descriptor.spend && typeof descriptor.spend === 'object'
    ? {
      turns: 0, wallMs: null, tokensReported: null, tokensState: 'unmeasurable',
      receipts: 0, reportedReceipts: 0, ...descriptor.spend,
    }
    : deriveSpend(records, { nowMs, startedAtMs });
  const evaluated = evaluateBudget(normalizeBudget(descriptor.budget ?? {}), spendAll);
  return {
    spend: evaluated.spend,
    budget: {
      budget: evaluated.budget,
      dimensions: evaluated.dimensions,
      exhausted: evaluated.exhausted,
      exhaustReason: evaluated.exhaustReason,
      paused: descriptor.budgetState?.paused === true,
      pause: descriptor.budgetState?.pause ? clone(descriptor.budgetState.pause) : null,
    },
  };
}

/**
 * @typedef {{ nextAction?: { state?: string, action?: string, checkpointIndex?: number, reason?: string } | null, settledCount: number, pendingParticipantEvents: Array<{ to?: string | null, [key: string]: unknown }> }} DerivedRunState
 * @param {DerivedRunState | null | undefined} derived
 * @param {LooseObject[] | null} followupRows
 * @returns {string}
 */
function mapDerivedState(derived, followupRows) {
  const next = derived?.nextAction;
  if (!next) return 'unknown';
  if (next.state === 'complete') return 'complete';
  if (next.state === 'needs-correction') return 'needs-correction';
  if (next.state === 'waiting-decision') return 'waiting-decision';
  if (next.state === 'waiting-verification') return next.reason === WORKER_RUNNING ? 'waiting-worker' : next.state;
  if (next.action === 'delegate') {
    const launched = followupRows ? followupRows.filter((r) => !r?.eventId).length : 0;
    if (followupRows && launched > (next.checkpointIndex ?? 0)) return 'waiting-worker';
    return 'ready';
  }
  return next.state && KNOWN_STATES.has(next.state) ? next.state : 'unknown';
}

/** @param {RunDescriptor} descriptor @param {MissionCtx} ctx @returns {BuiltMission | null} */
function buildMission(descriptor, ctx) {
  const runId = descriptor.runId ?? descriptor.id;
  if (typeof runId !== 'string' || !runId) return null;
  const projectSessionId = descriptor.projectSessionId ?? descriptor.projectId ?? null;
  const records = synthesizeRecords(descriptor);
  const receipts = buildReceipts(records);
  const checkpointCount = checkpointCountOf(descriptor, runId, ctx.checkpointCounts);
  // A run read from a store carries the verdict loadRunData took from the hub.
  // A descriptor the caller built has only the check it put in the receipt.
  /** @type {import('./run-snapshots.mjs').VerifyFn} */
  const verify = /** @type {import('./run-snapshots.mjs').VerifyFn | undefined} */ (ctx.verify)
    ?? (({ receipt }) => descriptor.lastVerdict ?? defaultMissionVerify({
      evidence: { execution: /** @type {import('./mission-supervisor.mjs').ReceiptExecution | null} */ (receipt) },
      statusEvidence: { evidence: { verification: receipt?.verification } },
    }));
  const derived = (records.length || checkpointCount !== null)
    ? deriveRunState(records, { runId, projectSessionId, checkpointCount: /** @type {number | undefined} */ (checkpointCount), verify })
    : null;
  const followupRows = followupRowsOf(descriptor);
  const { spend, budget } = buildBudget(descriptor, records, ctx.nowMs);
  const { participants, freshIds } = buildParticipants(descriptor, ctx.nowMs, ctx.presenceTtlMs);

  const haltRaw = descriptor.haltState ?? descriptor.halt;
  const halted = descriptor.halted === true || haltRaw?.halted === true
    || (haltRaw && typeof haltRaw === 'object' && !Array.isArray(haltRaw)
      && (haltRaw.at != null || haltRaw.by != null));

  const holderObj = /** @type {LooseObject} */ (descriptor.holder && typeof descriptor.holder === 'object' ? descriptor.holder : {});
  const holderId = /** @type {string | null} */ (descriptor.holderId ?? holderObj.holderId ?? null);
  let holderLive = false;
  if (holderId) {
    if (typeof holderObj.live === 'boolean') holderLive = holderObj.live;
    else {
      const sinceMs = parseMs(holderObj.holderSince ?? descriptor.holderSince);
      holderLive = freshIds.has(holderId)
        || (sinceMs !== null && ctx.nowMs - sinceMs <= ctx.presenceTtlMs);
    }
  }

  const schedulerState = /** @type {LooseObject} */ (descriptor.schedulerState
    ?? (descriptor.state && typeof descriptor.state === 'object' ? descriptor.state : {}));
  const explicitRaw = typeof descriptor.state === 'string' ? descriptor.state
    : typeof descriptor.derivedState === 'string' ? descriptor.derivedState : null;
  const explicit = explicitRaw && KNOWN_STATES.has(explicitRaw) ? explicitRaw : null;

  /** @type {string} */
  let state;
  if (halted) state = 'halted';
  else if (budget.exhausted) state = 'paused-budget';
  else if (derived) state = mapDerivedState(derived, followupRows);
  else if (explicit) state = explicit === 'advanced' ? 'ready' : explicit;
  else if (followupRows && followupRows.some((r) => !r?.eventId)) state = 'waiting-worker';
  else if (checkpointCount !== null) state = 'ready';
  else state = 'unknown';
  if (holderLive && !['complete', 'needs-correction', 'halted', 'paused-budget'].includes(state)) {
    state = 'held';
  }

  /** @type {number} */
  let settled;
  if (derived) settled = derived.settledCount;
  else if (descriptor.checkpoints && Number.isSafeInteger(/** @type {LooseObject} */ (descriptor.checkpoints).settled)) {
    settled = /** @type {number} */ (/** @type {LooseObject} */ (descriptor.checkpoints).settled);
  } else settled = records.filter((r) => r.view.decision).length;

  /** @type {number} */
  let pendingFollowups;
  if (Number.isSafeInteger(descriptor.pendingFollowups)) pendingFollowups = /** @type {number} */ (descriptor.pendingFollowups);
  else if (followupRows) pendingFollowups = followupRows.filter((r) => r?.eventId).length;
  else if (derived) pendingFollowups = derived.pendingParticipantEvents.filter((p) => p.to === 'dot').length;
  else pendingFollowups = 0;

  const activityCandidates = [
    ...records.map((r) => parseMs(r.at)),
    parseMs(schedulerState.lastAdvancedAt),
    parseMs(descriptor.lastActivityAt),
    parseMs(descriptor.createdAt),
  ].filter((v) => v !== null);
  const lastActivityMs = activityCandidates.length ? Math.max(...activityCandidates) : null;

  const priority = Number.isSafeInteger(descriptor.priority) ? /** @type {number} */ (descriptor.priority)
    : Number.isSafeInteger(descriptor.schedulerConfig?.priority) ? /** @type {number} */ (descriptor.schedulerConfig?.priority) : 0;
  const readySinceMs = parseMs(schedulerState.readySince);
  const waitMs = readySinceMs !== null ? Math.max(0, ctx.nowMs - readySinceMs) : 0;
  const effectivePriority = computeEffectivePriority(priority, waitMs);

  return {
    mission: {
      runId,
      projectSessionId,
      state,
      priority,
      effectivePriority,
      ...(holderId ? { holderId } : {}),
      participants,
      checkpoints: { settled, total: checkpointCount },
      receipts,
      budget,
      spend,
      pendingFollowups,
      halted: Boolean(halted),
      lastActivityAt: lastActivityMs === null ? null : isoOf(lastActivityMs),
    },
    lastActivityMs,
  };
}

/** @param {JournalRecord} record @returns {unknown} */
const sessionOf = (record) => /** @type {LooseObject | null | undefined} */ (record.receipt?.binding)?.sessionId;

/**
 * @typedef {{ runId: string, projectId: string, count: number, plan: unknown, records: JournalRecord[], followRows: LooseObject[] | null }} LastCheckpointArgs
 */

// The session of the newest attempt at the last checkpoint. A follow-up id
// derives from the delegation key, so it names the attempt exactly. The
// position of a receipt does not, once a mission has variants, retries or
// second turns.
/** @param {LastCheckpointArgs} args @returns {unknown} */
function lastAttemptSession({ runId, projectId, count, plan, records, followRows }) {
  const launched = new Map((followRows ?? []).filter((r) => r?.runId === runId && !r.eventId).map((r) => [r.id, r]));
  if (!launched.size) {
    // Receipts observed without a launch: only one session per checkpoint
    // tells which one is last.
    const sessions = [...new Set(records.map(sessionOf).filter(Boolean))];
    return sessions.length === count ? sessions.at(-1) : null;
  }
  const checkpoint = /** @type {LooseObject | undefined} */ (Array.isArray(plan) ? plan[count - 1] : undefined);
  const key = typeof checkpoint?.idempotencyKey === 'string'
    ? checkpoint.idempotencyKey : missionIdempotencyKey(runId, count - 1);
  const attempts = [key, ...Array.from({ length: MAX_RETRIES }, (_, i) => missionRetryKey(key, i + 1))];
  return attempts.map((k) => launched.get(expectedFollowupId(projectId, k))).filter(Boolean).at(-1)?.sessionId;
}

// The verdict a supervisor pass would reach, from the same trusted evidence.
// The view must render without it, so a status that cannot be read counts as
// not verified yet.
/** @param {RpcCall} rpc @param {LastCheckpointArgs} args @returns {Promise<VerifyResult>} */
async function loadLastVerdict(rpc, args) {
  /** @param {unknown} sessionId @returns {Promise<VerifyResult>} */
  const verdictOf = async (sessionId) => {
    const receipt = sessionId
      ? args.records.find((r) => r.view.source === 'runtime' && sessionOf(r) === sessionId)?.receipt : null;
    if (!receipt) return { passed: false, pending: true, reason: WORKER_RUNNING };
    /** @type {unknown} */
    let statusEvidence;
    try {
      statusEvidence = await rpc('silka_delegation_status', { projectSessionId: args.projectId, sessionId });
    } catch { statusEvidence = undefined; }
    return defaultMissionVerify({ evidence: { execution: receipt }, statusEvidence });
  };
  const listing = /** @type {{ variants?: unknown, selection?: { winnerIndex?: unknown } | null } | null} */ (await optionalRpc(
    rpc, 'silka_run_variants', { runId: args.runId, checkpointIndex: args.count - 1 }));
  const variants = /** @type {LooseObject[]} */ (Array.isArray(listing?.variants) ? listing.variants : []);
  if (!variants.length) {
    const sessionId = lastAttemptSession(args);
    return sessionId ? verdictOf(sessionId)
      : { passed: false, pending: true, reason: 'no session is known for the last checkpoint' };
  }
  const winner = variants.find((v) => v.index === listing?.selection?.winnerIndex);
  if (winner) {
    // It passed when it was selected, so evidence that is gone now does not
    // reopen it. The supervisor reads it the same way.
    const verdict = await verdictOf(winner.sessionId);
    return verdict.pending && verdict.reason !== WORKER_RUNNING ? { passed: true } : verdict;
  }
  const verdicts = await Promise.all(variants.filter((v) => !v.exhausted).map((v) => verdictOf(v.sessionId)));
  return verdicts.find((v) => v.reason === WORKER_RUNNING) ?? verdicts.find((v) => v.passed)
    ?? verdicts.find((v) => v.pending) ?? { passed: false, reason: 'no-variant-passed' };
}

/**
 * @param {RpcCall} rpc @param {RunDescriptor} row @param {string | null} projectId
 * @param {LooseObject[] | null} followRows @param {{ checkpointCounts?: unknown, verify?: unknown }} plans
 * @returns {Promise<RunDescriptor | null>}
 */
async function loadRunData(rpc, row, projectId, followRows, { checkpointCounts, verify }) {
  const runId = row.runId;
  /** @type {JournalRecord[] | null} */
  let records = null;
  /** @type {string | null} */
  let discoveredProject = null;
  // A discovery row that already carries its journal (fake/injected stores
  // whose listSchedulerRuns returns full descriptors) needs no snapshot or
  // inbox reads; loaded reads below still merge over it when available.
  const rowHasJournal = Array.isArray(row.events) || Array.isArray(row.journal) || Array.isArray(row.receipts);
  if (rowHasJournal) {
    records = synthesizeRecords(row);
    discoveredProject = row.projectSessionId ?? row.projectId ?? null;
  }
  try {
    const snap = /** @type {{ events?: unknown, projectSessionId?: string | null } | null} */ (rowHasJournal ? null : await rpc('silka_run_snapshot', { runId }));
    if (snap && Array.isArray(snap.events)) {
      records = normalizeRecords(snap.events);
      discoveredProject = snap.projectSessionId ?? null;
    }
  } catch (err) {
    if (isUnavailable(err)) return null;
    if (!isMissingRoute(err)) throw err;
  }
  if (!records) {
    try {
      /** @type {unknown[]} */
      const items = [];
      /** @type {unknown} */
      let after;
      for (let page = 0; page < 1000; page += 1) {
        const result = /** @type {{ items?: unknown, hasMore?: unknown, nextCursor?: unknown } | null} */ (await rpc('silka_run_inbox', { runId, ...(after ? { after } : {}), limit: 100 }));
        if (!Array.isArray(result?.items)) return null;
        items.push(...result.items);
        if (!result.hasMore) break;
        after = result.nextCursor;
        if (page === 999) return null;
      }
      records = [];
      for (const itemRaw of items) {
        const item = /** @type {LooseObject} */ (itemRaw);
        /** @type {LooseObject | null} */
        let receipt = null;
        if (item?.source === 'runtime') {
          const evidence = /** @type {{ execution?: unknown } | null} */ (await optionalRpc(rpc, 'silka_run_evidence', { eventId: /** @type {string} */ (item.eventId) }));
          receipt = /** @type {LooseObject | null} */ (evidence?.execution ?? null);
        }
        records.push({ at: item?.at ?? null, view: /** @type {JournalView} */ (item), receipt });
      }
      records = normalizeRecords(records);
    } catch (err) {
      if (isUnavailable(err)) return null;
      throw err;
    }
  }
  const resolvedProject = discoveredProject ?? row.projectSessionId ?? projectId;
  const budgetState = /** @type {LooseObject | null} */ ((await optionalRpc(rpc, 'silka_run_budget_state', { runId })) ?? row.budgetState ?? null);
  /** @type {unknown} */
  let participants = row.participants ?? row.presence ?? [];
  if (resolvedProject) {
    const presence = /** @type {{ participants?: unknown } | null} */ (await optionalRpc(rpc, 'silka_run_list_presence', { projectSessionId: resolvedProject, runId }));
    if (presence?.participants) participants = presence.participants;
  }
  const grantsResult = /** @type {LooseObject | null} */ (await optionalRpc(rpc, 'silka_run_list_grants', { runId }));
  const haltResult = /** @type {LooseObject | null} */ (await optionalRpc(rpc, 'silka_run_halt_state', { runId }));
  // Nothing to verify until the last checkpoint can have a receipt.
  const count = checkpointCountOf(row, /** @type {string} */ (runId), checkpointCounts);
  const lastVerdict = !verify && resolvedProject && count !== null
      && records.filter((r) => r.view.source === 'runtime').length >= count
    ? await loadLastVerdict(rpc, { runId: /** @type {string} */ (runId), projectId: resolvedProject, count,
      plan: checkpointPlanOf(/** @type {string} */ (runId), checkpointCounts), records, followRows })
    : null;
  return /** @type {RunDescriptor} */ ({
    // Row-carried fields (checkpointCount, createdAt, explicit state, spend,
    // budget config) survive the merge; loaded reads override when present.
    ...row,
    runId,
    projectSessionId: resolvedProject,
    priority: row.priority,
    schedulerState: /** @type {LooseObject} */ (row.schedulerState ?? (row.state && typeof row.state === 'object' ? row.state : {})),
    events: records,
    budgetState,
    participants,
    grants: grantsResult?.grants ?? row.grants ?? [],
    holder: /** @type {LooseObject} */ (grantsResult?.holder ?? row.holder ?? { holderId: null, holderSince: null, live: false }),
    halted: haltResult ? haltResult.halted === true : row.halted === true,
    halt: /** @type {LooseObject | null} */ (haltResult?.halt ?? row.halt ?? null),
    followups: followRows === null ? (row.followups ?? null) : followRows.filter((r) => r?.runId === runId),
    lastVerdict,
  });
}

/**
 * @param {unknown} runs @param {unknown} callOpt
 * @param {{ projectSessionId?: string | null, projectIds?: string[], runIds?: string[], authorize?: AuthorizeFn, checkpointCounts?: unknown, verify?: unknown }} opts
 * @returns {Promise<RunDescriptor[]>}
 */
async function loadDescriptors(runs, callOpt, { projectSessionId, projectIds, runIds, authorize, checkpointCounts, verify }) {
  const plans = { checkpointCounts, verify };
  if (Array.isArray(runs)) {
    if (runs.length && runs.every((r) => typeof r === 'string')) {
      const rpc = rpcForSource(null, callOpt);
      /** @type {RunDescriptor[]} */
      const descriptors = [];
      for (const runId of runs) {
        const loaded = await loadRunData(rpc, { runId: /** @type {string} */ (runId) }, null, null, plans);
        if (loaded) descriptors.push(loaded);
      }
      return descriptors;
    }
    return /** @type {RunDescriptor[]} */ (runs.filter((r) => r && typeof r === 'object'));
  }
  const rpc = rpcForSource(runs, callOpt);
  const runsObj = /** @type {{ projectSessionId?: unknown } | null} */ (runs);
  const projects = /** @type {string[]} */ ([...new Set([...(projectIds ?? []), projectSessionId,
    typeof runsObj?.projectSessionId === 'string' ? runsObj.projectSessionId : null].filter(Boolean))]);
  /** @type {RunDescriptor[]} */
  const descriptors = [];
  if (!projects.length && !runIds?.length) {
    throw input('rackSnapshot needs projectSessionId/projectIds (or runIds) with a store/call source; run descriptors need no project.');
  }
  // Follow-up listing is project-scoped server-side; fetch once per snapshot
  // and degrade to null (journal dot-pending fallback) when unavailable.
  /** @type {LooseObject[] | null} */
  let followRows = null;
  const followListing = /** @type {{ targets?: unknown } | null} */ (await optionalRpc(rpc, 'silka_run_followups', {}));
  if (Array.isArray(followListing?.targets)) followRows = /** @type {LooseObject[]} */ (followListing.targets);
  for (const pid of projects) {
    if (authorize && !(await authorized(pid, authorize))) continue;
    /** @type {RunDescriptor[]} */
    let rows;
    try {
      const listing = /** @type {{ runs?: unknown } | null} */ (await rpc('silka_run_list_scheduler_runs', { projectSessionId: pid }));
      if (!Array.isArray(listing?.runs)) throw input('Scheduler run discovery is unavailable.');
      rows = /** @type {RunDescriptor[]} */ (listing.runs);
    } catch (err) {
      if (isUnavailable(err)) continue;
      if (isMissingRoute(err)) throw input('rackSnapshot needs a store with listSchedulerRuns/inbox (or run descriptors).');
      throw err;
    }
    for (const row of rows) {
      if (runIds?.length && !runIds.includes(/** @type {string} */ (row.runId))) continue;
      if (authorize && row.projectSessionId && !(await authorized(row.projectSessionId, authorize))) continue;
      const loaded = await loadRunData(rpc, row, pid, followRows, plans);
      if (loaded) descriptors.push(loaded);
    }
  }
  for (const runId of runIds ?? []) {
    if (descriptors.some((d) => d.runId === runId)) continue;
    const loaded = await loadRunData(rpc, { runId }, null, followRows, plans);
    if (loaded) descriptors.push(loaded);
  }
  return descriptors;
}

/**
 * Build the rack snapshot. Pure-ish: the only I/O is through the injected
 * runs store / call adapter; output is plain JSON-serializable data with no
 * journal texts. See the module header for derivation sources and honesty
 * rules. `now` may be a function, epoch ms, ISO string, or Date.
 */
/**
 * @param {{ runs?: unknown, call?: RpcCall, projectSessionId?: string, projectIds?: string[], runIds?: string[], checkpointCounts?: unknown, telemetryEvents?: unknown[], authorize?: AuthorizeFn, verify?: unknown, now?: unknown, presenceTtlMs?: number }} [options]
 * @returns {Promise<RackSnapshot>}
 */
export async function rackSnapshot(options = {}) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) throw input();
  const {
    runs, call, projectSessionId, projectIds, runIds, checkpointCounts,
    telemetryEvents, authorize, verify,
  } = options;
  if (authorize !== undefined && typeof authorize !== 'function') throw input();
  if (verify !== undefined && typeof verify !== 'function') throw input();
  const nowMs = nowMsOf(options.now);
  const presenceTtlMs = options.presenceTtlMs ?? PRESENCE_TTL_MS;
  if (!Number.isFinite(presenceTtlMs) || presenceTtlMs < 0) throw input();

  const descriptors = await loadDescriptors(runs, call, {
    projectSessionId, projectIds, runIds, authorize, checkpointCounts, verify,
  });
  const projectFilter = new Set(/** @type {string[]} */ ([...(projectIds ?? []), projectSessionId].filter(Boolean)));
  const runFilter = runIds?.length ? new Set(runIds) : null;

  /** @type {BuiltMission[]} */
  const built = [];
  for (const descriptor of descriptors) {
    const pid = descriptor.projectSessionId ?? descriptor.projectId ?? null;
    if (runFilter && !runFilter.has(/** @type {string} */ (descriptor.runId ?? descriptor.id))) continue;
    if (pid && projectFilter.size && !projectFilter.has(pid)) continue;
    if (pid && authorize && !(await authorized(pid, authorize))) continue;
    const result = buildMission(descriptor, { nowMs, presenceTtlMs, checkpointCounts, verify });
    if (result) built.push(result);
  }

  built.sort((a, b) => (b.mission.effectivePriority - a.mission.effectivePriority)
    || ((a.lastActivityMs ?? -Infinity) - (b.lastActivityMs ?? -Infinity))
    || String(a.mission.runId).localeCompare(String(b.mission.runId)));
  const missions = built.map((b) => b.mission);

  /** @type {(r: RackReceipt) => boolean} */
  const isFailedReceipt = (r) => r.status === 'failed' || (r.exitCode != null && r.exitCode !== 0);
  const totals = {
    missions: missions.length,
    activeWorkers: missions.filter((m) => m.state === 'waiting-worker').length,
    errors: missions.reduce((acc, m) => acc
      + (m.state === 'needs-correction' ? 1 : 0)
      + m.receipts.filter(isFailedReceipt).length, 0),
    halted: missions.filter((m) => m.halted).length,
  };

  /** @type {Array<{ runId?: string | null, steps?: number, errors?: number, span?: { totalMs?: number } | null }>} */
  let traces = [];
  if (telemetryEvents !== undefined) {
    const included = new Set(missions.map((m) => m.runId));
    /** @type {Map<string, { runId?: string | null, steps?: number, errors?: number, span?: { totalMs?: number } | null }>} */
    const byRun = new Map();
    for (const trace of assembleTraces(telemetryEvents)) {
      if (trace.runId && included.has(trace.runId)) byRun.set(trace.runId, summarizeTrace(trace));
    }
    traces = missions.filter((m) => byRun.has(m.runId)).map((m) => /** @type {{ runId?: string | null, steps?: number, errors?: number, span?: { totalMs?: number } | null }} */ (byRun.get(m.runId)));
  }

  return { generatedAt: isoOf(nowMs), missions, totals, traces };
}

/** @param {unknown} ms @returns {string} */
function fmtDurationMs(ms) {
  const n = /** @type {number | null | undefined} */ (ms);
  if (n == null || !Number.isFinite(n)) return 'unmeasurable';
  if (n < 1000) return `${Math.round(n)}ms`;
  if (n < 60_000) return `${Math.round(n / 1000)}s`;
  if (n < 3_600_000) return `${Math.round(n / 60_000)}m`;
  return `${(n / 3_600_000).toFixed(1)}h`;
}
/** @type {(value: unknown, width: number) => string} */
const pad = (value, width) => String(value).padEnd(width);
/** @type {(value: unknown, width: number) => string} */
const padStart = (value, width) => String(value).padStart(width);

/**
 * Render a snapshot as a plain terminal table (no ANSI, no Ink).
 * @param {RackSnapshot | null | undefined} snapshot @returns {string}
 */
export function formatRackSnapshot(snapshot) {
  const totals = snapshot?.totals ?? { missions: 0, activeWorkers: 0, errors: 0, halted: 0 };
  const lines = [
    `SILKA RACK  ${snapshot?.generatedAt ?? ''}  missions=${totals.missions} activeWorkers=${totals.activeWorkers ?? 0} errors=${totals.errors ?? 0} halted=${totals.halted ?? 0}`,
    `${pad('RUN', 8)} ${padStart('PRIO', 4)} ${padStart('EFF', 3)} ${pad('STATE', 18)} ${pad('CP', 7)} ${padStart('TURNS', 5)} ${padStart('WALL', 6)} ${pad('TOKENS', 12)} ${padStart('DOT', 3)} LAST-ACTIVITY`,
  ];
  for (const m of snapshot?.missions ?? []) {
    const cp = `${m.checkpoints?.settled ?? 0}/${m.checkpoints?.total ?? '?'}`;
    const tokens = m.spend?.tokensReported == null ? 'unmeasurable' : String(m.spend.tokensReported);
    const last = m.lastActivityAt ? m.lastActivityAt.slice(0, 16).replace('T', ' ') : '—';
    lines.push(`${pad(String(m.runId).slice(0, 8), 8)} ${padStart(m.priority ?? 0, 4)} ${padStart(m.effectivePriority ?? 0, 3)} ${pad(m.state, 18)} ${pad(cp, 7)} ${padStart(m.spend?.turns ?? 0, 5)} ${padStart(fmtDurationMs(m.spend?.wallMs), 6)} ${pad(tokens, 12)} ${padStart(m.pendingFollowups ?? 0, 3)} ${last}`);
    const bits = [];
    if (m.holderId) bits.push(`holder=${m.holderId}`);
    if (m.halted) bits.push('halted (advancement stopped)');
    if (m.participants?.length) {
      bits.push(`participants=${m.participants.map((p) => `${p.participantId}${p.role ? `(${p.role})` : ''} ${fmtDurationMs(p.lastSeenAgoMs)} ago`).join(', ')}`);
    }
    if (bits.length) lines.push(`  ${bits.join('  ')}`);
  }
  for (const trace of snapshot?.traces ?? []) {
    lines.push(`trace ${String(trace.runId).slice(0, 8)} steps=${trace.steps} errors=${trace.errors} span=${fmtDurationMs(trace.span?.totalMs)}`);
  }
  lines.push('talk   silka_run_send {runId, text} via MCP (this view is read-only; nothing is sent here)');
  lines.push('kill   silka rack kill <runId> --config <file>  (halts advancement only; journal preserved, resumable)');
  return lines.join('\n');
}

export const RACK_USAGE = 'Usage: silka rack [--config <file>] [--json] [--watch] [--interval <ms>] [--html <file>]'
  + ' | silka rack serve --config <file> [--port <n>] [--interval <ms>]'
  + ' | silka rack kill|halt <runId> --config <file>'
  + ' | silka rack resume <runId> --config <file>'
  + ' | silka rack talk <runId>';

/** @param {string[]} [argv] @returns {RackArgs} */
export function parseRackArgs(argv = []) {
  if (!Array.isArray(argv)) throw input(RACK_USAGE);
  let verb = 'view';
  /** @type {string | null} */
  let runId = null;
  /** @type {string | null} */
  let config = null;
  let json = false;
  let watch = false;
  let quiet = false;
  /** @type {number | undefined} */
  let intervalMs;
  /** @type {string | null} */
  let htmlFile = null;
  /** @type {number | undefined} */
  let port;
  /** @type {string | undefined} */
  let telemetryFile;
  /** @type {string | undefined} */
  let participantId;
  /** @type {string | undefined} */
  let reason;
  /** @type {string[]} */
  const positional = [];
  /** @type {(i: number) => string} */
  const valueOf = (i) => {
    if (i + 1 >= argv.length) throw input(RACK_USAGE);
    return /** @type {string} */ (argv[i + 1]);
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = /** @type {string} */ (argv[i]);
    if (arg === '--json') json = true;
    else if (arg === '--watch') watch = true;
    else if (arg === '--quiet') quiet = true;
    else if (arg === '--config' || arg === '--file') { config = valueOf(i); i += 1; }
    else if (arg === '--interval' || arg === '--interval-ms') {
      const raw = valueOf(i); i += 1;
      intervalMs = Number(raw);
      if (!Number.isSafeInteger(intervalMs) || intervalMs < 1) throw input(RACK_USAGE);
    } else if (arg === '--html') { htmlFile = valueOf(i); i += 1; }
    else if (arg === '--port') {
      port = Number(valueOf(i)); i += 1;
      if (!Number.isSafeInteger(port) || port < 0 || port > 65535) throw input(RACK_USAGE);
    } else if (arg === '--telemetry') { telemetryFile = valueOf(i); i += 1; }
    else if (arg === '--participant' || arg === '--participant-id') { participantId = valueOf(i); i += 1; }
    else if (arg === '--reason') { reason = valueOf(i); i += 1; }
    else if (typeof arg === 'string' && arg.startsWith('--')) throw input(RACK_USAGE);
    else positional.push(/** @type {string} */ (arg));
  }
  const verbs = new Set(['kill', 'halt', 'resume', 'unhalt', 'talk', 'serve']);
  if (positional.length) {
    if (!verbs.has(/** @type {string} */ (positional[0]))) throw input(RACK_USAGE);
    if (positional[0] === 'serve') {
      if (positional.length !== 1) throw input(RACK_USAGE);
      verb = 'serve';
    } else {
      if (positional.length !== 2) throw input(RACK_USAGE);
      verb = positional[0] === 'halt' ? 'kill' : positional[0] === 'unhalt' ? 'resume' : /** @type {string} */ (positional[0]);
      runId = /** @type {string} */ (positional[1]);
    }
  }
  if (verb !== 'view' && verb !== 'serve' && !runId) throw input(RACK_USAGE);
  if (watch && verb !== 'view') throw input(RACK_USAGE);
  if (htmlFile !== null && verb !== 'view') throw input(RACK_USAGE);
  if (htmlFile !== null && (json || watch)) throw input(RACK_USAGE);
  if (port !== undefined && verb !== 'serve') throw input(RACK_USAGE);
  if (verb === 'serve' && json) throw input(RACK_USAGE);
  return { verb, runId, config, json, watch, quiet, intervalMs, htmlFile, port, telemetryFile, participantId, reason };
}

/**
 * @typedef {{ wait: (opts: { timeoutMs: number, sleep?: unknown, timers?: unknown, signal?: AbortSignal }) => Promise<string>, clearPending?: () => void, notify?: () => void }} WakeGateLike
 * @typedef {{ snapshotFn?: () => (Promise<RackSnapshot> | RackSnapshot), wake?: WakeGateLike, wakeLabel?: string, fallbackMs?: number, sleep?: unknown, timers?: unknown, signal?: AbortSignal, maxRenders?: number, onSnapshot?: (snapshot: RackSnapshot, wakeKind: string, renders: number) => (Promise<unknown> | unknown), log?: (line: string) => void }} WatchRackOptions
 * Watch loop over a snapshot builder: render once, then re-render on each
 * wake-gate notification (or labeled fallback timeout). Mutations during a
 * render coalesce through the gate's pending flag exactly like the
 * supervisor watch loop. `maxRenders` is the test/embedding seam.
 * @param {WatchRackOptions} [opts]
 * @returns {Promise<{ snapshot: RackSnapshot | undefined, renders: number, wakeKind: string }>}
 */
export async function watchRack({
  snapshotFn, wake, wakeLabel, fallbackMs = FALLBACK_POLL_MS, sleep, timers, signal,
  maxRenders = Infinity, onSnapshot, log,
} = {}) {
  if (typeof snapshotFn !== 'function') throw input();
  if (typeof fallbackMs !== 'number' || Number.isNaN(fallbackMs) || fallbackMs < 0) throw input();
  const gate = wake ?? createCoalescingWake();
  if (typeof gate.wait !== 'function') throw input();
  log?.(`[silka rack] wake via ${wakeLabel ?? (wake ? 'injected gate' : 'coalescing gate')}; safety-net poll every ${fallbackMs}ms (fallback only)`);
  /** @type {RackSnapshot | undefined} */
  let snapshot;
  let renders = 0;
  let wakeKind = 'initial';
  do {
    if (signal?.aborted) break;
    gate.clearPending?.();
    snapshot = await snapshotFn();
    renders += 1;
    if (onSnapshot) await onSnapshot(snapshot, wakeKind, renders);
    if (renders >= maxRenders) break;
    if (signal?.aborted) break;
    wakeKind = await gate.wait({ timeoutMs: fallbackMs, sleep, timers, signal });
  } while (wakeKind !== 'aborted');
  return { snapshot, renders, wakeKind };
}

/** @param {string} profile @returns {Promise<LooseObject>} */
async function defaultRackConnect(profile) {
  const env = Object.fromEntries(Object.entries(process.env)
    .filter(([key]) => !/^(?:GH|GITHUB)_(?:ENTERPRISE_)?TOKEN$/i.test(key)));
  const { connectProjectClient } = await import('./project-reconnect.mjs');
  return connectProjectClient(profile, { env });
}

/** @param {unknown} source @param {string} name @param {LooseObject} args @returns {Promise<unknown>} */
function callSource(source, name, args) {
  const src = /** @type {{ call?: unknown } | null} */ (source);
  if (src && typeof src.call === 'function') return /** @type {(n: string, a: LooseObject) => Promise<unknown>} */ (src.call)(name, args);
  return /** @type {(n: string, a: LooseObject) => Promise<unknown>} */ (callFromRuns(/** @type {Parameters<typeof callFromRuns>[0]} */ (source)))(name, args);
}

// The whole plan, not only its length: a checkpoint may name its own key.
/** @param {LooseObject | null | undefined} config @returns {Record<string, unknown[]>} */
function checkpointCountsFromConfig(config) {
  /** @type {Record<string, unknown[]>} */
  const counts = {};
  /** @param {unknown} runId @param {unknown} checkpoints @returns {void} */
  const put = (runId, checkpoints) => {
    if (typeof runId === 'string' && Array.isArray(checkpoints)) counts[runId] = checkpoints;
  };
  const mission = /** @type {LooseObject | null | undefined} */ (config?.mission);
  if (mission) put(mission.runId, mission.checkpoints);
  if (Array.isArray(config?.missions)) {
    for (const entryRaw of /** @type {unknown[]} */ (config.missions)) {
      const entry = /** @type {LooseObject | null | undefined} */ (entryRaw);
      put(entry?.runId, entry?.checkpoints);
    }
  }
  return counts;
}

/**
 * @typedef {((name: string, fields: LooseObject, startedAt?: number) => boolean) & { enabled?: boolean }} TelemetryEmitterFn
 * @param {unknown} emitIn
 * @param {RackSnapshot} snapshot
 * @returns {void}
 */
function emitSnapshotTaken(emitIn, snapshot) {
  const emit = /** @type {TelemetryEmitterFn | null | undefined} */ (emitIn);
  if (!emit?.enabled) return;
  emit('rack.snapshot_taken', {
    outcome: 'taken',
    attributes: {
      missions: snapshot.totals.missions,
      activeWorkers: snapshot.totals.activeWorkers,
      errors: snapshot.totals.errors,
      halted: snapshot.totals.halted,
    },
  });
}

// Serve-mode stop wait, mirroring run-sync.mjs waitForStopSignal: SIGINT /
// SIGTERM (plus SIGBREAK on Windows) or an injected AbortSignal resolves.
/** @param {AbortSignal | null | undefined} signal @returns {Promise<void>} */
function waitForRackStopSignal(signal) {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const signals = process.platform === 'win32' ? ['SIGINT', 'SIGTERM', 'SIGBREAK'] : ['SIGINT', 'SIGTERM'];
    const done = () => {
      for (const name of signals) process.off(name, done);
      signal?.removeEventListener?.('abort', done);
      resolve();
    };
    for (const name of signals) process.once(name, done);
    signal?.addEventListener?.('abort', done, { once: true });
  });
}

/**
 * `silka rack` command handler, factored spawn-free for tests: inject
 * deps.runs (a persistent-runs store), deps.call (a bridge call adapter),
 * or deps.connect (async () => ({call, close}) like watchMission). Without
 * injection it follows the watch-mission topology: requireRunsProfile gate,
 * bridge child via connectProjectClient with GH tokens stripped, fs.watch
 * wake on the local runs store for --watch.
 * @param {string[]} argv @param {RackDeps} [deps] @returns {Promise<LooseObject>}
 */
export async function runRackCommand(argv, deps = {}) {
  const args = parseRackArgs(argv);
  const print = deps.print ?? ((line) => console.log(line));
  const log = deps.log ?? ((line) => console.error(line));

  if (args.verb === 'talk') {
    const guidance = `Talk to an agent in run ${args.runId} through the existing MCP tool `
      + `silka_run_send {runId: "${args.runId}", text: "..."} `
      + `(silka_run_reply_worker answers a Dot question). The rack view is read-only; no message was sent by this command.`;
    print(guidance);
    return { verb: 'talk', runId: args.runId, guidance };
  }

  const profilePath = args.config ?? deps.profile ?? null;
  let config = deps.config ?? null;
  if (profilePath && !config) config = requireRunsProfile(profilePath);

  let projectSessionId = deps.projectSessionId ?? null;
  if (!projectSessionId && config?.runCompletion) {
    projectSessionId = completionTarget(config.runCompletion).projectSessionId;
  }
  const checkpointCounts = { ...checkpointCountsFromConfig(config), ...(deps.checkpointCounts ?? {}) };
  const injected = Boolean(deps.runs || deps.call || deps.connect);
  if (!injected && !profilePath) throw input(RACK_USAGE);
  if (!injected && !projectSessionId) throw input(RACK_USAGE);

  const telemetryFile = args.telemetryFile ?? deps.telemetryFile
    ?? (profilePath && config ? telemetryFileFromConfig(config) : undefined);
  const telemetry = deps.telemetry ?? (telemetryFile
    ? createJsonlTelemetrySink(profilePath && !path.isAbsolute(telemetryFile)
      ? resolveTelemetryFile(profilePath, telemetryFile) : telemetryFile)
    : undefined);
  const emit = resolveTelemetryEmitter(telemetry, { now: deps.now });

  /** @type {LooseObject | null} */
  let connection = null;
  /** @type {{ wake: WakeGateLike, error: unknown, close: () => void } | null} */
  let storeWatch = null;
  /** @type {(() => void) | null} */
  let unsubscribe = null;
  try {
    /** @type {LooseObject} */
    let source;
    if (deps.runs || deps.call) {
      source = /** @type {LooseObject} */ (deps.runs ?? { call: deps.call });
    } else if (deps.connect) {
      connection = await deps.connect({ profile: profilePath, config });
      source = connection;
    } else {
      connection = await defaultRackConnect(/** @type {string} */ (profilePath));
      source = connection;
    }

    if (args.verb === 'kill' || args.verb === 'resume') {
      const halted = args.verb === 'kill';
      const result = await callSource(source, 'silka_run_set_halted', {
        runId: args.runId, halted,
        ...(args.participantId ? { participantId: args.participantId } : {}),
        ...(args.reason ? { reason: args.reason } : {}),
      });
      if (args.json) print(JSON.stringify(result));
      else if (halted) {
        print(`run ${args.runId} halted — mission advancement stopped; journal preserved `
          + `(resume: silka rack resume ${args.runId} --config <file>; hub sessions are not killed)`);
      } else {
        print(`run ${args.runId} resumed — mission advancement may proceed`);
      }
      return { verb: args.verb, runId: args.runId, result };
    }

    const buildSnapshot = () => rackSnapshot({
      runs: source,
      ...(projectSessionId ? { projectSessionId } : {}),
      checkpointCounts,
      now: deps.now,
      telemetryEvents: deps.telemetryEvents,
      presenceTtlMs: deps.presenceTtlMs,
      authorize: deps.authorize,
      verify: deps.verify,
    });

    if (args.verb === 'serve') {
      // Loopback-only dashboard server (rack-dashboard.mjs): every GET
      // regenerates buildSnapshot() fresh over this same connection; the
      // --interval value only becomes the meta-refresh hint in the HTML.
      let server = null;
      try {
        server = createRackDashboardServer({
          snapshot: buildSnapshot,
          host: '127.0.0.1',
          port: args.port ?? 0,
          ...(args.intervalMs !== undefined ? { refreshMs: args.intervalMs } : {}),
        });
        await server.listen();
        const summary = { verb: 'serve', url: server.url, host: '127.0.0.1', port: server.port };
        print(JSON.stringify(summary));
        await waitForRackStopSignal(deps.abortSignal ?? deps.signal);
        return summary;
      } finally {
        await server?.close?.().catch(() => {});
      }
    }

    if (!args.watch) {
      const snapshot = await buildSnapshot();
      emitSnapshotTaken(emit, snapshot);
      if (args.htmlFile) {
        const html = rackDashboardHtml(snapshot, {
          ...(args.intervalMs !== undefined ? { refreshMs: args.intervalMs } : {}),
        });
        fs.mkdirSync(path.dirname(path.resolve(args.htmlFile)), { recursive: true, mode: 0o700 });
        fs.writeFileSync(args.htmlFile, html, { mode: 0o600 });
        print(`rack dashboard written to ${args.htmlFile} (generatedAt ${snapshot.generatedAt}; static point-in-time page)`);
        return { snapshot, htmlFile: args.htmlFile };
      }
      print(args.json ? JSON.stringify(snapshot) : formatRackSnapshot(snapshot));
      return { snapshot };
    }

    let wake = deps.wake ?? null;
    let wakeLabel = 'injected gate';
    if (!wake && source && typeof source.subscribe === 'function') {
      wake = createCoalescingWake();
      unsubscribe = subscribeRunsToWake(source, wake);
      wakeLabel = 'store subscription';
    }
    if (!wake) {
      storeWatch = /** @type {(opts: { directory: string, onError?: (err: unknown) => void }) => { wake: WakeGateLike, error: unknown, close: () => void }} */ (createStoreWatchWake)({
        directory: deps.runsDirectory ?? path.join(silkaConfigDir(), 'persistent-runs'),
        onError: (err) => {
          const e = /** @type {{ message?: unknown } | null | undefined} */ (err);
          if (!args.quiet) log(`[silka rack] store watch unavailable (${e?.message ?? err}); safety-net poll only`);
        },
      });
      wake = storeWatch.wake;
      wakeLabel = storeWatch.error ? 'fallback poll (store watch unavailable)' : 'fs.watch on the run store (runs.json/runs.log/runs.snapshot.json)';
    }
    const fallbackMs = args.intervalMs ?? deps.fallbackMs ?? FALLBACK_POLL_MS;
    const watched = await watchRack({
      snapshotFn: buildSnapshot,
      wake: /** @type {WakeGateLike} */ (wake), wakeLabel, fallbackMs,
      sleep: deps.sleep, timers: deps.timers, signal: deps.signal,
      maxRenders: deps.maxRenders ?? Infinity,
      log: args.quiet ? undefined : log,
      onSnapshot: (snapshot) => {
        emitSnapshotTaken(emit, snapshot);
        print(args.json ? JSON.stringify(snapshot) : formatRackSnapshot(snapshot));
      },
    });
    return { snapshot: watched.snapshot, renders: watched.renders };
  } finally {
    unsubscribe?.();
    storeWatch?.close();
    await /** @type {(() => Promise<unknown>) | undefined} */ (connection?.close)?.().catch(() => {});
  }
}
