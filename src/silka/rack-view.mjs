import fs from 'node:fs';
import path from 'node:path';
import { callFromRuns } from './mission-supervisor.mjs';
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

// Live rack view (§7.12 smallest honest slice): ONE terminal-first snapshot
// over every mission in a project — status, load (participants, follow-ups),
// cost (reported tokens or an honest unmeasurable), and trace links — built
// from the SAME durable sources the rest of Silka already reads. There is no
// second aggregation path and no new store:
//
//   status    run-snapshots deriveRunState over the run journal (runSnapshot
//             records when available, else inbox + evidence like the
//             supervisor snapshot), with checkpoint counts supplied by the
//             caller/profile when known. The supervisor is the authority for
//             live pass action; this journal-only mirror is the same
//             simplification replay already documents (delivery/publication
//             state is not in the journal). Overlay precedence, mirroring
//             supervisor peek: halted > paused-budget > terminal journal
//             state > held (live holder claim) > waiting-* / ready.
//             'ready' means the next pass would delegate (no launched
//             follow-up row for the open checkpoint); 'waiting-worker'
//             needs launched-row evidence. Without checkpoint counts a
//             fully-decided journal reads 'ready' for the next checkpoint
//             and total is null (unknown-ok), never invented.
//   ranking   effectivePriority desc, lastActivityAt asc (never = oldest),
//             runId — the scheduler's byRank rule. computeEffectivePriority
//             is reused verbatim from mission-scheduler-config.mjs (the
//             helper mission-scheduler.mjs re-exports); waitMs counts from
//             the durable scheduler readySince exactly as scheduler ticks.
//   budget    persistent-runs budgetState when the source provides it;
//             otherwise budget.mjs deriveSpend + evaluateBudget over the
//             same journal records (the store's own derivation). Tokens are
//             reported-only: null stays null, state 'unmeasurable'.
//   presence  persistent-runs listPresence (TTL-pruned there; re-filtered
//             here against the injected now + presenceTtlMs), roles merged
//             from listGrants. Holder liveness mirrors holderLive.
//   followups silka_run_followups rows: pendingFollowups counts Dot-bound
//             rows (eventId present) — the scheduler's dotPending notion.
//             When the listing is unavailable it degrades to unanswered
//             participant-to-dot journal events, stated here deliberately.
//   traces    telemetry.mjs events -> trace.mjs assembleTraces ->
//             summarizeTrace, verbatim, only for included missions.
//
// Authorization: an optional authorize(projectId) dep (sync or async; false
// or E_NOT_FOUND/E_SCOPE excludes the project/run silently — the same
// unavailable convention as persistent-runs reads, never error-spam). Store
// and bridge sources authorize server-side as well; per-run unavailable
// errors exclude that run, missing optional routes degrade per-read.
//
// Halt semantics (`silka rack kill`): a durable `halted` flag on the run
// record (persistent-runs setHalted/haltState, coordinator+ under grants).
// The supervisor pass/peek check it before any advancing action and report
// 'halted'. Kill here halts mission ADVANCEMENT only — the journal is
// preserved and clearing the flag resumes; hub worker sessions are the
// hub's domain and are never process-killed by this slice.
//
// Verb honesty: spawn already exists (silka_delegate via watch-mission /
// watch-missions), inspect is this view plus the run inbox tools, and talk
// already exists as the MCP silka_run_send / silka_run_reply_worker tools —
// so `rack talk` prints that guidance and sends nothing. Voice is a future
// connector over this same snapshot. The web dashboard (rack-dashboard.mjs)
// renders this snapshot verbatim — `rack --html <file>` writes a static
// point-in-time page and `rack serve` regenerates it per request on
// loopback only (plain JSON-serializable output, no I/O, no texts — journals
// contribute ids, codes, timestamps and counts only).
//
// TUI integration is deferred deliberately: ui.mjs aggregates HUB sessions
// (client.listSessions + the workspace scanner worker) and has no
// persistent-runs/bridge client, so consuming rackSnapshot there needs a
// new data path, not a <=60-line change. The snapshot function is the
// reusable boundary a future TUI mode and the web view both consume.

const fail = (code, message) => Object.assign(new Error(message), { code });
const input = (message = 'Invalid rack view arguments.') => fail('E_INPUT', message);
const clone = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));

const KNOWN_STATES = new Set([
  'waiting-worker', 'waiting-decision', 'ready', 'paused-budget', 'held',
  'complete', 'needs-correction', 'unknown', 'halted', 'advanced',
]);

function nowMsOf(now) {
  const value = typeof now === 'function' ? now() : now;
  const parsed = value instanceof Date ? value.getTime()
    : typeof value === 'number' ? value : value ? Date.parse(value) : NaN;
  return Number.isFinite(parsed) ? parsed : Date.now();
}
function parseMs(value) {
  if (value instanceof Date) return value.getTime();
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value) {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}
const isoOf = (ms) => new Date(ms).toISOString();
const isUnavailable = (err) => ['E_NOT_FOUND', 'E_SCOPE'].includes(err?.code);
const isMissingRoute = (err) => err?.code === 'E_INPUT' || err?.code === 'E_POLICY'
  || /silka_run_|haltState|runSnapshot|unexpected call|not enabled|Unsupported run call|not a function/i
    .test(String(err?.message ?? ''));

async function authorized(projectId, authorize) {
  try {
    return (await authorize(projectId)) !== false;
  } catch (err) {
    if (isUnavailable(err)) return false;
    throw err;
  }
}

function rpcForSource(source, callOpt) {
  if (typeof callOpt === 'function') return callOpt;
  if (source && typeof source.call === 'function') return (name, args) => source.call(name, args);
  if (source && typeof source === 'object' && !Array.isArray(source)) return callFromRuns(source);
  throw input('rackSnapshot needs run descriptors, a persistent-runs store, or a call adapter.');
}

async function optionalRpc(rpc, name, args) {
  try {
    return await rpc(name, args);
  } catch (err) {
    if (isUnavailable(err) || isMissingRoute(err)) return null;
    throw err;
  }
}

function normalizeRecords(raw) {
  const records = [];
  for (const rec of Array.isArray(raw) ? raw : []) {
    if (!rec || typeof rec !== 'object') continue;
    const view = rec.view ?? rec;
    if (!view || typeof view !== 'object' || typeof view.eventId !== 'string' || !view.eventId
        || typeof view.source !== 'string') continue;
    const receipt = rec.view ? (rec.receipt ?? null)
      : (rec.execution && typeof rec.execution === 'object' ? rec.execution : null);
    records.push({ at: rec.at ?? view.at ?? null, view, receipt });
  }
  return records;
}

function explicitReceiptFull(r) {
  return {
    status: r.status ?? null,
    execution: r.execution ?? null,
    exitCode: r.exitCode ?? null,
    binding: {
      sessionId: r.binding?.sessionId ?? r.sessionId ?? null,
      turn: r.binding?.turn ?? r.turn ?? null,
    },
    ...(r.artifactHash ? { artifactHash: r.artifactHash } : {}),
    ...(r.tokensReported != null ? { tokensReported: r.tokensReported } : {}),
    ...(r.usage ? { usage: r.usage } : {}),
  };
}

function synthesizeRecords(descriptor) {
  const raw = descriptor.events ?? descriptor.journal;
  if (Array.isArray(raw)) return normalizeRecords(raw);
  const records = [];
  for (const r of Array.isArray(descriptor.receipts) ? descriptor.receipts : []) {
    if (!r || typeof r !== 'object' || typeof r.eventId !== 'string') continue;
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

function checkpointCountOf(descriptor, runId, counts) {
  if (Number.isSafeInteger(descriptor.checkpointCount)) return descriptor.checkpointCount;
  if (Array.isArray(descriptor.checkpoints)) return descriptor.checkpoints.length;
  if (descriptor.checkpoints && Number.isSafeInteger(descriptor.checkpoints.total)) {
    return descriptor.checkpoints.total;
  }
  const fromMap = counts instanceof Map ? counts.get(runId) : counts?.[runId];
  if (Number.isSafeInteger(fromMap)) return fromMap;
  if (Array.isArray(fromMap)) return fromMap.length;
  if (fromMap && Number.isSafeInteger(fromMap.total)) return fromMap.total;
  if (fromMap && Array.isArray(fromMap.checkpoints)) return fromMap.checkpoints.length;
  return null;
}

function followupRowsOf(descriptor) {
  const raw = descriptor.followups;
  if (Array.isArray(raw)) return raw;
  if (raw && Array.isArray(raw.targets)) return raw.targets;
  return null;
}

function grantRowsOf(descriptor) {
  if (Array.isArray(descriptor.grants)) return descriptor.grants;
  if (descriptor.grants && Array.isArray(descriptor.grants.grants)) return descriptor.grants.grants;
  return [];
}

function buildParticipants(descriptor, nowMs, ttlMs) {
  const rows = Array.isArray(descriptor.participants) ? descriptor.participants
    : Array.isArray(descriptor.presence) ? descriptor.presence : [];
  const grantRole = new Map();
  for (const g of grantRowsOf(descriptor)) {
    if (g?.participantId && typeof g.role === 'string') grantRole.set(g.participantId, g.role);
  }
  const byId = new Map();
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const participantId = row.effectiveParticipantId ?? row.participantId;
    if (typeof participantId !== 'string' || !participantId) continue;
    const seenMs = parseMs(row.lastSeenAt)
      ?? (Number.isFinite(row.lastSeenAgoMs) ? nowMs - row.lastSeenAgoMs : null);
    if (seenMs === null) continue;
    const ago = nowMs - seenMs;
    if (ago > ttlMs) continue;
    const prev = byId.get(participantId);
    if (prev && prev.seenMs >= seenMs) continue;
    byId.set(participantId, { row, seenMs });
  }
  const list = [...byId.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([participantId, { row, seenMs }]) => {
      const role = grantRole.get(participantId) ?? row.role ?? undefined;
      return {
        participantId,
        ...(role ? { role } : {}),
        lastSeenAgoMs: Math.max(0, nowMs - seenMs),
      };
    });
  return { participants: list, freshIds: new Set(list.map((p) => p.participantId)) };
}

function buildReceipts(records) {
  const receipts = [];
  for (const record of records) {
    if (record.view.source !== 'runtime') continue;
    const full = record.receipt;
    const viewReceipt = record.view.receipt;
    receipts.push({
      eventId: record.view.eventId,
      sessionId: full?.binding?.sessionId ?? full?.sessionId ?? viewReceipt?.sessionId ?? null,
      turn: full?.binding?.turn ?? full?.turn ?? viewReceipt?.turn ?? null,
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

function buildBudget(descriptor, records, nowMs) {
  const loaded = descriptor.budgetState && descriptor.budgetState.spend && descriptor.budgetState.dimensions
    ? descriptor.budgetState : null;
  if (loaded) {
    return {
      spend: clone(loaded.spend),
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

function mapDerivedState(derived, followupRows) {
  const next = derived?.nextAction;
  if (!next) return 'unknown';
  if (next.state === 'complete') return 'complete';
  if (next.state === 'needs-correction') return 'needs-correction';
  if (next.state === 'waiting-decision') return 'waiting-decision';
  if (next.action === 'delegate') {
    const launched = followupRows ? followupRows.filter((r) => !r?.eventId).length : 0;
    if (followupRows && launched > (next.checkpointIndex ?? 0)) return 'waiting-worker';
    return 'ready';
  }
  return KNOWN_STATES.has(next.state) ? next.state : 'unknown';
}

function buildMission(descriptor, ctx) {
  const runId = descriptor.runId ?? descriptor.id;
  if (typeof runId !== 'string' || !runId) return null;
  const projectSessionId = descriptor.projectSessionId ?? descriptor.projectId ?? null;
  const records = synthesizeRecords(descriptor);
  const receipts = buildReceipts(records);
  const checkpointCount = checkpointCountOf(descriptor, runId, ctx.checkpointCounts);
  const derived = (records.length || checkpointCount !== null)
    ? deriveRunState(records, { runId, projectSessionId, checkpointCount, verify: ctx.verify })
    : null;
  const followupRows = followupRowsOf(descriptor);
  const { spend, budget } = buildBudget(descriptor, records, ctx.nowMs);
  const { participants, freshIds } = buildParticipants(descriptor, ctx.nowMs, ctx.presenceTtlMs);

  const haltRaw = descriptor.haltState ?? descriptor.halt;
  const halted = descriptor.halted === true || haltRaw?.halted === true
    || (haltRaw && typeof haltRaw === 'object' && !Array.isArray(haltRaw)
      && (haltRaw.at != null || haltRaw.by != null));

  const holderObj = descriptor.holder && typeof descriptor.holder === 'object' ? descriptor.holder : {};
  const holderId = descriptor.holderId ?? holderObj.holderId ?? null;
  let holderLive = false;
  if (holderId) {
    if (typeof holderObj.live === 'boolean') holderLive = holderObj.live;
    else {
      const sinceMs = parseMs(holderObj.holderSince ?? descriptor.holderSince);
      holderLive = freshIds.has(holderId)
        || (sinceMs !== null && ctx.nowMs - sinceMs <= ctx.presenceTtlMs);
    }
  }

  const schedulerState = descriptor.schedulerState
    ?? (descriptor.state && typeof descriptor.state === 'object' ? descriptor.state : {});
  const explicitRaw = typeof descriptor.state === 'string' ? descriptor.state
    : typeof descriptor.derivedState === 'string' ? descriptor.derivedState : null;
  const explicit = explicitRaw && KNOWN_STATES.has(explicitRaw) ? explicitRaw : null;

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

  let settled;
  if (derived) settled = derived.settledCount;
  else if (descriptor.checkpoints && Number.isSafeInteger(descriptor.checkpoints.settled)) {
    settled = descriptor.checkpoints.settled;
  } else settled = records.filter((r) => r.view.decision).length;

  let pendingFollowups;
  if (Number.isSafeInteger(descriptor.pendingFollowups)) pendingFollowups = descriptor.pendingFollowups;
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

  const priority = Number.isSafeInteger(descriptor.priority) ? descriptor.priority
    : Number.isSafeInteger(descriptor.schedulerConfig?.priority) ? descriptor.schedulerConfig.priority : 0;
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

async function loadRunData(rpc, row, projectId, followRows) {
  const runId = row.runId;
  let records = null;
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
    const snap = rowHasJournal ? null : await rpc('silka_run_snapshot', { runId });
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
      const items = [];
      let after;
      for (let page = 0; page < 1000; page += 1) {
        const result = await rpc('silka_run_inbox', { runId, ...(after ? { after } : {}), limit: 100 });
        if (!Array.isArray(result?.items)) return null;
        items.push(...result.items);
        if (!result.hasMore) break;
        after = result.nextCursor;
        if (page === 999) return null;
      }
      records = [];
      for (const item of items) {
        let receipt = null;
        if (item?.source === 'runtime') {
          const evidence = await optionalRpc(rpc, 'silka_run_evidence', { eventId: item.eventId });
          receipt = evidence?.execution ?? null;
        }
        records.push({ at: item?.at ?? null, view: item, receipt });
      }
      records = normalizeRecords(records);
    } catch (err) {
      if (isUnavailable(err)) return null;
      throw err;
    }
  }
  const resolvedProject = discoveredProject ?? row.projectSessionId ?? projectId;
  const budgetState = (await optionalRpc(rpc, 'silka_run_budget_state', { runId })) ?? row.budgetState ?? null;
  let participants = row.participants ?? row.presence ?? [];
  if (resolvedProject) {
    const presence = await optionalRpc(rpc, 'silka_run_list_presence', { projectSessionId: resolvedProject, runId });
    if (presence?.participants) participants = presence.participants;
  }
  const grantsResult = await optionalRpc(rpc, 'silka_run_list_grants', { runId });
  const haltResult = await optionalRpc(rpc, 'silka_run_halt_state', { runId });
  return {
    // Row-carried fields (checkpointCount, createdAt, explicit state, spend,
    // budget config) survive the merge; loaded reads override when present.
    ...row,
    runId,
    projectSessionId: resolvedProject,
    priority: row.priority,
    schedulerState: row.schedulerState ?? (row.state && typeof row.state === 'object' ? row.state : {}),
    events: records,
    budgetState,
    participants,
    grants: grantsResult?.grants ?? row.grants ?? [],
    holder: grantsResult?.holder ?? row.holder ?? { holderId: null, holderSince: null, live: false },
    halted: haltResult ? haltResult.halted === true : row.halted === true,
    halt: haltResult?.halt ?? row.halt ?? null,
    followups: followRows === null ? (row.followups ?? null) : followRows.filter((r) => r?.runId === runId),
  };
}

async function loadDescriptors(runs, callOpt, { projectSessionId, projectIds, runIds, authorize }) {
  if (Array.isArray(runs)) {
    if (runs.length && runs.every((r) => typeof r === 'string')) {
      const rpc = rpcForSource(null, callOpt);
      const descriptors = [];
      for (const runId of runs) {
        const loaded = await loadRunData(rpc, { runId }, null, null);
        if (loaded) descriptors.push(loaded);
      }
      return descriptors;
    }
    return runs.filter((r) => r && typeof r === 'object');
  }
  const rpc = rpcForSource(runs, callOpt);
  const projects = [...new Set([...(projectIds ?? []), projectSessionId,
    typeof runs?.projectSessionId === 'string' ? runs.projectSessionId : null].filter(Boolean))];
  const descriptors = [];
  if (!projects.length && !runIds?.length) {
    throw input('rackSnapshot needs projectSessionId/projectIds (or runIds) with a store/call source; run descriptors need no project.');
  }
  // Follow-up listing is project-scoped server-side; fetch once per snapshot
  // and degrade to null (journal dot-pending fallback) when unavailable.
  let followRows = null;
  const followListing = await optionalRpc(rpc, 'silka_run_followups', {});
  if (Array.isArray(followListing?.targets)) followRows = followListing.targets;
  for (const pid of projects) {
    if (authorize && !(await authorized(pid, authorize))) continue;
    let rows;
    try {
      const listing = await rpc('silka_run_list_scheduler_runs', { projectSessionId: pid });
      if (!Array.isArray(listing?.runs)) throw input('Scheduler run discovery is unavailable.');
      rows = listing.runs;
    } catch (err) {
      if (isUnavailable(err)) continue;
      if (isMissingRoute(err)) throw input('rackSnapshot needs a store with listSchedulerRuns/inbox (or run descriptors).');
      throw err;
    }
    for (const row of rows) {
      if (runIds?.length && !runIds.includes(row.runId)) continue;
      if (authorize && row.projectSessionId && !(await authorized(row.projectSessionId, authorize))) continue;
      const loaded = await loadRunData(rpc, row, pid, followRows);
      if (loaded) descriptors.push(loaded);
    }
  }
  for (const runId of runIds ?? []) {
    if (descriptors.some((d) => d.runId === runId)) continue;
    const loaded = await loadRunData(rpc, { runId }, null, followRows);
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
    projectSessionId, projectIds, runIds, authorize,
  });
  const projectFilter = new Set([...(projectIds ?? []), projectSessionId].filter(Boolean));
  const runFilter = runIds?.length ? new Set(runIds) : null;

  const built = [];
  for (const descriptor of descriptors) {
    const pid = descriptor.projectSessionId ?? descriptor.projectId ?? null;
    if (runFilter && !runFilter.has(descriptor.runId ?? descriptor.id)) continue;
    if (pid && projectFilter.size && !projectFilter.has(pid)) continue;
    if (pid && authorize && !(await authorized(pid, authorize))) continue;
    const result = buildMission(descriptor, { nowMs, presenceTtlMs, checkpointCounts, verify });
    if (result) built.push(result);
  }

  built.sort((a, b) => (b.mission.effectivePriority - a.mission.effectivePriority)
    || ((a.lastActivityMs ?? -Infinity) - (b.lastActivityMs ?? -Infinity))
    || String(a.mission.runId).localeCompare(String(b.mission.runId)));
  const missions = built.map((b) => b.mission);

  const isFailedReceipt = (r) => r.status === 'failed' || (r.exitCode != null && r.exitCode !== 0);
  const totals = {
    missions: missions.length,
    activeWorkers: missions.filter((m) => m.state === 'waiting-worker').length,
    errors: missions.reduce((acc, m) => acc
      + (m.state === 'needs-correction' ? 1 : 0)
      + m.receipts.filter(isFailedReceipt).length, 0),
    halted: missions.filter((m) => m.halted).length,
  };

  let traces = [];
  if (telemetryEvents !== undefined) {
    const included = new Set(missions.map((m) => m.runId));
    const byRun = new Map();
    for (const trace of assembleTraces(telemetryEvents)) {
      if (trace.runId && included.has(trace.runId)) byRun.set(trace.runId, summarizeTrace(trace));
    }
    traces = missions.filter((m) => byRun.has(m.runId)).map((m) => byRun.get(m.runId));
  }

  return { generatedAt: isoOf(nowMs), missions, totals, traces };
}

function fmtDurationMs(ms) {
  if (ms == null || !Number.isFinite(ms)) return 'unmeasurable';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${Math.round(ms / 1000)}s`;
  if (ms < 3_600_000) return `${Math.round(ms / 60_000)}m`;
  return `${(ms / 3_600_000).toFixed(1)}h`;
}
const pad = (value, width) => String(value).padEnd(width);
const padStart = (value, width) => String(value).padStart(width);

/** Render a snapshot as a plain terminal table (no ANSI, no Ink). */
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

export function parseRackArgs(argv = []) {
  if (!Array.isArray(argv)) throw input(RACK_USAGE);
  let verb = 'view';
  let runId = null;
  let config = null;
  let json = false;
  let watch = false;
  let quiet = false;
  let intervalMs;
  let htmlFile = null;
  let port;
  let telemetryFile;
  let participantId;
  let reason;
  const positional = [];
  const valueOf = (i) => {
    if (i + 1 >= argv.length) throw input(RACK_USAGE);
    return argv[i + 1];
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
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
    else positional.push(arg);
  }
  const verbs = new Set(['kill', 'halt', 'resume', 'unhalt', 'talk', 'serve']);
  if (positional.length) {
    if (!verbs.has(positional[0])) throw input(RACK_USAGE);
    if (positional[0] === 'serve') {
      if (positional.length !== 1) throw input(RACK_USAGE);
      verb = 'serve';
    } else {
      if (positional.length !== 2) throw input(RACK_USAGE);
      verb = positional[0] === 'halt' ? 'kill' : positional[0] === 'unhalt' ? 'resume' : positional[0];
      runId = positional[1];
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
 * Watch loop over a snapshot builder: render once, then re-render on each
 * wake-gate notification (or labeled fallback timeout). Mutations during a
 * render coalesce through the gate's pending flag exactly like the
 * supervisor watch loop. `maxRenders` is the test/embedding seam.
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

async function defaultRackConnect(profile) {
  const env = Object.fromEntries(Object.entries(process.env)
    .filter(([key]) => !/^(?:GH|GITHUB)_(?:ENTERPRISE_)?TOKEN$/i.test(key)));
  const { connectProjectClient } = await import('./project-reconnect.mjs');
  return connectProjectClient(profile, { env });
}

function callSource(source, name, args) {
  if (source && typeof source.call === 'function') return source.call(name, args);
  return callFromRuns(source)(name, args);
}

function checkpointCountsFromConfig(config) {
  const counts = {};
  const put = (runId, checkpoints) => {
    if (typeof runId === 'string' && Array.isArray(checkpoints)) counts[runId] = checkpoints.length;
  };
  if (config?.mission) put(config.mission.runId, config.mission.checkpoints);
  if (Array.isArray(config?.missions)) {
    for (const entry of config.missions) put(entry?.runId, entry?.checkpoints);
  }
  return counts;
}

function emitSnapshotTaken(emit, snapshot) {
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

  let connection = null;
  let storeWatch = null;
  let unsubscribe = null;
  try {
    let source;
    if (deps.runs || deps.call) {
      source = deps.runs ?? { call: deps.call };
    } else if (deps.connect) {
      connection = await deps.connect({ profile: profilePath, config });
      source = connection;
    } else {
      connection = await defaultRackConnect(profilePath);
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
      storeWatch = createStoreWatchWake({
        directory: deps.runsDirectory ?? path.join(silkaConfigDir(), 'persistent-runs'),
        onError: (err) => {
          if (!args.quiet) log(`[silka rack] store watch unavailable (${err?.message ?? err}); safety-net poll only`);
        },
      });
      wake = storeWatch.wake;
      wakeLabel = storeWatch.error ? 'fallback poll (store watch unavailable)' : 'fs.watch on the run store (runs.json/runs.log/runs.snapshot.json)';
    }
    const fallbackMs = args.intervalMs ?? deps.fallbackMs ?? FALLBACK_POLL_MS;
    const watched = await watchRack({
      snapshotFn: buildSnapshot,
      wake, wakeLabel, fallbackMs,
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
    await connection?.close?.().catch(() => {});
  }
}
