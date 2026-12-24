// TIME-TRAVEL slice (§7.4 smallest honest slice): snapshot + rewind + fork +
// deterministic replay over the EXISTING persistent-runs journal. No new
// store, no new persistence format: a snapshot is a pure prefix read of the
// journal, a fork is a new run row whose journal is a remapped copy of a
// prefix, and replay is a pure re-derivation over prefix events. The journal
// stays append-only: "edit and re-run" is fork + a corrective participant
// event (a new decision) on the fork, never a rewrite of history.
//
// Scripted 3-checkpoint mission over temp stores with a fake delegate/hub
// (same shape as missionWorld in run-invariants.test.mjs): real
// persistent-runs + real mission supervisor + counting fake publisher.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createPersistentRuns } from '../src/silka/persistent-runs.mjs';
import { createMissionSupervisor, callFromRuns } from '../src/silka/mission-supervisor.mjs';
import { createRunTools } from '../src/silka/run-connector.mjs';
import { registerDelegationTools } from '../src/silka/delegation-bridge.mjs';
import {
  snapshotRun, forkRun, replayRun, replaySteps, diffRunStates,
} from '../src/silka/run-snapshots.mjs';

const projectSessionId = '00000000-0000-4000-8000-000000000001';
const otherProject = '00000000-0000-4000-8000-000000000003';
const target = { projectSessionId, repo: 'fixture/repo', pr: 11 };
const sha = (value) => createHash('sha256').update(value).digest('hex');

function harness(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-snapshots-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const runsDirectory = path.join(directory, 'runs');
  const deliveryDirectory = path.join(directory, 'delivery');
  fs.mkdirSync(deliveryDirectory, { recursive: true });
  const sessions = new Map(); // sessionId -> {status, turnCount, exitCode}
  const byKey = new Map(); // idempotencyKey -> sessionId
  const comments = new Map();
  let seq = 0;
  let publishCalls = 0;
  const publisher = {
    comments,
    get publishCalls() { return publishCalls; },
    checkTarget: async () => {},
    find: async (body) => comments.get(body),
    publish: async (body) => {
      publishCalls += 1;
      assert.ok(!comments.has(body), 'must not duplicate a comment: ' + body);
      const id = 100 + comments.size + 1;
      comments.set(body, id);
      return id;
    },
  };
  const makeRuns = (actor = 'fixture', authorizeProject = projectSessionId) => createPersistentRuns({
    directory: runsDirectory, completionTarget: target, actor,
    authorize(id) {
      if (id !== authorizeProject) throw Object.assign(new Error('unavailable'), { code: 'E_NOT_FOUND' });
    },
    findRackSession: (_id, key) => byKey.get(key) ?? null,
    observe: async (_pid, sid) => {
      const s = sessions.get(sid);
      if (!s) return { sessionId: sid, status: 'unavailable' };
      const terminal = ['completed', 'failed', 'cancelled'].includes(s.status);
      return { sessionId: sid, turn: s.turnCount ?? 1, status: s.status,
        ...(terminal ? { evidence: { observed: { exitCode: s.exitCode ?? 0 } } } : {}) };
    },
  });
  function fakeDelegate(args, beforeLaunch) {
    beforeLaunch?.();
    const existing = byKey.get(args.idempotencyKey);
    if (existing) return { sessionId: existing, reused: true };
    seq += 1;
    const sessionId = 'snap-session-' + seq;
    sessions.set(sessionId, { status: 'running', turnCount: 1, exitCode: 0 });
    byKey.set(args.idempotencyKey, sessionId);
    return { sessionId };
  }
  const call = async (name, args) => {
    const runs = makeRuns();
    if (name === 'silka_run_followups') return runs.followups(args);
    if (name === 'silka_run_observe') return runs.observe(args);
    if (name === 'silka_run_inbox') return runs.inbox(args);
    if (name === 'silka_run_evidence') return runs.evidence(args);
    throw Object.assign(new Error('unexpected call ' + name), { code: 'E_INPUT' });
  };
  const checkpointsFor = (_runId, n = 3) => Array.from({ length: n }, (_, i) => ({
    workspace: 'sample-api', role: 'implement', access: 'workspace-write',
    task: `Checkpoint ${i + 1} task.`, acceptance: `Checkpoint ${i + 1} acceptance.`,
  }));
  const cpKey = (runId, i) => `mission:${runId}:cp:${i}`;
  const makeSup = (runId, overrides = {}) => createMissionSupervisor({
    projectSessionId, runId, checkpoints: checkpointsFor(runId), target,
    directory: deliveryDirectory, call, delegate: fakeDelegate,
    reserveDelegation: (id, pid, key) => makeRuns().reserveDelegation(id, pid, key),
    publisher, verify: async () => true, ...overrides,
  });
  const completeSession = (sessionId, { status = 'completed', exitCode = 0 } = {}) => {
    const s = sessions.get(sessionId);
    assert.ok(s, 'unknown session ' + sessionId);
    s.status = status;
    s.exitCode = exitCode;
  };
  const sessionFor = (runId, i) => byKey.get(cpKey(runId, i));
  const inboxOf = (runId, runs = makeRuns()) => runs.inbox({ runId, limit: 100 }).items;
  const receiptsOf = (runId, runs) => inboxOf(runId, runs).filter((x) => x.source === 'runtime');
  const decisionFor = (runId, receiptEventId, i, criterion, runs = makeRuns()) => runs.acceptDecision({
    runId, eventId: receiptEventId, commentId: 9000 + i,
    draftSha256: sha('draft:' + receiptEventId + ':' + (criterion ?? i)),
    criterion: criterion ?? `Accept checkpoint ${i + 1}.`,
  });
  // Store-level advance of one checkpoint on any run (the steps a supervisor
  // delegate pass performs: reserve -> delegate -> finish -> observe), used
  // to advance forks independently of the source run.
  const advanceCheckpoint = async (runId, index, { status = 'completed', exitCode = 0 } = {}, runs = makeRuns()) => {
    const launched = fakeDelegate(
      { idempotencyKey: cpKey(runId, index) },
      () => runs.reserveDelegation(runId, projectSessionId, cpKey(runId, index)));
    const sid = launched.sessionId;
    completeSession(sid, { status, exitCode });
    const seen = await runs.observe({ runId, projectSessionId, sessionId: sid, turn: 1 });
    assert.equal(seen.state, 'terminal', `advance cp${index} on ${runId}`);
    return seen.eventId;
  };
  const readDb = () => JSON.parse(fs.readFileSync(path.join(runsDirectory, 'runs.json'), 'utf8'));
  const dbBytes = () => fs.readFileSync(path.join(runsDirectory, 'runs.json'), 'utf8');

  // Drive the source mission through cp0 delegate+publish (receipt0 durable
  // and published, no decision yet).
  async function driveToReceipt0(runId) {
    const sup = makeSup(runId);
    assert.equal((await sup.pass()).action, 'delegate');
    completeSession(sessionFor(runId, 0));
    assert.equal((await sup.pass()).state, 'published');
    return receiptsOf(runId)[0].eventId;
  }
  // Drive the full 3-checkpoint mission to complete. Journal becomes
  // [receipt0, decision0, receipt1, decision1, receipt2].
  async function driveFullMission(runId) {
    const receipt0 = await driveToReceipt0(runId);
    assert.equal((await makeSup(runId).pass()).state, 'waiting-decision');
    decisionFor(runId, receipt0, 0);
    assert.equal((await makeSup(runId).pass()).action, 'delegate');
    completeSession(sessionFor(runId, 1));
    assert.equal((await makeSup(runId).pass()).state, 'published');
    const receipt1 = receiptsOf(runId)[1].eventId;
    decisionFor(runId, receipt1, 1);
    assert.equal((await makeSup(runId).pass()).action, 'delegate');
    completeSession(sessionFor(runId, 2));
    assert.equal((await makeSup(runId).pass()).state, 'published');
    assert.equal((await makeSup(runId).pass()).state, 'complete');
    return { receipt0, receipt1 };
  }
  return {
    directory, runsDirectory, deliveryDirectory, sessions, byKey, publisher,
    makeRuns, fakeDelegate, call, checkpointsFor, cpKey, makeSup,
    completeSession, sessionFor, inboxOf, receiptsOf, decisionFor,
    advanceCheckpoint, readDb, dbBytes, driveToReceipt0, driveFullMission,
  };
}

test('T1 prefix property: snapshot@k is exactly the journal prefix and prefix replay reproduces its stateHash', async (t) => {
  const h = harness(t);
  const runs = h.makeRuns();
  const { runId } = runs.open({ projectSessionId });
  await h.driveFullMission(runId);
  const items = h.inboxOf(runId);
  assert.deepEqual(items.map((x) => x.source), ['runtime', 'participant', 'runtime', 'participant', 'runtime']);

  // Every cursor (including ends) — stronger than the sampled random k.
  for (let k = 0; k < items.length; k += 1) {
    const at = items[k].eventId;
    const snap = snapshotRun(h.makeRuns(), runId, at);
    assert.equal(snap.runId, runId);
    assert.equal(snap.projectSessionId, projectSessionId);
    assert.equal(snap.atEventId, at);
    assert.deepEqual(snap.includedEventIds, items.slice(0, k + 1).map((x) => x.eventId), `k=${k}`);
    assert.deepEqual(snap.events.map((e) => e.view.eventId), snap.includedEventIds, `k=${k}: full records in journal order`);
    assert.equal(snap.events.length, k + 1);
    assert.match(snap.stateHash, /^[0-9a-f]{64}$/);
    assert.ok(snap.capturedAt);

    // Core property: replaying the live run up to k (fresh instance) derives
    // exactly the snapshot state.
    const replayed = await replayRun({ runs: h.makeRuns(), runId }, { uptoEventId: at, checkpointCount: 3 });
    assert.equal(replayed.final.stateHash, snap.stateHash, `k=${k}`);
    assert.equal(replayed.atEventId, at);
    assert.equal(replayed.steps.length, k + 1);
    assert.equal(replayed.steps[k].stateHash, snap.stateHash);
    assert.equal(replayed.final.eventCount, k + 1);
  }

  // Default cursor is the head; an empty run snapshots to an empty prefix.
  const head = snapshotRun(runs, runId);
  assert.equal(head.atEventId, items[items.length - 1].eventId);
  assert.equal(head.includedEventIds.length, items.length);
  const { runId: emptyId } = runs.open({ projectSessionId });
  const empty = snapshotRun(runs, emptyId);
  assert.equal(empty.atEventId, null);
  assert.deepEqual(empty.includedEventIds, []);
  assert.deepEqual(empty.events, []);
  const emptyReplay = await replayRun(empty);
  assert.equal(emptyReplay.final.stateHash, empty.stateHash);
  assert.deepEqual(emptyReplay.steps, []);

  // A cursor outside the run reports unavailable, like run reads.
  assert.throws(() => snapshotRun(runs, runId, '00000000-0000-4000-8000-0000000000aa'), { code: 'E_NOT_FOUND' });
});

test('T2 fork independence: remapped prefix copy, provenance, hash equality with source prefix, source untouched; fork of fork', async (t) => {
  const h = harness(t);
  const runs = h.makeRuns();
  const { runId } = runs.open({ projectSessionId });
  const receipt0 = await h.driveToReceipt0(runId);
  const dec0 = h.decisionFor(runId, receipt0, 0);
  const sourceAtDec0 = snapshotRun(runs, runId, dec0.eventId);
  const sourceIds = h.inboxOf(runId).map((x) => x.eventId);
  assert.equal(sourceIds.length, 2);

  const fork = forkRun(runs, runId, dec0.eventId);
  const forkId = fork.runId;
  assert.notEqual(forkId, runId);
  assert.equal(fork.sourceRunId, runId);
  assert.equal(fork.atEventId, dec0.eventId);
  assert.deepEqual(fork.forkedFrom, {
    runId, eventId: dec0.eventId, stateHash: sourceAtDec0.stateHash,
    at: fork.forkedFrom.at, eventCount: 2,
  });

  const forkSnap = snapshotRun(runs, forkId);
  // Fork ids are globally remapped (no eventId collision with the source,
  // so evidence/decision lookups stay unambiguous), while the canonical
  // projection is run-id independent: same prefix, same stateHash.
  assert.equal(forkSnap.includedEventIds.length, 2);
  for (const id of forkSnap.includedEventIds) assert.ok(!sourceIds.includes(id), 'fork event ids remapped');
  assert.equal(forkSnap.stateHash, sourceAtDec0.stateHash);
  assert.deepEqual(forkSnap.forkedFrom, fork.forkedFrom);
  assert.equal(forkSnap.events[1].view.replyTo, forkSnap.includedEventIds[0], 'replyTo remapped inside the fork');
  assert.ok(forkSnap.events[1].view.decision, 'decision copied');

  // Advancing the fork (delegate+receipt via fakes) leaves the source alone.
  const forkReceipt1 = await h.advanceCheckpoint(forkId, 1);
  assert.deepEqual(h.inboxOf(runId).map((x) => x.eventId), sourceIds, 'source journal unchanged');
  assert.equal(snapshotRun(runs, runId).stateHash, sourceAtDec0.stateHash, 'source hash unchanged');
  assert.equal(h.inboxOf(forkId).length, 3);
  assert.equal(h.inboxOf(forkId)[2].eventId, forkReceipt1);

  // Fork of a fork works and carries its own provenance.
  const fork2 = forkRun(runs, forkId, forkReceipt1);
  const fork2Snap = snapshotRun(runs, fork2.runId);
  assert.equal(fork2.forkedFrom.runId, forkId);
  assert.equal(fork2.forkedFrom.eventId, forkReceipt1);
  assert.equal(fork2Snap.stateHash, snapshotRun(runs, forkId, forkReceipt1).stateHash);
  runs.send({ runId: fork2.runId, text: 'fork2 only note' });
  assert.equal(h.inboxOf(forkId).length, 3, 'fork-of-fork writes do not touch its source fork');
  assert.equal(h.inboxOf(fork2.runId).length, 4);
});

test('T3 replay determinism: same snapshot twice and JSON round-trip give identical steps; live replay mutates nothing', async (t) => {
  const h = harness(t);
  const runs = h.makeRuns();
  const { runId } = runs.open({ projectSessionId });
  const receipt0 = await h.driveToReceipt0(runId);
  h.decisionFor(runId, receipt0, 0);
  assert.equal((await h.makeSup(runId).pass()).action, 'delegate');
  h.completeSession(h.sessionFor(runId, 1));
  assert.equal((await h.makeSup(runId).pass()).state, 'published');
  const receipt1 = h.receiptsOf(runId)[1].eventId;
  const snap = snapshotRun(runs, runId, receipt1);

  const a = await replayRun(snap, { checkpointCount: 3 });
  const b = await replayRun(snap, { checkpointCount: 3 });
  assert.deepEqual(a.steps, b.steps);
  assert.deepEqual(a.final, b.final);

  // A JSON-roundtripped snapshot (another machine/process, no store) replays
  // identically — the snapshot carries its events.
  const jsonSnap = JSON.parse(JSON.stringify(snap));
  const fromJson = await replayRun(jsonSnap, { checkpointCount: 3 });
  assert.deepEqual(fromJson.steps, a.steps);
  assert.deepEqual(fromJson.final, a.final);

  // Streaming form yields the same sequence, and onStep sees each step.
  const streamed = [];
  for await (const step of replaySteps(jsonSnap, { checkpointCount: 3 })) streamed.push(step);
  assert.deepEqual(streamed, a.steps);

  // Live replay is read-only: journal bytes identical before/after.
  const before = h.dbBytes();
  const live = await replayRun(h.makeRuns(), runId, { uptoEventId: receipt1, checkpointCount: 3 });
  assert.equal(h.dbBytes(), before, 'live replay must not mutate the store');
  assert.deepEqual(live.steps, a.steps);
  assert.equal(live.final.stateHash, snap.stateHash);
});

test('T4 diff: two forks diverging after k report exactly the divergent ids/receipts/decisions, no text leakage', async (t) => {
  const h = harness(t);
  const runs = h.makeRuns();
  const { runId } = runs.open({ projectSessionId });
  const receipt0 = await h.driveToReceipt0(runId);
  const dec0 = h.decisionFor(runId, receipt0, 0);

  const forkA = forkRun(runs, runId, dec0.eventId);
  const forkB = forkRun(runs, runId, dec0.eventId);
  const receiptA = await h.advanceCheckpoint(forkA.runId, 1, { status: 'completed', exitCode: 0 });
  const receiptB = await h.advanceCheckpoint(forkB.runId, 1, { status: 'completed', exitCode: 1 });
  const decA = h.decisionFor(forkA.runId, receiptA, 1, 'Accept variant A criterion SECRET-A');
  const decB = h.decisionFor(forkB.runId, receiptB, 1, 'Accept variant B criterion SECRET-B');

  const snapA = snapshotRun(runs, forkA.runId);
  const snapB = snapshotRun(runs, forkB.runId);
  const diff = diffRunStates(snapA, snapB);
  assert.equal(diff.stateHashA, snapA.stateHash);
  assert.equal(diff.stateHashB, snapB.stateHash);
  assert.notEqual(diff.stateHashA, diff.stateHashB);
  assert.equal(diff.commonPrefixLength, 2, 'shared prefix recognized despite remapped fork ids');
  assert.deepEqual(diff.addedEvents.onlyInA.map((e) => e.eventId), [receiptA, decA.eventId]);
  assert.deepEqual(diff.addedEvents.onlyInB.map((e) => e.eventId), [receiptB, decB.eventId]);
  assert.deepEqual(diff.addedEvents.onlyInA.map((e) => [e.source, e.kind]), [['runtime', null], ['participant', null]]);
  assert.equal(diff.changedReceipts.length, 1);
  assert.equal(diff.changedReceipts[0].index, 2);
  assert.equal(diff.changedReceipts[0].eventIdA, receiptA);
  assert.equal(diff.changedReceipts[0].eventIdB, receiptB);
  assert.notEqual(diff.changedReceipts[0].receiptHashA, diff.changedReceipts[0].receiptHashB);
  assert.equal(diff.decisionChanges.length, 1);
  assert.equal(diff.decisionChanges[0].index, 3);
  assert.equal(diff.decisionChanges[0].eventIdA, decA.eventId);
  assert.equal(diff.decisionChanges[0].eventIdB, decB.eventId);
  assert.notEqual(diff.decisionChanges[0].decisionHashA, diff.decisionChanges[0].decisionHashB);

  // Ids/hashes only: no criterion or receipt text anywhere in the diff.
  const serialized = JSON.stringify(diff);
  assert.ok(!serialized.includes('SECRET-A') && !serialized.includes('SECRET-B'));
  assert.ok(!serialized.includes('Accept variant'));

  // Identical snapshots diff empty; prefix-vs-full reports only the tail.
  const self = diffRunStates(snapA, snapA);
  assert.equal(self.commonPrefixLength, 4);
  assert.deepEqual(self.addedEvents, { onlyInA: [], onlyInB: [] });
  const prefixSnap = snapshotRun(runs, forkA.runId, receiptA);
  const tail = diffRunStates(prefixSnap, snapA);
  assert.equal(tail.commonPrefixLength, 3);
  assert.deepEqual(tail.addedEvents.onlyInA, []);
  assert.deepEqual(tail.addedEvents.onlyInB.map((e) => e.eventId), [decA.eventId]);
});

test('T5 corrective fork: fork at receipt + corrective participant events settle cp0 on the fork only, next action diverges from the original', async (t) => {
  const h = harness(t);
  const runs = h.makeRuns();
  const { runId } = runs.open({ projectSessionId });
  const receipt0 = await h.driveToReceipt0(runId);

  // Original run at the fork point: published, waiting for a decision.
  const peekOrig = await h.makeSup(runId).peek();
  assert.equal(peekOrig.state, 'waiting-decision');
  assert.equal(peekOrig.action, 'noop');
  assert.equal(peekOrig.checkpointIndex, 0);
  const replayOrig = await replayRun({ runs, runId }, { uptoEventId: receipt0, checkpointCount: 3 });
  assert.deepEqual(
    [replayOrig.final.nextAction.action, replayOrig.final.nextAction.state, replayOrig.final.nextAction.checkpointIndex],
    ['noop', 'waiting-decision', 0]);

  // Fork at the receipt, then append corrective participant events through
  // the EXISTING send/decision paths. The journal is append-only: there is
  // no replaceEventText/edit-history operation in this slice or in the store.
  const fork = forkRun(runs, runId, receipt0);
  const forkId = fork.runId;
  const forkReceipt0 = snapshotRun(runs, forkId).atEventId;
  const note = runs.send({
    runId: forkId, to: 'coordinator', replyTo: forkReceipt0,
    text: 'CORRECTIVE-NOTE: do not accept checkpoint 1 as planned; redo it with the revised brief.',
  });
  assert.ok(note.eventId);
  // A plain participant note is recorded but does NOT settle a checkpoint:
  // only a decision event does (the supervisor counts decisions, not sends).
  // This honesty boundary is part of the design, asserted here.
  const afterNote = await replayRun({ runs, runId: forkId }, { checkpointCount: 3 });
  assert.equal(afterNote.final.nextAction.state, 'waiting-decision');
  assert.deepEqual(afterNote.final.pendingParticipantEvents.map((p) => p.eventId), [note.eventId]);

  // The corrective DECISION (a participant event via acceptDecision) settles
  // cp0 on the fork; the predicted supervisor next action becomes delegate
  // cp1, while the original run still waits for its decision.
  const corrective = h.decisionFor(forkId, forkReceipt0, 0,
    'Corrective acceptance: redo checkpoint 1 with the revised brief.');
  const replayFork = await replayRun({ runs, runId: forkId }, { checkpointCount: 3 });
  assert.equal(replayFork.final.checkpoints[0].status, 'settled');
  assert.equal(replayFork.final.checkpoints[0].decisionEventId, corrective.eventId);
  assert.deepEqual(
    [replayFork.final.nextAction.action, replayFork.final.nextAction.state, replayFork.final.nextAction.checkpointIndex],
    ['delegate', 'advanced', 1]);
  assert.notEqual(replayFork.final.nextAction.action, replayOrig.final.nextAction.action);

  // Continuing the fork (reserve+delegate+receipt through existing paths)
  // creates checkpoint 1 work only on the fork; the original is untouched.
  const forkReceipt1 = await h.advanceCheckpoint(forkId, 1);
  assert.ok(forkReceipt1);
  assert.equal(h.inboxOf(runId).length, 1, 'original run still holds only receipt0');
  assert.equal(h.receiptsOf(runId).length, 1);
  assert.ok(h.sessionFor(forkId, 1), 'fork checkpoint 1 delegated under the fork idempotency key');
  assert.equal(h.sessionFor(runId, 1), undefined, 'original checkpoint 1 never delegated');
});

test('T5b a pending verify leaves the last checkpoint waiting; a replay without evidence stays as it was', async (t) => {
  const h = harness(t);
  const runs = h.makeRuns();
  const { runId } = runs.open({ projectSessionId });
  await h.driveToReceipt0(runId);
  const waiting = await replayRun({ runs, runId }, { checkpointCount: 1,
    verify: () => ({ passed: false, pending: true, reason: 'nobody has checked it' }) });
  assert.equal(waiting.final.checkpoints[0].status, 'waiting-verification');
  assert.equal(waiting.final.settledCount, 0);
  assert.deepEqual(waiting.final.nextAction, { action: 'noop', state: 'waiting-verification',
    checkpointIndex: 0, reason: 'nobody has checked it' });
  // silka_run_replay has no evidence to read, and its output schema lists the statuses.
  const plain = await replayRun({ runs, runId }, { checkpointCount: 1 });
  assert.equal(plain.final.checkpoints[0].status, 'needs-correction');
});

test('T6 fork authorization: coordinator tier, grants carried to the fork, foreign project unavailable with zero writes', async (t) => {
  const h = harness(t);
  const alice = h.makeRuns('alice');
  const { runId } = alice.open({ projectSessionId });
  const receipt0 = await h.driveToReceipt0(runId);

  // Legacy mode (no grants): any project-authorized participant may fork —
  // the transitional rule every other action follows.
  const bobLegacy = h.makeRuns('bob');
  assert.ok(forkRun(bobLegacy, runId, receipt0).runId);

  // Enforced mode: first grant seeds alice as owner (multiplayer matrix).
  alice.grantRun({ runId, participantId: 'bob', role: 'viewer' });
  alice.grantRun({ runId, participantId: 'carol', role: 'editor' });
  alice.grantRun({ runId, participantId: 'dave', role: 'coordinator' });
  const bob = h.makeRuns('bob');
  const carol = h.makeRuns('carol');
  const dave = h.makeRuns('dave');

  // Snapshot reads need no role (viewer included), like inbox/evidence.
  assert.equal(snapshotRun(bob, runId).runId, runId);

  // Fork is a coordinator action (mission-shaping write), not editor/viewer.
  // Denials write nothing.
  for (const [who, runs] of [['bob', bob], ['carol', carol]]) {
    const before = h.dbBytes();
    const runsBefore = Object.keys(h.readDb().runs).length;
    assert.throws(() => forkRun(runs, runId, receipt0), { code: 'E_FORBIDDEN' }, who);
    assert.equal(h.dbBytes(), before, `${who} denied fork must write nothing`);
    assert.equal(Object.keys(h.readDb().runs).length, runsBefore);
  }

  // Coordinator forks; grants are carried onto the fork (same roles), the
  // source holder (none here) is not transferred, and a decision for the
  // copied receipt can be accepted on the fork with remapped ids.
  const fork = forkRun(dave, runId, receipt0);
  const forkSnap = snapshotRun(dave, fork.runId);
  assert.deepEqual(
    dave.listGrants({ runId: fork.runId }).grants.map((g) => [g.participantId, g.role]).sort(),
    [['alice', 'owner'], ['bob', 'viewer'], ['carol', 'editor'], ['dave', 'coordinator']]);
  assert.equal(dave.listGrants({ runId: fork.runId }).holder.holderId, null);
  assert.throws(() => bob.send({ runId: fork.runId, text: 'viewer on fork' }), { code: 'E_FORBIDDEN' });
  const accepted = dave.acceptDecision({
    runId: fork.runId, eventId: forkSnap.atEventId, commentId: 9200,
    draftSha256: sha('fork-decision'), criterion: 'Accept copied receipt on the fork.',
  });
  assert.equal(accepted.accepted, true);

  // Foreign project: snapshot and fork report unavailable, zero writes.
  const foreign = h.makeRuns('mallory', otherProject);
  const before = h.dbBytes();
  assert.throws(() => snapshotRun(foreign, runId), { code: 'E_NOT_FOUND' });
  assert.throws(() => forkRun(foreign, runId, receipt0), { code: 'E_NOT_FOUND' });
  assert.equal(h.dbBytes(), before, 'foreign fork must write nothing');
});

test('T7 MCP/bridge exposure: snapshot/fork/replay/diff are closed contract tools reaching the store', async (t) => {
  // TRIAGE-A2-FLAGS per-test opt-in: snapshot tools are default-off in
  // the connector (callFromRuns library routes above stay ungated); the
  // connector off state is proven in test/feature-flags.test.mjs.
  const previousSnapshotsFlag = process.env.SILKA_RUN_SNAPSHOTS;
  process.env.SILKA_RUN_SNAPSHOTS = '1';
  t.after(() => {
    if (previousSnapshotsFlag === undefined) delete process.env.SILKA_RUN_SNAPSHOTS;
    else process.env.SILKA_RUN_SNAPSHOTS = previousSnapshotsFlag;
  });
  const h = harness(t);
  // Supervisor bridge routes (callFromRuns) expose the same four tools.
  const runs = h.makeRuns();
  const { runId } = runs.open({ projectSessionId });
  const receipt0 = await h.driveToReceipt0(runId);
  const call = callFromRuns(runs);
  const snap = await call('silka_run_snapshot', { runId, eventId: receipt0 });
  assert.equal(snap.stateHash, snapshotRun(runs, runId, receipt0).stateHash);
  const forked = await call('silka_run_fork', { sourceRunId: runId, atEventId: receipt0 });
  assert.equal(snapshotRun(runs, forked.runId).forkedFrom.runId, runId);
  const replayed = await call('silka_run_replay', { runId, checkpointCount: 3 });
  assert.equal(replayed.stateHash, snapshotRun(runs, runId).stateHash);
  assert.equal(Object.hasOwn(replayed, 'events'), false, 'MCP replay never ships event texts back');
  const diffed = await call('silka_run_diff', { runIdA: runId, runIdB: forked.runId });
  assert.equal(diffed.commonPrefixLength, 1);
  assert.deepEqual(diffed.addedEvents, { onlyInA: [], onlyInB: [] });

  // The delegation bridge lists the four tools with closed schemas and
  // serves them over structuredContent (temp SILKA_CONFIG_DIR via setup-env).
  const fakeProjects = {
    requireProject(id) {
      if (id !== projectSessionId) throw Object.assign(new Error('unavailable'), { code: 'E_NOT_FOUND' });
      return { id, root: h.directory };
    },
    delegation: () => ({
      async observeRuntime() { throw Object.assign(new Error('unused'), { code: 'E_POLICY' }); },
    }),
  };
  const schema = (name, description, properties, required = Object.keys(properties)) => ({
    name, description, inputSchema: { type: 'object', properties, required, additionalProperties: false },
  });
  const runTools = createRunTools({
    settings: {}, projects: fakeProjects, ensureReady: async () => {}, connectorId: 'fixture',
    schema,
    projectSessionIdProp: { type: 'string', pattern: '^[0-9a-f-]{36}$' },
    sessionIdProp: { type: 'string', pattern: '^[A-Za-z0-9_-]{8,128}$' },
  });
  for (const name of ['silka_run_snapshot', 'silka_run_fork', 'silka_run_replay', 'silka_run_diff']) {
    assert.ok(runTools.actions.has(name), name + ' bound in connector');
  }
  const unused = async () => { throw Object.assign(new Error('unused'), { code: 'E_POLICY' }); };
  const server = new Server({ name: 'silka-test', version: '0.0.0' }, { capabilities: { tools: {} } });
  registerDelegationTools(server, { delegate: unused, status: unused, send: unused }, null, runTools);
  const client = new Client({ name: 'snapshot-test-client', version: '0.0.0' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  await client.connect(b);
  t.after(async () => { await client.close(); await server.close(); });
  const listed = (await client.listTools()).tools;
  for (const name of ['silka_run_snapshot', 'silka_run_fork', 'silka_run_replay', 'silka_run_diff']) {
    const tool = listed.find((x) => x.name === name);
    assert.ok(tool, name + ' listed');
    assert.equal(tool.inputSchema.additionalProperties, false, name + ' closed input');
  }
  const callTool = async (name, args) => {
    const response = await client.callTool({ name, arguments: args });
    assert.equal(Boolean(response.isError), false, `${name}: ${JSON.stringify(response)}`);
    return response.structuredContent;
  };
  const opened = await callTool('silka_run_open', { projectSessionId });
  const sent = await callTool('silka_run_send', { runId: opened.runId, text: 'bridge note' });
  const snapOut = await callTool('silka_run_snapshot', { runId: opened.runId });
  assert.equal(snapOut.atEventId, sent.eventId);
  assert.equal(snapOut.includedEventIds.length, 1);
  const forkOut = await callTool('silka_run_fork', { sourceRunId: opened.runId, atEventId: sent.eventId });
  assert.equal(forkOut.forkedFrom.runId, opened.runId);
  const replayOut = await callTool('silka_run_replay', { runId: forkOut.runId, checkpointCount: 3 });
  assert.equal(replayOut.stateHash, forkOut.stateHash);
  assert.equal(Object.hasOwn(replayOut, 'events'), false);
  const diffOut = await callTool('silka_run_diff', { runIdA: opened.runId, runIdB: forkOut.runId });
  assert.equal(diffOut.stateHashA, diffOut.stateHashB);
  assert.equal(diffOut.commonPrefixLength, 1);
});
