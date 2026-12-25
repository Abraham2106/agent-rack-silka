// A2A-PROTOCOL slice (MISSION §7.14 smallest honest slice): a versioned
// agent-to-agent protocol as an executable contract in code — typed message
// schemas over the EXISTING run journal (no second bus, no network service).
// Two participants/nodes are separate createPersistentRuns instances; the
// delegate is a counting fake honouring the supervisor contract (reserve via
// beforeLaunch, at most one session per idempotency key). Temp dirs only.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createPersistentRuns, PRESENCE_TTL_MS } from '../src/silka/persistent-runs.mjs';
import {
  createA2AChannel, A2AMailbox, dedupeById, validateEnvelope,
  A2A_PROTOCOL, A2A_VERSION, A2A_KINDS,
} from '../src/silka/a2a-protocol.mjs';
import { exportRun, importRun, failoverRun } from '../src/silka/run-sync.mjs';
import { registerDelegationTools } from '../src/silka/delegation-bridge.mjs';
import { createRunTools } from '../src/silka/run-connector.mjs';
import { journalBytes } from './journal-files.mjs';

const projectSessionId = '00000000-0000-4000-8000-000000000001';
const target = { projectSessionId, repo: 'fixture/repo', pr: 7, wakeOnMessages: true };
const _sha256 = (value) => createHash('sha256').update(value).digest('hex');
const SECRET = 'sk-abcdefgh12345678';

function fixture(t, { nodeId = null, directory = null } = {}) {
  const root = directory ?? fs.mkdtempSync(path.join(os.tmpdir(), 'silka-a2a-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  let clockMs = Date.parse('2026-01-01T00:00:00.000Z');
  const now = () => new Date(clockMs).toISOString();
  const sessions = new Map();
  const byKey = new Map();
  const creates = [];
  let seq = 0;
  const makeRuns = (actor) => createPersistentRuns({
    directory: root, actor, now, completionTarget: target,
    ...(nodeId ? { nodeId } : {}),
    authorize(id) {
      if (id !== projectSessionId) throw Object.assign(new Error('unavailable'), { code: 'E_NOT_FOUND' });
    },
    findRackSession: (_id, key) => byKey.get(key) ?? null,
    async observe(_id, sid) {
      const s = sessions.get(sid);
      return { sessionId: sid, turn: s?.turn ?? 1, status: s?.status ?? 'completed',
        evidence: { observed: { exitCode: 0 } } };
    },
  });
  // Fake hub delegate: reserve first (existing follow-up claim), then create
  // at most one session per idempotency key — the delegation ledger contract.
  const delegate = async (fields, beforeLaunch) => {
    if (beforeLaunch) await beforeLaunch();
    const existing = byKey.get(fields.idempotencyKey);
    if (existing) return { sessionId: existing, reused: true };
    seq += 1;
    const sessionId = `a2a-session-${seq}`;
    byKey.set(fields.idempotencyKey, sessionId);
    sessions.set(sessionId, { status: 'completed', turn: 1 });
    creates.push({ key: fields.idempotencyKey, sessionId });
    return { sessionId };
  };
  const makeChannel = (runs, participantId, extra = {}) =>
    createA2AChannel({ runs, participantId, actor: participantId, nodeId, now, delegate, ...extra });
  const receiptFor = async (runs, runId, sessionId) => {
    const seen = await runs.observe({ runId, projectSessionId, sessionId, turn: 1 });
    assert.equal(seen.state, 'terminal');
    return seen.eventId;
  };
  return {
    root, directory: root, makeRuns, makeChannel, delegate, receiptFor, creates, sessions, byKey,
    advance: (ms) => { clockMs += ms; }, nowIso: () => now(), nowMs: () => clockMs,
    storeBytes: () => journalBytes(root),
  };
}

const offerPayload = (extra = {}) => ({
  task: 'Implement the fixture widget.', acceptance: 'Widget tests pass.',
  role: 'implement', budget: { maxTurns: 3 }, ...extra,
});

test('T1 discovery: presence-backed discover returns fresh participants with grant-derived capabilities; expired excluded', (t) => {
  const fx = fixture(t);
  const aliceRuns = fx.makeRuns('alice');
  const bobRuns = fx.makeRuns('bob');
  const carolRuns = fx.makeRuns('carol');
  const { runId } = aliceRuns.open({ projectSessionId });
  // Grants differentiate capabilities authoritatively (presence meta is a
  // closed {clientName,cursor} bag today — no capabilities field).
  aliceRuns.grantRun({ runId, participantId: 'bob', role: 'editor' }); // seeds alice owner
  aliceRuns.heartbeatPresence({ participantId: 'alice', projectSessionId, runId, role: 'owner', meta: { clientName: 'Alice' } });
  bobRuns.heartbeatPresence({ participantId: 'bob', projectSessionId, runId, role: 'editor' });
  carolRuns.heartbeatPresence({ participantId: 'carol', projectSessionId, runId });

  const alice = fx.makeChannel(aliceRuns, 'alice');
  const found = alice.discover({ projectSessionId, runId });
  assert.equal(found.state, 'found');
  assert.deepEqual(found.participants.map((p) => p.participantId).sort(), ['alice', 'bob', 'carol']);
  const aliceRow = found.participants.find((p) => p.participantId === 'alice');
  const bobRow = found.participants.find((p) => p.participantId === 'bob');
  assert.equal(aliceRow.capabilitySource, 'grants');
  assert.equal(aliceRow.role, 'owner');
  assert.ok(aliceRow.capabilities.includes('grant-role'));
  assert.equal(bobRow.role, 'editor');
  assert.ok(bobRow.capabilities.includes('send'));
  assert.ok(!bobRow.capabilities.includes('grant-role'));
  for (const row of found.participants) {
    assert.equal(row.fresh, true);
    assert.ok(Number.isFinite(row.ageMs) && row.ageMs >= 0 && row.ageMs <= PRESENCE_TTL_MS);
    assert.equal(row.nodeId, null);
  }

  // Expire carol only: advance past TTL, refresh alice+bob.
  fx.advance(PRESENCE_TTL_MS + 1);
  aliceRuns.heartbeatPresence({ participantId: 'alice', projectSessionId, runId });
  bobRuns.heartbeatPresence({ participantId: 'bob', projectSessionId, runId });
  const after = alice.discover({ projectSessionId, runId });
  assert.deepEqual(after.participants.map((p) => p.participantId).sort(), ['alice', 'bob'],
    'expired presence must be excluded');

  // The discover KIND rides the journal too: a broadcast announcement from
  // alice reaches bob's mailbox with its declared capabilities intact.
  const announcement = alice.send({
    kind: 'discover', to: { broadcast: true }, runId, projectSessionId,
    payload: { capabilities: ['review', 'implement'] },
  });
  const bob = fx.makeChannel(bobRuns, 'bob');
  const box = bob.inbox({ runId });
  const seen = box.messages.find((m) => m.messageId === announcement.messageId);
  assert.ok(seen, 'bob receives the discover broadcast');
  assert.deepEqual(seen.envelope.payload.capabilities, ['review', 'implement']);
  assert.equal(seen.envelope.protocol, A2A_PROTOCOL);
  assert.equal(seen.envelope.version, A2A_VERSION);
});

test('T2 delegate->accept->execute->result: no worker before accept, exactly one delegation, result references receipt only', async (t) => {
  const fx = fixture(t);
  const aliceRuns = fx.makeRuns('alice');
  const bobRuns = fx.makeRuns('bob');
  const alice = fx.makeChannel(aliceRuns, 'alice');
  const bob = fx.makeChannel(bobRuns, 'bob');
  const { runId } = aliceRuns.open({ projectSessionId });
  const expiresAt = new Date(fx.nowMs() + 60000).toISOString();

  const offer = alice.send({
    kind: 'delegate', to: { participantId: 'bob' }, runId, projectSessionId,
    payload: offerPayload(), expiresAt,
  });
  assert.equal(fx.creates.length, 0, 'offer alone creates no worker');
  assert.equal(aliceRuns.followups().targets.filter((r) => r.runId === runId).length, 0,
    'offer alone creates no reservation');

  const bobBox = bob.inbox({ runId });
  assert.ok(bobBox.messages.some((m) => m.messageId === offer.messageId && m.kind === 'delegate'));

  const accepted = await bob.acceptOffer({ runId, offerId: offer.messageId });
  assert.equal(accepted.alreadyAccepted, false);
  assert.ok(accepted.sessionId);
  assert.equal(fx.creates.length, 1, 'accept launches exactly one worker via the delegate path');
  assert.equal(fx.creates[0].key, `a2a:${offer.messageId}`);
  assert.equal(aliceRuns.followups().targets.filter((r) => r.runId === runId).length, 1);

  const receiptEventId = await fx.receiptFor(bobRuns, runId, accepted.sessionId);
  const result = bob.send({
    kind: 'result', to: { participantId: 'alice' }, runId, projectSessionId,
    replyTo: offer.messageId, payload: { receiptEventId, status: 'completed' },
  });
  assert.deepEqual(Object.keys(result.envelope.payload).sort(), ['receiptEventId', 'status'],
    'result payload carries the receipt reference only — no artifact body');

  const aliceBox = alice.inbox({ runId });
  const seen = aliceBox.messages.find((m) => m.messageId === result.messageId);
  assert.ok(seen);
  const evidence = alice.evidenceForResult(seen.envelope);
  assert.equal(evidence.evidence.state, 'found');
  assert.equal(evidence.receiptEventId, receiptEventId);
  assert.equal(evidence.evidence.execution.status, 'completed');
});

test('T3 reject + expiry: rejected/expired offers never launch; accept after reject conflicts', async (t) => {
  const fx = fixture(t);
  const aliceRuns = fx.makeRuns('alice');
  const bobRuns = fx.makeRuns('bob');
  const alice = fx.makeChannel(aliceRuns, 'alice');
  const bob = fx.makeChannel(bobRuns, 'bob');
  const { runId } = aliceRuns.open({ projectSessionId });

  const offer1 = alice.send({
    kind: 'delegate', to: { participantId: 'bob' }, runId, projectSessionId, payload: offerPayload(),
  });
  const rejected = await bob.rejectOffer({ runId, offerId: offer1.messageId, reason: 'busy' });
  assert.equal(rejected.alreadyRejected, false);
  assert.equal(fx.creates.length, 0);
  const rejectedAgain = await bob.rejectOffer({ runId, offerId: offer1.messageId, reason: 'busy' });
  assert.equal(rejectedAgain.alreadyRejected, true);
  assert.equal(rejectedAgain.messageId, rejected.messageId);
  await assert.rejects(() => bob.acceptOffer({ runId, offerId: offer1.messageId }), { code: 'E_CONFLICT' });
  assert.equal(fx.creates.length, 0, 'rejected offer never launches');
  const aliceBox = alice.inbox({ runId });
  assert.ok(aliceBox.messages.some((m) => m.kind === 'reject' && m.envelope.replyTo === offer1.messageId));

  // Expired offer: sent while valid, accepted after expiresAt passes.
  const soon = new Date(fx.nowMs() + 1000).toISOString();
  const offer2 = alice.send({
    kind: 'delegate', to: { participantId: 'bob' }, runId, projectSessionId,
    payload: offerPayload({ task: 'Second fixture task.' }), expiresAt: soon,
  });
  fx.advance(2000);
  await assert.rejects(() => bob.acceptOffer({ runId, offerId: offer2.messageId }), { code: 'E_EXPIRED' });
  assert.equal(fx.creates.length, 0, 'expired offer dispatches nothing');
  const after = alice.inbox({ runId });
  assert.ok(!after.messages.some((m) => m.kind === 'accept' && m.envelope.replyTo === offer2.messageId),
    'no accept message recorded for the expired offer');
});

test('T4 duplicate delivery: same id dedupes at send, stale-cursor replay dedupes via helper, answer replay/conflict hold', async (t) => {
  const fx = fixture(t);
  const aliceRuns = fx.makeRuns('alice');
  const bobRuns = fx.makeRuns('bob');
  const alice = fx.makeChannel(aliceRuns, 'alice');
  const bob = fx.makeChannel(bobRuns, 'bob');
  const { runId } = aliceRuns.open({ projectSessionId });

  // Same envelope (same sender-generated id) sent twice -> one journal event.
  const envelope = {
    protocol: A2A_PROTOCOL, version: 1, id: randomUUID(), kind: 'discover',
    from: { nodeId: null, participantId: 'alice', actor: 'alice' },
    to: { broadcast: true }, runId, projectSessionId, payload: {}, sentAt: fx.nowIso(),
  };
  const first = alice.send(envelope);
  const second = alice.send(envelope);
  assert.equal(second.eventId, first.eventId);
  assert.equal(second.replayed, true);
  const all = alice.scan(runId);
  assert.equal(all.filter((m) => m.messageId === envelope.id).length, 1);

  // Stale-cursor replay: polling twice from the same cursor replays (at-least-
  // once); dedupeById collapses the duplicate.
  const offer = alice.send({
    kind: 'delegate', to: { participantId: 'bob' }, runId, projectSessionId, payload: offerPayload(),
  });
  const poll1 = bob.inbox({ runId });
  assert.ok(poll1.messages.some((m) => m.messageId === offer.messageId));
  const poll2 = bob.inbox({ runId, cursor: poll1.nextCursor });
  assert.equal(poll2.messages.length, 0, 'advanced cursor sees nothing new');
  const replay = new A2AMailbox(bobRuns, { runId, participantId: 'bob' }).poll({});
  const deduped = dedupeById([...poll1.messages, ...replay.messages]);
  assert.equal(deduped.filter((m) => m.messageId === offer.messageId).length, 1);
  assert.equal(dedupeById([{ id: 'x' }, { id: 'x' }, { envelope: { id: 'y' } }, { messageId: 'y' }]).length, 2);

  // Negotiation replay/conflict: accept twice -> same result, one launch;
  // reject after accept -> E_CONFLICT.
  const accepted = await bob.acceptOffer({ runId, offerId: offer.messageId });
  const acceptedAgain = await bob.acceptOffer({ runId, offerId: offer.messageId });
  assert.equal(acceptedAgain.alreadyAccepted, true);
  assert.equal(acceptedAgain.messageId, accepted.messageId);
  assert.equal(acceptedAgain.sessionId, accepted.sessionId);
  assert.equal(fx.creates.length, 1);
  assert.equal(alice.scan(runId).filter((m) => m.kind === 'accept' && m.envelope.replyTo === offer.messageId).length, 1);
  assert.throws(() => bob.rejectOffer({ runId, offerId: offer.messageId }), { code: 'E_CONFLICT' });
  assert.equal(fx.creates.length, 1);
});

test('T4b bounded poll: following the cursor delivers every addressed message, whatever the limit', (t) => {
  const fx = fixture(t);
  const aliceRuns = fx.makeRuns('alice');
  const alice = fx.makeChannel(aliceRuns, 'alice');
  const bob = fx.makeChannel(fx.makeRuns('bob'), 'bob');
  const { runId } = aliceRuns.open({ projectSessionId });
  const expected = [];
  // Uneven runs, so a limit can land in the middle of a raw journal page.
  for (let i = 0; i < 20; i += 1) {
    const to = i % 5 < 2 ? 'carol' : 'bob';
    const { messageId } = alice.send({ kind: 'question', to: { participantId: to }, runId, projectSessionId,
      payload: { text: 'Question ' + i } });
    if (to === 'bob') expected.push(messageId);
  }
  for (const limit of [1, 3, 5, 8, 100]) {
    const got = [];
    let cursor;
    for (let guard = 0; guard < 40; guard += 1) {
      const page = bob.inbox({ runId, limit, ...(cursor ? { cursor } : {}) });
      assert.ok(page.messages.length <= limit);
      got.push(...page.messages.map((m) => m.messageId));
      cursor = page.nextCursor;
      if (!page.hasMore) break;
    }
    assert.deepEqual(got, expected, 'limit ' + limit + ' must neither lose nor repeat a message');
  }
});

test('T4c a reused message id with other content conflicts with zero writes; a true retry replays the stored message', (t) => {
  const fx = fixture(t);
  const aliceRuns = fx.makeRuns('alice');
  const alice = fx.makeChannel(aliceRuns, 'alice');
  const { runId } = aliceRuns.open({ projectSessionId });
  const id = randomUUID();
  const message = (text) => ({ id, kind: 'question', to: { participantId: 'bob' }, runId, projectSessionId,
    payload: { text } });
  const original = 'original token=' + SECRET;
  const first = alice.send(message(original));
  const before = fx.storeBytes();
  assert.throws(() => alice.send(message('changed')), { code: 'E_CONFLICT' });
  assert.throws(() => alice.send({ ...message(original), to: { broadcast: true } }), { code: 'E_CONFLICT' });
  // Same content sent again later: only the filled-in sentAt differs.
  fx.advance(5000);
  const retry = alice.send(message(original));
  assert.equal(retry.replayed, true);
  assert.equal(retry.eventId, first.eventId);
  assert.deepEqual(retry.envelope, alice.scan(runId)[0].envelope, 'the reply shows what the journal holds');
  assert.deepEqual(fx.storeBytes(), before);
});

test('T4d a launch lost after the accept was recorded is resumed by its accepter, exactly once', async (t) => {
  const fx = fixture(t);
  const aliceRuns = fx.makeRuns('alice');
  const bobRuns = fx.makeRuns('bob');
  const alice = fx.makeChannel(aliceRuns, 'alice');
  const { runId } = aliceRuns.open({ projectSessionId });
  const offer = alice.send({ kind: 'delegate', to: { broadcast: true }, runId, projectSessionId,
    payload: offerPayload(), expiresAt: new Date(fx.nowMs() + 1000).toISOString() });
  const crashing = fx.makeChannel(bobRuns, 'bob', { delegate: async () => { throw new Error('crash before launch'); } });
  await assert.rejects(() => crashing.acceptOffer({ runId, offerId: offer.messageId }), /crash before launch/);
  assert.equal(fx.creates.length, 0);

  // Another reader of the broadcast sees the accept but may not take it over.
  const carol = fx.makeChannel(fx.makeRuns('carol'), 'carol');
  const seen = await carol.acceptOffer({ runId, offerId: offer.messageId });
  assert.equal(seen.alreadyAccepted, true);
  assert.equal(seen.sessionId, null);
  assert.equal(fx.creates.length, 0, 'only the accepter resumes its own commitment');

  // The offer has expired by now; the commitment made in time has not.
  fx.advance(2000);
  const bob = fx.makeChannel(bobRuns, 'bob');
  const resumed = await bob.acceptOffer({ runId, offerId: offer.messageId });
  assert.equal(resumed.alreadyAccepted, true);
  assert.equal(resumed.resumed, true);
  assert.ok(resumed.sessionId);
  const again = await bob.acceptOffer({ runId, offerId: offer.messageId });
  assert.equal(again.sessionId, resumed.sessionId);
  assert.equal(again.resumed, undefined);
  assert.equal(fx.creates.length, 1);
  assert.equal(alice.scan(runId).filter((m) => m.kind === 'accept').length, 1, 'the accept is journaled once');
});

test('T5 version/kind refusal + result secrecy: typed errors with zero writes; secret-shaped text redacted, artifact bodies rejected', (t) => {
  const fx = fixture(t);
  const aliceRuns = fx.makeRuns('alice');
  const alice = fx.makeChannel(aliceRuns, 'alice');
  const { runId } = aliceRuns.open({ projectSessionId });
  alice.send({ kind: 'discover', to: { broadcast: true }, runId, projectSessionId, payload: {} });
  const before = fx.storeBytes();
  const base = { kind: 'discover', to: { broadcast: true }, runId, projectSessionId, payload: {} };

  assert.throws(() => alice.send({ ...base, version: 99 }), { code: 'E_VERSION' });
  assert.throws(() => alice.send({ ...base, kind: 'teleport' }), { code: 'E_INPUT' });
  assert.throws(() => alice.send({ ...base, protocol: 'other-proto' }), { code: 'E_INPUT' });
  assert.throws(() => alice.send({
    ...base, kind: 'result', payload: { receiptEventId: randomUUID(), artifactBody: 'full body here' },
  }), { code: 'E_INPUT' });
  assert.throws(() => alice.send({
    ...base, kind: 'delegate', payload: { ...offerPayload(), bogusKey: 1 },
  }), { code: 'E_INPUT' });
  assert.throws(() => validateEnvelope({
    protocol: A2A_PROTOCOL, version: 2, id: randomUUID(), kind: 'discover',
    from: { nodeId: null, participantId: 'alice', actor: 'alice' },
    to: { broadcast: true }, projectSessionId, payload: {}, sentAt: fx.nowIso(),
  }), { code: 'E_VERSION' });
  assert.deepEqual(fx.storeBytes(), before, 'every refusal writes nothing (store bytes unchanged)');

  // Kind set is closed and exactly the mapped seven.
  assert.deepEqual([...A2A_KINDS].sort(),
    ['accept', 'decision', 'delegate', 'discover', 'question', 'reject', 'result']);

  // Free text is redacted like send() does (redactSecrets), before encoding:
  // the secret-shaped value never lands in the journal, yet the envelope
  // stays valid JSON on the wire.
  const receiptEventId = randomUUID();
  const result = alice.send({
    kind: 'result', to: { participantId: 'bob' }, runId, projectSessionId,
    payload: { receiptEventId, summary: `done token=${SECRET}` },
  });
  const stored = alice.scan(runId).find((m) => m.messageId === result.messageId);
  assert.ok(stored.envelope.payload.summary.includes('[redactado]'));
  const journalText = aliceRuns.inbox({ runId, limit: 100 }).items.map((i) => i.text ?? '').join('\n');
  assert.ok(!journalText.includes(SECRET), 'secret-shaped text must not reach the journal');
});

test('T2b question/decision wrap the dot/replyWorker flow: question queues to dot, decision references question + answer events', (t) => {
  const fx = fixture(t);
  const aliceRuns = fx.makeRuns('alice');
  const bobRuns = fx.makeRuns('bob');
  const alice = fx.makeChannel(aliceRuns, 'alice');
  const bob = fx.makeChannel(bobRuns, 'bob');
  const dot = fx.makeChannel(aliceRuns, 'dot');
  const { runId } = aliceRuns.open({ projectSessionId });

  const question = bob.send({
    kind: 'question', to: { participantId: 'dot' }, runId, projectSessionId,
    payload: { text: 'Which widget API shape?' },
  });
  const queued = aliceRuns.followups().targets.filter((r) => r.runId === runId && r.eventId === question.eventId);
  assert.equal(queued.length, 1, 'question rides the existing to:dot wake queue');
  const dotBox = dot.inbox({ runId });
  assert.ok(dotBox.messages.some((m) => m.messageId === question.messageId && m.kind === 'question'));

  // Coordinator answer event (the journal append replyWorker performs),
  // then the typed decision message referencing both journal events.
  const { eventId: answerEventId } = aliceRuns.send({
    runId, text: 'Use the v2 shape.', to: 'worker', replyTo: question.eventId,
  });
  const decision = alice.send({
    kind: 'decision', to: { participantId: 'bob' }, runId, projectSessionId,
    replyTo: question.messageId,
    payload: { questionEventId: question.eventId, answerEventId, text: 'Use the v2 shape.' },
  });
  const bobBox = bob.inbox({ runId });
  const seen = bobBox.messages.find((m) => m.messageId === decision.messageId);
  assert.ok(seen);
  assert.equal(seen.envelope.payload.questionEventId, question.eventId);
  assert.equal(seen.envelope.payload.answerEventId, answerEventId);
});

test('T6 cross-node: offer on A syncs to B, accept+result on B sync back — exactly one launch, receipts reconcile', async (t) => {
  const hRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-a2a-nodes-'));
  t.after(() => fs.rmSync(hRoot, { recursive: true, force: true }));
  const dirA = path.join(hRoot, 'node-a');
  const dirB = path.join(hRoot, 'node-b');
  const fxA = fixture(t, { nodeId: 'node-a', directory: dirA });
  const fxB = fixture(t, { nodeId: 'node-b', directory: dirB });
  const aliceRuns = fxA.makeRuns('alice');
  const bobRunsB = fxB.makeRuns('bob');
  const aliceA = fxA.makeChannel(aliceRuns, 'alice');
  const bobB = fxB.makeChannel(bobRunsB, 'bob');
  const { runId } = aliceRuns.open({ projectSessionId });
  assert.equal(aliceRuns.writerState({ runId }).writerNodeId, 'node-a');

  const offer = aliceA.send({
    kind: 'delegate', to: { participantId: 'bob' }, runId, projectSessionId, payload: offerPayload(),
  });
  assert.equal(fxA.creates.length + fxB.creates.length, 0);

  const packetA = exportRun(aliceRuns, runId, { nodeId: 'node-a', now: fxA.nowIso });
  assert.equal(importRun(bobRunsB, packetA, { nodeId: 'node-b', now: fxB.nowIso }).appendedCount, 1);
  const bobBox = bobB.inbox({ runId });
  assert.ok(bobBox.messages.some((m) => m.messageId === offer.messageId), 'B sees the synced offer');

  // Single writer: B must fail over before it can accept/launch.
  failoverRun(bobRunsB, runId, { toNodeId: 'node-b', expectedEpoch: 0, now: fxB.nowIso });
  const accepted = await bobB.acceptOffer({ runId, offerId: offer.messageId });
  assert.equal(fxA.creates.length + fxB.creates.length, 1, 'exactly one worker launch total');
  assert.equal(accepted.alreadyAccepted, false);

  const receiptEventId = await fxB.receiptFor(bobRunsB, runId, accepted.sessionId);
  const result = bobB.send({
    kind: 'result', to: { participantId: 'alice' }, runId, projectSessionId,
    replyTo: offer.messageId, payload: { receiptEventId, status: 'completed' },
  });

  const packetB = exportRun(bobRunsB, runId, { nodeId: 'node-b', now: fxB.nowIso });
  const merged = importRun(aliceRuns, packetB, { nodeId: 'node-a', now: fxA.nowIso });
  assert.ok(merged.appendedCount >= 3, 'failover + accept + receipt + result append on A');
  assert.equal(aliceRuns.writerState({ runId }).writerNodeId, 'node-b');

  const aliceBox = aliceA.inbox({ runId });
  const seenResult = aliceBox.messages.find((m) => m.messageId === result.messageId);
  assert.ok(seenResult, 'A receives the result after sync-back');
  const evidence = aliceA.evidenceForResult(seenResult.envelope);
  assert.equal(evidence.evidence.state, 'found');
  assert.equal(evidence.receiptEventId, receiptEventId);
  assert.equal(fxA.creates.length + fxB.creates.length, 1);

  const replayed = await bobB.acceptOffer({ runId, offerId: offer.messageId });
  assert.equal(replayed.alreadyAccepted, true);
  assert.equal(fxA.creates.length + fxB.creates.length, 1);
});

test('T7 MCP extras: silka_a2a_send/silka_a2a_inbox ride the connector extras pattern (pinned v2 contract untouched)', async (t) => {
  // TRIAGE-A2-FLAGS per-test opt-in: a2a tools are default-off in the
  // connector; the off state is proven in test/feature-flags.test.mjs.
  const previousA2aFlag = process.env.SILKA_RUN_A2A;
  process.env.SILKA_RUN_A2A = '1';
  t.after(() => {
    if (previousA2aFlag === undefined) delete process.env.SILKA_RUN_A2A;
    else process.env.SILKA_RUN_A2A = previousA2aFlag;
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
  const runTools = createRunTools({
    settings: {}, projects: fakeProjects, ensureReady: async () => {}, connectorId: 'fixture',
    schema,
    projectSessionIdProp: { type: 'string', pattern: '^[0-9a-f-]{36}$' },
    sessionIdProp: { type: 'string', pattern: '^[A-Za-z0-9_-]{8,128}$' },
  });
  for (const name of ['silka_a2a_send', 'silka_a2a_inbox']) {
    assert.ok(runTools.actions.has(name), name + ' bound in connector');
  }
  const unused = async () => { throw Object.assign(new Error('unused'), { code: 'E_POLICY' }); };
  const server = new Server({ name: 'silka-test', version: '0.0.0' }, { capabilities: { tools: {} } });
  registerDelegationTools(server, { delegate: unused, status: unused, send: unused }, null, runTools);
  const client = new Client({ name: 'a2a-test-client', version: '0.0.0' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  await client.connect(b);
  t.after(async () => { await client.close(); await server.close(); });
  const listed = (await client.listTools()).tools;
  for (const name of ['silka_a2a_send', 'silka_a2a_inbox']) {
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
  const sent = await callTool('silka_a2a_send', {
    envelope: {
      protocol: 'silka-a2a', version: 1, id: randomUUID(), kind: 'discover',
      from: { nodeId: null, participantId: 'alice', actor: 'fixture' },
      to: { participantId: 'bob' }, runId: opened.runId, projectSessionId,
      payload: {}, sentAt: new Date().toISOString(),
    },
  });
  assert.ok(sent.messageId && sent.eventId);
  const inbox = await callTool('silka_a2a_inbox', { runId: opened.runId, participantId: 'bob' });
  assert.ok(inbox.messages.some((m) => m.messageId === sent.messageId));
  assert.equal(typeof inbox.nextCursor, 'string');
  const refused = await client.callTool({
    name: 'silka_a2a_send',
    arguments: {
      envelope: {
        protocol: 'silka-a2a', version: 99, id: randomUUID(), kind: 'discover',
        from: { nodeId: null, participantId: 'alice', actor: 'fixture' },
        to: { participantId: 'bob' }, runId: opened.runId, projectSessionId,
        payload: {}, sentAt: new Date().toISOString(),
      },
    },
  });
  assert.equal(Boolean(refused.isError), true, 'version 99 refuses over MCP');
});
