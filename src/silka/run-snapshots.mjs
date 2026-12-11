import { createHash } from 'node:crypto';
import { tokensReportedOf } from './budget.mjs';

/**
 * @typedef {Error & { code: string }} SnapshotError
 * @typedef {{ commentId?: number | null, draftSha256?: string | null, criterion?: unknown, rationale?: unknown, reference?: unknown, verification?: unknown, [key: string]: unknown }} SnapshotDecision
 * @typedef {{ execution?: unknown, exitCode?: number | null, verification?: unknown, artifact?: unknown, scope?: unknown, tokensReported?: number | null, [key: string]: unknown }} SnapshotViewReceipt
 * @typedef {{ eventId: string, source: string, kind?: string | null, text?: unknown, to?: string | null, replyTo?: string | null, decision?: SnapshotDecision | null, receipt?: SnapshotViewReceipt | null, [key: string]: unknown }} SnapshotView
 * @typedef {{ status?: string | null, rackStatus?: string | null, execution?: unknown, exitCode?: number | null, verification?: unknown, artifactHash?: string | null, artifact?: unknown, binding?: { adapter?: string | null, sessionId?: string | null, turn?: number | null, messageId?: string | null, [key: string]: unknown } | null, tokensReported?: number | null, [key: string]: unknown }} SnapshotReceipt
 * @typedef {{ view?: SnapshotView, receipt?: SnapshotReceipt | null, runId?: string | null, at?: unknown, actor?: string | null, [key: string]: unknown }} SnapshotRecord
 * @typedef {SnapshotRecord | SnapshotView} SnapshotRecordInput
 * @typedef {{ runId?: string | null, projectSessionId?: string | null, atEventId?: string | null, includedEventIds?: string[], events: SnapshotRecordInput[], stateHash?: string, [key: string]: unknown }} SnapshotObject
 * @typedef {{ runSnapshot: (args: { runId: string, eventId?: string }) => SnapshotObject, forkRun?: (args: { sourceRunId: string, atEventId: string, projectSessionId?: string, participantId?: string, priority?: number, wake?: unknown }) => { runId: string, [key: string]: unknown }, [key: string]: unknown }} SnapshotStore
 * @typedef {[string, string | null, string | null, number | null, string, unknown, unknown]} CanonicalEntry
 * @typedef {{ checkpointIndex: number, receiptEventId: string, eventId: string, evidence: { execution: unknown } | null, receipt: SnapshotReceipt | null, view: SnapshotView, sessionId: string | null }} VerifyContext
 * @typedef {(ctx: VerifyContext) => boolean | { passed?: boolean, reason?: string } | null | undefined} VerifyFn
 * @typedef {{ index: number, eventId: string, journalIndex: number, status: string | null, exitCode: number | null, execution: unknown, sessionId: string | null, tokensReported: number | null }} DerivedReceipt
 * @typedef {{ eventId: string, replyToEventId: string | null, journalIndex: number, receiptIndex: number | null, commentId: number | null, draftSha256: string | null, criterionHash: string }} DerivedDecision
 * @typedef {{ index: number, receiptEventId: string | null, decisionEventId: string | null, status: string }} DerivedCheckpoint
 * @typedef {{ action: string, state: string, checkpointIndex: number, reason?: string }} DerivedNextAction
 * @typedef {{ runId: string | null, projectSessionId: string | null, atEventId: string | null, eventCount: number, includedEventIds: string[], receipts: DerivedReceipt[], decisions: DerivedDecision[], checkpoints: DerivedCheckpoint[], settledCount: number, currentCheckpointIndex: number | null, nextAction: DerivedNextAction | null, pendingParticipantEvents: Array<{ eventId: string, to: string | null, replyToEventId: string | null }>, stateHash: string }} DerivedRunState
 * @typedef {{ runId?: string | null, projectSessionId?: string | null, checkpointCount?: number, verify?: VerifyFn }} DeriveRunStateOpts
 * @typedef {{ index: number, eventId: string, source: string, kind: string | null, stateHash: string, settledCount: number, currentCheckpointIndex: number | null, nextAction: DerivedNextAction | null, checkpoints: DerivedCheckpoint[] }} ReplayStep
 * @typedef {(step: ReplayStep) => unknown} StepFn
 * @typedef {{ uptoEventId?: string, checkpointCount?: number, verify?: VerifyFn, onStep?: StepFn, step?: StepFn, runId?: string, runs?: SnapshotStore, [key: string]: unknown }} ReplayOpts
 * @typedef {{ events: SnapshotRecordInput[], runId: string | null, projectSessionId: string | null, opts: ReplayOpts }} LoadedReplaySource
 * @typedef {{ runId: string | null, projectSessionId: string | null, atEventId: string | null, stateHash: string, events: SnapshotRecordInput[], steps: ReplayStep[], final: DerivedRunState }} ReplayResult
 * @typedef {{ runId: string | null, projectSessionId: string | null, atEventId: string | null, stateHash: string, steps: ReplayStep[], final: DerivedRunState, [key: string]: unknown }} ReplaySummary
 * @typedef {{ events: SnapshotRecordInput[], stateHash: string | null, projectSessionId: string | null }} NormalizedDiff
 * @typedef {{ index: number, eventIdA: string, eventIdB: string, receiptHashA: string, receiptHashB: string }} ChangedReceipt
 * @typedef {{ index: number, eventIdA: string, eventIdB: string, decisionHashA: string | null, decisionHashB: string | null }} DecisionChange
 * @typedef {{ stateHashA: string, stateHashB: string, commonPrefixLength: number, addedEvents: { onlyInA: Array<{ eventId: string, source: string, kind: string | null }>, onlyInB: Array<{ eventId: string, source: string, kind: string | null }> }, changedReceipts: ChangedReceipt[], decisionChanges: DecisionChange[] }} DiffResult
 * @typedef {{ projectSessionId?: string, participantId?: string, priority?: number, wake?: unknown }} ForkOpenArgs
 * @typedef {{ runs?: SnapshotStore, runId?: unknown, events?: unknown, projectSessionId?: unknown, atEventId?: unknown, includedEventIds?: unknown, runSnapshot?: (args: { runId: string, eventId?: string }) => SnapshotObject, [key: string]: unknown }} ReplaySourceObject
 */

// Time travel over the existing run journal (§7.4 smallest honest slice):
// snapshot + rewind + fork + deterministic replay. There is NO new store
// and NO new persistence format — a snapshot is a pure prefix read of the
// persistent-runs journal (store method `runSnapshot`), a fork is a new run
// row whose journal is a remapped copy of a prefix (store method `forkRun`,
// which must copy under the store lock), and everything in this module is a
// pure function over event records. That split is by code fit: the store
// owns transactions/authorization/copies; this module owns the canonical
// projection, the replay derivation and the diff, mirroring telemetry/trace
// as pure assemblies over records other code produced.
//
// Boundary, stated plainly: the journal is APPEND-ONLY. There is no
// replaceEventText and no editing of state or prompts in place. "Edit and
// re-run" means: fork at a cursor, append a corrective participant event on
// the fork through the existing send/decision paths, and continue there.
// History before the fork point is never rewritten, on either run.
//
// Canonical projection (what stateHash hashes): one entry per journal event
// in order — [source, kind, to, replyToIndex, hash(text), receiptCanon,
// decisionCanon]. Raw event ids are deliberately excluded (replyTo becomes
// its journal position): a fork remaps event ids, and the fork-at-cursor
// state must hash identically to the source snapshot at the same cursor.
// Run id is likewise excluded (project id is included); snapshot.runId is
// what distinguishes copies. Timestamps, actors, receiptIds and attempt ids
// are excluded so a JSON-roundtripped snapshot replays bit-identically.
// This is a journal-only mirror of the supervisor's derivation, simplified
// where the journal alone cannot know more: receipts are assigned to
// checkpoints ordinally (the live supervisor binds by follow-up session
// when a row exists), delivery/publication state is not in a snapshot, and
// checkpoint settlement is decision-based except the last planned
// checkpoint, which settles by verify (default: completed receipt, exit
// 0/unknown, recorded sha256 artifact — the supervisor default, mirrored).

/** @type {(code: string, message: string) => SnapshotError} */
const fail = (code, message) => Object.assign(new Error(message), { code });
/** @type {() => SnapshotError} */
const input = () => fail('E_INPUT', 'Invalid run snapshot arguments.');
/** @type {(value: unknown) => string} */
const hash = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const sha256Hex = /^[0-9a-f]{64}$/;

/**
 * @param {unknown} record
 * @returns {SnapshotView}
 */
function viewOf(record) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) throw input();
  const rec = /** @type {{ view?: SnapshotView | null, [key: string]: unknown }} */ (record);
  const view = /** @type {SnapshotView} */ (rec.view ?? rec);
  if (!view || typeof view !== 'object' || Array.isArray(view)
      || typeof view.eventId !== 'string' || !view.eventId
      || typeof view.source !== 'string') throw input();
  return view;
}
/**
 * @param {unknown} record
 * @returns {SnapshotReceipt | null}
 */
function fullReceiptOf(record) {
  if (!record || typeof record !== 'object') return null;
  const rec = /** @type {{ view?: unknown, receipt?: SnapshotReceipt | null }} */ (record);
  return rec.view ? (rec.receipt ?? null) : null;
}
/**
 * @param {SnapshotView} view
 * @param {SnapshotReceipt | null} full
 * @returns {unknown[] | null}
 */
function receiptCanonOf(view, full) {
  if (view.source !== 'runtime') return null;
  return [
    full?.status ?? null,
    full?.rackStatus ?? null,
    full?.execution ?? view.receipt?.execution ?? null,
    full?.exitCode ?? view.receipt?.exitCode ?? null,
    view.receipt?.verification ?? null,
    full?.binding?.adapter ?? null,
    full?.binding?.sessionId ?? null,
    full?.binding?.turn ?? full?.binding?.messageId ?? null,
  ];
}
/**
 * @param {SnapshotView} view
 * @returns {unknown[] | null}
 */
function decisionCanonOf(view) {
  if (!view.decision || typeof view.decision !== 'object') return null;
  const d = view.decision;
  return [d.commentId ?? null, d.draftSha256 ?? null, hash(d.criterion ?? null),
    hash(d.rationale ?? null), hash(d.reference ?? null), hash(d.verification ?? null)];
}
/**
 * @param {SnapshotRecordInput} record
 * @param {Map<string, number> | null} [positions]
 * @returns {CanonicalEntry}
 */
export function canonicalEntry(record, positions) {
  const view = viewOf(record);
  const replyIndex = view.replyTo === undefined || view.replyTo === null
    ? null : (positions?.get(view.replyTo) ?? -1);
  return [view.source, view.kind ?? null, view.to ?? null, replyIndex,
    hash(view.text ?? null), receiptCanonOf(view, fullReceiptOf(record)), decisionCanonOf(view)];
}
/**
 * @param {SnapshotRecordInput[]} events
 * @returns {CanonicalEntry[]}
 */
export function canonicalProjection(events) {
  if (!Array.isArray(events)) throw input();
  /** @type {Map<string, number>} */
  const positions = new Map();
  events.forEach((record, i) => {
    const id = viewOf(record).eventId;
    if (!positions.has(id)) positions.set(id, i);
  });
  return events.map((record) => canonicalEntry(record, positions));
}
/**
 * @param {SnapshotRecordInput[]} events
 * @param {string | null} [projectSessionId]
 * @returns {string}
 */
export function stateHashForEvents(events, projectSessionId = null) {
  return hash({ v: 1, projectSessionId: projectSessionId ?? null, events: canonicalProjection(events) });
}

/**
 * @param {{ verify?: VerifyFn, index: number, view: SnapshotView, full: SnapshotReceipt | null }} args
 * @returns {{ passed: boolean, reason?: string }}
 */
function verifyReceipt({ verify, index, view, full }) {
  const receiptEventId = view.eventId;
  const sessionId = full?.binding?.sessionId ?? null;
  if (verify !== undefined) {
    if (typeof verify !== 'function') throw input();
    const evidence = full ? { execution: full } : (view.receipt ? { execution: view.receipt } : null);
    /** @type {unknown} */
    const raw = verify({ checkpointIndex: index, receiptEventId, eventId: receiptEventId,
      evidence, receipt: full, view, sessionId });
    const rawResult = /** @type {{ passed?: boolean, reason?: string, then?: unknown } | null | undefined} */ (raw);
    if (rawResult && typeof rawResult.then === 'function') {
      throw input(); // replay verify must be a pure synchronous function
    }
    if (typeof raw === 'boolean') return { passed: raw, reason: raw ? undefined : 'verification failed' };
    return { passed: rawResult?.passed === true, reason: rawResult?.passed === true ? undefined : rawResult?.reason };
  }
  // Default mirror of mission-supervisor defaultMissionVerify over the
  // receipt carried in the snapshot record.
  if (!full || full.status !== 'completed') return { passed: false, reason: 'final receipt is not completed' };
  if (full.exitCode !== null && full.exitCode !== undefined && full.exitCode !== 0) {
    return { passed: false, reason: 'final receipt exit code is not zero' };
  }
  const artifact = [/** @type {{ artifact?: unknown } | null | undefined} */ (full.verification)?.artifact, full.artifactHash, full.artifact, view.receipt?.artifact]
    .find((value) => typeof value === 'string' && sha256Hex.test(value));
  if (!artifact) return { passed: false, reason: 'no artifact hash recorded' };
  return { passed: true };
}

// Pure re-derivation of run state from journal prefix events. `verify`, when
// supplied, must be synchronous and pure (the live supervisor accepts async
// verify because it also reads live status evidence; a snapshot replay has
// no live evidence to read). `checkpointCount` bounds the plan: with it,
// the last checkpoint settles by verify instead of by decision, exactly as
// the supervisor pass treats it; without it, every decided receipt counts
// as settled and a following delegate is predicted hypothetically.
/**
 * @param {SnapshotRecordInput[]} events
 * @param {DeriveRunStateOpts} [opts]
 * @returns {DerivedRunState}
 */
export function deriveRunState(events, { runId = null, projectSessionId = null, checkpointCount, verify } = {}) {
  if (!Array.isArray(events)) throw input();
  if (checkpointCount !== undefined && (!Number.isSafeInteger(checkpointCount) || /** @type {number} */ (checkpointCount) < 1)) throw input();
  const views = events.map(viewOf);
  /** @type {DerivedReceipt[]} */
  const receipts = [];
  /** @type {DerivedDecision[]} */
  const decisions = [];
  views.forEach((view, journalIndex) => {
    const full = fullReceiptOf(events[journalIndex]);
    if (view.source === 'runtime') {
      receipts.push({
        index: receipts.length, eventId: view.eventId, journalIndex,
        status: full?.status ?? null,
        exitCode: full?.exitCode ?? view.receipt?.exitCode ?? null,
        execution: full?.execution ?? view.receipt?.execution ?? null,
        sessionId: full?.binding?.sessionId ?? null,
        // Per-delegation upstream report from the stored receipt (single
        // source of truth), null when unreported — never estimated. NOT
        // part of receiptCanonOf/stateHash: token counts are evidence,
        // not journal identity, so old hashes stay valid.
        tokensReported: tokensReportedOf(full) ?? tokensReportedOf(view.receipt),
      });
    }
    if (view.decision) {
      decisions.push({
        eventId: view.eventId, replyToEventId: view.replyTo ?? null, journalIndex,
        receiptIndex: receipts.findIndex((r) => r.eventId === view.replyTo),
        commentId: view.decision.commentId ?? null,
        draftSha256: view.decision.draftSha256 ?? null,
        criterionHash: hash(view.decision.criterion ?? null),
      });
    }
  });
  for (const decision of decisions) {
    if (decision.receiptIndex !== null && decision.receiptIndex < 0) decision.receiptIndex = null;
  }
  const answered = new Set(views.map((v) => v.replyTo).filter(Boolean));
  // Pending participant events for replay inspection: any non-decision
  // participant event no later event replies to (broader than the run
  // summary's dot/worker pending rule, so corrective coordinator notes are
  // visible too; settlement still counts decisions only).
  const pendingParticipantEvents = views
    .filter((v) => v.source === 'participant' && !v.decision && !answered.has(v.eventId))
    .map((v) => ({ eventId: v.eventId, to: v.to ?? null, replyToEventId: v.replyTo ?? null }));

  const planLength = checkpointCount ?? receipts.length;
  /** @type {DerivedCheckpoint[]} */
  const checkpoints = [];
  for (let index = 0; index < planLength; index += 1) {
    const receipt = receipts[index] ?? null;
    const decision = receipt ? decisions.find((d) => d.replyToEventId === receipt.eventId) ?? null : null;
    /** @type {string} */
    let status;
    if (!receipt) status = 'waiting-worker';
    else if (checkpointCount !== undefined && index === /** @type {number} */ (checkpointCount) - 1) {
      const full = fullReceiptOf(events[receipt.journalIndex]);
      status = verifyReceipt({ verify, index, view: /** @type {SnapshotView} */ (views[receipt.journalIndex]), full }).passed
        ? 'complete' : 'needs-correction';
    } else {
      status = decision ? 'settled' : 'waiting-decision';
    }
    checkpoints.push({ index, receiptEventId: receipt?.eventId ?? null,
      decisionEventId: decision?.eventId ?? null, status });
  }
  const settledCount = checkpoints.filter((c) => c.status === 'settled' || c.status === 'complete').length;
  const firstOpen = checkpoints.findIndex((c) => c.status !== 'settled' && c.status !== 'complete');
  /** @type {number | null} */
  let currentCheckpointIndex;
  /** @type {DerivedNextAction | null} */
  let nextAction;
  if (firstOpen === -1) {
    if (checkpointCount !== undefined) {
      currentCheckpointIndex = null;
      nextAction = checkpoints.length
        ? { action: 'noop', state: 'complete', checkpointIndex: checkpoints.length - 1 }
        : null;
    } else {
      currentCheckpointIndex = checkpoints.length;
      nextAction = { action: 'delegate',
        state: currentCheckpointIndex === 0 ? 'waiting-worker' : 'advanced',
        checkpointIndex: currentCheckpointIndex };
    }
  } else {
    currentCheckpointIndex = firstOpen;
    const cp = /** @type {DerivedCheckpoint} */ (checkpoints[firstOpen]);
    if (cp.status === 'waiting-worker') {
      nextAction = { action: 'delegate', state: firstOpen === 0 ? 'waiting-worker' : 'advanced',
        checkpointIndex: firstOpen };
    } else if (cp.status === 'waiting-decision') {
      nextAction = { action: 'noop', state: 'waiting-decision', checkpointIndex: firstOpen,
        reason: 'decision-pending' };
    } else if (cp.status === 'needs-correction') {
      nextAction = { action: 'noop', state: 'needs-correction', checkpointIndex: firstOpen,
        reason: 'verification failed' };
    } else { // complete is handled above (never firstOpen), kept defensive
      nextAction = { action: 'noop', state: cp.status, checkpointIndex: firstOpen };
    }
  }
  return {
    runId, projectSessionId,
    atEventId: views.length ? /** @type {SnapshotView} */ (views[views.length - 1]).eventId : null,
    eventCount: views.length,
    includedEventIds: views.map((v) => v.eventId),
    receipts, decisions, checkpoints,
    settledCount, currentCheckpointIndex, nextAction, pendingParticipantEvents,
    stateHash: stateHashForEvents(events, projectSessionId),
  };
}

// --- Store-backed snapshot/fork (thin wrappers over persistent-runs methods;
// the store methods own the transaction, project authorization and the
// coordinator role gate for forks — see persistent-runs.mjs forkRun).

/**
 * @param {SnapshotStore} runs
 * @param {string} runId
 * @param {string} [eventId]
 * @returns {SnapshotObject}
 */
export function snapshotRun(runs, runId, eventId) {
  if (!runs || typeof runs.runSnapshot !== 'function') throw input();
  if (typeof runId !== 'string' || !runId) throw input();
  return runs.runSnapshot(eventId === undefined ? { runId } : { runId, eventId });
}

/**
 * @param {SnapshotStore} runs
 * @param {string} sourceRunId
 * @param {string} atEventId
 * @param {ForkOpenArgs} [newRunOpenArgs]
 * @returns {{ runId: string, [key: string]: unknown }}
 */
export function forkRun(runs, sourceRunId, atEventId, newRunOpenArgs = {}) {
  if (!runs || typeof runs.forkRun !== 'function') throw input();
  if (!newRunOpenArgs || typeof newRunOpenArgs !== 'object' || Array.isArray(newRunOpenArgs)
      || Object.keys(newRunOpenArgs).some((k) => !['projectSessionId', 'participantId', 'priority', 'wake'].includes(k))) {
    throw input();
  }
  return /** @type {(args: { sourceRunId: string, atEventId: string, projectSessionId?: string, participantId?: string, priority?: number, wake?: unknown }) => { runId: string, [key: string]: unknown }} */ (runs.forkRun)({ sourceRunId, atEventId, ...newRunOpenArgs });
}

// --- Replay. Accepted sources (all read-only; a live run is read through a
// prefix snapshot and never mutated):
//   replayRun(snapshotObject, opts)              — JSON snapshot, no store
//   replayRun({ runs, runId }, opts)             — live run via its store
//   replayRun(runs, runIdString, opts)           — same, positional
// opts: { uptoEventId?, checkpointCount?, verify?, onStep?/step? }

/**
 * @param {unknown} source
 * @param {unknown} second
 * @param {unknown} third
 * @returns {Promise<LoadedReplaySource>}
 */
async function loadReplaySource(source, second, third) {
  const src = /** @type {ReplaySourceObject} */ (source);
  /** @type {ReplayOpts} */
  let opts = {};
  /** @type {SnapshotObject | null} */
  let snapshot = null;
  if (typeof second === 'string' && source && typeof src.runSnapshot === 'function') {
    opts = /** @type {ReplayOpts} */ (third ?? {});
    snapshot = src.runSnapshot({ runId: second,
      ...(opts.uptoEventId ? { eventId: opts.uptoEventId } : {}) });
  } else {
    opts = /** @type {ReplayOpts} */ (second ?? {});
    if (!opts || typeof opts !== 'object' || Array.isArray(opts)) throw input();
    if (source && Array.isArray(src.events)) {
      snapshot = /** @type {SnapshotObject} */ (source);
    } else if (source && typeof source === 'object' && src.runs && typeof src.runId === 'string') {
      snapshot = src.runs.runSnapshot({ runId: src.runId,
        ...(opts.uptoEventId ? { eventId: opts.uptoEventId } : {}) });
    } else if (typeof source === 'string' && opts.runs) {
      snapshot = opts.runs.runSnapshot({ runId: source,
        ...(opts.uptoEventId ? { eventId: opts.uptoEventId } : {}) });
    } else if (source && typeof src.runSnapshot === 'function' && typeof opts.runId === 'string') {
      snapshot = src.runSnapshot({ runId: opts.runId,
        ...(opts.uptoEventId ? { eventId: opts.uptoEventId } : {}) });
    } else {
      throw input();
    }
  }
  const snap = /** @type {SnapshotObject} */ (snapshot);
  if (!Array.isArray(snap.events)) throw input();
  let events = snap.events;
  if (!snap.atEventId || snap.includedEventIds) {
    // A live-snapshot load already applied uptoEventId; a bare snapshot
    // object still needs the cursor applied here.
    if (opts.uptoEventId && snapshot !== null && Array.isArray(src.events)) {
      const idx = events.findIndex((r) => viewOf(r).eventId === opts.uptoEventId);
      if (idx < 0) throw fail('E_NOT_FOUND', 'Run not available.');
      events = events.slice(0, idx + 1);
    }
  }
  return {
    events,
    runId: snap.runId ?? null,
    projectSessionId: /** @type {string | null} */ (snap.projectSessionId ?? null),
    opts,
  };
}

/**
 * @param {SnapshotRecordInput[]} events
 * @param {number} prefixLength
 * @param {ReplayOpts} opts
 * @param {string | null} runId
 * @param {string | null} projectSessionId
 * @returns {ReplayStep}
 */
function stepSummary(events, prefixLength, opts, runId, projectSessionId) {
  const derived = deriveRunState(events.slice(0, prefixLength),
    { runId, projectSessionId, checkpointCount: opts.checkpointCount, verify: opts.verify });
  const view = viewOf(events[prefixLength - 1]);
  return {
    index: prefixLength - 1, eventId: view.eventId, source: view.source, kind: view.kind ?? null,
    stateHash: derived.stateHash, settledCount: derived.settledCount,
    currentCheckpointIndex: derived.currentCheckpointIndex, nextAction: derived.nextAction,
    checkpoints: derived.checkpoints,
  };
}

/**
 * @param {unknown} source
 * @param {unknown} [second]
 * @param {unknown} [third]
 * @returns {AsyncGenerator<ReplayStep, void, unknown>}
 */
export async function* replaySteps(source, second, third) {
  const { events, runId, projectSessionId, opts } = await loadReplaySource(source, second, third);
  const onStep = opts.onStep ?? opts.step;
  if (onStep !== undefined && typeof onStep !== 'function') throw input();
  for (let length = 1; length <= events.length; length += 1) {
    const step = stepSummary(events, length, opts, runId, projectSessionId);
    if (onStep) await onStep(step);
    yield step;
  }
}

/**
 * @param {unknown} source
 * @param {unknown} [second]
 * @param {unknown} [third]
 * @returns {Promise<ReplayResult>}
 */
export async function replayRun(source, second, third) {
  const { events, runId, projectSessionId, opts } = await loadReplaySource(source, second, third);
  /** @type {ReplayStep[]} */
  const steps = [];
  for await (const step of replaySteps(source, second, third)) steps.push(step);
  const final = deriveRunState(events, { runId, projectSessionId,
    checkpointCount: opts.checkpointCount, verify: opts.verify });
  return {
    runId, projectSessionId, atEventId: final.atEventId, stateHash: final.stateHash,
    events, steps, final,
  };
}

// MCP-shaped replay result: everything replayRun returns except the event
// records themselves (no texts travel back over the bridge).
/**
 * @param {ReplayResult} replay
 * @returns {ReplaySummary}
 */
export function replaySummary(replay) {
  const { events: _events, ...summary } = replay;
  return summary;
}

// --- Diff (ids/hashes only, no text bodies).

/**
 * @param {unknown} value
 * @returns {NormalizedDiff}
 */
function normalizeForDiff(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw input();
  const obj = /** @type {{ events?: unknown, stateHash?: unknown, projectSessionId?: unknown, final?: unknown, checkpoints?: unknown, receipts?: unknown, decisions?: unknown, [key: string]: unknown }} */ (value);
  if (Array.isArray(obj.events)) {
    return { events: obj.events,
      stateHash: typeof obj.stateHash === 'string' ? obj.stateHash : null,
      projectSessionId: /** @type {string | null} */ (obj.projectSessionId ?? null) };
  }
  const derivedRaw = obj.final && typeof obj.final === 'object' ? obj.final : value;
  const derived = /** @type {{ checkpoints?: DerivedCheckpoint[], receipts?: DerivedReceipt[], decisions?: DerivedDecision[], stateHash?: unknown, projectSessionId?: unknown, [key: string]: unknown }} */ (derivedRaw);
  if (Array.isArray(derived.checkpoints) && Array.isArray(derived.receipts)) {
    // Derived-state fallback: rebuild a pseudo-journal receipt/decision
    // interleaved by checkpoint. Both sides derived the same way stay
    // comparable; hashes are hashes of id-less summaries.
    /** @type {SnapshotRecordInput[]} */
    const events = [];
    derived.checkpoints.forEach((cp, i) => {
      const receipt = /** @type {DerivedReceipt[]} */ (derived.receipts).find((r) => r.index === i);
      if (receipt) {
        events.push({ view: { eventId: receipt.eventId, source: 'runtime', text: null,
            receipt: { execution: receipt.execution, exitCode: receipt.exitCode,
              ...(receipt.tokensReported != null ? { tokensReported: receipt.tokensReported } : {}) } },
          receipt: { status: receipt.status, rackStatus: null, execution: receipt.execution,
            exitCode: receipt.exitCode, binding: { sessionId: receipt.sessionId },
            ...(receipt.tokensReported != null ? { tokensReported: receipt.tokensReported } : {}) } });
      }
      const decision = cp?.decisionEventId
        ? derived.decisions?.find((d) => d.eventId === cp.decisionEventId) : null;
      if (decision) {
        events.push({ view: { eventId: decision.eventId, source: 'participant', text: null,
            replyTo: decision.replyToEventId,
            decision: { commentId: decision.commentId, draftSha256: decision.draftSha256,
              criterion: decision.criterionHash } } });
      }
    });
    return { events, stateHash: typeof derived.stateHash === 'string' ? derived.stateHash : null,
      projectSessionId: /** @type {string | null} */ (derived.projectSessionId ?? null) };
  }
  throw input();
}

/**
 * @param {unknown} a
 * @param {unknown} b
 * @returns {DiffResult}
 */
export function diffRunStates(a, b) {
  const left = normalizeForDiff(a);
  const right = normalizeForDiff(b);
  const entriesA = canonicalProjection(left.events);
  const entriesB = canonicalProjection(right.events);
  const viewsA = left.events.map(viewOf);
  const viewsB = right.events.map(viewOf);
  let common = 0;
  while (common < entriesA.length && common < entriesB.length
      && JSON.stringify(entriesA[common]) === JSON.stringify(entriesB[common])) common += 1;
  /** @type {(views: SnapshotView[], from: number) => Array<{ eventId: string, source: string, kind: string | null }>} */
  const summarize = (views, from) => views.slice(from).map((v) => ({
    eventId: v.eventId, source: v.source, kind: v.kind ?? null,
  }));
  /** @type {ChangedReceipt[]} */
  const changedReceipts = [];
  /** @type {DecisionChange[]} */
  const decisionChanges = [];
  const overlap = Math.min(entriesA.length, entriesB.length);
  for (let i = common; i < overlap; i += 1) {
    const ea = /** @type {CanonicalEntry} */ (entriesA[i]);
    const eb = /** @type {CanonicalEntry} */ (entriesB[i]);
    const viewA = /** @type {SnapshotView} */ (viewsA[i]);
    const viewB = /** @type {SnapshotView} */ (viewsB[i]);
    if (ea[5] && eb[5] && JSON.stringify(ea[5]) !== JSON.stringify(eb[5])) {
      changedReceipts.push({ index: i, eventIdA: viewA.eventId, eventIdB: viewB.eventId,
        receiptHashA: hash(ea[5]), receiptHashB: hash(eb[5]) });
    }
    if ((ea[6] || eb[6]) && JSON.stringify(ea[6]) !== JSON.stringify(eb[6])) {
      decisionChanges.push({ index: i, eventIdA: viewA.eventId, eventIdB: viewB.eventId,
        decisionHashA: ea[6] ? hash(ea[6]) : null, decisionHashB: eb[6] ? hash(eb[6]) : null });
    }
  }
  return {
    stateHashA: left.stateHash ?? stateHashForEvents(left.events, left.projectSessionId),
    stateHashB: right.stateHash ?? stateHashForEvents(right.events, right.projectSessionId),
    commonPrefixLength: common,
    addedEvents: { onlyInA: summarize(viewsA, common), onlyInB: summarize(viewsB, common) },
    changedReceipts, decisionChanges,
  };
}
