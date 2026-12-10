import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createPersistentRuns } from '../src/silka/persistent-runs.mjs';
import { createDelegation } from '../src/silka/delegation.mjs';
import { createMissionSupervisor } from '../src/silka/mission-supervisor.mjs';
import { runFollowupPass } from '../src/silka/run-followup.mjs';
import { watchCompletion, publishRunMessage } from '../src/silka/project-completion.mjs';

// MISSION-PERSISTENT-AGENTS.md section 3 invariants, checked as properties.
// Hand-rolled seeded generators only (mulberry32 + small op builders); every
// iteration is deterministic from its seed. Iteration budgets (tuned so this
// file stays well under ~60 s on this machine):
//   P1 200 interleavings (2 checkpoints, 3 in ~25%), 5 random ops + drive
//   P2 140 terminal triples        P4 150 (status, exitCode, evidence) triples
//   P3 32 send/recreate sequences  P5 64 delivery-state combinations
//   P6 32 duplicate-call sequences (real delegation ledger)
const P1_ITERATIONS = 200;
const P2_ITERATIONS = 140;
const P3_ITERATIONS = 32;
const P4_ITERATIONS = 150;
const P5_ITERATIONS = 64;
const P6_ITERATIONS = 32;

const projectSessionId = '00000000-0000-4000-8000-000000000001';
const target = { projectSessionId, repo: 'fixture/repo', pr: 11 };
const sha = (value) => createHash('sha256').update(value).digest('hex');
const expectedCodes = new Set(['E_NOT_FOUND', 'E_CONFLICT', 'E_STATUS', 'E_INPUT', 'E_POLICY', 'E_STATE', 'E_SCOPE']);

// Tiny seeded PRNG (mulberry32) + generator helpers. No dependencies.
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function makeGen(seed) {
  const rng = mulberry32(seed);
  return {
    next: () => rng(),
    int: (n) => Math.floor(rng() * n),
    pick: (arr) => arr[Math.floor(rng() * arr.length)],
    chance: (p) => rng() < p,
  };
}
function ignoreExpected(err) {
  if (!expectedCodes.has(err?.code)) throw err;
}
const decisionPayload = (runId, eventId) => ({
  runId, eventId, commentId: 9000, draftSha256: sha('draft:' + eventId),
  criterion: 'Accept receipt ' + eventId.slice(0, 8) + '.',
});

// Mission world for P1/P3: real persistent-runs store, real supervisor and
// real follow-up publisher claim, counting fake publisher, and a fake
// delegate that honours the delegation contract (reserve via beforeLaunch
// first, then create at most one session per idempotency key; a repeat key
// returns the same session). The real delegation ledger's own dedup is
// exercised in P6 and in test/mission-supervisor.test.mjs.
function missionWorld(directory) {
  const runsDirectory = path.join(directory, 'runs');
  const deliveryDirectory = path.join(directory, 'delivery');
  fs.mkdirSync(deliveryDirectory, { recursive: true });
  const sessions = new Map();
  const byKey = new Map();
  const createsByKey = new Map();
  const artifacts = new Map();
  const comments = new Map();
  const bodies = [];
  let seq = 0;
  const publisher = {
    bodies, comments,
    checkTarget: async () => {},
    find: async (body) => comments.get(body),
    publish: async (body) => {
      bodies.push(body);
      if (!comments.has(body)) comments.set(body, 100 + comments.size + 1);
      return comments.get(body);
    },
  };
  const makeRuns = () => createPersistentRuns({
    directory: runsDirectory, completionTarget: target, actor: 'fixture',
    authorize: (id) => {
      if (id !== projectSessionId) throw Object.assign(new Error('unavailable'), { code: 'E_NOT_FOUND' });
    },
    findRackSession: (_id, key) => byKey.get(key) ?? null,
    observe: async (_pid, sid) => {
      const s = sessions.get(sid);
      if (!s) return { sessionId: sid, status: 'unavailable' };
      const terminal = ['completed', 'failed', 'cancelled'].includes(s.status);
      return { sessionId: sid, turn: s.turnCount, status: s.status,
        ...(terminal ? { evidence: { observed: { exitCode: s.exitCode } } } : {}) };
    },
  });
  function fakeDelegate(args, beforeLaunch) {
    beforeLaunch?.();
    const existing = byKey.get(args.idempotencyKey);
    if (existing) return { sessionId: existing, reused: true };
    seq += 1;
    const sessionId = 'world-session-' + seq;
    sessions.set(sessionId, { status: 'running', turnCount: 1, exitCode: 0 });
    byKey.set(args.idempotencyKey, sessionId);
    createsByKey.set(args.idempotencyKey, (createsByKey.get(args.idempotencyKey) ?? 0) + 1);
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
  const sweep = () => runFollowupPass({ target, directory: deliveryDirectory, call, publisher });
  const verify = async ({ evidence }) => {
    const artifact = artifacts.get(evidence.execution.binding.sessionId);
    return evidence.execution.status === 'completed' && evidence.execution.exitCode === 0
      && typeof artifact === 'string' && /^[a-f0-9]{64}$/.test(artifact);
  };
  const makeSup = (runId, checkpoints) => createMissionSupervisor({
    projectSessionId, runId, checkpoints, target, directory: deliveryDirectory, call,
    delegate: fakeDelegate,
    reserveDelegation: (id, pid, key) => makeRuns().reserveDelegation(id, pid, key),
    publisher, verify,
  });
  const completeSession = (sessionId) => {
    const s = sessions.get(sessionId);
    if (s && s.status === 'running') {
      artifacts.set(sessionId, sha('artifact:' + sessionId));
      s.status = 'completed';
    }
  };
  // Lock-free snapshot of the durable store, for assertion/drive reads only.
  // Mutations still go through the real locked API.
  const readDb = () => {
    try { return JSON.parse(fs.readFileSync(path.join(runsDirectory, 'runs.json'), 'utf8')); }
    catch { return { runs: {}, events: {}, followups: {} }; }
  };
  return { runsDirectory, deliveryDirectory, sessions, byKey, createsByKey, artifacts,
    publisher, bodies, comments, makeRuns, fakeDelegate, call, sweep, makeSup, completeSession, readDb };
}
const cpKey = (runId, i) => `mission:${runId}:cp:${i}`;
const cpFields = (runId, i) => ({
  workspace: 'sample-api', role: 'implement', access: 'workspace-write',
  task: `Checkpoint ${i + 1} task.`, acceptance: `Checkpoint ${i + 1} acceptance.`,
  idempotencyKey: cpKey(runId, i),
});
const inboxOf = (world, runId) => world.makeRuns().inbox({ runId, limit: 100 }).items;

test('Invariant 1 property: at most one delegation, publication and acceptance per checkpoint under randomized interleavings (200 seeds)', async () => {
  const opPool = ['delegate', 'observe', 'publish', 'accept', 'pass', 'recreate', 'observe', 'delegate', 'accept', 'recreate'];
  for (let iter = 0; iter < P1_ITERATIONS; iter += 1) {
    const seed = 0xC0FFEE + iter * 7919;
    const gen = makeGen(seed);
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-inv1-'));
    try {
      const world = missionWorld(directory);
      const { runId } = world.makeRuns().open({ projectSessionId });
      const nCp = gen.chance(0.2) ? 3 : 2;
      const checkpoints = Array.from({ length: nCp }, (_, i) => {
        const { idempotencyKey, ...rest } = cpFields(runId, i);
        return rest;
      });
      let sup = world.makeSup(runId, checkpoints);
      const delegated = () => Array.from({ length: nCp }, (_, i) => world.byKey.get(cpKey(runId, i))).filter(Boolean);
      const acceptFor = (receiptEventId) => world.makeRuns().acceptDecision(decisionPayload(runId, receiptEventId));
      const dbItems = () => {
        const db = world.readDb();
        return (db.runs[runId]?.events ?? []).map((id) => db.events[id].view);
      };

      for (let step = 0; step < 5; step += 1) {
        const op = gen.pick(opPool);
        try {
          if (op === 'pass') await sup.pass();
          else if (op === 'recreate') sup = world.makeSup(runId, checkpoints);
          else if (op === 'delegate') {
            const firstOpen = Array.from({ length: nCp }, (_, i) => i).find((i) => !world.byKey.has(cpKey(runId, i)));
            const i = firstOpen ?? gen.int(nCp);
            world.fakeDelegate(cpFields(runId, i), () => world.makeRuns().reserveDelegation(runId, projectSessionId, cpKey(runId, i)));
          } else if (op === 'observe') {
            const sessions = delegated();
            if (sessions.length) {
              const sid = gen.pick(sessions);
              await world.makeRuns().observe({ runId, projectSessionId, sessionId: sid, turn: 1 });
            }
          } else if (op === 'publish') await world.sweep();
          else if (op === 'accept') {
            const items = dbItems();
            const open = items.filter((x) => x.source === 'runtime'
              && !items.some((y) => y.decision && y.replyTo === x.eventId));
            if (open.length) acceptFor(gen.pick(open).eventId);
          }
        } catch (err) { ignoreExpected(err); }
        // Environment step: workers may finish between operations.
        for (const sid of delegated()) if (gen.chance(0.5)) world.completeSession(sid);
      }

      // Deterministic drive to completion, whatever the interleaving reached:
      // delegate anything missing, finish every worker, one publish sweep,
      // accept the non-last receipts (bound by session), then fresh passes.
      for (let i = 0; i < nCp; i += 1) {
        if (!world.byKey.has(cpKey(runId, i))) {
          world.fakeDelegate(cpFields(runId, i), () => world.makeRuns().reserveDelegation(runId, projectSessionId, cpKey(runId, i)));
        }
        world.completeSession(world.byKey.get(cpKey(runId, i)));
      }
      await world.sweep();
      for (let i = 0; i < nCp - 1; i += 1) {
        const db = world.readDb();
        const items = dbItems();
        const sessionId = world.byKey.get(cpKey(runId, i));
        const receipt = items.filter((x) => x.source === 'runtime')
          .find((x) => db.events[x.eventId]?.receipt?.binding.sessionId === sessionId);
        if (receipt && !items.some((y) => y.decision && y.replyTo === receipt.eventId)) acceptFor(receipt.eventId);
      }
      let final;
      for (let attempt = 0; attempt < 3 && final?.state !== 'complete'; attempt += 1) {
        final = await world.makeSup(runId, checkpoints).pass();
      }
      const ctx = `seed=${seed} iter=${iter}`;
      assert.equal(final.state, 'complete', `${ctx}: mission must complete, got ${JSON.stringify(final)}`);

      // Delegations per checkpoint == 1 (creation count and follow-up rows).
      for (let i = 0; i < nCp; i += 1) {
        assert.equal(world.createsByKey.get(cpKey(runId, i)), 1, `${ctx}: checkpoint ${i} created != 1 time`);
      }
      const rows = Object.values(world.readDb().followups ?? {}).filter((r) => r.runId === runId);
      assert.equal(rows.length, nCp, `${ctx}: follow-up rows != checkpoint count`);

      const items = dbItems();
      const receipts = items.filter((x) => x.source === 'runtime');
      const decisions = items.filter((x) => x.decision);
      assert.equal(receipts.length, nCp, `${ctx}: receipt count`);
      assert.equal(new Set(receipts.map((r) => r.eventId)).size, nCp, `${ctx}: receipt ids unique`);
      // Publications per receipt == 1, total posts == checkpoints.
      assert.equal(world.bodies.length, nCp, `${ctx}: total posts ${world.bodies.length} != ${nCp}`);
      for (const receipt of receipts) {
        const posts = world.bodies.filter((b) => b === 'silka:completed ' + receipt.eventId).length;
        assert.equal(posts, 1, `${ctx}: receipt ${receipt.eventId} published ${posts} times`);
        const accepted = decisions.filter((d) => d.replyTo === receipt.eventId).length;
        assert.ok(accepted <= 1, `${ctx}: receipt accepted ${accepted} times`);
      }
      // Receipts bind to distinct checkpoint sessions (inbox order is
      // completion order, which may differ from checkpoint order).
      const db = world.readDb();
      const bindings = receipts.map((r) => db.events[r.eventId].receipt.binding.sessionId);
      assert.deepEqual([...bindings].sort(),
        Array.from({ length: nCp }, (_, i) => world.byKey.get(cpKey(runId, i))).sort(),
        `${ctx}: receipt bindings must be exactly the checkpoint sessions`);
      // Every non-last checkpoint was decided exactly once (drive guarantee),
      // keyed by the binding session rather than inbox position.
      for (let i = 0; i < nCp - 1; i += 1) {
        const receiptEventId = receipts[bindings.indexOf(world.byKey.get(cpKey(runId, i)))].eventId;
        assert.equal(decisions.filter((d) => d.replyTo === receiptEventId).length, 1,
          `${ctx}: non-last checkpoint ${i} must have exactly one acceptance`);
      }
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  }
});

// Shared-store harness for the direct observe/send properties (P2/P4/P5):
// one runs store, a fresh run + session per iteration, observe callback
// driven by a mutable session map.
function directWorld(t, { wakeOnMessages = false } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-inv-direct-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const sessions = new Map();
  const runsTarget = { projectSessionId, repo: 'fixture/repo', pr: 5, wakeOnMessages };
  const makeRuns = () => createPersistentRuns({
    directory, completionTarget: runsTarget, actor: 'fixture',
    authorize: (id) => {
      if (id !== projectSessionId) throw Object.assign(new Error('unavailable'), { code: 'E_NOT_FOUND' });
    },
    observe: async (_pid, sid) => {
      const s = sessions.get(sid);
      if (!s) return { sessionId: sid, status: 'unavailable' };
      return { sessionId: sid, turn: 1, status: s.status, ...(s.evidence ? { evidence: s.evidence } : {}) };
    },
  });
  const evidenceFor = (exitCode, hasExit) => (hasExit ? { observed: { exitCode } } : undefined);
  return { directory, sessions, makeRuns, runsTarget, evidenceFor };
}

test('Invariant 2 property: any terminal worker turn leaves exactly one durable receipt and replay returns the same event (140 seeds)', async (t) => {
  // Fresh store every 40 iterations keeps whole-store parse costs flat.
  let world = directWorld(t);
  for (let iter = 0; iter < P2_ITERATIONS; iter += 1) {
    if (iter > 0 && iter % 40 === 0) world = directWorld(t);
    const { sessions, makeRuns, evidenceFor } = world;
    const gen = makeGen(0xBEEF00 + iter * 104729);
    const sessionId = 'inv2-session-' + iter;
    const { runId } = makeRuns().open({ projectSessionId });
    const status = gen.pick(['completed', 'failed', 'cancelled']);
    const exitKind = gen.pick(['zero', 'nonzero', 'missing', 'noninteger']);
    const exitValue = exitKind === 'zero' ? 0
      : exitKind === 'nonzero' ? gen.pick([1, 2, 3, 127])
      : exitKind === 'noninteger' ? gen.pick(['0', 1.5, true])
      : null;
    const knownExit = exitKind === 'zero' || exitKind === 'nonzero' ? exitValue : null;
    const expectedStatus = status === 'completed' && knownExit !== null && knownExit !== 0 ? 'failed' : status;
    const expectedExecution = knownExit === null ? 'terminal_unknown' : 'exited';
    const ctx = `iter=${iter} status=${status} exitKind=${exitKind} exit=${String(exitValue)}`;

    sessions.set(sessionId, { status: 'running' });
    if (gen.chance(0.3)) {
      const pending = await makeRuns().observe({ runId, projectSessionId, sessionId, turn: 1 });
      assert.deepEqual(pending, { state: 'pending' }, ctx);
      assert.equal(makeRuns().inbox({ runId }).items.filter((x) => x.source === 'runtime').length, 0, ctx);
    }
    sessions.set(sessionId, { status, evidence: evidenceFor(exitValue, exitKind !== 'missing') });
    const first = await makeRuns().observe({ runId, projectSessionId, sessionId, turn: 1 });
    assert.equal(first.state, 'terminal', ctx);
    assert.equal(first.status, expectedStatus, ctx);
    const replay = await makeRuns().observe({ runId, projectSessionId, sessionId, turn: 1 });
    assert.deepEqual(replay, first, `${ctx}: replay must return the same eventId/status`);
    const items = makeRuns().inbox({ runId }).items;
    const receipts = items.filter((x) => x.source === 'runtime');
    assert.equal(receipts.length, 1, `${ctx}: exactly one receipt event`);
    assert.equal(receipts[0].eventId, first.eventId, ctx);
    const { execution } = makeRuns().evidence({ eventId: first.eventId });
    assert.equal(execution.status, expectedStatus, ctx);
    assert.equal(execution.rackStatus, status, ctx);
    assert.equal(execution.exitCode, knownExit, ctx);
    assert.equal(execution.execution, expectedExecution, ctx);
    assert.deepEqual(receipts[0].receipt, { execution: expectedExecution, exitCode: knownExit, verification: 'not_verified' }, ctx);
  }
});

test('Invariant 4 property: no false completion over random (status, exitCode, evidence) triples (150 seeds)', async (t) => {
  let world = directWorld(t);
  for (let iter = 0; iter < P4_ITERATIONS; iter += 1) {
    if (iter > 0 && iter % 40 === 0) world = directWorld(t);
    const { sessions, makeRuns } = world;
    const gen = makeGen(0xFACE00 + iter * 15485863);
    const sessionId = 'inv4-session-' + iter;
    const { runId } = makeRuns().open({ projectSessionId });
    const status = gen.pick(['completed', 'completed', 'failed', 'cancelled', 'running']);
    const exitPick = gen.pick(['absent', 'zero', 'one', 'two', 'big', 'text', 'float']);
    const exitValue = { absent: undefined, zero: 0, one: 1, two: 2, big: 255, text: '0', float: 0.5 }[exitPick];
    const shape = gen.pick(['full', 'empty-observed', 'no-observed', 'no-evidence']);
    // The exit code is only known when the evidence shape actually carries it.
    const knownExit = shape === 'full' && Number.isSafeInteger(exitValue) ? exitValue : null;
    const evidence = shape === 'full' ? { observed: { exitCode: exitValue } }
      : shape === 'empty-observed' ? { observed: {} }
      : shape === 'no-observed' ? {}
      : undefined;
    const ctx = `iter=${iter} status=${status} exit=${exitPick} shape=${shape}`;
    sessions.set(sessionId, { status, ...(evidence ? { evidence } : {}) });
    const result = await makeRuns().observe({ runId, projectSessionId, sessionId, turn: 1 });
    if (status === 'running') {
      assert.deepEqual(result, { state: 'pending' }, ctx);
      assert.equal(makeRuns().inbox({ runId }).items.filter((x) => x.source === 'runtime').length, 0, ctx);
      continue;
    }
    assert.equal(result.state, 'terminal', ctx);
    const { execution } = makeRuns().evidence({ eventId: result.eventId });
    // No false completion: a completed receipt never carries a known nonzero exit.
    if (execution.status === 'completed') {
      assert.ok(execution.exitCode === 0
        || (execution.exitCode === null && execution.execution === 'terminal_unknown'),
        `${ctx}: completed receipt with exitCode=${execution.exitCode} execution=${execution.execution}`);
    }
    assert.ok(!(execution.status === 'completed' && knownExit !== null && knownExit !== 0), ctx);
    // A completed Rack claim with a known nonzero exit is receipted failed,
    // and the nonzero code is recorded. (An observed 'failed' with exit 0 is
    // committed semantics: the observed failure wins, so the converse
    // implication is asserted only in this direction.)
    if (execution.rackStatus === 'completed' && knownExit !== null && knownExit !== 0) {
      assert.equal(execution.status, 'failed', ctx);
      assert.equal(execution.exitCode, knownExit, ctx);
    }
    if (knownExit !== null) assert.equal(execution.exitCode, knownExit, `${ctx}: known exit must be recorded verbatim`);
    const [item] = makeRuns().inbox({ runId }).items;
    assert.equal(item.receipt.verification, 'not_verified', ctx);
  }
});

test('Invariant 3 property: no accepted send is lost across supervisor recreation (32 seeds)', async () => {
  for (let iter = 0; iter < P3_ITERATIONS; iter += 1) {
    const gen = makeGen(0xD15EA5E + iter * 31337);
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-inv3-'));
    try {
      const world = missionWorld(directory);
      const { runId } = world.makeRuns().open({ projectSessionId });
      const checkpoints = [2].map((n) => Array.from({ length: n }, (_, i) => {
        const { idempotencyKey, ...rest } = cpFields(runId, i);
        return rest;
      }))[0];
      let sup = world.makeSup(runId, checkpoints);
      await sup.pass(); // delegates checkpoint 0 durably
      world.completeSession(world.byKey.get(cpKey(runId, 0)));
      const accepted = [];
      const steps = 5 + gen.int(4);
      for (let k = 0; k < steps; k += 1) {
        const op = gen.pick(['send', 'send', 'reply', 'recreate', 'recreate', 'pass']);
        try {
          if (op === 'send' || op === 'reply') {
            const text = `message ${iter}-${k}`;
            const args = { runId, text };
            if (op === 'reply') {
              const receipt = inboxOf(world, runId).find((x) => x.source === 'runtime');
              if (receipt) args.replyTo = receipt.eventId;
            }
            const { eventId } = world.makeRuns().send(args, `inv3-${iter}-${k}`);
            accepted.push(eventId);
          } else if (op === 'recreate') {
            sup = world.makeSup(runId, checkpoints);
            const ids = new Set(inboxOf(world, runId).map((x) => x.eventId));
            for (const eventId of accepted) assert.ok(ids.has(eventId), `iter=${iter} step=${k}: accepted send lost at recreation`);
          } else {
            await sup.pass();
          }
        } catch (err) { ignoreExpected(err); }
      }
      const ids = new Set(inboxOf(world, runId).map((x) => x.eventId));
      for (const eventId of accepted) assert.ok(ids.has(eventId), `iter=${iter}: accepted send ${eventId} missing from final inbox`);
      const participant = inboxOf(world, runId).filter((x) => x.source === 'participant' && !x.decision);
      assert.equal(participant.length, accepted.length, `iter=${iter}: participant count must equal accepted sends`);
      assert.deepEqual(participant.map((x) => x.eventId), accepted, `iter=${iter}: send order preserved in inbox`);
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  }
});

test('Invariant 5 property: delivery, receipt and verification never upgrade each other (64 seeds)', async (t) => {
  let world = directWorld(t, { wakeOnMessages: true });
  const comments = new Map();
  const posts = [];
  const receiptPresentAtPost = new Map();
  let postSeq = 0;
  const publisher = {
    checkTarget: async () => {},
    find: async (body) => comments.get(body),
    publish: async (body) => {
      posts.push(body);
      const eventId = body.split(' ')[1];
      if (!comments.has(body)) comments.set(body, 700 + (++postSeq));
      // Was a runtime receipt for this event already durable when posted?
      // (Lock-free durable read; posting itself is the publisher's job.)
      try {
        const db = JSON.parse(fs.readFileSync(path.join(world.directory, 'runs.json'), 'utf8'));
        const rid = runIdOf(eventId);
        receiptPresentAtPost.set(body, Boolean(rid)
          && (db.runs[rid]?.events ?? []).some((id) => id === eventId && db.events[id]?.view?.source === 'runtime'));
      } catch { receiptPresentAtPost.set(body, false); }
      return comments.get(body);
    },
  };
  const runByEvent = new Map();
  const runIdOf = (eventId) => runByEvent.get(eventId);
  for (let iter = 0; iter < P5_ITERATIONS; iter += 1) {
    if (iter > 0 && iter % 20 === 0) world = directWorld(t, { wakeOnMessages: true });
    const { directory, sessions, makeRuns, runsTarget } = world;
    const gen = makeGen(0x5EED00 + iter * 8191);
    const sessionId = 'inv5-session-' + iter;
    const { runId } = makeRuns().open({ projectSessionId });
    const postsBefore = posts.length;
    const { eventId: participantEventId } = makeRuns().send({ runId, text: `note ${iter}` });
    runByEvent.set(participantEventId, runId);
    const doMessage = gen.chance(0.4);
    const doAccept = gen.chance(0.5);
    sessions.set(sessionId, { status: 'running' });
    const pending = await makeRuns().observe({ runId, projectSessionId, sessionId, turn: 1 });
    assert.deepEqual(pending, { state: 'pending' }, `iter=${iter}`);
    sessions.set(sessionId, { status: 'completed', evidence: { observed: { exitCode: gen.pick([0, 0, 1]) } } });
    const receipt = await makeRuns().observe({ runId, projectSessionId, sessionId, turn: 1 });
    assert.equal(receipt.state, 'terminal', `iter=${iter}`);
    runByEvent.set(receipt.eventId, runId);
    const ctx = `iter=${iter} accept=${doAccept} message=${doMessage}`;

    if (doMessage) {
      const delivered = await publishRunMessage({
        projectSessionId, runId, eventId: participantEventId,
        repo: runsTarget.repo, pr: runsTarget.pr,
        stateFile: path.join(directory, `inv5-msg-${iter}.json`),
      }, publisher);
      assert.ok(Number.isSafeInteger(delivered.commentId), ctx);
    }
    const doDeliver = gen.chance(0.6);
    if (doDeliver) {
      const done = await watchCompletion({
        projectSessionId, sessionId, turn: 1, repo: runsTarget.repo, pr: runsTarget.pr,
        stateFile: path.join(directory, `inv5-${iter}.json`), timeoutMs: 2000, runId,
      }, { publisher, status: () => makeRuns().observe({ runId, projectSessionId, sessionId, turn: 1 }) });
      assert.equal(done.eventId, receipt.eventId, ctx);
      // A sent record exists only because a durable receipt existed first.
      assert.equal(receiptPresentAtPost.get('silka:completed ' + receipt.eventId), true, `${ctx}: posted before receipt durable`);
    }
    let acceptanceEventId = null;
    if (doAccept) {
      acceptanceEventId = makeRuns().acceptDecision(decisionPayload(runId, receipt.eventId)).eventId;
    }
    const ev = makeRuns().evidence({ eventId: receipt.eventId });
    assert.equal(ev.state, 'found', ctx);
    assert.equal(ev.verification.state, 'not_verified', `${ctx}: verification must never upgrade via delivery or acceptance`);
    if (doAccept) {
      assert.equal(ev.decision.state, 'accepted', ctx);
      assert.equal(ev.decision.eventId, acceptanceEventId, ctx);
    } else {
      assert.equal(Object.hasOwn(ev, 'decision'), false, `${ctx}: receipt without acceptance carries no decision`);
    }
    // Participant messages never become execution evidence, even once delivered.
    const pEv = makeRuns().evidence({ eventId: participantEventId });
    assert.equal(pEv.state, 'unavailable', ctx);
    assert.equal(Object.hasOwn(pEv, 'execution'), false, ctx);
    // Every post recorded in this iteration names a durable receipt (or a
    // participant message that stays evidence-free), never a bare completion.
    for (const body of posts.slice(postsBefore)) {
      const [, eventId] = body.split(' ');
      if (body.startsWith('silka:completed ')) {
        assert.equal(receiptPresentAtPost.get(body), true, `${ctx}: completion posted without receipt`);
      } else {
        assert.equal(eventId, participantEventId, ctx);
        assert.equal(makeRuns().evidence({ eventId }).state, 'unavailable', ctx);
      }
    }
    if (!doDeliver) {
      assert.equal(posts.filter((b) => b === 'silka:completed ' + receipt.eventId).length, 0, ctx);
    }
  }
});

test('Invariant 6 property: randomized duplicate calls are idempotent retries with single effects and identical ids (32 seeds)', async () => {
  for (let iter = 0; iter < P6_ITERATIONS; iter += 1) {
    const gen = makeGen(0x1DEAA00 + iter * 27183);
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-inv6-'));
    try {
      const hub = { creates: 0, session: null };
      const ledgerFile = path.join(directory, 'ledger.json');
      let api;
      const makeApi = () => createDelegation({
        file: ledgerFile, launchPollMs: 10, launchWaitMs: 250,
        resolveWorkspace: () => directory, selectAgent: () => ({ agent: 'codex' }),
        stamp: (p) => 'test ' + p,
        async callHub(name) {
          if (name === 'agent_session_create') {
            hub.creates += 1;
            hub.session = { status: 'running', turnCount: 1, exitCode: 0 };
            return { status: 'running', sessionId: 'inv6-session-fixed', agentId: 'codex' };
          }
          if (name === 'agent_session_status') {
            return { status: hub.session.status, sessionId: 'inv6-session-fixed', agentId: 'codex',
              supportsFollowUp: true, turnCount: hub.session.turnCount, summary: 'ok', exitCode: hub.session.exitCode };
          }
          throw new Error('unexpected hub tool ' + name);
        },
      });
      api = makeApi();
      const makeRuns = () => createPersistentRuns({
        directory: path.join(directory, 'runs'), completionTarget: target, actor: 'fixture',
        authorize: (id) => {
          if (id !== projectSessionId) throw Object.assign(new Error('unavailable'), { code: 'E_NOT_FOUND' });
        },
        findRackSession: (_id, key, followupId) => {
          try {
            const entries = JSON.parse(fs.readFileSync(ledgerFile, 'utf8')).entries;
            const entry = entries[sha(JSON.stringify(key))];
            return entry?.sessionId && !entry.launchUnverified && entry.followupId === followupId ? entry.sessionId : null;
          } catch { return null; }
        },
        observe: async (_pid, sid) => api.observeRuntime({ sessionId: sid }),
      });
      const { runId } = makeRuns().open({ projectSessionId });
      const ctx = `iter=${iter}`;
      const delegateArgs = {
        workspace: 'sample-api', role: 'implement', access: 'workspace-write',
        task: 'Invariant six task.', acceptance: 'Invariant six acceptance.',
        idempotencyKey: 'inv6-key-' + iter,
      };
      const reserve = () => makeRuns().reserveDelegation(runId, projectSessionId, delegateArgs.idempotencyKey);
      let sessionId = null;
      let followupId = null;
      const delegateCalls = 2 + gen.int(3);
      for (let k = 0; k < delegateCalls; k += 1) {
        const result = await makeApi().delegate(delegateArgs, reserve);
        sessionId ??= result.sessionId;
        assert.equal(result.sessionId, sessionId, `${ctx}: duplicate delegate returned a different session`);
        const reserved = reserve();
        followupId ??= reserved.followupId;
        assert.equal(reserved.followupId, followupId, `${ctx}: duplicate reservation returned a different row`);
      }
      assert.equal(hub.creates, 1, `${ctx}: duplicate delegates created ${hub.creates} sessions`);

      hub.session.status = 'completed';
      hub.session.exitCode = 0;
      let receipt = null;
      for (let k = 0; k < 1 + gen.int(3); k += 1) {
        const again = await makeRuns().observe({ runId, projectSessionId, sessionId, turn: 1 });
        receipt ??= again;
        assert.deepEqual(again, receipt, `${ctx}: observe replay diverged`);
      }
      assert.equal(receipt.state, 'terminal', ctx);

      const sendArgs = { runId, text: 'duplicate me' };
      let sentId = null;
      for (let k = 0; k < 1 + gen.int(3); k += 1) {
        const { eventId } = makeRuns().send(sendArgs, 'inv6-op-' + iter);
        sentId ??= eventId;
        assert.equal(eventId, sentId, `${ctx}: duplicate send (same operation) diverged`);
      }
      const sendTurn1 = makeRuns().reserveSendTurn(runId, projectSessionId, sessionId, 2);
      const sendTurn2 = makeRuns().reserveSendTurn(runId, projectSessionId, sessionId, 2);
      assert.equal(sendTurn2.followupId, sendTurn1.followupId, `${ctx}: duplicate send-turn reservation diverged`);

      const payload = decisionPayload(runId, receipt.eventId);
      let acceptedId = null;
      for (let k = 0; k < 1 + gen.int(3); k += 1) {
        const result = makeRuns().acceptDecision(payload, k % 2 ? undefined : 'inv6-decide-' + iter);
        acceptedId ??= result.eventId;
        assert.equal(result.eventId, acceptedId, `${ctx}: duplicate acceptance diverged`);
        assert.equal(result.alreadyAccepted, k > 0, ctx);
      }
      const items = makeRuns().inbox({ runId, limit: 100 }).items;
      assert.equal(items.filter((x) => x.source === 'runtime').length, 1, `${ctx}: exactly one receipt`);
      assert.equal(items.filter((x) => x.eventId === sentId).length, 1, `${ctx}: exactly one sent event`);
      assert.equal(items.filter((x) => x.decision).length, 1, `${ctx}: exactly one acceptance`);
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  }
});
