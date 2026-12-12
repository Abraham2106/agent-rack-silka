// DISTRIBUTED-RACK slice (§7.13 smallest honest slice): a run journal is
// EXPORTED from node A, IMPORTED on node B (fresh store), continued there by
// the supervisor/scheduler derivation, and merged back — single writer by
// (writerNodeId, writeEpoch) CAS, split-brain failing CLOSED. Two temp store
// dirs simulate two machines; the hub session registry + GitHub comment
// corpus are shared fakes (that is the remote system both machines talk to),
// delivery claim dirs stay per-node. No network, no real hub.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createPersistentRuns } from '../src/silka/persistent-runs.mjs';
import { createMissionSupervisor } from '../src/silka/mission-supervisor.mjs';
import { stateHashForEvents, replayRun } from '../src/silka/run-snapshots.mjs';
import { createMemoryTelemetrySink } from '../src/silka/telemetry.mjs';
import { exportRun, importRun, failoverRun } from '../src/silka/run-sync.mjs';
import { runSyncCommand } from '../src/silka/run-sync-command.mjs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { registerDelegationTools } from '../src/silka/delegation-bridge.mjs';
import { createRunTools } from '../src/silka/run-connector.mjs';

const projectSessionId = '00000000-0000-4000-8000-000000000001';
const wrongProject = '00000000-0000-4000-8000-000000000003';
const target = { projectSessionId, repo: 'fixture/repo', pr: 11 };
const sha = (value) => createHash('sha256').update(value).digest('hex');
const eventsHashOf = (events) => sha(JSON.stringify(events));

// Two-node mission harness: REAL persistent-runs stores + REAL supervisor +
// REAL runFollowupPass publish machinery; fake delegate (counts creates per
// node+key), fake hub sessions and counting fake publisher.
function harness(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-runsync-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dirs = {
    a: path.join(root, 'node-a'), b: path.join(root, 'node-b'), c: path.join(root, 'node-c'),
  };
  const delivery = { a: path.join(root, 'delivery-a'), b: path.join(root, 'delivery-b'), c: path.join(root, 'delivery-c') };
  for (const d of [...Object.values(delivery)]) fs.mkdirSync(d, { recursive: true });
  let clockMs = Date.parse('2026-01-01T00:00:00.000Z');
  const now = () => new Date(clockMs).toISOString();
  const sessions = new Map(); // hub sessionId -> {status, turn} (shared hub)
  const sessionByKey = new Map(); // idempotencyKey -> sessionId (shared registry)
  const artifacts = new Map();
  const creates = []; // {node, key, sessionId}
  let sessionCounter = 0;
  const sinks = { a: createMemoryTelemetrySink(), b: createMemoryTelemetrySink(), c: createMemoryTelemetrySink() };

  const makeRuns = (node, actor = 'alice', project = projectSessionId) => createPersistentRuns({
    directory: dirs[node], nodeId: `node-${node}`, actor, now, telemetry: sinks[node],
    completionTarget: target,
    authorize(id) { if (id !== project) throw Object.assign(new Error('unavailable'), { code: 'E_NOT_FOUND' }); },
    findRackSession: (_id, key) => sessionByKey.get(key) ?? null,
    async observe(_id, sid) {
      const s = sessions.get(sid);
      return { sessionId: sid, turn: s?.turn ?? 1, status: s?.status ?? 'completed', evidence: { observed: { exitCode: 0 } } };
    },
  });
  const comments = new Map();
  let publishCalls = 0;
  const publisher = {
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
  const checkpoints = Array.from({ length: 3 }, (_, i) => ({
    workspace: 'sample-api', role: 'implement', access: 'workspace-write',
    task: 'Mission checkpoint ' + (i + 1) + ' task.', acceptance: 'Checkpoint ' + (i + 1) + ' acceptance.',
  }));
  const verify = async ({ evidence }) => {
    const artifact = artifacts.get(evidence.execution.binding.sessionId);
    return evidence.execution.status === 'completed' && evidence.execution.exitCode === 0
      && typeof artifact === 'string' && /^[a-f0-9]{64}$/.test(artifact);
  };
  const makeDelegate = (node) => async (fields, beforeLaunch) => {
    if (beforeLaunch) await beforeLaunch();
    sessionCounter += 1;
    const sessionId = `session-${node}-${sessionCounter}`;
    sessionByKey.set(fields.idempotencyKey, sessionId);
    sessions.set(sessionId, { status: 'running', turn: 1 });
    creates.push({ node, key: fields.idempotencyKey, sessionId });
    return { sessionId };
  };
  const makeSup = (node, runId, actor) => {
    const runs = makeRuns(node, actor);
    return createMissionSupervisor({
      projectSessionId, runId, checkpoints, target, directory: delivery[node], runs,
      delegate: makeDelegate(node),
      reserveDelegation: (id, pid, key) => runs.reserveDelegation(id, pid, key),
      publisher, verify, nodeId: `node-${node}`, now,
    });
  };
  const sessionForKey = (runId, i) => sessionByKey.get(`mission:${runId}:cp:${i}`);
  const completeCheckpoint = (runId, i) => {
    const sid = sessionForKey(runId, i);
    assert.ok(sid, 'checkpoint ' + i + ' was not delegated yet');
    artifacts.set(sid, sha('artifact-' + sid));
    sessions.get(sid).status = 'completed';
  };
  const decisionFor = (runs, runId, receiptEventId, i) => runs.acceptDecision({
    runId, eventId: receiptEventId, commentId: 9000 + i, draftSha256: sha('draft-' + i),
    criterion: 'Accept checkpoint ' + (i + 1) + '.',
  });
  const createsFor = (node, key) => creates.filter((c) => c.node === node && (!key || c.key === key)).length;
  return {
    root, dirs, delivery, sinks, now, advance: (ms) => { clockMs += ms; },
    makeRuns, makeSup, publisher, creates, createsFor, completeCheckpoint, decisionFor, sessionForKey,
    checkpoints, storeFile: (node) => path.join(dirs[node], 'runs.json'),
    storeBytes: (node) => fs.readFileSync(path.join(dirs[node], 'runs.json')),
  };
}

test('T1 roundtrip: A advances 2 checkpoints, export/import to fresh B, failover, B continues checkpoint 3 exactly once', async (t) => {
  const h = harness(t);
  const aRuns = h.makeRuns('a');
  const { runId } = aRuns.open({ projectSessionId });
  assert.deepEqual(aRuns.writerState({ runId }), {
    runId, projectSessionId, writerNodeId: 'node-a', writeEpoch: 0, nodeId: 'node-a', isLocalWriter: true,
  });

  const supA = h.makeSup('a', runId);
  assert.equal((await supA.pass()).state, 'waiting-worker'); // delegate cp0
  h.completeCheckpoint(runId, 0);
  assert.equal((await supA.pass()).state, 'published');
  const receipt1 = aRuns.inbox({ runId, limit: 100 }).items.find((i) => i.source === 'runtime').eventId;
  assert.equal(h.decisionFor(aRuns, runId, receipt1, 0).alreadyAccepted, false);
  assert.equal((await supA.pass()).state, 'advanced'); // delegate cp1
  h.completeCheckpoint(runId, 1);
  assert.equal((await supA.pass()).state, 'published');
  const receipt2 = aRuns.inbox({ runId, limit: 100 }).items.filter((i) => i.source === 'runtime')[1].eventId;
  assert.equal(h.decisionFor(aRuns, runId, receipt2, 1).alreadyAccepted, false);
  assert.equal(h.publisher.publishCalls, 2);
  assert.equal(h.createsFor('a'), 2);

  const exportSink = createMemoryTelemetrySink();
  const packet = exportRun(aRuns, runId, { nodeId: 'node-a', telemetry: exportSink, deliveryDirectory: h.delivery.a, now: h.now });
  assert.equal(packet.kind, 'silka-run-sync');
  assert.equal(packet.schemaVersion, 1);
  assert.equal(packet.sync.nodeId, 'node-a');
  assert.equal(packet.sync.writerNodeId, 'node-a');
  assert.equal(packet.sync.writeEpoch, 0);
  assert.equal(packet.sync.fromEventId, packet.atEventId);
  assert.equal(packet.stateHash, packet.sync.stateHash);
  assert.equal(packet.sync.eventsHash, eventsHashOf(packet.events));
  assert.equal(packet.events.length, 4);
  assert.equal(packet.delivery.length, 2, 'both published receipts carry delivery claims');
  assert.ok(exportSink.events.some((e) => e.name === 'sync.exported' && e.runId === runId));

  // Fresh B: import does NOT confer writer; B supervisor is held until failover.
  const bRuns = h.makeRuns('b', 'alice');
  const importSink = createMemoryTelemetrySink();
  const imported = importRun(bRuns, packet, { nodeId: 'node-b', telemetry: importSink, deliveryDirectory: h.delivery.b, now: h.now });
  assert.equal(imported.fresh, true);
  assert.equal(imported.appendedCount, 4);
  assert.equal(imported.alreadyImported, false);
  assert.equal(imported.stateHash, packet.stateHash);
  assert.equal(imported.writerNodeId, 'node-a');
  assert.equal(imported.writeEpoch, 0);
  assert.equal(importSink.events.some((e) => e.name === 'sync.imported' && e.runId === runId), true);
  // Same journal identity: event ids preserved, receipts + decision claims intact.
  const bItems = bRuns.inbox({ runId, limit: 100 }).items;
  assert.deepEqual(bItems.map((i) => i.eventId), packet.includedEventIds);
  assert.equal(bItems.filter((i) => i.source === 'runtime').length, 2);
  assert.equal(bRuns.evidence({ eventId: receipt1 }).execution.status, 'completed');
  assert.equal(bRuns.evidence({ eventId: receipt1 }).decision.state, 'accepted');
  assert.equal(bRuns.evidence({ eventId: receipt2 }).decision.criterion, 'Accept checkpoint 2.');
  const replay = await replayRun(bRuns.runSnapshot({ runId }));
  assert.equal(replay.stateHash, packet.stateHash);
  // Delivery claims materialized on B: no re-publish will happen.
  const bListing = bRuns.followups().targets.filter((r) => r.runId === runId);
  assert.equal(bListing.length, 2);
  for (const row of bListing) {
    const claim = JSON.parse(fs.readFileSync(path.join(h.delivery.b, row.id + '.json'), 'utf8'));
    assert.equal(claim.phase, 'sent');
  }

  const supB = h.makeSup('b', runId);
  const heldPeek = await supB.peek();
  assert.equal(heldPeek.state, 'held');
  assert.equal(heldPeek.ready, false);
  const heldPass = await supB.pass();
  assert.equal(heldPass.state, 'held');
  assert.equal(heldPass.reason, 'held-by-node');
  assert.equal(heldPass.writerNodeId, 'node-a');
  assert.equal(h.createsFor('b'), 0);

  const failSink = createMemoryTelemetrySink();
  const failed = failoverRun(bRuns, runId, { toNodeId: 'node-b', expectedEpoch: 0, telemetry: failSink, now: h.now });
  assert.equal(failed.writerNodeId, 'node-b');
  assert.equal(failed.previousWriterNodeId, 'node-a');
  assert.equal(failed.writeEpoch, 1);
  assert.equal(failed.previousEpoch, 0);
  assert.ok(failed.eventId);
  assert.ok(failSink.events.some((e) => e.name === 'sync.failover' && e.outcome === 'failover'));
  const failEvent = bRuns.inbox({ runId, limit: 100 }).items.at(-1);
  assert.equal(failEvent.eventId, failed.eventId);
  assert.equal(failEvent.text, 'sync:failover:node-a->node-b:epoch1');

  // B continues checkpoint 3 exactly once; cp0/cp1 never re-launched, nothing re-published.
  const advanced = await supB.pass();
  assert.equal(advanced.state, 'advanced');
  assert.equal(advanced.action, 'delegate');
  assert.equal(advanced.checkpointIndex, 2);
  assert.equal(h.createsFor('b', `mission:${runId}:cp:2`), 1);
  assert.equal(h.createsFor('b'), 1);
  const again = await supB.pass();
  assert.equal(again.state, 'waiting-worker');
  assert.equal(again.action, 'noop');
  assert.equal(h.createsFor('b'), 1);
  assert.equal(h.publisher.publishCalls, 2);
});

test('T2 divergence refusal: divergent appends after a common prefix refuse E_CONFLICT at the divergence index, zero writes', async (t) => {
  const h = harness(t);
  const aRuns = h.makeRuns('a');
  const { runId } = aRuns.open({ projectSessionId });
  aRuns.send({ runId, text: 'common prefix note' });
  const packet0 = exportRun(aRuns, runId, { nodeId: 'node-a', now: h.now });

  const bRuns = h.makeRuns('b');
  assert.equal(importRun(bRuns, packet0, { nodeId: 'node-b', now: h.now }).appendedCount, 1);
  failoverRun(bRuns, runId, { toNodeId: 'node-b', expectedEpoch: 0, now: h.now });
  bRuns.send({ runId, text: 'B divergent note' });
  aRuns.send({ runId, text: 'A divergent note' });

  const packetB = exportRun(bRuns, runId, { nodeId: 'node-b', now: h.now });
  const beforeBytes = h.storeBytes('a');
  const conflictSink = createMemoryTelemetrySink();
  assert.throws(
    () => importRun(aRuns, packetB, { nodeId: 'node-a', telemetry: conflictSink, now: h.now }),
    (err) => err.code === 'E_CONFLICT' && err.divergenceIndex === 1,
  );
  assert.deepEqual(h.storeBytes('a'), beforeBytes, 'refused import must not touch the store file');
  assert.deepEqual(aRuns.inbox({ runId, limit: 100 }).items.map((i) => i.text), ['common prefix note', 'A divergent note']);
  assert.ok(conflictSink.events.some((e) => e.name === 'sync.conflict' && e.errorCode === 'E_CONFLICT'));
});

test('T3 split-brain: after failover propagates to A, A coordinator actions refuse held-by-node-B and publish stays exactly-once', async (t) => {
  const h = harness(t);
  const aRuns = h.makeRuns('a');
  const { runId } = aRuns.open({ projectSessionId });
  const supA = h.makeSup('a', runId);
  await supA.pass();
  h.completeCheckpoint(runId, 0);
  assert.equal((await supA.pass()).state, 'published');
  const receipt1 = aRuns.inbox({ runId, limit: 100 }).items.find((i) => i.source === 'runtime').eventId;
  h.decisionFor(aRuns, runId, receipt1, 0);
  assert.equal(h.publisher.publishCalls, 1);

  // B takes over (A does not see it yet), advances cp1, publishes it.
  const bRuns = h.makeRuns('b');
  importRun(bRuns, exportRun(aRuns, runId, { nodeId: 'node-a', deliveryDirectory: h.delivery.a, now: h.now }),
    { nodeId: 'node-b', deliveryDirectory: h.delivery.b, now: h.now });
  failoverRun(bRuns, runId, { toNodeId: 'node-b', expectedEpoch: 0, now: h.now });
  const supB = h.makeSup('b', runId);
  assert.equal((await supB.pass()).state, 'advanced'); // B delegates cp1
  h.completeCheckpoint(runId, 1);
  assert.equal((await supB.pass()).state, 'published');
  assert.equal(h.publisher.publishCalls, 2);
  const receipt2 = bRuns.inbox({ runId, limit: 100 }).items.filter((i) => i.source === 'runtime')[1].eventId;

  // Merge B back into A: failover event + cp1 receipt append; A adopts writer B epoch 1.
  const merged = importRun(aRuns, exportRun(bRuns, runId, { nodeId: 'node-b', deliveryDirectory: h.delivery.b, now: h.now }),
    { nodeId: 'node-a', deliveryDirectory: h.delivery.a, now: h.now });
  assert.equal(merged.appendedCount, 2);
  assert.equal(merged.writerNodeId, 'node-b');
  assert.equal(merged.writeEpoch, 1);
  assert.deepEqual(aRuns.writerState({ runId }).writerNodeId, 'node-b');

  // A's coordinator actions now refuse typed held-by-node; no delegate, no publish.
  assert.throws(
    () => h.decisionFor(aRuns, runId, receipt2, 1),
    (err) => err.code === 'E_HELD' && err.writerNodeId === 'node-b' && err.writeEpoch === 1 && /held by node node-b/.test(err.message),
  );
  const createsBefore = h.createsFor('a');
  assert.throws(
    () => aRuns.reserveDelegation(runId, projectSessionId, `mission:${runId}:cp:2`),
    (err) => err.code === 'E_HELD' && err.writerNodeId === 'node-b',
  );
  const heldPass = await supA.pass();
  assert.equal(heldPass.state, 'held');
  assert.equal(heldPass.reason, 'held-by-node');
  assert.equal(heldPass.writerNodeId, 'node-b');
  assert.equal(h.createsFor('a'), createsBefore);
  assert.equal(h.publisher.publishCalls, 2, 'exactly one publish per receipt corpus-wide');
  // Reserve created no follow-up row on A.
  const aKeys = aRuns.followups().targets.filter((r) => r.runId === runId);
  assert.equal(aKeys.length, 2);
});

test('T4 failover recovery: B imports at A last epoch, failovers, advances the in-flight checkpoint without duplicate launch; stale epoch conflicts', async (t) => {
  const h = harness(t);
  const aRuns = h.makeRuns('a');
  const { runId } = aRuns.open({ projectSessionId });
  const supA = h.makeSup('a', runId);
  await supA.pass(); // delegate cp0
  h.completeCheckpoint(runId, 0);
  assert.equal((await supA.pass()).state, 'published');
  const receipt1 = aRuns.inbox({ runId, limit: 100 }).items.find((i) => i.source === 'runtime').eventId;
  h.decisionFor(aRuns, runId, receipt1, 0);
  assert.equal((await supA.pass()).state, 'advanced'); // delegate cp1 on A
  assert.equal(h.createsFor('a', `mission:${runId}:cp:1`), 1);
  // A dies mid-cp1 (session still running, no receipt). Export at last epoch 0.
  const bRuns = h.makeRuns('b');
  importRun(bRuns, exportRun(aRuns, runId, { nodeId: 'node-a', deliveryDirectory: h.delivery.a, now: h.now }),
    { nodeId: 'node-b', deliveryDirectory: h.delivery.b, now: h.now });
  const failed = failoverRun(bRuns, runId, { toNodeId: 'node-b', expectedEpoch: 0, now: h.now });
  assert.equal(failed.writeEpoch, 1);
  // Stale-epoch failover attempts conflict with zero writes; same-node re-failover is idempotent.
  const bytesAfterFailover = h.storeBytes('b');
  assert.throws(() => failoverRun(bRuns, runId, { toNodeId: 'node-b', expectedEpoch: 0, now: h.now }), { code: 'E_CONFLICT' });
  assert.deepEqual(h.storeBytes('b'), bytesAfterFailover);
  const again = failoverRun(bRuns, runId, { toNodeId: 'node-b', expectedEpoch: 1, now: h.now });
  assert.equal(again.alreadyWriter, true);
  assert.equal(again.writeEpoch, 1);
  assert.throws(() => failoverRun(aRuns, runId, { toNodeId: 'node-a', expectedEpoch: 1, now: h.now }), { code: 'E_CONFLICT' });

  const supB = h.makeSup('b', runId);
  const waiting = await supB.pass();
  assert.equal(waiting.state, 'waiting-worker');
  assert.equal(waiting.checkpointIndex, 1);
  assert.equal(h.createsFor('b', `mission:${runId}:cp:1`), 0, 'cp1 launched on A must not re-launch on B');
  assert.equal(h.createsFor('b'), 0);
  assert.equal(h.publisher.publishCalls, 1, 'cp0 must not re-publish on B');

  h.completeCheckpoint(runId, 1);
  assert.equal((await supB.pass()).state, 'published');
  assert.equal(h.publisher.publishCalls, 2);
  const receipt2 = bRuns.inbox({ runId, limit: 100 }).items.filter((i) => i.source === 'runtime')[1].eventId;
  h.decisionFor(bRuns, runId, receipt2, 1);
  const advanced = await supB.pass();
  assert.equal(advanced.state, 'advanced');
  assert.equal(advanced.checkpointIndex, 2);
  assert.equal(h.createsFor('b', `mission:${runId}:cp:2`), 1, 'next checkpoint advances exactly once');
});

test('T5 idempotent import is a no-op second time; tampered packets refuse hash validation with zero writes', async (t) => {
  const h = harness(t);
  const aRuns = h.makeRuns('a');
  const { runId } = aRuns.open({ projectSessionId });
  aRuns.send({ runId, text: 'note to sync' });
  aRuns.send({ runId, text: 'second note' });
  const packet = exportRun(aRuns, runId, { nodeId: 'node-a', now: h.now });

  const bRuns = h.makeRuns('b');
  const first = importRun(bRuns, packet, { nodeId: 'node-b', now: h.now });
  assert.equal(first.appendedCount, 2);
  const bytesAfterFirst = h.storeBytes('b');
  const second = importRun(bRuns, packet, { nodeId: 'node-b', now: h.now });
  assert.equal(second.alreadyImported, true);
  assert.equal(second.appendedCount, 0);
  assert.equal(bRuns.inbox({ runId, limit: 100 }).items.length, 2);
  assert.deepEqual(h.storeBytes('b'), bytesAfterFirst, 'idempotent re-import writes nothing');

  // Tamper 1: flip a participant text (eventsHash must catch it) into a fresh store.
  const tamperedText = JSON.parse(JSON.stringify(packet));
  tamperedText.events[0].view.text = 'note to sync!';
  const cRuns1 = h.makeRuns('c');
  assert.throws(() => importRun(cRuns1, tamperedText, { nodeId: 'node-c', now: h.now }), { code: 'E_CONFLICT' });
  assert.equal(fs.existsSync(h.storeFile('c')), false, 'tampered import creates no store file');

  // Tamper 2: foreign project packet (hashes recomputed honestly for the wrong
  // project) fails unavailable in a store that does not authorize it.
  const foreign = JSON.parse(JSON.stringify(packet));
  foreign.projectSessionId = wrongProject;
  foreign.stateHash = stateHashForEvents(foreign.events, wrongProject);
  foreign.sync.stateHash = foreign.stateHash;
  foreign.sync.eventsHash = eventsHashOf(foreign.events);
  const cRuns2 = h.makeRuns('c');
  assert.throws(() => importRun(cRuns2, foreign, { nodeId: 'node-c', now: h.now }), { code: 'E_NOT_FOUND' });
  assert.equal(fs.existsSync(h.storeFile('c')), false);
});

test('T5b tampered receipt exitCode refuses (canonical stateHash), decision claims survive exactly once', async (t) => {
  const h = harness(t);
  const aRuns = h.makeRuns('a');
  const { runId } = aRuns.open({ projectSessionId });
  const supA = h.makeSup('a', runId);
  await supA.pass();
  h.completeCheckpoint(runId, 0);
  assert.equal((await supA.pass()).state, 'published');
  const receipt1 = aRuns.inbox({ runId, limit: 100 }).items.find((i) => i.source === 'runtime').eventId;
  h.decisionFor(aRuns, runId, receipt1, 0);
  const packet = exportRun(aRuns, runId, { nodeId: 'node-a', now: h.now });

  const tampered = JSON.parse(JSON.stringify(packet));
  const runtimeIdx = tampered.events.findIndex((e) => e.view.source === 'runtime');
  tampered.events[runtimeIdx].receipt.exitCode = 99;
  const bRuns = h.makeRuns('b');
  assert.throws(() => importRun(bRuns, tampered, { nodeId: 'node-b', now: h.now }), { code: 'E_CONFLICT' });
  assert.equal(fs.existsSync(h.storeFile('b')), false);

  // Honest packet imports; the decision claim is one-time on B too: a different
  // decision for the same receipt conflicts, the identical one replays.
  importRun(bRuns, packet, { nodeId: 'node-b', now: h.now });
  failoverRun(bRuns, runId, { toNodeId: 'node-b', expectedEpoch: 0, now: h.now });
  const replayed = h.decisionFor(bRuns, runId, receipt1, 0);
  assert.equal(replayed.alreadyAccepted, true);
  assert.throws(
    () => bRuns.acceptDecision({
      runId, eventId: receipt1, commentId: 7777, draftSha256: sha('other-draft'),
      criterion: 'A different decision.',
    }),
    { code: 'E_CONFLICT' },
  );
});

test('T6 roles: viewer import/failover refused per matrix, coordinator OK, foreign project unavailable; node-form holder', async (t) => {
  const h = harness(t);
  const aliceA = h.makeRuns('a', 'alice');
  const { runId } = aliceA.open({ projectSessionId });
  aliceA.grantRun({ runId, participantId: 'bob', role: 'viewer' }); // seeds alice owner
  aliceA.grantRun({ runId, participantId: 'carol', role: 'coordinator' });
  aliceA.send({ runId, text: 'guarded note' });
  const packet = exportRun(aliceA, runId, { nodeId: 'node-a', now: h.now });
  assert.deepEqual(packet.grants.map((g) => [g.participantId, g.role]).sort(),
    [['alice', 'owner'], ['bob', 'viewer'], ['carol', 'coordinator']]);

  // Viewer import into a fresh store: refused, zero writes (no run, no file).
  const bobB = h.makeRuns('b', 'bob');
  assert.throws(() => importRun(bobB, packet, { nodeId: 'node-b', now: h.now }), { code: 'E_FORBIDDEN' });
  assert.equal(fs.existsSync(h.storeFile('b')), false);
  assert.throws(() => bobB.inbox({ runId }), { code: 'E_NOT_FOUND' });

  // Coordinator import OK; grants carry over (no legacy laundering).
  const carolB = h.makeRuns('b', 'carol');
  assert.equal(importRun(carolB, packet, { nodeId: 'node-b', now: h.now }).appendedCount, 1);
  assert.deepEqual(carolB.listGrants({ runId }).grants.map((g) => [g.participantId, g.role]).sort(),
    [['alice', 'owner'], ['bob', 'viewer'], ['carol', 'coordinator']]);
  // Viewer failover refused; coordinator failover OK.
  assert.throws(() => failoverRun(bobB, runId, { toNodeId: 'node-b', expectedEpoch: 0, now: h.now }), { code: 'E_FORBIDDEN' });
  assert.equal(failoverRun(carolB, runId, { toNodeId: 'node-b', expectedEpoch: 0, now: h.now }).writeEpoch, 1);

  // Takeover generalizes the holder record with the node: holderId is
  // 'node:<nodeId>:<participant>' on node-configured instances and stays a
  // plain participant id on legacy instances (backward-compatible reads).
  const claim = aliceA.takeoverRun({ runId });
  assert.equal(claim.holderId, 'node:node-a:alice');
  assert.equal(aliceA.listGrants({ runId }).holder.holderId, 'node:node-a:alice');
});

test('T6b holder gate understands node-form holders across instances on one store', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-runsync-holder-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  let clockMs = Date.parse('2026-01-01T00:00:00.000Z');
  const now = () => new Date(clockMs).toISOString();
  const sessions = new Map([
    ['holder-session-1', { status: 'completed', turn: 1 }],
    ['holder-session-2', { status: 'completed', turn: 1 }],
  ]);
  const make = (actor, nodeId) => createPersistentRuns({
    directory: root, actor, ...(nodeId ? { nodeId } : {}), now,
    completionTarget: target,
    authorize(id) { if (id !== projectSessionId) throw Object.assign(new Error('unavailable'), { code: 'E_NOT_FOUND' }); },
    async observe(_id, sid) {
      const s = sessions.get(sid);
      return { sessionId: sid, turn: 1, status: s.status, evidence: { observed: { exitCode: 0 } } };
    },
  });
  const alice = make('alice', 'node-a');
  const { runId } = alice.open({ projectSessionId });
  alice.grantRun({ runId, participantId: 'bob', role: 'owner' }); // seeds alice owner; bob owner (takeover is owner-only)
  const r1 = (await alice.observe({ runId, projectSessionId, sessionId: 'holder-session-1', turn: 1 })).eventId;
  const r2 = (await alice.observe({ runId, projectSessionId, sessionId: 'holder-session-2', turn: 1 })).eventId;
  const decide = (runs, eventId, i) => runs.acceptDecision({
    runId, eventId, commentId: 9100 + i, draftSha256: sha('holder-draft-' + i), criterion: 'Holder decision ' + i + '.',
  });

  const claim = alice.takeoverRun({ runId });
  assert.equal(claim.holderId, 'node:node-a:alice');
  alice.heartbeatPresence({ participantId: 'alice', projectSessionId, runId });
  // The holder herself (same participant, same node) accepts.
  assert.equal(decide(alice, r1, 1).accepted, true);
  // Same participant identity on a DIFFERENT node instance is not the holder.
  const aliceOnB = make('alice', 'node-b');
  assert.throws(() => decide(aliceOnB, r2, 2), { code: 'E_HELD' });
  // A legacy instance (no nodeId) still reads the holder by participant part.
  const legacyBob = make('bob', null);
  assert.throws(() => decide(legacyBob, r2, 2), { code: 'E_HELD' });
  // Past the presence TTL the claim frees: bob accepts.
  clockMs += 61_000;
  assert.equal(decide(legacyBob, r2, 2).accepted, true);
  // CAS with the node-form expected holder transfers to bob.
  const transfer = legacyBob.takeoverRun({ runId, expectedHolderId: 'node:node-a:alice' });
  assert.equal(transfer.previousHolderId, 'node:node-a:alice');
  assert.equal(transfer.holderId, 'bob');
});

test('legacy instances without nodeId keep today behavior and sync with writer null/epoch 0', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-runsync-legacy-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const mk = (sub, actor) => createPersistentRuns({
    directory: path.join(root, sub), actor,
    authorize(id) { if (id !== projectSessionId) throw Object.assign(new Error('unavailable'), { code: 'E_NOT_FOUND' }); },
  });
  const a = mk('a', 'alice');
  const { runId } = a.open({ projectSessionId });
  assert.deepEqual(a.writerState({ runId }), {
    runId, projectSessionId, writerNodeId: null, writeEpoch: 0, nodeId: null, isLocalWriter: null,
  });
  a.send({ runId, text: 'legacy note' });
  const packet = exportRun(a, runId, { nodeId: 'node-a' });
  assert.equal(packet.sync.writerNodeId, null);
  assert.equal(packet.sync.writeEpoch, 0);
  const b = mk('b', 'alice');
  assert.equal(importRun(b, packet, { nodeId: 'node-b' }).appendedCount, 1);
  assert.equal(b.inbox({ runId }).items[0].text, 'legacy note');
  // No writer was ever claimed, so legacy B sends freely (exactly as today).
  b.send({ runId, text: 'legacy continues' });
  assert.equal(b.inbox({ runId, limit: 100 }).items.length, 2);
});

test('CLI sync commands: export writes the packet file, import and failover drive the bridge calls', async (t) => {
  // TRIAGE-A2-FLAGS per-test opt-in: sync CLI verbs are default-off.
  const previousSyncFlag = process.env.SILKA_RUN_SYNC;
  process.env.SILKA_RUN_SYNC = '1';
  t.after(() => {
    if (previousSyncFlag === undefined) delete process.env.SILKA_RUN_SYNC;
    else process.env.SILKA_RUN_SYNC = previousSyncFlag;
  });
  const h = harness(t);
  const aRuns = h.makeRuns('a');
  const { runId } = aRuns.open({ projectSessionId });
  aRuns.send({ runId, text: 'cli sync note' });
  const bRuns = h.makeRuns('b');
  const profile = path.join(h.root, 'profile.json');
  fs.writeFileSync(profile, JSON.stringify({ persistentRuns: true }));
  const packetFile = path.join(h.root, 'packet.json');
  const printed = [];
  const print = (line) => printed.push(String(line));
  const connectTo = (runs, _nodeId, deliveryDirectory) => async () => ({
    async call(name, args) {
      if (name === 'silka_run_sync_export') {
        return exportRun(runs, args.runId, { nodeId: args.nodeId, cursor: args.cursor, deliveryDirectory, now: h.now });
      }
      if (name === 'silka_run_sync_import') {
        return importRun(runs, args.packet, { nodeId: args.nodeId, participantId: args.participantId, deliveryDirectory, now: h.now });
      }
      if (name === 'silka_run_sync_failover') {
        return failoverRun(runs, args.runId, {
          toNodeId: args.toNodeId, expectedEpoch: args.expectedEpoch,
          expectedWriterNodeId: args.expectedWriterNodeId, participantId: args.participantId, now: h.now,
        });
      }
      throw Object.assign(new Error('unexpected call ' + name), { code: 'E_INPUT' });
    },
    async close() {},
  });

  const exported = await runSyncCommand(
    ['export', runId, '--config', profile, '--file', packetFile, '--node', 'node-a'],
    { connect: connectTo(aRuns, 'node-a', h.delivery.a), print },
  );
  assert.equal(exported.stateHash, aRuns.runSnapshot({ runId }).stateHash);
  const packetOnDisk = JSON.parse(fs.readFileSync(packetFile, 'utf8'));
  assert.equal(packetOnDisk.runId, runId);
  assert.equal(packetOnDisk.sync.nodeId, 'node-a');

  const imported = await runSyncCommand(
    ['import', '--config', profile, '--file', packetFile, '--node', 'node-b'],
    { connect: connectTo(bRuns, 'node-b', h.delivery.b), print },
  );
  assert.equal(imported.appendedCount, 1);

  const failed = await runSyncCommand(
    ['failover', runId, '--config', profile, '--node', 'node-b', '--epoch', '0'],
    { connect: connectTo(bRuns, 'node-b', h.delivery.b), print },
  );
  assert.equal(failed.writeEpoch, 1);
  assert.equal(failed.writerNodeId, 'node-b');
  assert.ok(printed.length >= 3);

  await assert.rejects(
    runSyncCommand(['export', runId, '--config', profile], { connect: connectTo(aRuns, 'node-a', h.delivery.a), print }),
    /Usage: silka runs sync export/,
  );
});

test('MCP sync extras: export/import/failover over the bridge, packet nulls accepted by the closed schemas', async (t) => {
  // TRIAGE-A2-FLAGS per-test opt-in: sync MCP tools are default-off.
  const previousSyncFlag = process.env.SILKA_RUN_SYNC;
  process.env.SILKA_RUN_SYNC = '1';
  t.after(() => {
    if (previousSyncFlag === undefined) delete process.env.SILKA_RUN_SYNC;
    else process.env.SILKA_RUN_SYNC = previousSyncFlag;
  });
  const fakeProjects = {
    requireProject(id) {
      if (id !== projectSessionId) throw Object.assign(new Error('unavailable'), { code: 'E_NOT_FOUND' });
      return { id, root: os.tmpdir() };
    },
    delegation: () => ({
      async observeRuntime() { throw Object.assign(new Error('unused'), { code: 'E_POLICY' }); },
    }),
  };
  const schema = (name, description, properties, required = Object.keys(properties)) => ({
    name, description, inputSchema: { type: 'object', properties, required, additionalProperties: false },
  });
  // No settings.nodeId: the bridge store is legacy, so packets carry
  // writerNodeId null — the nullable schema unions get exercised for real.
  const runTools = createRunTools({
    settings: {}, projects: fakeProjects, ensureReady: async () => {}, connectorId: 'fixture',
    schema,
    projectSessionIdProp: { type: 'string', pattern: '^[0-9a-f-]{36}$' },
    sessionIdProp: { type: 'string', pattern: '^[A-Za-z0-9_-]{8,128}$' },
  });
  for (const name of ['silka_run_sync_export', 'silka_run_sync_import', 'silka_run_sync_failover']) {
    assert.ok(runTools.actions.has(name), name + ' bound in connector');
  }
  const unused = async () => { throw Object.assign(new Error('unused'), { code: 'E_POLICY' }); };
  const server = new Server({ name: 'silka-test', version: '0.0.0' }, { capabilities: { tools: {} } });
  registerDelegationTools(server, { delegate: unused, status: unused, send: unused }, null, runTools);
  const client = new Client({ name: 'sync-test-client', version: '0.0.0' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  await client.connect(b);
  t.after(async () => { await client.close(); await server.close(); });
  const listed = (await client.listTools()).tools;
  for (const name of ['silka_run_sync_export', 'silka_run_sync_import', 'silka_run_sync_failover']) {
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
  await callTool('silka_run_send', { runId: opened.runId, text: 'mcp sync note' });
  const packet = await callTool('silka_run_sync_export', { runId: opened.runId });
  assert.equal(packet.kind, 'silka-run-sync');
  assert.equal(packet.sync.writerNodeId, null);
  assert.equal(packet.events.length, 1);
  assert.equal(packet.events[0].view.text, 'mcp sync note');
  const reimported = await callTool('silka_run_sync_import', { packet });
  assert.equal(reimported.alreadyImported, true);
  assert.equal(reimported.appendedCount, 0);
  // Empty-journal packet: atEventId/fromEventId nulls must parse too.
  const empty = await callTool('silka_run_open', { projectSessionId });
  const emptyPacket = await callTool('silka_run_sync_export', { runId: empty.runId });
  assert.equal(emptyPacket.atEventId, null);
  assert.deepEqual(emptyPacket.events, []);
  const emptyImported = await callTool('silka_run_sync_import', { packet: emptyPacket });
  assert.equal(emptyImported.alreadyImported, true);
  const failed = await callTool('silka_run_sync_failover', { runId: empty.runId, toNodeId: 'node-b', expectedEpoch: 0 });
  assert.equal(failed.writeEpoch, 1);
  const stale = await client.callTool({
    name: 'silka_run_sync_failover',
    arguments: { runId: empty.runId, toNodeId: 'node-b', expectedEpoch: 0 },
  });
  assert.equal(Boolean(stale.isError), true, 'stale epoch failover refuses over MCP');
});
