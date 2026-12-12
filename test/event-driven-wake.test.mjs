import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createPersistentRuns } from '../src/silka/persistent-runs.mjs';
import { watchRunFollowups } from '../src/silka/run-followup.mjs';
import { createMissionSupervisor, expectedFollowupId, watchMission } from '../src/silka/mission-supervisor.mjs';
import { createMemoryTelemetrySink } from '../src/silka/telemetry.mjs';
import {
  FALLBACK_POLL_MS, RECONNECT_DELAY_MS, createCoalescingWake, subscribeRunsToWake,
} from '../src/silka/watch-wake.mjs';

const projectSessionId = '00000000-0000-4000-8000-000000000001';
const target = { projectSessionId, repo: 'fixture/repo', pr: 21 };
const sessionId = 'session-wake-1';

function manualTimers() {
  let now = 0;
  let seq = 0;
  const timers = new Map();
  return {
    setTimeout(fn, ms) {
      const id = ++seq;
      timers.set(id, { fn, ms, due: now + ms, id });
      return id;
    },
    clearTimeout(id) { timers.delete(id); },
    advance(ms) {
      const until = now + ms;
      for (;;) {
        const due = [...timers.values()].filter((t) => t.due <= until)
          .sort((a, b) => a.due - b.due || a.id - b.id);
        if (!due.length) break;
        const t = due[0];
        timers.delete(t.id);
        now = t.due;
        t.fn();
      }
      now = until;
    },
    pending: () => [...timers.values()].map((t) => t.ms),
    pendingCount: () => timers.size,
  };
}

async function waitUntil(cond, label, timeoutMs = 2000) {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) assert.fail('timeout waiting for ' + label);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

const settle = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms));

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-wake-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const runsDirectory = path.join(directory, 'runs');
  const deliveryDirectory = path.join(directory, 'delivery');
  const profile = path.join(directory, 'profile.json');
  fs.writeFileSync(profile, JSON.stringify({ persistentRuns: true, runCompletion: target }));
  const makeRuns = () => createPersistentRuns({
    directory: runsDirectory, completionTarget: target, actor: 'fixture',
    authorize: (id) => assert.equal(id, projectSessionId),
    findRackSession: () => null,
    observe: async () => ({ sessionId, turn: 1, status: 'running' }),
  });
  return { directory, runsDirectory, deliveryDirectory, profile, makeRuns };
}

// Fake bridge connection over the real store file: followups reads go through
// a fresh createPersistentRuns instance (like the bridge child does), observe
// is a pending stub so no GitHub publisher is ever contacted.
function fakeConnect(state) {
  return async () => ({
    async call(name, args) {
      if (name === 'silka_run_followups') {
        state.followupCalls += 1;
        if (state.blockCall === state.followupCalls) {
          state.blocked = true;
          const snapshot = state.makeRuns().followups(args);
          await state.release.promise;
          return snapshot;
        }
        return state.makeRuns().followups(args);
      }
      if (name === 'silka_run_observe') return { state: 'pending' };
      throw new Error('unexpected call ' + name);
    },
    close: async () => { state.closes += 1; },
  });
}

function watchState(fx) {
  return {
    makeRuns: fx.makeRuns, followupCalls: 0, closes: 0, blocked: false,
    blockCall: null, release: deferred(),
  };
}

test('gate: notify during no-waiter coalesces to one pending; wait races fallback and cleans its timer', async () => {
  const timers = manualTimers();
  const gate = createCoalescingWake();
  gate.notify();
  gate.notify();
  gate.notify();
  assert.equal(gate.hasPending(), true);
  assert.equal(await gate.wait({ timeoutMs: 1000, timers }), 'event');
  assert.equal(gate.hasPending(), false);
  assert.equal(timers.pendingCount(), 0, 'pending wake must not arm a fallback timer');

  const waiting = gate.wait({ timeoutMs: 1000, timers });
  assert.deepEqual(timers.pending(), [1000]);
  gate.notify();
  assert.equal(await waiting, 'event');
  assert.equal(timers.pendingCount(), 0, 'event wake cancels the fallback timer');

  const fallback = gate.wait({ timeoutMs: 500, timers });
  timers.advance(500);
  assert.equal(await fallback, 'fallback');
  gate.notify();
  assert.equal(gate.hasPending(), true, 'notify after fallback timeout is remembered, not lost');
  gate.clearPending();
  assert.equal(gate.hasPending(), false);
});

test('persistent-runs: subscribers fire only after a committed write, cross-instance same process', async (t) => {
  const fx = fixture(t);
  const writer = fx.makeRuns();
  const subscriber = fx.makeRuns(); // different instance, same directory
  let calls = 0;
  const unsubscribe = subscriber.subscribe(() => { calls += 1; });
  subscriber.subscribe(() => { throw new Error('listener boom'); });

  subscriber.followups(); // read-only tx: no write, no notify
  assert.equal(calls, 0);
  const { runId } = writer.open({ projectSessionId });
  assert.equal(calls, 1);
  writer.reserveDelegation(runId, projectSessionId, 'first');
  assert.equal(calls, 2);
  writer.reserveDelegation(runId, projectSessionId, 'first'); // reused: no change
  assert.equal(calls, 2);
  writer.send({ runId, text: 'first text' }, 'op-1');
  assert.equal(calls, 3);
  assert.throws(() => writer.send({ runId, text: 'other text' }, 'op-1'), { code: 'E_CONFLICT' });
  assert.equal(calls, 3, 'failed tx must never notify');

  unsubscribe();
  writer.send({ runId, text: 'after unsubscribe' });
  assert.equal(calls, 3);
});

test('T1 idle silence: no mutations -> zero passes beyond the initial one, fallback timer armed at 30s', async (t) => {
  const fx = fixture(t);
  const state = watchState(fx);
  const timers = manualTimers();
  const gate = createCoalescingWake();
  const controller = new AbortController();
  const loop = watchRunFollowups(fx.profile, {
    connect: fakeConnect(state), directory: fx.deliveryDirectory,
    wake: gate, timers, signal: controller.signal, quiet: true, log: () => {},
  });
  await waitUntil(() => state.followupCalls === 1 && timers.pendingCount() === 1, 'initial pass + armed fallback');
  assert.equal(FALLBACK_POLL_MS, 30000);
  assert.deepEqual(timers.pending(), [FALLBACK_POLL_MS], 'safety-net fallback is the only armed timer');
  timers.advance(FALLBACK_POLL_MS - 1);
  await settle();
  assert.equal(state.followupCalls, 1, 'idle watcher produced extra passes');
  controller.abort();
  await loop;
  assert.equal(state.followupCalls, 1);
});

test('T2 wake latency: a same-process store burst wakes the watcher once, without advancing timers', async (t) => {
  const fx = fixture(t);
  const writer = fx.makeRuns();
  const { runId } = writer.open({ projectSessionId });
  const gate = createCoalescingWake();
  const unsubscribe = subscribeRunsToWake(writer, gate);
  t.after(() => unsubscribe());
  const state = watchState(fx);
  const timers = manualTimers();
  const seenRows = [];
  const controller = new AbortController();
  const loop = watchRunFollowups(fx.profile, {
    connect: fakeConnect(state), directory: fx.deliveryDirectory,
    wake: gate, timers, signal: controller.signal, quiet: true, log: () => {},
    onRows: (rows) => seenRows.push(rows),
  });
  await waitUntil(() => state.followupCalls === 1 && timers.pendingCount() === 1, 'initial pass waiting');
  // Burst of three committed writes in one tick (coalescing under test).
  writer.reserveDelegation(runId, projectSessionId, 'first');
  writer.reserveSendTurn(runId, projectSessionId, sessionId, 1);
  writer.send({ runId, text: 'burst note' });
  await waitUntil(() => state.followupCalls === 2, 'event wake pass');
  await settle(50);
  assert.equal(state.followupCalls, 2, 'one burst must coalesce to exactly one extra pass');
  assert.equal(seenRows.length, 2);
  assert.equal(seenRows[1].length, 2, 'wake pass observes both new follow-up rows');
  assert.equal(timers.pendingCount(), 1, 'watcher is waiting again on the fallback timer');
  controller.abort();
  await loop;
});

test('T3 no lost wakeup: mutation during an in-flight pass yields exactly one follow-up pass', async (t) => {
  const fx = fixture(t);
  const writer = fx.makeRuns();
  const { runId } = writer.open({ projectSessionId });
  const gate = createCoalescingWake();
  const unsubscribe = subscribeRunsToWake(writer, gate);
  t.after(() => unsubscribe());
  const state = watchState(fx);
  const timers = manualTimers();
  const seenRows = [];
  const controller = new AbortController();
  const loop = watchRunFollowups(fx.profile, {
    connect: fakeConnect(state), directory: fx.deliveryDirectory,
    wake: gate, timers, signal: controller.signal, quiet: true, log: () => {},
    onRows: (rows) => seenRows.push(rows),
  });
  await waitUntil(() => state.followupCalls === 1 && timers.pendingCount() === 1, 'initial pass waiting');
  state.blockCall = 2; // second followups call blocks mid-pass
  writer.reserveDelegation(runId, projectSessionId, 'first');
  await waitUntil(() => state.blocked, 'pass in flight blocked in followups');
  // Mutation lands while the pass is in flight; its snapshot predates this row.
  writer.reserveSendTurn(runId, projectSessionId, sessionId, 1);
  state.release.resolve();
  await waitUntil(() => state.followupCalls === 3, 'follow-up pass after in-flight mutation');
  await settle(50);
  assert.equal(state.followupCalls, 3, 'exactly one coalesced follow-up pass');
  assert.deepEqual(seenRows.map((rows) => rows.length), [0, 1, 2]);
  controller.abort();
  await loop;
});

test('T4 fallback net: event path disabled -> mutation picked up on fallback tick with a pickup marker', async (t) => {
  const fx = fixture(t);
  const writer = fx.makeRuns();
  const { runId } = writer.open({ projectSessionId });
  const gate = createCoalescingWake(); // never notified: event path disabled
  const state = watchState(fx);
  const timers = manualTimers();
  const sink = createMemoryTelemetrySink();
  const pickups = [];
  const controller = new AbortController();
  const loop = watchRunFollowups(fx.profile, {
    connect: fakeConnect(state), directory: fx.deliveryDirectory,
    wake: gate, timers, signal: controller.signal, quiet: true, log: () => {},
    telemetry: sink, fallbackMs: 1000, onFallbackPickup: (rows) => pickups.push(rows),
  });
  await waitUntil(() => state.followupCalls === 1 && timers.pendingCount() === 1, 'initial pass waiting');
  writer.reserveSendTurn(runId, projectSessionId, sessionId, 1); // store mutation, no wake wired
  await settle(50);
  assert.equal(state.followupCalls, 1, 'no event source -> no pass before fallback');
  timers.advance(1000);
  await waitUntil(() => state.followupCalls === 2, 'fallback pass');
  assert.equal(pickups.length, 1, 'fallback found work the event path missed');
  assert.equal(pickups[0].length, 1);
  const events = sink.events.filter((e) => e.name === 'watch.fallback_pickup');
  assert.equal(events.length, 1);
  assert.equal(events[0].outcome, 'fallback');
  assert.equal(events[0].attributes.via, 'fallback-poll');
  // Unchanged rows on the next fallback tick are not productive pickups.
  timers.advance(1000);
  await waitUntil(() => state.followupCalls === 3, 'second fallback pass');
  await settle();
  assert.equal(pickups.length, 1);
  assert.equal(sink.events.filter((e) => e.name === 'watch.fallback_pickup').length, 1);
  controller.abort();
  await loop;
});

test('T5 semantics: --once unchanged, dedupe logging unchanged, reconnect on error with the preserved delay', async (t) => {
  const fx = fixture(t);
  const writer = fx.makeRuns();
  const { runId } = writer.open({ projectSessionId });
  writer.reserveSendTurn(runId, projectSessionId, sessionId, 1);

  // --once: exactly one pass, one logged line, no timers armed.
  const lines = [];
  const timersOnce = manualTimers();
  const stateOnce = watchState(fx);
  await watchRunFollowups(fx.profile, {
    once: true, connect: fakeConnect(stateOnce), directory: fx.deliveryDirectory,
    timers: timersOnce, quiet: true, log: (line) => lines.push(line),
  });
  assert.equal(stateOnce.followupCalls, 1);
  assert.equal(lines.length, 1);
  assert.equal(JSON.parse(lines[0]).state, 'pending');
  assert.equal(timersOnce.pendingCount(), 0);

  // Dedupe: a second event pass with the same row does not re-log it.
  const gate = createCoalescingWake();
  const unsubscribe = subscribeRunsToWake(writer, gate);
  t.after(() => unsubscribe());
  const state = watchState(fx);
  const timers = manualTimers();
  const dedupeLines = [];
  const controller = new AbortController();
  const loop = watchRunFollowups(fx.profile, {
    connect: fakeConnect(state), directory: fx.deliveryDirectory,
    wake: gate, timers, signal: controller.signal, quiet: true,
    log: (line) => dedupeLines.push(line),
  });
  await waitUntil(() => state.followupCalls === 1, 'initial pass', 2000);
  writer.send({ runId, text: 'wake one' });
  await waitUntil(() => state.followupCalls === 2, 'first wake pass');
  writer.send({ runId, text: 'wake two' });
  await waitUntil(() => state.followupCalls === 3, 'second wake pass');
  controller.abort();
  await loop;
  assert.equal(dedupeLines.length, 1, 'identical row lines are logged once');

  // Reconnect: first connection throws; loop closes it and retries after the
  // preserved error delay (not the 30s fallback), then succeeds.
  let connects = 0;
  const timers2 = manualTimers();
  const controller2 = new AbortController();
  const flaky = async () => {
    connects += 1;
    const mine = connects;
    return {
      call: async (name) => {
        if (mine === 1) throw Object.assign(new Error('boom'), { code: 'E_CONNECTOR' });
        if (name === 'silka_run_followups') return fx.makeRuns().followups();
        return { state: 'pending' };
      },
      close: async () => {},
    };
  };
  const loop2 = watchRunFollowups(fx.profile, {
    connect: flaky, directory: fx.deliveryDirectory, wake: createCoalescingWake(),
    timers: timers2, signal: controller2.signal, quiet: true, log: () => {},
  });
  await waitUntil(() => timers2.pendingCount() === 1, 'reconnect wait armed');
  assert.equal(RECONNECT_DELAY_MS, 1500);
  assert.deepEqual(timers2.pending(), [RECONNECT_DELAY_MS]);
  timers2.advance(RECONNECT_DELAY_MS - 1);
  await settle();
  assert.equal(connects, 1);
  timers2.advance(1);
  await waitUntil(() => connects === 2, 'reconnected');
  controller2.abort();
  await loop2;
});

// --- Mission supervisor watch loops -----------------------------------------

const missionRunId = '00000000-0000-4000-8000-0000000000aa';

function missionFixture(t) {
  const fx = fixture(t);
  const deliveryDirectory = fx.deliveryDirectory;
  fs.mkdirSync(deliveryDirectory, { recursive: true });
  const state = { rowPresent: false, delegates: 0 };
  const followupId = expectedFollowupId(projectSessionId, `mission:${missionRunId}:cp:0`);
  const call = async (name) => {
    if (name === 'silka_run_inbox') return { items: [], nextCursor: '', hasMore: false };
    if (name === 'silka_run_followups') {
      return { target, targets: state.rowPresent
        ? [{ id: followupId, runId: missionRunId, projectSessionId, sessionId: 'mission-session-1' }] : [] };
    }
    if (name === 'silka_run_observe') return { state: 'pending' };
    throw new Error('unexpected call ' + name);
  };
  const delegate = async () => {
    state.delegates += 1;
    state.rowPresent = true;
    return { sessionId: 'mission-session-1' };
  };
  const publisher = { checkTarget: async () => {}, publish: async () => assert.fail('pending row must not publish'), find: async () => undefined };
  const checkpoints = [{ task: 'Checkpoint task.', acceptance: 'Checkpoint acceptance.' }];
  const makeSup = (overrides = {}) => createMissionSupervisor({
    projectSessionId, runId: missionRunId, checkpoints, target, directory: deliveryDirectory,
    call, delegate, publisher, ...overrides,
  });
  return { ...fx, state, makeSup, checkpoints, call, delegate, publisher, deliveryDirectory };
}

test('mission supervisor.watch: gate wake advances a pass without timers; unchanged fallback pass is not marked', async (t) => {
  const fx = missionFixture(t);
  const timers = manualTimers();
  const gate = createCoalescingWake();
  const sink = createMemoryTelemetrySink();
  const pickups = [];
  const seen = [];
  const controller = new AbortController();
  const sup = fx.makeSup({ telemetry: sink });
  const watching = sup.watch({
    wake: gate, timers, fallbackMs: 10000, signal: controller.signal,
    onPass: (r) => seen.push(r), onFallbackPickup: (r) => pickups.push(r),
  });
  await waitUntil(() => seen.length === 1 && timers.pendingCount() === 1, 'first pass waiting');
  assert.deepEqual(seen.map((r) => r.action), ['delegate']);
  timers.advance(9999);
  await settle();
  assert.equal(seen.length, 1, 'no pass while idle and fallback not due');
  gate.notify();
  await waitUntil(() => seen.length === 2, 'event wake pass');
  assert.deepEqual(seen.map((r) => r.action), ['delegate', 'noop']);
  assert.equal(pickups.length, 0, 'event wake pickup is not a fallback pickup');
  // Now let the fallback fire with no state change: a pass runs, no marker.
  timers.advance(10000);
  await waitUntil(() => seen.length === 3, 'fallback pass');
  assert.equal(pickups.length, 0);
  controller.abort();
  const last = await watching;
  assert.equal(last.state, 'waiting-worker');
  assert.equal(sink.events.filter((e) => e.name === 'watch.fallback_pickup').length, 0);
});

test('watchMission loop: injected gate wakes the next pass; abort stops cleanly', async (t) => {
  const fx = missionFixture(t);
  const profile = path.join(fx.directory, 'mission-profile.json');
  fs.writeFileSync(profile, JSON.stringify({
    persistentRuns: true, runCompletion: target,
    mission: { runId: missionRunId, checkpoints: fx.checkpoints },
  }));
  const connection = {
    async call(name, args) {
      if (name === 'silka_delegate') return fx.delegate(args);
      if (name === 'silka_delegation_status') return {};
      return fx.call(name, args);
    },
    close: async () => {},
  };
  const timers = manualTimers();
  const gate = createCoalescingWake();
  const seen = [];
  const controller = new AbortController();
  const loop = watchMission(profile, {
    directory: fx.deliveryDirectory, connect: async () => connection,
    wake: gate, timers, fallbackMs: 10000, signal: controller.signal, quiet: true,
    onPass: (r) => seen.push(r),
  });
  await waitUntil(() => seen.length === 1 && timers.pendingCount() === 1, 'first mission pass waiting');
  assert.equal(seen[0].action, 'delegate');
  gate.notify();
  await waitUntil(() => seen.length === 2, 'event wake mission pass');
  assert.equal(seen[1].action, 'noop');
  assert.equal(seen[1].state, 'waiting-worker');
  controller.abort();
  const last = await loop;
  assert.equal(last.state, 'waiting-worker');
});

// --- T6: cross-process fs.watch ----------------------------------------------

test('T6 cross-process: a child process mutating runs.json wakes the watcher via fs.watch', async (t) => {
  const fx = fixture(t);
  const writer = fx.makeRuns();
  const { runId } = writer.open({ projectSessionId });

  // Child script (temp fixture only): a second process, its own store
  // instance, one committed tx write — the real bridge topology in miniature:
  // the writer lives in another process and only the file is shared.
  const childScript = path.join(fx.directory, 'child-writer.mjs');
  fs.writeFileSync(childScript, [
    `import { createPersistentRuns } from ${JSON.stringify(pathToFileURL(fileURLToPath(new URL('../src/silka/persistent-runs.mjs', import.meta.url))).href)};`,
    `const runs = createPersistentRuns({ directory: ${JSON.stringify(fx.runsDirectory)}, actor: 'child',`,
    `  completionTarget: ${JSON.stringify(target)}, authorize: () => {},`,
    `  observe: async () => ({ sessionId: ${JSON.stringify(sessionId)}, turn: 1, status: 'running' }) });`,
    `runs.reserveSendTurn(${JSON.stringify(runId)}, ${JSON.stringify(projectSessionId)}, 'child-session-1', 1);`,
  ].join('\n'));

  const state = watchState(fx);
  const timers = manualTimers(); // fallback can never fire unless advanced
  const seenRows = [];
  const controller = new AbortController();
  const loop = watchRunFollowups(fx.profile, {
    connect: fakeConnect(state), directory: fx.deliveryDirectory,
    runsDirectory: fx.runsDirectory, // auto fs.watch wake (no injected gate)
    timers, signal: controller.signal, quiet: true, log: () => {},
    onRows: (rows) => seenRows.push(rows),
  });
  await waitUntil(() => state.followupCalls === 1, 'initial pass');
  await settle(80); // let fs.watch settle
  const child = spawn(process.execPath, [childScript], { stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const exit = await Promise.race([
    new Promise((resolve) => child.on('exit', (code) => resolve(code))),
    // The child alone needs ~1 s just to import persistent-runs; under a loaded
    // full-suite run 2 s was not enough. The assertions below are unchanged.
    settle(10_000).then(() => 'timeout'),
  ]);
  assert.equal(exit, 0, 'child writer failed: ' + stderr);
  await waitUntil(() => state.followupCalls === 2, 'fs.watch wake pass', 5000);
  await settle(80);
  assert.equal(state.followupCalls, 2, 'exactly one wake pass for the child mutation');
  assert.equal(seenRows[1].length, 1, 'wake pass observes the child-written row');
  assert.equal(seenRows[1][0].state, 'pending');
  controller.abort();
  await loop;
});
