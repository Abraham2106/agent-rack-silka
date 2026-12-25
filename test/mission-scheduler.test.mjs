import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createPersistentRuns } from '../src/silka/persistent-runs.mjs';
import { createDelegation } from '../src/silka/delegation.mjs';
import { createMissionSupervisor } from '../src/silka/mission-supervisor.mjs';
import {
  createMissionScheduler, missionsFromProfile, watchMissions, computeEffectivePriority,
} from '../src/silka/mission-scheduler.mjs';
import {
  parseCron, cronMatchesMinute, nextCronFire, normalizeWakeConfig,
} from '../src/silka/mission-scheduler-config.mjs';
import { createMemoryTelemetrySink, TELEMETRY_EVENT_NAMES } from '../src/silka/telemetry.mjs';
import { createCoalescingWake } from '../src/silka/watch-wake.mjs';

// TRIAGE-A2-FLAGS per-suite opt-in: this file drives watchMissions (the
// scheduler loop entry), which is default-off without SILKA_RUN_SCHEDULER.
process.env.SILKA_RUN_SCHEDULER = '1';

const projectSessionId = '00000000-0000-4000-8000-000000000001';
const target = { projectSessionId, repo: 'fixture/repo', pr: 31 };
const sha = (value) => createHash('sha256').update(value).digest('hex');
const fixedA = '00000000-0000-4000-8000-0000000000a1';
const fixedB = '00000000-0000-4000-8000-0000000000a2';

function makeClock(startIso = '2026-01-01T12:00:00.000Z') {
  const clock = {
    t: Date.parse(startIso),
    nowISO() { return new Date(clock.t).toISOString(); },
    now() { return clock.nowISO(); },
    advance(ms) { clock.t += ms; },
    set(ms) { clock.t = ms; },
  };
  return clock;
}

// Real delegation ledger + real persistent-runs store + stateful fake hub +
// counting fake publisher (mission-supervisor.test.mjs harness pattern),
// generalized to several runs sharing one fake hub. Temp dirs only.
function harness(t, { telemetry } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-scheduler-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const runsDirectory = path.join(directory, 'runs');
  const deliveryDirectory = path.join(directory, 'delivery');
  fs.mkdirSync(deliveryDirectory, { recursive: true });
  const clock = makeClock();
  const hub = { sessions: new Map(), created: [], creates: 0 };
  const artifacts = new Map();
  const sessionsByRun = new Map();
  const ledgerFile = path.join(directory, 'ledger.json');
  const makeRuns = () => createPersistentRuns({
    directory: runsDirectory,
    completionTarget: target,
    actor: 'fixture',
    now: () => clock.nowISO(),
    telemetry,
    authorize: (id) => assert.equal(id, projectSessionId),
    findRackSession: (_id, key, followupId) => {
      try {
        const entries = JSON.parse(fs.readFileSync(ledgerFile, 'utf8')).entries;
        const entry = entries[sha(JSON.stringify(key))];
        return entry?.sessionId && !entry.launchUnverified && entry.followupId === followupId
          ? entry.sessionId : null;
      } catch { return null; }
    },
    observe: async (_pid, sid) => api.observeRuntime({ sessionId: sid }),
  });
  const api = createDelegation({
    file: ledgerFile,
    launchPollMs: 10,
    launchWaitMs: 250,
    resolveWorkspace: () => directory,
    selectAgent: () => ({ agent: 'codex' }),
    stamp: (prompt) => 'from-test ' + prompt,
    async callHub(name, args) {
      if (name === 'agent_session_create') {
        hub.creates += 1;
        const sessionId = 'scheduler-session-' + hub.creates;
        hub.sessions.set(sessionId, { status: 'running', turnCount: 1, exitCode: 0 });
        hub.created.push(sessionId);
        return { status: 'running', sessionId, agentId: 'codex' };
      }
      if (name === 'agent_session_status') {
        const s = hub.sessions.get(args.sessionId);
        assert.ok(s, 'unknown fake session ' + args.sessionId);
        return { status: s.status, sessionId: args.sessionId, agentId: 'codex',
          supportsFollowUp: true, turnCount: s.turnCount, summary: 'ok', exitCode: s.exitCode };
      }
      throw new Error('unexpected hub tool ' + name);
    },
  });
  const comments = new Map();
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
  const checkpointsFor = (label) => [{
    workspace: 'sample-api', role: 'implement', access: 'workspace-write',
    task: 'Scheduler checkpoint ' + label + ' task.', acceptance: 'Checkpoint ' + label + ' acceptance.',
  }];
  const openRun = ({ label, priority, wake } = {}) => {
    const { runId } = makeRuns().open({
      projectSessionId,
      ...(priority !== undefined ? { priority } : {}),
      ...(wake !== undefined ? { wake } : {}),
    });
    return { runId, checkpoints: checkpointsFor(label ?? runId.slice(-2)) };
  };
  const missionOf = (run) => ({ runId: run.runId, checkpoints: run.checkpoints });
  const verify = async ({ evidence }) => {
    const artifact = artifacts.get(evidence.execution.binding.sessionId);
    return evidence.execution.status === 'completed' && evidence.execution.exitCode === 0
      && typeof artifact === 'string' && /^[a-f0-9]{64}$/.test(artifact);
  };
  const makeScheduler = (missions, overrides = {}) => createMissionScheduler({
    projectSessionId,
    runs: makeRuns(),
    missions,
    now: () => clock.nowISO(),
    projectRoot: directory,
    telemetry,
    supervisorDeps: {
      target, directory: deliveryDirectory,
      delegate: async (args, beforeLaunch, runId) => {
        const launched = await api.delegate(args, beforeLaunch);
        if (launched?.sessionId) sessionsByRun.set(runId, launched.sessionId);
        return launched;
      },
      reserveDelegation: (id, pid, key) => makeRuns().reserveDelegation(id, pid, key),
      publisher, verify,
    },
    ...overrides,
  });
  const completeRun = (runId) => {
    const sessionId = sessionsByRun.get(runId);
    assert.ok(sessionId, 'run was not delegated yet: ' + runId);
    artifacts.set(sessionId, sha('artifact-' + sessionId));
    hub.sessions.get(sessionId).status = 'completed';
  };
  const receiptsFor = (runId) => makeRuns().inbox({ runId, limit: 100 }).items
    .filter((item) => item.source === 'runtime');
  const decisionFor = (runId, eventId, i = 0) => makeRuns().acceptDecision({
    runId, eventId, commentId: 9100 + i, draftSha256: sha('draft-' + runId + i),
    criterion: 'Accept receipt.',
  });
  const delegateForTest = async (args, beforeLaunch, runId) => {
    const launched = await api.delegate(args, beforeLaunch);
    if (launched?.sessionId && runId) sessionsByRun.set(runId, launched.sessionId);
    return launched;
  };
  const followupsFor = (runId) => makeRuns().followups().targets.filter((row) => row.runId === runId);
  const schedulerStateFor = (runId) => makeRuns().listSchedulerRuns({ projectSessionId })
    .runs.find((row) => row.runId === runId);
  return {
    directory, clock, hub, publisher, makeRuns, openRun, missionOf, makeScheduler,
    completeRun, receiptsFor, decisionFor, followupsFor, schedulerStateFor, delegateForTest,
  };
}

// Minimal in-memory scheduler-store adapter implementing the same interface
// the scheduler uses over runs/call (list/update/dotPendingByRun). Used only
// with fake supervisors: the durable adapter is exercised by the real tests.
function fakeStore(seed = {}) {
  const byRun = new Map();
  for (const [runId, cfg] of Object.entries(seed)) {
    byRun.set(runId, {
      runId, projectSessionId,
      priority: cfg.priority ?? 0,
      wake: cfg.wake ?? { onMessageToDot: true },
      hasConfig: cfg.hasConfig ?? true,
      state: { lastAdvancedAt: null, readySince: null, fileSnapshots: {},
        lastCronFireMinute: null, lastMessageEventId: null, ...(cfg.state ?? {}) },
    });
  }
  return {
    byRun,
    async list() { return [...byRun.values()].map((row) => ({ ...row, state: { ...row.state, fileSnapshots: { ...row.state.fileSnapshots } } })); },
    async update(runId, patch) {
      const row = byRun.get(runId);
      assert.ok(row, 'fake store unknown run ' + runId);
      let changed = false;
      for (const [key, value] of Object.entries(patch)) {
        if (key === 'fileSnapshots') {
          for (const [p, m] of Object.entries(value)) {
            if (row.state.fileSnapshots[p] !== m) { row.state.fileSnapshots[p] = m; changed = true; }
          }
        } else if (row.state[key] !== value) { row.state[key] = value; changed = true; }
      }
      return { runId, changed, state: row.state };
    },
    async dotPendingByRun() { return {}; },
  };
}

function fakeSupervisor(runId, clock, { onPass } = {}) {
  const sup = {
    calls: 0,
    async peek() {
      return { state: 'waiting-worker', action: 'delegate', runId, checkpointIndex: 0,
        ready: true, active: false, terminal: false };
    },
    async pass() {
      sup.calls += 1;
      onPass?.(runId);
      clock?.advance(1000);
      return { state: 'waiting-worker', action: 'delegate', runId, checkpointIndex: 0 };
    },
  };
  return sup;
}

const named = (events, name) => events.filter((e) => e.name === name);

test('T1 priority: high-priority newer mission advances first; low proceeds next tick (no starvation in 3 ticks)', async (t) => {
  const h = harness(t);
  const low = h.openRun({ label: 'low', priority: 0 });
  h.clock.advance(1000);
  const high = h.openRun({ label: 'high', priority: 10 });
  const scheduler = h.makeScheduler([h.missionOf(low), h.missionOf(high)]);

  const tick1 = await scheduler.tick();
  assert.equal(tick1.state, 'selected');
  assert.equal(tick1.runId, high.runId, 'higher priority must win over older low');
  assert.equal(tick1.pass.action, 'delegate');
  assert.equal(tick1.priority, 10);
  assert.equal(h.hub.creates, 1);
  assert.equal(h.followupsFor(high.runId).length, 1);
  assert.equal(h.followupsFor(low.runId).length, 0);
  // Low stayed ready while high advanced: readySince is durably seeded.
  assert.ok(h.schedulerStateFor(low.runId).state.readySince, 'waiting mission keeps readySince');

  const tick2 = await scheduler.tick();
  assert.equal(tick2.runId, low.runId, 'low proceeds on the next tick');
  assert.equal(tick2.pass.action, 'delegate');
  assert.equal(h.hub.creates, 2);
  assert.equal(h.schedulerStateFor(low.runId).state.readySince, null, 'readySince clears after its pass');

  const tick3 = await scheduler.tick();
  assert.equal(h.hub.creates, 2, 'no extra delegations on tick 3');
  assert.ok(['waiting', 'idle'].includes(tick3.state), 'tick3 has nothing actionable: ' + tick3.state);
});

test('T2 fairness: equal priority missions round-robin by lastAdvancedAt over 6 ticks', async (_t) => {
  const clock = makeClock();
  const store = fakeStore({ [fixedA]: { priority: 0 }, [fixedB]: { priority: 0 } });
  const sups = new Map([[fixedA, fakeSupervisor(fixedA, clock)], [fixedB, fakeSupervisor(fixedB, clock)]]);
  const scheduler = createMissionScheduler({
    projectSessionId, store, now: () => clock.nowISO(),
    missions: [{ runId: fixedA }, { runId: fixedB }],
    makeSupervisor: (mission) => sups.get(mission.runId),
  });
  const order = [];
  for (let i = 0; i < 6; i += 1) {
    const result = await scheduler.tick();
    assert.equal(result.state, 'selected');
    order.push(result.runId);
  }
  assert.deepEqual(order, [fixedA, fixedB, fixedA, fixedB, fixedA, fixedB],
    'lexical tie-break first, then oldest lastAdvancedAt alternates');
  assert.equal(sups.get(fixedA).calls, 3);
  assert.equal(sups.get(fixedB).calls, 3);
  // lastAdvancedAt landed in the (fake) durable store on every advance.
  assert.ok(store.byRun.get(fixedA).state.lastAdvancedAt);
  assert.ok(store.byRun.get(fixedB).state.lastAdvancedAt);
});

test('T2 aging: a ready low-priority mission eventually beats a repeatedly advancing high-priority one; bonus is capped', async (_t) => {
  assert.equal(computeEffectivePriority(0, 0), 0);
  assert.equal(computeEffectivePriority(0, 59999), 0);
  assert.equal(computeEffectivePriority(0, 60000), 1);
  assert.equal(computeEffectivePriority(3, 60000), 4);
  assert.equal(computeEffectivePriority(0, 10 * 60000 * 100), 10, 'aging bonus capped at +10');

  const clock = makeClock();
  const store = fakeStore({ [fixedA]: { priority: 0 }, [fixedB]: { priority: 5 } });
  const sups = new Map([[fixedA, fakeSupervisor(fixedA, null)], [fixedB, fakeSupervisor(fixedB, null)]]);
  const scheduler = createMissionScheduler({
    projectSessionId, store, now: () => clock.nowISO(),
    missions: [{ runId: fixedA }, { runId: fixedB }],
    makeSupervisor: (mission) => sups.get(mission.runId),
  });
  const order = [];
  for (let i = 0; i < 6; i += 1) {
    order.push((await scheduler.tick()).runId);
    clock.advance(60000); // one aging step per tick; the advancing mission's wait resets
  }
  assert.deepEqual(order, [fixedB, fixedB, fixedB, fixedB, fixedB, fixedA],
    'at +5 aging the low mission ties the high one and wins on oldest lastAdvancedAt');
});

test('T3 backpressure: maxConcurrent=1 blocks the second mission until the slot holder completes; session-capacity blocks everything', async (t) => {
  const sink = createMemoryTelemetrySink();
  const h = harness(t, { telemetry: sink });
  const low = h.openRun({ label: 'low', priority: 0 });
  const high = h.openRun({ label: 'high', priority: 10 });
  const scheduler = h.makeScheduler([h.missionOf(low), h.missionOf(high)], { maxConcurrent: 1 });

  const tick1 = await scheduler.tick();
  assert.equal(tick1.runId, high.runId);
  assert.equal(h.hub.creates, 1);

  const tick2 = await scheduler.tick();
  assert.equal(tick2.state, 'backpressured');
  assert.equal(tick2.reason, 'max-concurrent');
  assert.equal(tick2.blockedRunId, low.runId);
  assert.equal(tick2.holderRunId, high.runId);
  assert.equal(h.hub.creates, 1, 'zero delegate calls for the blocked mission');
  assert.equal(h.followupsFor(low.runId).length, 0);
  assert.ok(named(sink.events, 'scheduler.backpressured').length >= 1);
  for (const event of named(sink.events, 'scheduler.backpressured')) {
    assert.ok(TELEMETRY_EVENT_NAMES.includes(event.name));
    assert.equal(event.attributes.reason, 'max-concurrent');
  }

  // Slot frees when the holder's worker completes and its publish pass runs.
  h.completeRun(high.runId);
  const tick3 = await scheduler.tick();
  assert.equal(tick3.state, 'backpressured');
  assert.equal(tick3.pass.action, 'publish', 'holder progress pass publishes and frees the slot');
  assert.equal(h.publisher.publishCalls, 1);

  const tick4 = await scheduler.tick();
  assert.equal(tick4.state, 'selected');
  assert.equal(tick4.runId, low.runId, 'second mission admitted once the slot frees');
  assert.equal(h.hub.creates, 2);

  // Global session-capacity gate (existing mechanism, injected here): nothing advances.
  const clock = makeClock();
  let passes = 0;
  const capped = createMissionScheduler({
    projectSessionId, store: fakeStore({ [fixedA]: {} }),
    now: () => clock.nowISO(), capacityReached: () => true,
    missions: [{ runId: fixedA }],
    makeSupervisor: () => fakeSupervisor(fixedA, clock, { onPass: () => { passes += 1; } }),
  });
  const blocked = await capped.tick();
  assert.equal(blocked.state, 'backpressured');
  assert.equal(blocked.reason, 'session-capacity');
  assert.equal(passes, 0);
});

test('T3b a mission waiting for its check leaves its slot and never takes the turn of a running worker', async () => {
  const clock = makeClock();
  const fixedC = '00000000-0000-4000-8000-0000000000a3';
  const passes = [];
  const supervisor = (runId, state, ready = false) => ({
    peek: async () => ({ state, action: ready ? 'delegate' : 'noop', runId, checkpointIndex: 0, ready, active: !ready, terminal: false }),
    pass: async () => { passes.push(runId); return { state, action: 'noop', runId, checkpointIndex: 0 }; },
  });
  // A waits for the operator with the highest priority; B has a running worker.
  const sups = { [fixedA]: supervisor(fixedA, 'waiting-verification'), [fixedB]: supervisor(fixedB, 'waiting-worker'),
    [fixedC]: supervisor(fixedC, 'waiting-worker', true) };
  const schedulerFor = (ids, options = {}) => createMissionScheduler({
    projectSessionId, store: fakeStore({ [fixedA]: { priority: 9 }, [fixedB]: {}, [fixedC]: {} }), now: () => clock.nowISO(),
    missions: ids.map((runId) => ({ runId })), makeSupervisor: (mission) => sups[mission.runId], ...options,
  });

  const discovery = await schedulerFor([fixedA, fixedB]).tick();
  assert.equal(discovery.runId, fixedB, 'only the running worker has a completion to discover');
  assert.equal(discovery.activeCount, 1);
  const blocked = await schedulerFor([fixedA, fixedB, fixedC], { maxConcurrent: 1 }).tick();
  assert.deepEqual([blocked.reason, blocked.holderRunId], ['max-concurrent', fixedB]);
  const alone = await schedulerFor([fixedA]).tick();
  assert.deepEqual([alone.state, alone.pass.state, alone.allTerminal], ['waiting', 'waiting-verification', false]);
  const admitted = await schedulerFor([fixedA, fixedB, fixedC], { maxConcurrent: 2 }).tick();
  assert.deepEqual([admitted.state, admitted.runId], ['selected', fixedC], 'a person may take days, and nothing of A runs meanwhile');
  assert.deepEqual(passes, [fixedB, fixedB, fixedA, fixedC]);
});

test('T4 cron trigger: pure next-fire/matching, fires exactly at the minute in the integration mission, invalid cron rejected by name', async (t) => {
  // Pure helpers (no timers involved anywhere in this file).
  assert.equal(nextCronFire('5 12 * * *', Date.parse('2026-01-01T12:04:59.000Z')),
    Date.parse('2026-01-01T12:05:00.000Z'));
  assert.equal(nextCronFire('0 0 29 2 *', Date.parse('2025-01-01T00:00:00.000Z')),
    Date.parse('2028-02-29T00:00:00.000Z'));
  assert.equal(nextCronFire('0 0 31 2 *', Date.parse('2026-01-01T00:00:00.000Z')), null,
    'impossible dates have no fire time inside the search bound');
  const domDow = parseCron('0 0 1 * 1');
  assert.equal(cronMatchesMinute(domDow, Date.parse('2026-01-01T00:00:00.000Z')), true, 'dom=1 (Thu)');
  assert.equal(cronMatchesMinute(domDow, Date.parse('2026-01-05T00:00:00.000Z')), true, 'dow=Monday');
  assert.equal(cronMatchesMinute(domDow, Date.parse('2026-01-06T00:00:00.000Z')), false);
  for (const bad of ['61 * * * *', '* * * *', 'a * * * *', '*/0 * * * *', '5-1 * * * *', '* * * * * *']) {
    assert.throws(() => parseCron(bad), (err) => err.code === 'E_INPUT' && /cron/.test(err.message), bad);
  }
  assert.throws(() => normalizeWakeConfig({ cron: '61 * * * *' }),
    (err) => err.code === 'E_INPUT' && /wake\.cron/.test(err.message));

  const sink = createMemoryTelemetrySink();
  const h = harness(t, { telemetry: sink });
  h.clock.set(Date.parse('2026-01-01T12:04:30.000Z'));
  const run = h.openRun({ label: 'cron', wake: { cron: '5 12 * * *' } });
  const scheduler = h.makeScheduler([h.missionOf(run)]);

  // Derivation-ready delegate happens on the first tick regardless of cron
  // (triggers add wakes; they never gate normal derivation progress).
  const delegateTick = await scheduler.tick();
  assert.equal(delegateTick.pass.action, 'delegate');

  h.clock.set(Date.parse('2026-01-01T12:04:59.000Z'));
  const before = await scheduler.tick();
  assert.equal(named(sink.events, 'scheduler.trigger_fired').filter((e) => e.attributes.kind === 'cron').length, 0,
    'cron must not fire before its minute');
  assert.ok(before.state === 'waiting' || before.state === 'idle');

  h.completeRun(run.runId);
  h.clock.set(Date.parse('2026-01-01T12:05:00.000Z'));
  const fired = await scheduler.tick();
  assert.equal(fired.state, 'selected');
  assert.equal(fired.trigger, 'cron');
  assert.equal(fired.pass.action, 'publish');
  const cronEvents = named(sink.events, 'scheduler.trigger_fired').filter((e) => e.attributes.kind === 'cron');
  assert.equal(cronEvents.length, 1);
  assert.equal(cronEvents[0].runId, run.runId);
  assert.ok(TELEMETRY_EVENT_NAMES.includes('scheduler.trigger_fired'));
  assert.equal(h.schedulerStateFor(run.runId).state.lastCronFireMinute,
    Date.parse('2026-01-01T12:05:00.000Z'), 'fire minute consumed durably');

  await scheduler.tick(); // same minute again
  assert.equal(named(sink.events, 'scheduler.trigger_fired').filter((e) => e.attributes.kind === 'cron').length, 1,
    'same-minute ticks do not refire');
});

test('T5 file-change trigger: baselined at first tick, fires on mtime change only, consumed after the pass', async (t) => {
  const sink = createMemoryTelemetrySink();
  const h = harness(t, { telemetry: sink });
  const watchedPath = path.join(h.directory, 'watched.txt');
  fs.writeFileSync(watchedPath, 'one');
  const fixedTime = new Date('2026-01-01T12:00:00.000Z');
  fs.utimesSync(watchedPath, fixedTime, fixedTime);
  const run = h.openRun({ label: 'files', wake: { onFileChange: ['watched.txt'] } });
  const scheduler = h.makeScheduler([h.missionOf(run)]);

  const tick1 = await scheduler.tick();
  assert.equal(tick1.pass.action, 'delegate');
  const baseline = fs.statSync(watchedPath).mtimeMs;
  assert.equal(h.schedulerStateFor(run.runId).state.fileSnapshots['watched.txt'], baseline,
    'first observation baselines the snapshot in the run record');

  const _tick2 = await scheduler.tick();
  assert.equal(named(sink.events, 'scheduler.trigger_fired').filter((e) => e.attributes.kind === 'file-change').length, 0,
    'untouched file does not fire');

  fs.writeFileSync(watchedPath, 'two');
  const later = new Date('2026-01-01T12:01:00.000Z');
  fs.utimesSync(watchedPath, later, later);
  const tick3 = await scheduler.tick();
  assert.equal(tick3.state, 'selected');
  assert.equal(tick3.trigger, 'file-change');
  assert.equal(named(sink.events, 'scheduler.trigger_fired').filter((e) => e.attributes.kind === 'file-change').length, 1);
  assert.equal(h.schedulerStateFor(run.runId).state.fileSnapshots['watched.txt'],
    fs.statSync(watchedPath).mtimeMs, 'snapshot consumed by the pass');

  await scheduler.tick();
  assert.equal(named(sink.events, 'scheduler.trigger_fired').filter((e) => e.attributes.kind === 'file-change').length, 1,
    'no refire while the snapshot is current');
});

test('T5b missing watched file: not ready via trigger, snapshot null, no crash', async (t) => {
  const sink = createMemoryTelemetrySink();
  const h = harness(t, { telemetry: sink });
  const run = h.openRun({ label: 'missing', wake: { onFileChange: ['does-not-exist.txt'] } });
  const scheduler = h.makeScheduler([h.missionOf(run)]);
  await scheduler.tick(); // delegate + baseline
  assert.equal(h.schedulerStateFor(run.runId).state.fileSnapshots['does-not-exist.txt'], null);
  const tick = await scheduler.tick();
  assert.notEqual(tick.trigger, 'file-change');
  assert.equal(named(sink.events, 'scheduler.trigger_fired').filter((e) => e.attributes.kind === 'file-change').length, 0);
});

test('T6 restart: a fresh scheduler instance mid-scenario derives the same next actions (no double delegate/publish, incl. concurrent ticks)', async (t) => {
  const h = harness(t);
  const runA = h.openRun({ label: 'a' });
  const runB = h.openRun({ label: 'b' });
  const missions = [h.missionOf(runA), h.missionOf(runB)];

  const first = await h.makeScheduler(missions).tick();
  assert.equal(first.pass.action, 'delegate');
  h.clock.advance(1000);
  // Fresh instance: the launched mission is waiting-worker from the journal
  // alone, so the other mission is the only derivation-ready candidate.
  const second = await h.makeScheduler(missions).tick();
  assert.equal(second.state, 'selected');
  assert.equal(second.pass.action, 'delegate');
  assert.notEqual(second.runId, first.runId);
  assert.equal(h.hub.creates, 2, 'exactly one delegation per mission across restart');

  // Complete the first mission's worker; a fresh instance's discovery pass
  // publishes it exactly once, and another fresh instance does not republish.
  h.completeRun(first.runId);
  const published = await h.makeScheduler(missions).tick();
  assert.equal(published.pass.action, 'publish');
  assert.equal(published.runId, first.runId);
  assert.equal(h.publisher.publishCalls, 1);
  await h.makeScheduler(missions).tick();
  assert.equal(h.publisher.publishCalls, 1, 'restarted scheduler must not double-publish');

  // Concurrent fresh instances at the second publish: existing claims keep it once.
  h.completeRun(second.runId);
  const [c1, c2] = await Promise.all([h.makeScheduler(missions).tick(), h.makeScheduler(missions).tick()]);
  assert.ok([c1, c2].some((r) => r.pass?.action === 'publish'));
  assert.equal(h.publisher.publishCalls, 2, 'concurrent ticks publish exactly once per receipt');
  assert.equal(h.hub.creates, 2);
});

test('config validation: priority/wake strictly validated at open/config-read time with field-named E_INPUT errors', async (t) => {
  const h = harness(t);
  const runs = h.makeRuns();
  const badPriority = (err) => err.code === 'E_INPUT' && /priority/.test(err.message);
  assert.throws(() => runs.open({ projectSessionId, priority: 1.5 }), badPriority);
  assert.throws(() => runs.open({ projectSessionId, priority: 'high' }), badPriority);
  assert.throws(() => runs.open({ projectSessionId, wake: { cron: '61 * * * *' } }),
    (err) => err.code === 'E_INPUT' && /wake\.cron/.test(err.message));
  assert.throws(() => runs.open({ projectSessionId, wake: { bogus: true } }),
    (err) => err.code === 'E_INPUT' && /wake\.bogus/.test(err.message));
  assert.throws(() => runs.open({ projectSessionId, wake: { onMessageToDot: 'yes' } }),
    (err) => err.code === 'E_INPUT' && /wake\.onMessageToDot/.test(err.message));
  assert.throws(() => runs.open({ projectSessionId, wake: { onFileChange: ['../outside.txt'] } }),
    (err) => err.code === 'E_INPUT' && /onFileChange/.test(err.message));
  assert.throws(() => runs.open({ projectSessionId, wake: { onFileChange: ['/abs/path.txt'] } }),
    (err) => err.code === 'E_INPUT' && /onFileChange/.test(err.message));
  assert.throws(() => runs.open({ projectSessionId, nope: 1 }), { code: 'E_INPUT' });

  // Legacy runs (opened before scheduler fields existed) read back with defaults.
  const { runId } = runs.open({ projectSessionId });
  const listed = runs.listSchedulerRuns({ projectSessionId }).runs.find((row) => row.runId === runId);
  assert.equal(listed.priority, 0);
  assert.deepEqual(listed.wake, { onMessageToDot: true });
  assert.equal(listed.hasConfig, false);
  assert.deepEqual(listed.state, { lastAdvancedAt: null, readySince: null, fileSnapshots: {},
    lastCronFireMinute: null, lastMessageEventId: null });

  // Seeding a legacy run stores the config durably; replay-safe state writes
  // that change nothing do not rewrite the store (no change notification).
  runs.setSchedulerConfig({ runId, priority: 7, wake: { cron: '0 9 * * 1' } });
  const seeded = runs.listSchedulerRuns({ projectSessionId }).runs.find((row) => row.runId === runId);
  assert.equal(seeded.hasConfig, true);
  assert.equal(seeded.priority, 7);
  assert.equal(seeded.wake.cron, '0 9 * * 1');

  let notifies = 0;
  const unsubscribe = runs.subscribe(() => { notifies += 1; });
  t.after(() => unsubscribe());
  runs.updateSchedulerState({ runId, readySince: '2026-01-01T12:00:00.000Z' });
  const afterFirst = notifies;
  runs.updateSchedulerState({ runId, readySince: '2026-01-01T12:00:00.000Z' });
  assert.equal(notifies, afterFirst, 'identical state patch must not rewrite/notify');
  assert.throws(() => runs.updateSchedulerState({ runId, readySince: 'not-a-date' }),
    (err) => err.code === 'E_INPUT' && /readySince/.test(err.message));

  // Scheduler constructor validation names its fields too.
  assert.throws(() => createMissionScheduler({
    projectSessionId, store: fakeStore(), maxConcurrent: 0, missions: [{ runId: fixedA }],
    makeSupervisor: () => fakeSupervisor(fixedA, null),
  }), (err) => err.code === 'E_INPUT' && /maxConcurrent/.test(err.message));
  assert.throws(() => createMissionScheduler({
    projectSessionId, store: fakeStore(), missions: [{ runId: fixedA, bogus: 1 }],
    makeSupervisor: () => fakeSupervisor(fixedA, null),
  }), (err) => err.code === 'E_INPUT' && /bogus/.test(err.message));
  assert.throws(() => createMissionScheduler({
    projectSessionId, store: fakeStore(), missions: [{ runId: fixedA, priority: 2.5 }],
    makeSupervisor: () => fakeSupervisor(fixedA, null),
  }), (err) => err.code === 'E_INPUT' && /priority/.test(err.message));
});

test('legacy run seeding: explicit mission priority/wake persist into the run record on first tick', async (t) => {
  const h = harness(t);
  const { runId } = h.makeRuns().open({ projectSessionId }); // legacy: no scheduler fields
  assert.equal(h.schedulerStateFor(runId).hasConfig, false);
  const scheduler = h.makeScheduler([{
    runId, priority: 9, wake: { cron: '0 9 * * 1' },
    checkpoints: [{ workspace: 'sample-api', role: 'implement', access: 'workspace-write',
      task: 'Legacy task.', acceptance: 'Legacy acceptance.' }],
  }]);
  const tick = await scheduler.tick();
  assert.equal(tick.pass.action, 'delegate');
  const seeded = h.schedulerStateFor(runId);
  assert.equal(seeded.hasConfig, true, 'explicit config seeded into the run record');
  assert.equal(seeded.priority, 9);
  assert.equal(seeded.wake.cron, '0 9 * * 1');
});

test('watch(): ONE wake gate drives N missions (one pass per tick), fallback timer armed, abort stops', async (_t) => {
  const clock = makeClock();
  const store = fakeStore({ [fixedA]: {}, [fixedB]: {} });
  const sups = new Map([[fixedA, fakeSupervisor(fixedA, clock)], [fixedB, fakeSupervisor(fixedB, clock)]]);
  const scheduler = createMissionScheduler({
    projectSessionId, store, now: () => clock.nowISO(),
    missions: [{ runId: fixedA }, { runId: fixedB }],
    makeSupervisor: (mission) => sups.get(mission.runId),
  });
  // Manual timers (event-driven-wake.test.mjs pattern): no real timers.
  let seq = 0; const nowMs = 0;
  const timers = new Map();
  const fakeTimers = {
    setTimeout(fn, ms) { const id = ++seq; timers.set(id, { fn, ms, due: nowMs + ms, id }); return id; },
    clearTimeout(id) { timers.delete(id); },
  };
  const gate = createCoalescingWake();
  const seen = [];
  const controller = new AbortController();
  const watching = scheduler.watch({
    wake: gate, timers: fakeTimers, fallbackMs: 10000, signal: controller.signal,
    onTick: (result) => seen.push(result),
  });
  const waitUntil = async (cond, label) => {
    const start = Date.now();
    while (!cond()) {
      if (Date.now() - start > 2000) assert.fail('timeout waiting for ' + label);
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  };
  await waitUntil(() => seen.length === 1 && timers.size === 1, 'first tick waiting on the one gate');
  assert.deepEqual([...timers.values()].map((row) => row.ms), [10000]);
  assert.equal(sups.get(fixedA).calls + sups.get(fixedB).calls, 1, 'exactly one mission pass per tick');
  gate.notify();
  await waitUntil(() => seen.length === 2, 'gate wake tick');
  assert.equal(sups.get(fixedA).calls + sups.get(fixedB).calls, 2);
  assert.notEqual(seen[0].runId, seen[1].runId, 'the one gate alternates fairly across missions');
  controller.abort();
  await watching;
});

test('watchMissions: profile missions + store-discovered priority drive one tick over an injected connection', async (t) => {
  const h = harness(t);
  const low = h.openRun({ label: 'low', priority: 0 });
  const high = h.openRun({ label: 'high', priority: 10 });
  const profile = path.join(h.directory, 'missions-profile.json');
  fs.writeFileSync(profile, JSON.stringify({
    persistentRuns: true, runCompletion: target,
    missions: [h.missionOf(low), h.missionOf(high)],
  }));
  // Connection wiring mirrors the watchMission test: delegate goes to the
  // real delegation ledger with the reserve callback; run tools go to a
  // fresh persistent-runs instance over the same temp store.
  const realConnection = {
    closes: 0,
    async call(name, args) {
      const runs = h.makeRuns();
      if (name === 'silka_delegate') {
        const { projectSessionId: pid, runId, ...rest } = args;
        assert.equal(pid, projectSessionId);
        return h.delegateForTest(rest, () => runs.reserveDelegation(runId, pid, rest.idempotencyKey), runId);
      }
      if (name === 'silka_delegation_status') return {};
      if (name === 'silka_run_followups') return runs.followups(args);
      if (name === 'silka_run_observe') return runs.observe(args);
      if (name === 'silka_run_inbox') return runs.inbox(args);
      if (name === 'silka_run_evidence') return runs.evidence(args);
      if (name === 'silka_run_list_scheduler_runs') return runs.listSchedulerRuns(args);
      if (name === 'silka_run_update_scheduler_state') return runs.updateSchedulerState(args);
      if (name === 'silka_run_set_scheduler_config') return runs.setSchedulerConfig(args);
      if (name === 'silka_run_memory_state') return runs.memoryState(args);
      if (name === 'silka_run_summarize_run') return runs.summarizeRun(args);
      throw new Error('unexpected call ' + name);
    },
    async close() { this.closes += 1; },
  };
  const result = await watchMissions(profile, {
    once: true, directory: path.join(h.directory, 'delivery2'),
    connect: async () => realConnection, publisher: h.publisher,
    verify: async () => true, projectRoot: h.directory, now: () => h.clock.nowISO(),
    onTick: () => {},
  });
  assert.equal(result.state, 'selected');
  assert.equal(result.runId, high.runId, 'store-discovered priority 10 wins in the CLI watcher');
  assert.equal(result.pass.action, 'delegate');
  assert.equal(h.hub.creates, 1);
  assert.equal(h.followupsFor(high.runId).length, 1);
  assert.equal(realConnection.closes, 1);

  // Profile validation: unknown entry keys and missing checkpoints are named.
  assert.throws(() => missionsFromProfile({ missions: [{ runId: fixedA, checkpoints: [], bogus: 1 }] }),
    (err) => err.code === 'E_INPUT' && /bogus/.test(err.message));
  assert.throws(() => missionsFromProfile({ missions: [{ runId: fixedA }] }),
    (err) => err.code === 'E_INPUT' && /checkpoints/.test(err.message));
  assert.throws(() => missionsFromProfile({ missions: [{ runId: fixedA, checkpoints: [{}], priority: 'x' }] }),
    (err) => err.code === 'E_INPUT' && /priority/.test(err.message));
});

test('single-mission compatibility surface: supervisor pass/peek are additive only (peek writes nothing)', async (t) => {
  const h = harness(t);
  const run = h.openRun({ label: 'solo' });
  const sup = createMissionSupervisor({
    projectSessionId, runId: run.runId, checkpoints: run.checkpoints, target,
    directory: path.join(h.directory, 'delivery-solo'),
    runs: h.makeRuns(),
    delegate: async (args, beforeLaunch) => h.delegateForTest(args, beforeLaunch, run.runId),
    reserveDelegation: (id, pid, key) => h.makeRuns().reserveDelegation(id, pid, key),
    publisher: h.publisher, verify: async () => true,
  });
  const peeked = await sup.peek();
  assert.equal(peeked.ready, true);
  assert.equal(peeked.action, 'delegate');
  assert.equal(h.followupsFor(run.runId).length, 0, 'peek must not delegate or reserve');
  const passed = await sup.pass();
  assert.equal(passed.action, 'delegate');
  assert.equal(h.followupsFor(run.runId).length, 1);
  const peekedWaiting = await sup.peek();
  assert.equal(peekedWaiting.ready, false);
  assert.equal(peekedWaiting.state, 'waiting-worker');
});
