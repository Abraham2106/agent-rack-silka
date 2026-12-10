// MULTIPLAYER slice (§7.1 smallest honest slice): presence + per-run role
// grants + CAS takeover over the ONE persistent-runs store. Fake participants
// are separate createPersistentRuns instances on the same temp directory,
// each with its own session actor; the clock is injected. No CRDT, no second
// store: shared state is still the run journal + these additive tables.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import {
  createPersistentRuns, PRESENCE_TTL_MS,
} from '../src/silka/persistent-runs.mjs';
import { createMissionSupervisor } from '../src/silka/mission-supervisor.mjs';
import { createMissionScheduler } from '../src/silka/mission-scheduler.mjs';
import { registerDelegationTools } from '../src/silka/delegation-bridge.mjs';
import { createMemoryTelemetrySink } from '../src/silka/telemetry.mjs';

const projectSessionId = '00000000-0000-4000-8000-000000000001';
const wrongProject = '00000000-0000-4000-8000-000000000003';
const sha = (value) => createHash('sha256').update(value).digest('hex');
const decisionFor = (runId, eventId, i = 1) => ({
  runId, eventId, commentId: 9000 + i, draftSha256: sha('draft-' + eventId + '-' + i),
  criterion: 'Accept receipt ' + String(eventId).slice(0, 8) + '.',
});

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-multiplayer-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const sink = createMemoryTelemetrySink();
  let clockMs = Date.parse('2026-01-01T00:00:00.000Z');
  const now = () => new Date(clockMs).toISOString();
  const sessions = new Map(); // sessionId -> {status, turn}
  const byKey = new Map(); // idempotencyKey -> sessionId (variant session resolution)
  const target = { projectSessionId, repo: 'fixture/repo', pr: 7, wakeOnMessages: true };
  const make = (actor = 'alice', project = projectSessionId) => createPersistentRuns({
    directory, actor, now, telemetry: sink, completionTarget: target,
    authorize(id) {
      if (id !== project) throw Object.assign(new Error('unavailable'), { code: 'E_NOT_FOUND' });
    },
    findRackSession: (_id, key) => byKey.get(key) ?? null,
    async observe(_id, sid) {
      const s = sessions.get(sid);
      return { sessionId: sid, turn: s?.turn ?? 1, status: s?.status ?? 'completed',
        evidence: { observed: { exitCode: 0 } } };
    },
  });
  const receipt = async (runs, runId, sid) => {
    sessions.set(sid, { status: 'completed', turn: 1 });
    const seen = await runs.observe({ runId, projectSessionId, sessionId: sid, turn: 1 });
    assert.equal(seen.state, 'terminal');
    return seen.eventId;
  };
  return {
    directory, sink, make, receipt, sessions, byKey,
    advance: (ms) => { clockMs += ms; },
    nowIso: () => now(),
  };
}
const takeoverEvents = (runs, runId) =>
  runs.inbox({ runId, limit: 100 }).items.filter((item) => item.text?.startsWith('takeover:'));

test('T1 presence: heartbeats list with TTL/meta, expire past TTL, foreign project unavailable; claim vs actor provenance', (t) => {
  const fx = fixture(t);
  const alice = fx.make('alice');
  const bob = fx.make('bob');
  const { runId } = alice.open({ projectSessionId });

  const a = alice.heartbeatPresence({ participantId: 'alice', projectSessionId, runId,
    role: 'coordinator', meta: { clientName: 'Claude', cursor: 'inbox-12' } });
  assert.equal(a.participantId, 'alice');
  assert.equal(a.effectiveParticipantId, 'alice');
  assert.equal(a.actor, 'alice');
  assert.equal(a.selfAsserted, false);
  assert.equal(a.firstSeen, true);
  assert.deepEqual(a.meta, { clientName: 'Claude', cursor: 'inbox-12' });
  const b = bob.heartbeatPresence({ participantId: 'bob', projectSessionId,
    role: 'editor', meta: { cursor: 'cp0' } });
  assert.equal(b.runId, null);

  const listed = alice.listPresence({ projectSessionId, runId });
  assert.equal(listed.state, 'found');
  assert.deepEqual(listed.participants.map((p) => p.effectiveParticipantId).sort(), ['alice', 'bob']);
  assert.equal(listed.participants.find((p) => p.participantId === 'alice').meta.cursor, 'inbox-12');
  // A repeat heartbeat inside the TTL is not first-seen again.
  assert.equal(alice.heartbeatPresence({ participantId: 'alice', projectSessionId, runId }).firstSeen, false);

  // Provenance honesty: a claimed participantId that differs from the session
  // actor is recorded as a self-asserted display claim; authorization identity
  // stays the actor. Exercised on a second run so alice's row above is intact.
  const { runId: run2 } = alice.open({ projectSessionId });
  const claimed = alice.heartbeatPresence({ participantId: 'bob-display', projectSessionId, runId: run2 });
  assert.equal(claimed.participantId, 'bob-display');
  assert.equal(claimed.effectiveParticipantId, 'alice');
  assert.equal(claimed.actor, 'alice');
  assert.equal(claimed.selfAsserted, true);

  // Bad shapes fail typed: cursor is a bounded token, meta keys are closed.
  assert.throws(() => alice.heartbeatPresence({ participantId: 'alice', projectSessionId, meta: { cursor: 'has space' } }), { code: 'E_INPUT' });
  assert.throws(() => alice.heartbeatPresence({ participantId: 'alice', projectSessionId, meta: { bogus: 'x' } }), { code: 'E_INPUT' });
  assert.throws(() => alice.heartbeatPresence({ participantId: 'alice', projectSessionId, role: 'superuser' }), { code: 'E_INPUT' });

  // Foreign project: write fails typed, read reports unavailable/empty.
  assert.throws(() => alice.heartbeatPresence({ participantId: 'alice', projectSessionId: wrongProject }), { code: 'E_NOT_FOUND' });
  assert.deepEqual(alice.listPresence({ projectSessionId: wrongProject }),
    { state: 'unavailable', projectSessionId: wrongProject, runId: null, participants: [] });

  // Past the TTL both rows expire out of the listing.
  fx.advance(PRESENCE_TTL_MS + 1);
  assert.deepEqual(alice.listPresence({ projectSessionId, runId }).participants, []);
  assert.equal(PRESENCE_TTL_MS, 60000);
});

test('T2 legacy mode: with no grants, today\'s send/accept/scheduler-config rights are unchanged', async (t) => {
  const fx = fixture(t);
  const alice = fx.make('alice');
  const bob = fx.make('bob');
  const { runId } = alice.open({ projectSessionId });
  assert.equal(bob.listGrants({ runId }).grants.length, 0);
  const { eventId } = bob.send({ runId, text: 'Bob says hi (legacy).' });
  assert.ok(eventId);
  const rid = await fx.receipt(alice, runId, 'sess-legacy-1');
  const accepted = bob.acceptDecision(decisionFor(runId, rid));
  assert.equal(accepted.accepted, true);
  assert.equal(bob.setSchedulerConfig({ runId, priority: 3 }).runId, runId);
});

test('T3 enforced mode: viewer/editor/coordinator/owner matrix, seeded owner, revoke', async (t) => {
  const fx = fixture(t);
  const alice = fx.make('alice');
  const { runId } = alice.open({ projectSessionId });
  const rid = await fx.receipt(alice, runId, 'sess-matrix-1');

  // First grant (legacy bootstrap): grantor alice is seeded as owner.
  const first = alice.grantRun({ runId, participantId: 'bob', role: 'viewer' });
  assert.equal(first.seededOwner, true);
  assert.deepEqual(alice.listGrants({ runId }).grants.map((g) => [g.participantId, g.role]).sort(),
    [['alice', 'owner'], ['bob', 'viewer']]);

  const bob = fx.make('bob');
  const carol = fx.make('carol');
  const dave = fx.make('dave');
  // viewer: reads OK, send/accept/config rejected typed.
  assert.ok(bob.inbox({ runId }).items.length >= 1);
  assert.equal(bob.evidence({ eventId: rid }).state, 'found');
  assert.throws(() => bob.send({ runId, text: 'viewer send' }), { code: 'E_FORBIDDEN' });
  assert.throws(() => bob.acceptDecision(decisionFor(runId, rid)), { code: 'E_FORBIDDEN' });
  assert.throws(() => bob.setSchedulerConfig({ runId, priority: 1 }), { code: 'E_FORBIDDEN' });
  assert.throws(() => bob.grantRun({ runId, participantId: 'eve', role: 'viewer' }), { code: 'E_FORBIDDEN' });

  // editor: send OK, accept rejected.
  assert.equal(alice.grantRun({ runId, participantId: 'carol', role: 'editor' }).created, true);
  assert.ok(carol.send({ runId, text: 'editor send' }).eventId);
  assert.throws(() => carol.acceptDecision(decisionFor(runId, rid)), { code: 'E_FORBIDDEN' });
  // Non-granted participant in enforced mode reads as viewer.
  const eve = fx.make('eve');
  assert.throws(() => eve.send({ runId, text: 'eve send' }), { code: 'E_FORBIDDEN' });
  assert.ok(eve.inbox({ runId }).items.length >= 1);

  // coordinator: accept OK, scheduler config OK, grant ops rejected.
  assert.equal(alice.grantRun({ runId, participantId: 'dave', role: 'coordinator' }).created, true);
  assert.equal(dave.acceptDecision(decisionFor(runId, rid)).accepted, true);
  assert.equal(dave.setSchedulerConfig({ runId, priority: 2 }).runId, runId);
  assert.throws(() => dave.grantRun({ runId, participantId: 'eve', role: 'editor' }), { code: 'E_FORBIDDEN' });

  // revoke: carol drops back to implicit viewer; last owner cannot be revoked.
  assert.equal(alice.revokeGrant({ runId, participantId: 'carol' }).revoked, true);
  assert.throws(() => carol.send({ runId, text: 'carol after revoke' }), { code: 'E_FORBIDDEN' });
  assert.throws(() => alice.revokeGrant({ runId, participantId: 'alice' }), { code: 'E_CONFLICT' });
  assert.equal(alice.revokeGrant({ runId, participantId: 'carol' }).revoked, false);

  // owner: grant/revoke work for a second owner too.
  alice.grantRun({ runId, participantId: 'bob', role: 'owner' });
  assert.equal(bob.grantRun({ runId, participantId: 'eve', role: 'viewer' }).created, true);
  assert.equal(bob.revokeGrant({ runId, participantId: 'eve' }).revoked, true);
});

test('T4 takeover CAS: wrong expected fails zero-write, correct transfers, held blocks coordinator actions, expired holder frees', async (t) => {
  const fx = fixture(t);
  const alice = fx.make('alice');
  const bob = fx.make('bob');
  const { runId } = alice.open({ projectSessionId });
  alice.grantRun({ runId, participantId: 'bob', role: 'owner' }); // seeds alice owner
  alice.grantRun({ runId, participantId: 'carol', role: 'coordinator' });

  const claim = alice.takeoverRun({ runId });
  assert.equal(claim.holderId, 'alice');
  assert.equal(claim.previousHolderId, null);
  alice.heartbeatPresence({ participantId: 'alice', projectSessionId, runId });
  assert.equal(takeoverEvents(alice, runId).length, 1);
  assert.equal(takeoverEvents(alice, runId)[0].to, 'coordinator');
  assert.equal(takeoverEvents(alice, runId)[0].text, 'takeover:-->alice');

  // Coordinator cannot takeover (owner-only); wrong expected on a live holder
  // fails with zero writes (no new takeover event, holder unchanged).
  assert.throws(() => fx.make('carol').takeoverRun({ runId }), { code: 'E_FORBIDDEN' });
  assert.throws(() => bob.takeoverRun({ runId, expectedHolderId: 'carol' }), { code: 'E_HELD' });
  assert.equal(alice.listGrants({ runId }).holder.holderId, 'alice');
  assert.equal(takeoverEvents(alice, runId).length, 1);

  // Correct expected transfers the claim and records exactly one more event.
  const moved = bob.takeoverRun({ runId, expectedHolderId: 'alice' });
  assert.equal(moved.holderId, 'bob');
  assert.equal(moved.previousHolderId, 'alice');
  assert.equal(takeoverEvents(alice, runId).length, 2);
  bob.heartbeatPresence({ participantId: 'bob', projectSessionId, runId });

  // Former holder alice (still owner) is now non-holder: coordinator actions
  // fail 'held by bob', ordinary editor sends still work.
  const rid = await fx.receipt(alice, runId, 'sess-held-1');
  assert.throws(() => alice.acceptDecision(decisionFor(runId, rid)), { code: 'E_HELD', message: /held by bob since/ });
  assert.throws(() => alice.setSchedulerConfig({ runId, priority: 9 }), { code: 'E_HELD' });
  assert.ok(alice.send({ runId, text: 'alice still sends as editor+' }).eventId);
  // And bob's coordinator action now works.
  assert.equal(bob.acceptDecision(decisionFor(runId, rid)).accepted, true);

  // Expired holder (no fresh heartbeat past the TTL): takeover without an
  // expected holder succeeds.
  fx.advance(PRESENCE_TTL_MS + 1);
  assert.equal(alice.listGrants({ runId }).holder.live, false);
  const reclaimed = alice.takeoverRun({ runId });
  assert.equal(reclaimed.holderId, 'alice');
  assert.equal(takeoverEvents(alice, runId).length, 3);
});

test('T5 concurrent takeover race: exactly one winner, one takeover event', async (t) => {
  const fx = fixture(t);
  const alice = fx.make('alice');
  const { runId } = alice.open({ projectSessionId });
  alice.grantRun({ runId, participantId: 'bob', role: 'owner' });

  const [a, b] = await Promise.allSettled([
    Promise.resolve().then(() => alice.takeoverRun({ runId })),
    Promise.resolve().then(() => fx.make('bob').takeoverRun({ runId })),
  ]);
  const settled = [a, b];
  assert.equal(settled.filter((r) => r.status === 'fulfilled').length, 1);
  assert.equal(settled.filter((r) => r.status === 'rejected').length, 1);
  assert.equal(settled.find((r) => r.status === 'rejected').reason.code, 'E_HELD');
  assert.equal(takeoverEvents(alice, runId).length, 1);
  const winner = settled.find((r) => r.status === 'fulfilled').value.holderId;
  assert.equal(alice.listGrants({ runId }).holder.holderId, winner);
});

test('T6 supervisor interplay: variant selection by a non-holder coordinator reports held, nothing advances twice', async (t) => {
  const fx = fixture(t);
  const alice = fx.make('alice');
  const carol = fx.make('carol'); // non-holder coordinator drives the supervisor calls
  const { runId } = alice.open({ projectSessionId });
  alice.grantRun({ runId, participantId: 'carol', role: 'coordinator' }); // seeds alice owner
  alice.takeoverRun({ runId }); // holder = alice, live at this clock
  alice.heartbeatPresence({ participantId: 'alice', projectSessionId, runId });

  const delivery = path.join(fx.directory, 'delivery');
  fs.mkdirSync(delivery, { recursive: true });
  let creates = 0;
  const delegate = async (args, beforeLaunch) => {
    beforeLaunch?.();
    creates += 1;
    const sessionId = 'variant-sess-' + creates;
    fx.byKey.set(args.idempotencyKey, sessionId);
    fx.sessions.set(sessionId, { status: 'completed', turn: 1 });
    return { sessionId };
  };
  const call = async (name, args) => {
    const runs = carol;
    const routes = {
      silka_run_followups: (a) => runs.followups(a),
      silka_run_observe: (a) => runs.observe(a),
      silka_run_inbox: (a) => runs.inbox(a),
      silka_run_evidence: (a) => runs.evidence(a),
      silka_run_spawn_variants: (a) => runs.spawnVariants(a),
      silka_run_variants: (a) => runs.listVariants(a),
      silka_run_select_variant: (a) => runs.selectVariant(a),
      silka_run_mark_variant_exhausted: (a) => runs.markVariantExhausted(a),
    };
    if (!routes[name]) throw Object.assign(new Error('unexpected call ' + name), { code: 'E_INPUT' });
    return routes[name](args);
  };
  const checkpoints = [{ task: 'Variant checkpoint.', acceptance: 'One passes.',
    variants: { count: 2 } }];
  const sup2 = createMissionSupervisor({
    projectSessionId, runId, checkpoints, target: { projectSessionId, repo: 'fixture/repo', pr: 7 },
    directory: delivery, call, delegate,
    reserveDelegation: (id, pid, key) => carol.reserveDelegation(id, pid, key),
    publishPass: async () => [], verify: async () => ({ passed: true }),
    now: fx.nowIso,
  });
  // Drive passes through delegation; mint receipts once both variants launched.
  let held;
  for (let i = 0; i < 6 && !held; i += 1) {
    const result = await sup2.pass();
    if (result.state === 'held') held = result;
    if (creates === 2) {
      for (const sid of fx.byKey.values()) await alice.observe({ runId, projectSessionId, sessionId: sid, turn: 1 });
    }
  }
  assert.ok(held, 'pass must report held instead of selecting a variant');
  assert.equal(held.action, 'noop');
  assert.equal(held.holderId, 'alice');
  assert.equal(carol.listVariants({ runId, checkpointIndex: 0 }).selection, null);
  const createsAfterHeld = creates;
  const again = await sup2.pass();
  assert.equal(again.state, 'held');
  assert.equal(creates, createsAfterHeld, 'no double advance: no new delegation, no selection');
  assert.equal(carol.listVariants({ runId, checkpointIndex: 0 }).selection, null);
});

test('T6b scheduler: config seeding denied as held reports held and runs no pass', async (t) => {
  const fx = fixture(t);
  const runId = '00000000-0000-4000-8000-000000000009';
  let passes = 0;
  const held = Object.assign(new Error('Run is held by alice since 2026-01-01T00:00:00.000Z.'),
    { code: 'E_HELD', holderId: 'alice', holderSince: '2026-01-01T00:00:00.000Z' });
  const scheduler = createMissionScheduler({
    projectSessionId, now: fx.nowIso, capacityReached: () => false, log: () => {},
    store: {
      list: async () => [{ runId, projectSessionId, priority: 0,
        wake: { onMessageToDot: false }, hasConfig: false,
        state: { lastAdvancedAt: null, readySince: null, fileSnapshots: {},
          lastCronFireMinute: null, lastMessageEventId: null } }],
      update: async () => {},
      setConfig: async () => { throw held; },
      dotPendingByRun: async () => ({}),
    },
    missions: [{ runId, checkpoints: [{ task: 'Task.', acceptance: 'Accepted.' }], priority: 2 }],
    makeSupervisor: () => ({
      peek: async () => ({ ready: true, active: false, terminal: false,
        state: 'waiting-worker', action: 'delegate', checkpointIndex: 0 }),
      pass: async () => { passes += 1; return { state: 'waiting-worker', action: 'delegate' }; },
    }),
  });
  const tick = await scheduler.tick();
  assert.equal(tick.state, 'held');
  assert.equal(tick.reason, 'held-by-holder');
  assert.equal(tick.holderId, 'alice');
  assert.equal(passes, 0);
});

test('T7 telemetry: first-seen/expiry transitions only for presence; granted/revoked/takeover ids-only', async (t) => {
  const fx = fixture(t);
  const alice = fx.make('alice');
  const bob = fx.make('bob');
  const { runId } = alice.open({ projectSessionId });
  for (let i = 0; i < 3; i += 1) {
    alice.heartbeatPresence({ participantId: 'alice', projectSessionId, runId });
  }
  // Heartbeat spam inside the TTL emits nothing after the first sighting.
  assert.equal(fx.sink.events.filter((e) => e.name === 'presence.heartbeat').length, 1);
  fx.advance(PRESENCE_TTL_MS + 1);
  alice.listPresence({ projectSessionId, runId }); // expiry transition (prune)
  alice.listPresence({ projectSessionId, runId }); // no repeat
  assert.equal(fx.sink.events.filter((e) => e.name === 'presence.heartbeat').length, 2);
  assert.deepEqual(
    fx.sink.events.filter((e) => e.name === 'presence.heartbeat').map((e) => e.outcome),
    ['first-seen', 'expired']);
  alice.heartbeatPresence({ participantId: 'alice', projectSessionId, runId });
  assert.equal(fx.sink.events.filter((e) => e.name === 'presence.heartbeat').length, 3);

  alice.grantRun({ runId, participantId: 'bob', role: 'owner' });
  alice.takeoverRun({ runId });
  assert.throws(() => bob.takeoverRun({ runId, expectedHolderId: 'carol' }), { code: 'E_HELD' });
  bob.takeoverRun({ runId, expectedHolderId: 'alice' });
  alice.revokeGrant({ runId, participantId: 'bob' }); // bob is owner now? alice revokes bob
  const byName = (name) => fx.sink.events.filter((e) => e.name === name);
  assert.equal(byName('run.granted').length >= 1, true);
  assert.equal(byName('run.takeover_claimed').length, 2);
  assert.equal(byName('run.takeover_denied').length, 1);
  assert.equal(byName('run.revoked').length, 1);
  // Ids only: no message/criterion bodies anywhere in the stream.
  const serialized = JSON.stringify(fx.sink.events);
  assert.ok(!serialized.includes('viewer send'));
  assert.ok(!serialized.includes('Accept receipt'));
  for (const e of byName('run.takeover_claimed')) {
    assert.equal(e.runId, runId);
    assert.ok(e.attributes?.participantId, 'takeover carries participant id attribute');
  }
});

test('T8 MCP bridge: heartbeat tool claims carry the connected client name when meta omits it', async (t) => {
  const seen = [];
  const runTools = {
    tools: [{
      name: 'silka_run_heartbeat_presence', description: 'test heartbeat',
      inputSchema: { type: 'object', additionalProperties: false,
        properties: { participantId: { type: 'string' }, projectSessionId: { type: 'string' },
          meta: { type: 'object', additionalProperties: false,
            properties: { clientName: { type: 'string' }, cursor: { type: 'string' } } } },
        required: ['projectSessionId'] },
    }],
    actions: new Map([['silka_run_heartbeat_presence', async (args) => { seen.push(args); return { ok: true }; }]]),
  };
  const unused = async () => { throw Object.assign(new Error('unused'), { code: 'E_POLICY' }); };
  const server = new Server({ name: 'silka-test', version: '0.0.0' }, { capabilities: { tools: {} } });
  registerDelegationTools(server, { delegate: unused, status: unused, send: unused }, null, runTools);
  const client = new Client({ name: 'multiplayer-test-client', version: '0.0.0' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  await client.connect(b);
  t.after(async () => { await client.close(); await server.close(); });
  await client.callTool({ name: 'silka_run_heartbeat_presence',
    arguments: { projectSessionId, meta: { cursor: 'inbox-3' } } });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].meta.clientName, 'multiplayer-test-client');
  assert.equal(seen[0].meta.cursor, 'inbox-3');
});
