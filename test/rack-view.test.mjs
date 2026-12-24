// RACK-DASHBOARD (§7.12 smallest honest slice): rackSnapshot aggregation,
// durable halt/resume, the `silka rack` command handler, and watch mode.
// Temp stores + fake connectors only; injected clocks everywhere.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createPersistentRuns, variantIdempotencyKey } from '../src/silka/persistent-runs.mjs';
import { callFromRuns, createMissionSupervisor } from '../src/silka/mission-supervisor.mjs';
import {
  formatRackSnapshot, parseRackArgs, rackSnapshot, runRackCommand, watchRack,
} from '../src/silka/rack-view.mjs';
import { createCoalescingWake } from '../src/silka/watch-wake.mjs';

const projectA = '00000000-0000-4000-8000-000000000001';
const projectB = '00000000-0000-4000-8000-000000000002';
const runComplete = '00000000-0000-4000-8000-0000000000c1';
const runWaiting = '00000000-0000-4000-8000-0000000000a1';
const runPaused = '00000000-0000-4000-8000-0000000000b1';
const runForeign = '00000000-0000-4000-8000-0000000000f1';
const ev = (n) => `00000000-0000-4000-8000-0000000001${String(n).padStart(2, '0')}`;
const sha = (v) => createHash('sha256').update(v).digest('hex');
const T0 = Date.parse('2026-01-01T00:00:00.000Z');
const iso = (ms) => new Date(ms).toISOString();
const at = (offsetMs) => iso(T0 + offsetMs);

function receiptFull(over = {}) {
  return {
    status: 'completed', execution: 'exited', exitCode: 0,
    binding: { adapter: 'agent-rack', sessionId: 'sess-1', turn: 1 },
    ...over,
  };
}
function runtimeRecord(eventId, atIso, over = {}) {
  const full = receiptFull(over);
  return {
    at: atIso,
    view: {
      eventId, source: 'runtime', text: 'Terminal status in Rack: completed',
      receipt: { execution: full.execution, exitCode: full.exitCode, verification: 'not_verified' },
    },
    receipt: full,
  };
}
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

// --- T1 (pure descriptors): shape, ordering, tokens-null, foreign exclusion,
function waitingDescriptor() {
  return {
    runId: runWaiting, projectSessionId: projectA, priority: 5,
    schedulerState: { lastAdvancedAt: at(60_000), readySince: at(120_000) },
    checkpointCount: 3,
    createdAt: at(0),
    budget: { maxTurns: 10, maxTokensReported: 100 },
    events: [runtimeRecord(ev(11), at(60_000))],
    followups: [{ id: 'dot-1', runId: runWaiting, eventId: ev(90) }],
    participants: [{ participantId: 'alice', effectiveParticipantId: 'alice', role: null, lastSeenAt: at(240_000) }],
    grants: [{ participantId: 'alice', role: 'coordinator' }],
    holder: { holderId: null, holderSince: null, live: false },
    halted: false,
  };
}

test('T1 snapshot shape: ordering, waiting-decision, paused-budget, complete, tokens unmeasurable, foreign excluded', async () => {
  const nowMs = T0 + 300_000;
  const complete = {
    runId: runComplete, projectSessionId: projectA, priority: 1,
    checkpointCount: 1, createdAt: at(0),
    events: [runtimeRecord(ev(21), at(30_000), { verification: { outcome: 'passed', artifact: sha('artifact-complete') } })],
  };
  const paused = {
    runId: runPaused, projectSessionId: projectA, priority: 9,
    checkpointCount: 2, createdAt: at(0),
    budget: { maxTurns: 2 },
    // one session, turn 2 => derived turns 2 >= maxTurns 2 => exhausted
    events: [runtimeRecord(ev(31), at(45_000), { binding: { adapter: 'agent-rack', sessionId: 'sess-p', turn: 2 } })],
  };
  const foreign = {
    runId: runForeign, projectSessionId: projectB, priority: 99, checkpointCount: 1,
    events: [runtimeRecord(ev(41), at(10_000))],
  };
  const authorize = (id) => {
    if (id !== projectA) throw Object.assign(new Error('Project session is not available to this client.'), { code: 'E_SCOPE' });
  };
  const snapshot = await rackSnapshot({
    runs: [complete, waitingDescriptor(), paused, foreign],
    authorize,
    now: () => nowMs,
    telemetryEvents: [
      { name: 'supervisor.pass', ts: at(60_000), runId: runWaiting, durationMs: 5, outcome: 'waiting-decision' },
      { name: 'supervisor.pass', ts: at(30_000), runId: runComplete, durationMs: 3, outcome: 'complete' },
      { name: 'supervisor.pass', ts: at(10_000), runId: runForeign, durationMs: 1, outcome: 'complete' },
    ],
  });

  assert.equal(snapshot.generatedAt, iso(nowMs));
  // priority desc (effective: readySince aging +2 for waiting), then lastActivity asc, then runId
  assert.deepEqual(snapshot.missions.map((m) => m.runId), [runPaused, runWaiting, runComplete]);
  assert.deepEqual(snapshot.totals, { missions: 3, activeWorkers: 0, errors: 0, halted: 0 });

  const waiting = snapshot.missions[1];
  assert.deepEqual(waiting, {
    runId: runWaiting,
    projectSessionId: projectA,
    state: 'waiting-decision',
    priority: 5,
    effectivePriority: 8, // 5 + min(cap 10, floor(180000/60000)=3) — readySince aging (mission-scheduler-config)
    participants: [{ participantId: 'alice', role: 'coordinator', lastSeenAgoMs: 60_000 }],
    checkpoints: { settled: 0, total: 3 },
    receipts: [{ eventId: ev(11), sessionId: 'sess-1', turn: 1, status: 'completed', execution: 'exited', exitCode: 0, tokensReported: null }],
    budget: {
      budget: { maxTurns: 10, maxTokensReported: 100 },
      dimensions: {
        turns: { limit: 10, spent: 1, state: 'within' },
        wall: { limit: null, spent: 300_000, state: 'unconfigured' },
        tokens: { limit: 100, spent: null, state: 'unmeasurable' },
      },
      exhausted: false,
      exhaustReason: null,
      paused: false,
      pause: null,
    },
    spend: { turns: 1, wallMs: 300_000, tokensReported: null, tokensState: 'unmeasurable', receipts: 1, reportedReceipts: 0 },
    pendingFollowups: 1,
    halted: false,
    lastActivityAt: at(60_000),
  });

  const pausedMission = snapshot.missions[0];
  assert.equal(pausedMission.state, 'paused-budget');
  assert.equal(pausedMission.budget.exhausted, true);
  assert.equal(pausedMission.budget.exhaustReason, 'turns');
  assert.equal(pausedMission.spend.turns, 2);

  const done = snapshot.missions[2];
  assert.equal(done.state, 'complete');
  assert.deepEqual(done.checkpoints, { settled: 1, total: 1 });
  assert.equal(done.spend.tokensReported, null);
  assert.equal(done.spend.tokensState, 'unmeasurable');

  // A hash the worker reports is not a verification (ADR-0012): same receipt, no completion.
  const claimed = await rackSnapshot({ authorize, now: () => nowMs, runs: [{ ...complete,
    events: [runtimeRecord(ev(21), at(30_000), { artifactHash: sha('artifact-complete') })] }] });
  assert.equal(claimed.missions[0].state, 'waiting-verification');
  assert.equal(claimed.totals.errors, 0);

  // traces: summaries only for authorized missions, in mission order
  assert.deepEqual(snapshot.traces.map((t) => t.runId), [runWaiting, runComplete]);
  assert.equal(snapshot.traces[0].steps, 1);

  // tokens are labeled unmeasurable in the table, never rendered as 0
  const table = formatRackSnapshot(snapshot);
  assert.match(table, /unmeasurable/);
  assert.doesNotMatch(table, /tokens=0|TOKENS\s+0\b/);
  assert.match(table, new RegExp(runWaiting.slice(0, 8)));
});

test('T1b real store: waiting-decision with Dot pending + paused-budget, foreign project skipped silently', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-rack-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  let clock = T0;
  const target = { projectSessionId: projectA, repo: 'fixture/repo', pr: 11, wakeOnMessages: true };
  const runs = createPersistentRuns({
    directory, completionTarget: target,
    now: () => iso(clock),
    authorize: (id) => {
      if (id !== projectA) throw Object.assign(new Error('not available'), { code: 'E_NOT_FOUND' });
    },
    observe: async (_pid, sid) => ({ sessionId: sid, turn: 1, status: 'completed', evidence: { observed: { exitCode: 0 } } }),
  });
  const { runId: waitingId } = runs.open({ projectSessionId: projectA, priority: 5 });
  const { runId: pausedId } = runs.open({ projectSessionId: projectA, priority: 9, budget: { maxTurns: 1 } });

  clock = T0 + 10_000;
  runs.send({ runId: waitingId, text: 'needs a decision', to: 'dot' });
  clock = T0 + 20_000;
  const observed = await runs.observe({ runId: waitingId, projectSessionId: projectA, sessionId: 'sess-wait-1', turn: 1 });
  assert.equal(observed.state, 'terminal');
  clock = T0 + 30_000;
  await runs.observe({ runId: pausedId, projectSessionId: projectA, sessionId: 'sess-pause-1', turn: 1 });
  clock = T0 + 40_000;
  runs.heartbeatPresence({ projectSessionId: projectA, runId: waitingId, participantId: 'alice', role: 'editor' });

  const snapshot = await rackSnapshot({
    runs,
    projectIds: [projectA, projectB],
    checkpointCounts: { [waitingId]: 3, [pausedId]: 2 },
    now: () => T0 + 100_000,
  });
  assert.deepEqual(snapshot.missions.map((m) => m.runId), [pausedId, waitingId]);
  const waiting = snapshot.missions.find((m) => m.runId === waitingId);
  // No artifact hash is recorded by the store receipt, so the journal-only
  // mirror cannot claim complete for the last checkpoint; with 3 planned
  // checkpoints this receipt is a non-final undecided one.
  assert.equal(waiting.state, 'waiting-decision');
  assert.equal(waiting.pendingFollowups, 1);
  assert.deepEqual(waiting.participants, [{ participantId: 'alice', role: 'editor', lastSeenAgoMs: 60_000 }]);
  assert.equal(waiting.spend.tokensReported, null);
  assert.equal(waiting.spend.tokensState, 'unmeasurable');
  assert.equal(waiting.receipts[0].sessionId, 'sess-wait-1');
  const paused = snapshot.missions.find((m) => m.runId === pausedId);
  assert.equal(paused.state, 'paused-budget');
  assert.equal(paused.spend.turns, 1);
});

test('T1c fake-store enumeration: discovery rows carrying their journal need no snapshot/inbox reads', async () => {
  const fakeRuns = {
    listSchedulerRuns: async ({ projectSessionId }) => ({
      projectSessionId,
      runs: [{
        runId: runWaiting, projectSessionId: projectA, priority: 4,
        state: { lastAdvancedAt: at(60_000), readySince: null },
        checkpointCount: 2,
        events: [runtimeRecord(ev(51), at(60_000))],
        participants: [{ participantId: 'bob', lastSeenAgoMs: 5_000 }],
      }],
    }),
  };
  const snapshot = await rackSnapshot({
    runs: fakeRuns, projectSessionId: projectA, now: () => T0 + 100_000,
  });
  assert.equal(snapshot.missions.length, 1);
  assert.equal(snapshot.missions[0].state, 'waiting-decision');
  assert.deepEqual(snapshot.missions[0].participants, [{ participantId: 'bob', lastSeenAgoMs: 5_000 }]);
  assert.equal(snapshot.missions[0].spend.tokensReported, null);
});

test('T1d explicit reported spend passes through; tokens are never estimated when absent', async () => {
  const snapshot = await rackSnapshot({
    runs: [{
      runId: runComplete, projectSessionId: projectA, priority: 0,
      budget: { maxTokensReported: 100 },
      spend: { turns: 3, wallMs: 5_000, tokensReported: 123, tokensState: 'reported', receipts: 1, reportedReceipts: 1 },
    }],
    now: () => T0,
  });
  const mission = snapshot.missions[0];
  assert.equal(mission.spend.tokensReported, 123);
  assert.equal(mission.budget.dimensions.tokens.state, 'exhausted');
  assert.equal(mission.state, 'paused-budget');
});

// --- T1e/T1f trusted evidence: a real store, and the status a hub would give.
function evidenceWorld(t, checkpoints) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-rack-evidence-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const sessions = new Map(); // delegation key -> session
  const exits = new Map();
  const checks = new Map(); // session -> outcome the operator recorded
  const runs = createPersistentRuns({
    directory, completionTarget: { projectSessionId: projectA, repo: 'fixture/repo', pr: 11 },
    authorize: (id) => assert.equal(id, projectA),
    findRackSession: (_id, key) => sessions.get(key) ?? null,
    observe: async (_pid, sessionId) => ({ sessionId, turn: 1, status: 'completed',
      evidence: { observed: { exitCode: exits.get(sessionId) ?? 0 } } }),
  });
  const { runId } = runs.open({ projectSessionId: projectA });
  const launch = (key) => {
    const sessionId = `rack-session-${sessions.size + 1}`;
    sessions.set(key, sessionId);
    runs.reserveDelegation(runId, projectA, key);
    return sessionId;
  };
  const finish = async (sessionId, exitCode = 0) => {
    exits.set(sessionId, exitCode);
    return (await runs.observe({ runId, projectSessionId: projectA, sessionId, turn: 1 })).eventId;
  };
  const status = async ({ projectSessionId, sessionId }) => {
    assert.equal(projectSessionId, projectA);
    const outcome = checks.get(sessionId);
    return { sessionId, turn: 1, status: 'completed', evidence: {
      verification: outcome ? { outcome, artifact: sha(sessionId) } : { outcome: 'not_verified' } } };
  };
  const view = async (readStatus = status) => {
    const store = callFromRuns(runs);
    const snapshot = await rackSnapshot({ projectSessionId: projectA, checkpointCounts: { [runId]: checkpoints },
      call: (name, args) => (name === 'silka_delegation_status' && readStatus ? readStatus(args) : store(name, args)) });
    return { ...snapshot.missions[0], errors: snapshot.totals.errors };
  };
  return { runs, runId, checks, launch, finish, view, key: (index) => `mission:${runId}:cp:${index}` };
}

test('T1e the view reads the same trusted check as the pass; without one the mission waits', async (t) => {
  const w = evidenceWorld(t, 1);
  const sessionId = w.launch(w.key(0));
  await w.finish(sessionId);

  for (const readStatus of [undefined, null, async () => { throw new Error('hub is down'); }, async () => null]) {
    const waiting = await w.view(readStatus);
    assert.deepEqual([waiting.state, waiting.errors, waiting.checkpoints.settled], ['waiting-verification', 0, 0]);
  }
  w.checks.set(sessionId, 'failed');
  const failed = await w.view();
  assert.deepEqual([failed.state, failed.errors], ['needs-correction', 1]);
  w.checks.set(sessionId, 'passed');
  const done = await w.view();
  assert.deepEqual([done.state, done.errors, done.checkpoints], ['complete', 0, { settled: 1, total: 1 }]);

  // A worker that exited with an error failed, whatever the check says.
  const broken = evidenceWorld(t, 1);
  const brokenSession = broken.launch(broken.key(0));
  await broken.finish(brokenSession, 1);
  broken.checks.set(brokenSession, 'passed');
  assert.equal((await broken.view()).state, 'needs-correction');

  // A receipt observed without a launch by the mission still names its session.
  const observed = evidenceWorld(t, 1);
  await observed.finish('rack-session-direct');
  observed.checks.set('rack-session-direct', 'passed');
  assert.equal((await observed.view()).state, 'complete');
});

test('T1f the check must belong to the last checkpoint: retries, variants and custom keys', async (t) => {
  const retried = evidenceWorld(t, 1);
  const first = retried.launch(retried.key(0));
  await retried.finish(first);
  retried.checks.set(first, 'failed');
  const second = retried.launch(retried.key(0) + ':retry1');
  assert.equal((await retried.view()).state, 'waiting-worker', 'the retry is still running');
  await retried.finish(second);
  assert.equal((await retried.view()).state, 'waiting-verification');
  retried.checks.set(second, 'passed');
  assert.equal((await retried.view()).state, 'complete');

  const spawn = (w, budget = {}) => {
    w.runs.spawnVariants({ runId: w.runId, projectSessionId: projectA, checkpointIndex: 0, count: 2, budget, baseKey: w.key(0) });
    return [0, 1].map((i) => w.launch(variantIdempotencyKey(w.key(0), i)));
  };
  const variants = evidenceWorld(t, 1);
  const [a, b] = spawn(variants);
  await variants.finish(a);
  assert.equal((await variants.view()).state, 'waiting-worker', 'the other variant is still running');
  await variants.finish(b);
  variants.checks.set(b, 'failed');
  assert.equal((await variants.view()).state, 'waiting-verification', 'the other variant can still pass');
  variants.checks.set(a, 'passed');
  assert.equal((await variants.view()).state, 'complete');
  // Like the pass, the view keeps a recorded winner when its evidence is gone.
  variants.runs.selectVariant({ runId: variants.runId, projectSessionId: projectA, checkpointIndex: 0, winnerIndex: 0 });
  variants.checks.clear();
  assert.equal((await variants.view()).state, 'complete');

  // A variant that ran out of budget is not waited for.
  const spent = evidenceWorld(t, 1);
  const [kept] = spawn(spent, { maxTurns: 1 });
  spent.runs.markVariantExhausted({ runId: spent.runId, projectSessionId: projectA, checkpointIndex: 0, index: 1, turnCount: 2 });
  await spent.finish(kept);
  spent.checks.set(kept, 'passed');
  assert.equal((await spent.view()).state, 'complete');
  spent.checks.set(kept, 'failed');
  assert.equal((await spent.view()).state, 'needs-correction');

  // Two checked variants of checkpoint 0 leave as many receipts as the plan
  // has checkpoints. They say nothing about checkpoint 1.
  const early = evidenceWorld(t, 2);
  const [v0, v1] = spawn(early);
  const winner = await early.finish(v0);
  await early.finish(v1);
  early.runs.acceptDecision({ runId: early.runId, eventId: winner, commentId: 1, draftSha256: sha('draft'), criterion: 'Accept.' });
  early.checks.set(v0, 'passed').set(v1, 'passed');
  assert.notEqual((await early.view()).state, 'complete');

  const custom = evidenceWorld(t, [{ idempotencyKey: 'custom-key', task: 'x', acceptance: 'y' }]);
  const customSession = custom.launch('custom-key');
  await custom.finish(customSession);
  custom.checks.set(customSession, 'passed');
  assert.equal((await custom.view()).state, 'complete');
});

// --- T2 halt/resume ---------------------------------------------------------

function haltHarness(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-rack-halt-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const target = { projectSessionId: projectA, repo: 'fixture/repo', pr: 11 };
  const delivery = path.join(directory, 'delivery');
  fs.mkdirSync(delivery, { recursive: true });
  const makeRuns = (actor) => createPersistentRuns({
    directory: path.join(directory, 'runs'), completionTarget: target, actor,
    authorize: (id) => assert.equal(id, projectA),
  });
  const { runId } = makeRuns('fixture').open({ projectSessionId: projectA });
  const checkpoints = [{ workspace: 'sample-api', role: 'implement', access: 'workspace-write', task: 'Do the thing.', acceptance: 'Done.' }];
  let delegateCalls = 0;
  const makeSup = (actor = 'fixture') => createMissionSupervisor({
    projectSessionId: projectA, runId, checkpoints, target, directory: delivery,
    runs: makeRuns(actor),
    delegate: async () => { delegateCalls += 1; return { sessionId: 'halt-sess-1' }; },
  });
  return { directory, runId, makeRuns, makeSup, delegateCalls: () => delegateCalls, delivery };
}

test('T2 halt stops supervisor advancement durably; resume advances; viewer halt rejected', async (t) => {
  const h = haltHarness(t);
  const runs = h.makeRuns('fixture');

  // Halt before any delegation: pass + peek are noop 'halted', zero delegate.
  const halted = runs.setHalted({ runId: h.runId, halted: true });
  assert.equal(halted.halted, true);
  assert.equal(runs.haltState({ runId: h.runId }).halted, true);
  const pass1 = await h.makeSup().pass();
  assert.equal(pass1.state, 'halted');
  assert.equal(pass1.action, 'noop');
  assert.equal(h.delegateCalls(), 0, 'halted pass must not delegate');
  const peek = await h.makeSup().peek();
  assert.equal(peek.state, 'halted');
  assert.equal(peek.ready, false);
  assert.equal(peek.terminal, false);

  // Durable across supervisor + store recreation.
  const pass2 = await h.makeSup().pass();
  assert.equal(pass2.state, 'halted');
  assert.equal(h.delegateCalls(), 0);

  // Idempotent re-halt writes no second transition.
  assert.equal(runs.setHalted({ runId: h.runId, halted: true }).halted, true);

  // Resume advances again.
  assert.equal(runs.setHalted({ runId: h.runId, halted: false }).halted, false);
  const resumed = await h.makeSup().pass();
  assert.equal(resumed.action, 'delegate');
  assert.equal(h.delegateCalls(), 1);

  // Grants present (fixture seeded owner + alice viewer): viewer cannot halt.
  runs.grantRun({ runId: h.runId, participantId: 'fixture', role: 'owner' });
  runs.grantRun({ runId: h.runId, participantId: 'alice', role: 'viewer' });
  const viewerRuns = h.makeRuns('alice');
  assert.throws(() => viewerRuns.setHalted({ runId: h.runId, halted: true }), (err) => err.code === 'E_FORBIDDEN');
  assert.equal(runs.haltState({ runId: h.runId }).halted, false);
  // Owner (coordinator+) can halt in enforced mode.
  assert.equal(runs.setHalted({ runId: h.runId, halted: true }).halted, true);
});

// --- T3 CLI handler (spawn-free, fake connect over a real store) ----------

function cliFixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-rack-cli-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const target = { projectSessionId: projectA, repo: 'fixture/repo', pr: 11, wakeOnMessages: true };
  const runs = createPersistentRuns({
    directory: path.join(directory, 'runs'), completionTarget: target, actor: 'fixture',
    authorize: (id) => assert.equal(id, projectA),
  });
  const { runId } = runs.open({ projectSessionId: projectA, priority: 3 });
  const profile = path.join(directory, 'profile.json');
  fs.writeFileSync(profile, JSON.stringify({
    persistentRuns: true,
    runCompletion: target,
    missions: [{ runId, checkpoints: [{ task: 'x', acceptance: 'y' }] }],
  }));
  let closed = false;
  const lines = [];
  const deps = {
    connect: async () => ({ call: callFromRuns(runs), close: async () => { closed = true; } }),
    print: (line) => lines.push(line),
    log: () => {},
    now: () => T0 + 60_000,
  };
  return { directory, runs, runId, profile, deps, lines, closed: () => closed };
}

test('T3 rack --json via fake connect emits a parseable snapshot; table mode renders', async (t) => {
  const f = cliFixture(t);
  const result = await runRackCommand(['--config', f.profile, '--json'], f.deps);
  assert.equal(f.lines.length, 1);
  const parsed = JSON.parse(f.lines[0]);
  assert.equal(parsed.missions.length, 1);
  assert.equal(parsed.missions[0].runId, f.runId);
  assert.equal(parsed.missions[0].state, 'ready');
  assert.equal(result.snapshot.missions[0].runId, f.runId);
  assert.equal(f.closed(), true);

  f.lines.length = 0;
  await runRackCommand(['--config', f.profile], f.deps);
  assert.match(f.lines.join('\n'), /SILKA RACK/);
});

test('T3b rack kill/resume halt via CLI; talk prints guidance only and mutates nothing', async (t) => {
  const f = cliFixture(t);
  await runRackCommand(['kill', f.runId, '--config', f.profile], f.deps);
  assert.equal(f.runs.haltState({ runId: f.runId }).halted, true);
  assert.match(f.lines.join('\n'), /halted/);
  assert.match(f.lines.join('\n'), /journal preserved/);

  f.lines.length = 0;
  const eventsBefore = f.runs.inbox({ runId: f.runId, limit: 100 }).items.length;
  await runRackCommand(['talk', f.runId], f.deps);
  assert.match(f.lines.join('\n'), /silka_run_send/);
  assert.equal(f.runs.inbox({ runId: f.runId, limit: 100 }).items.length, eventsBefore, 'talk guidance must not send');
  assert.equal(f.runs.haltState({ runId: f.runId }).halted, true, 'talk must not change halt state');

  await runRackCommand(['resume', f.runId, '--config', f.profile], f.deps);
  assert.equal(f.runs.haltState({ runId: f.runId }).halted, false);
});

test('parseRackArgs rejects unknown flags and kill without runId', () => {
  assert.throws(() => parseRackArgs(['--bogus']), /Usage: silka rack/);
  assert.throws(() => parseRackArgs(['kill']), /Usage: silka rack/);
  assert.throws(() => parseRackArgs(['--watch', '--config', 'x', 'kill', fRun()]), /Usage: silka rack/);
  function fRun() { return runWaiting; }
});

// --- T4 watch mode -----------------------------------------------------------

test('T4 watch: one wake notification re-renders exactly +1; fallback interval is labeled', async () => {
  const gate = createCoalescingWake();
  const snapshotFn = async () => rackSnapshot({ runs: [waitingDescriptor()], now: () => T0 + 300_000 });
  const kinds = [];
  const logLines = [];
  let firstSeen;
  const firstRender = new Promise((resolve) => { firstSeen = resolve; });
  const watching = watchRack({
    snapshotFn, wake: gate, fallbackMs: 60_000, maxRenders: 2,
    log: (line) => logLines.push(line),
    onSnapshot: (_snapshot, kind) => { kinds.push(kind); if (kinds.length === 1) firstSeen(); },
  });
  await firstRender;
  gate.notify();
  const { renders } = await watching;
  assert.equal(renders, 2);
  assert.deepEqual(kinds, ['initial', 'event']);
  assert.match(logLines.join('\n'), /60_000|60000/);
  assert.match(logLines.join('\n'), /fallback/);
});

test('T4b CLI --watch --json prints one JSON snapshot per render and stops at maxRenders', async (t) => {
  const f = cliFixture(t);
  const gate = createCoalescingWake();
  const logLines = [];
  let firstSeen;
  const firstRender = new Promise((resolve) => { firstSeen = resolve; });
  const basePrint = f.deps.print;
  f.deps.print = (line) => { basePrint(line); if (f.lines.length === 1) firstSeen(); };
  const watching = runRackCommand(['--config', f.profile, '--watch', '--json'], {
    ...f.deps, wake: gate, fallbackMs: 60_000, maxRenders: 2, log: (l) => logLines.push(l),
  });
  await firstRender;
  await tick(10);
  gate.notify();
  const result = await watching;
  assert.equal(result.renders, 2);
  assert.equal(f.lines.length, 2);
  for (const line of f.lines) assert.equal(JSON.parse(line).missions[0].runId, f.runId);
  assert.match(logLines.join('\n'), /60000/);
});
