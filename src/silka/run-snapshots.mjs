import { createHash } from 'node:crypto';
import { tokensReportedOf } from './budget.mjs';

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

const fail = (code, message) => Object.assign(new Error(message), { code });
const input = () => fail('E_INPUT', 'Invalid run snapshot arguments.');
const hash = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const sha256Hex = /^[0-9a-f]{64}$/;

function viewOf(record) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) throw input();
  const view = record.view ?? record;
  if (!view || typeof view !== 'object' || Array.isArray(view)
      || typeof view.eventId !== 'string' || !view.eventId
      || typeof view.source !== 'string') throw input();
  return view;
}
function fullReceiptOf(record) {
  return record && typeof record === 'object' && record.view ? (record.receipt ?? null) : null;
}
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
function decisionCanonOf(view) {
  if (!view.decision || typeof view.decision !== 'object') return null;
  const d = view.decision;
  return [d.commentId ?? null, d.draftSha256 ?? null, hash(d.criterion ?? null),
    hash(d.rationale ?? null), hash(d.reference ?? null), hash(d.verification ?? null)];
}
export function canonicalEntry(record, positions) {
  const view = viewOf(record);
  const replyIndex = view.replyTo === undefined || view.replyTo === null
    ? null : (positions?.get(view.replyTo) ?? -1);
  return [view.source, view.kind ?? null, view.to ?? null, replyIndex,
    hash(view.text ?? null), receiptCanonOf(view, fullReceiptOf(record)), decisionCanonOf(view)];
}
export function canonicalProjection(events) {
  if (!Array.isArray(events)) throw input();
  const positions = new Map();
  events.forEach((record, i) => {
    const id = viewOf(record).eventId;
    if (!positions.has(id)) positions.set(id, i);
  });
  return events.map((record) => canonicalEntry(record, positions));
}
export function stateHashForEvents(events, projectSessionId = null) {
  return hash({ v: 1, projectSessionId: projectSessionId ?? null, events: canonicalProjection(events) });
}

function verifyReceipt({ verify, index, view, full }) {
  const receiptEventId = view.eventId;
  const sessionId = full?.binding?.sessionId ?? null;
  if (verify !== undefined) {
    if (typeof verify !== 'function') throw input();
    const evidence = full ? { execution: full } : (view.receipt ? { execution: view.receipt } : null);
    const raw = verify({ checkpointIndex: index, receiptEventId, eventId: receiptEventId,
      evidence, receipt: full, view, sessionId });
    if (raw && typeof raw.then === 'function') {
      throw input(); // replay verify must be a pure synchronous function
    }
    if (typeof raw === 'boolean') return { passed: raw, reason: raw ? undefined : 'verification failed' };
    return { passed: raw?.passed === true, reason: raw?.passed === true ? undefined : raw?.reason };
  }
  // Default mirror of mission-supervisor defaultMissionVerify over the
  // receipt carried in the snapshot record.
  if (!full || full.status !== 'completed') return { passed: false, reason: 'final receipt is not completed' };
  if (full.exitCode !== null && full.exitCode !== undefined && full.exitCode !== 0) {
    return { passed: false, reason: 'final receipt exit code is not zero' };
  }
  const artifact = [full.verification?.artifact, full.artifactHash, full.artifact, view.receipt?.artifact]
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
 * @typedef {{ runId?: string | null, projectSessionId?: string | null, checkpointCount?: number | null, verify?: unknown }} DeriveRunStateOpts
 * @param {unknown[]} events
 * @param {DeriveRunStateOpts} [opts]
 */
export function deriveRunState(events, { runId = null, projectSessionId = null, checkpointCount, verify } = {}) {
  if (!Array.isArray(events)) throw input();
  if (checkpointCount !== undefined && (!Number.isSafeInteger(checkpointCount) || /** @type {number} */ (checkpointCount) < 1)) throw input();
  const views = events.map(viewOf);
  const receipts = [];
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
    if (decision.receiptIndex < 0) decision.receiptIndex = null;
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
  const checkpoints = [];
  for (let index = 0; index < planLength; index += 1) {
    const receipt = receipts[index] ?? null;
    const decision = receipt ? decisions.find((d) => d.replyToEventId === receipt.eventId) ?? null : null;
    let status;
    if (!receipt) status = 'waiting-worker';
    else if (checkpointCount !== undefined && index === /** @type {number} */ (checkpointCount) - 1) {
      const full = fullReceiptOf(events[receipt.journalIndex]);
      status = verifyReceipt({ verify, index, view: views[receipt.journalIndex], full }).passed
        ? 'complete' : 'needs-correction';
    } else {
      status = decision ? 'settled' : 'waiting-decision';
    }
    checkpoints.push({ index, receiptEventId: receipt?.eventId ?? null,
      decisionEventId: decision?.eventId ?? null, status });
  }
  const settledCount = checkpoints.filter((c) => c.status === 'settled' || c.status === 'complete').length;
  const firstOpen = checkpoints.findIndex((c) => c.status !== 'settled' && c.status !== 'complete');
  let currentCheckpointIndex;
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
    const cp = checkpoints[firstOpen];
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
    atEventId: views.length ? views[views.length - 1].eventId : null,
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

export function snapshotRun(runs, runId, eventId) {
  if (!runs || typeof runs.runSnapshot !== 'function') throw input();
  if (typeof runId !== 'string' || !runId) throw input();
  return runs.runSnapshot(eventId === undefined ? { runId } : { runId, eventId });
}

export function forkRun(runs, sourceRunId, atEventId, newRunOpenArgs = {}) {
  if (!runs || typeof runs.forkRun !== 'function') throw input();
  if (!newRunOpenArgs || typeof newRunOpenArgs !== 'object' || Array.isArray(newRunOpenArgs)
      || Object.keys(newRunOpenArgs).some((k) => !['projectSessionId', 'participantId', 'priority', 'wake'].includes(k))) {
    throw input();
  }
  return runs.forkRun({ sourceRunId, atEventId, ...newRunOpenArgs });
}

// --- Replay. Accepted sources (all read-only; a live run is read through a
// prefix snapshot and never mutated):
//   replayRun(snapshotObject, opts)              — JSON snapshot, no store
//   replayRun({ runs, runId }, opts)             — live run via its store
//   replayRun(runs, runIdString, opts)           — same, positional
// opts: { uptoEventId?, checkpointCount?, verify?, onStep?/step? }

async function loadReplaySource(source, second, third) {
  let opts = {};
  let snapshot = null;
  if (typeof second === 'string' && source && typeof source.runSnapshot === 'function') {
    opts = third ?? {};
    snapshot = source.runSnapshot({ runId: second,
      ...(opts.uptoEventId ? { eventId: opts.uptoEventId } : {}) });
  } else {
    opts = second ?? {};
    if (!opts || typeof opts !== 'object' || Array.isArray(opts)) throw input();
    if (source && Array.isArray(source.events)) {
      snapshot = source;
    } else if (source && typeof source === 'object' && source.runs && typeof source.runId === 'string') {
      snapshot = source.runs.runSnapshot({ runId: source.runId,
        ...(opts.uptoEventId ? { eventId: opts.uptoEventId } : {}) });
    } else if (typeof source === 'string' && opts.runs) {
      snapshot = opts.runs.runSnapshot({ runId: source,
        ...(opts.uptoEventId ? { eventId: opts.uptoEventId } : {}) });
    } else if (source && typeof source.runSnapshot === 'function' && typeof opts.runId === 'string') {
      snapshot = source.runSnapshot({ runId: opts.runId,
        ...(opts.uptoEventId ? { eventId: opts.uptoEventId } : {}) });
    } else {
      throw input();
    }
  }
  if (!Array.isArray(snapshot.events)) throw input();
  let events = snapshot.events;
  if (!snapshot.atEventId || snapshot.includedEventIds) {
    // A live-snapshot load already applied uptoEventId; a bare snapshot
    // object still needs the cursor applied here.
    if (opts.uptoEventId && snapshot !== null && Array.isArray(source?.events)) {
      const idx = events.findIndex((r) => viewOf(r).eventId === opts.uptoEventId);
      if (idx < 0) throw fail('E_NOT_FOUND', 'Run not available.');
      events = events.slice(0, idx + 1);
    }
  }
  return {
    events,
    runId: snapshot.runId ?? null,
    projectSessionId: snapshot.projectSessionId ?? null,
    opts,
  };
}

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

export async function replayRun(source, second, third) {
  const { events, runId, projectSessionId, opts } = await loadReplaySource(source, second, third);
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
export function replaySummary(replay) {
  const { events: _events, ...summary } = replay;
  return summary;
}

// --- Diff (ids/hashes only, no text bodies).

function normalizeForDiff(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw input();
  if (Array.isArray(value.events)) {
    return { events: value.events,
      stateHash: typeof value.stateHash === 'string' ? value.stateHash : null,
      projectSessionId: value.projectSessionId ?? null };
  }
  const derived = value.final && typeof value.final === 'object' ? value.final : value;
  if (Array.isArray(derived.checkpoints) && Array.isArray(derived.receipts)) {
    // Derived-state fallback: rebuild a pseudo-journal receipt/decision
    // interleaved by checkpoint. Both sides derived the same way stay
    // comparable; hashes are hashes of id-less summaries.
    const events = [];
    derived.checkpoints.forEach((cp, i) => {
      const receipt = derived.receipts.find((r) => r.index === i);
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
      projectSessionId: derived.projectSessionId ?? null };
  }
  throw input();
}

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
  const summarize = (views, from) => views.slice(from).map((v) => ({
    eventId: v.eventId, source: v.source, kind: v.kind ?? null,
  }));
  const changedReceipts = [];
  const decisionChanges = [];
  const overlap = Math.min(entriesA.length, entriesB.length);
  for (let i = common; i < overlap; i += 1) {
    const [ea, eb] = [entriesA[i], entriesB[i]];
    if (ea[5] && eb[5] && JSON.stringify(ea[5]) !== JSON.stringify(eb[5])) {
      changedReceipts.push({ index: i, eventIdA: viewsA[i].eventId, eventIdB: viewsB[i].eventId,
        receiptHashA: hash(ea[5]), receiptHashB: hash(eb[5]) });
    }
    if ((ea[6] || eb[6]) && JSON.stringify(ea[6]) !== JSON.stringify(eb[6])) {
      decisionChanges.push({ index: i, eventIdA: viewsA[i].eventId, eventIdB: viewsB[i].eventId,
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
