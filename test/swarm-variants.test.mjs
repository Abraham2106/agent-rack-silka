import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createPersistentRuns } from '../src/silka/persistent-runs.mjs';
import { createDelegation } from '../src/silka/delegation.mjs';
import { createMissionSupervisor, expectedFollowupId } from '../src/silka/mission-supervisor.mjs';
import { createMemoryTelemetrySink } from '../src/silka/telemetry.mjs';
import { visibleToolNames } from '../src/silka/bridge.mjs';

const projectSessionId = '00000000-0000-4000-8000-000000000001';
const target = { projectSessionId, repo: 'fixture/repo', pr: 11 };
const sha = (value) => createHash('sha256').update(value).digest('hex');
const codeIs = (code) => ({ code });

// Real delegation ledger + real persistent-runs store + stateful fake hub +
// counting fake publisher (mission-supervisor harness pattern). Temp dirs only.
function harness(t, { count = 3, budget, telemetry } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-swarm-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const runsDirectory = path.join(directory, 'runs');
  const deliveryDirectory = path.join(directory, 'delivery');
  fs.mkdirSync(deliveryDirectory, { recursive: true });
  const ledgerFile = path.join(directory, 'ledger.json');
  const hub = { sessions: new Map(), created: [], creates: 0, sends: 0 };
  const passSet = new Set();
  const makeRuns = () => createPersistentRuns({
    directory: runsDirectory,
    completionTarget: target,
    actor: 'fixture',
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
    resumeWorker: (pid, sid, turn, text, runId) => api.send({ sessionId: sid, text }, turn,
      runId ? (nextTurn, id) => makeRuns().reserveSendTurn(runId, pid, id, nextTurn) : undefined),
  });
  const runsRef = makeRuns();
  const api = createDelegation({
    file: ledgerFile,
    launchPollMs: 10,
    launchWaitMs: 250,
    resolveWorkspace: () => directory,
    selectAgent: () => ({ agent: 'codex' }),
    stamp: (prompt) => 'from-test ' + prompt,
    assertVariantSendable: (followupId) => runsRef.assertVariantSendable(followupId),
    async callHub(name, args) {
      if (name === 'agent_session_create') {
        hub.creates += 1;
        const sessionId = 'swarm-session-' + hub.creates;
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
      if (name === 'agent_session_send') {
        hub.sends += 1;
        const s = hub.sessions.get(args.sessionId);
        s.turnCount += 1;
        s.status = 'running';
        return 'ok';
      }
      throw new Error('unexpected hub tool ' + name);
    },
  });
  const comments = new Map();
  const publisher = {
    comments,
    checkTarget: async () => {},
    find: async (body) => comments.get(body),
    publish: async (body) => {
      assert.ok(!comments.has(body), 'must not duplicate a comment: ' + body);
      const id = 100 + comments.size + 1;
      comments.set(body, id);
      return id;
    },
  };
  const { runId } = makeRuns().open({ projectSessionId });
  const checkpoints = [{
    workspace: 'sample-api', role: 'implement', access: 'workspace-write',
    task: 'Swarm checkpoint SECRET-TEXT task.', acceptance: 'Swarm acceptance.',
    variants: { count, ...(budget ? { budget } : {}) },
  }];
  const call = async (name, args) => {
    const runs = makeRuns();
    if (name === 'silka_run_followups') return runs.followups(args);
    if (name === 'silka_run_observe') return runs.observe(args);
    if (name === 'silka_run_inbox') return runs.inbox(args);
    if (name === 'silka_run_evidence') return runs.evidence(args);
    if (name === 'silka_run_spawn_variants') return runs.spawnVariants(args);
    if (name === 'silka_run_variants') return runs.listVariants(args);
    if (name === 'silka_run_select_variant') return runs.selectVariant(args);
    if (name === 'silka_run_mark_variant_exhausted') return runs.markVariantExhausted(args);
    throw new Error('unexpected call ' + name);
  };
  const makeSup = (overrides = {}) => createMissionSupervisor({
    projectSessionId, runId, checkpoints, target, directory: deliveryDirectory,
    call,
    delegate: (args, beforeLaunch) => api.delegate(args, beforeLaunch),
    reserveDelegation: (id, pid, key) => makeRuns().reserveDelegation(id, pid, key),
    publisher,
    verify: async ({ sessionId }) => passSet.has(sessionId),
    readStatusEvidence: async ({ sessionId }) => {
      const s = hub.sessions.get(sessionId);
      return s ? { turn: s.turnCount, status: s.status } : undefined;
    },
    telemetry,
    ...overrides,
  });
  const completeSession = (i) => {
    const sessionId = hub.created[i];
    assert.ok(sessionId, 'variant ' + i + ' was not delegated yet');
    hub.sessions.get(sessionId).status = 'completed';
  };
  const launchAll = async (sup) => {
    for (let guard = 0; guard < 12 && hub.creates < count; guard += 1) await sup.pass();
    assert.equal(hub.creates, count);
  };
  const baseKey = `mission:${runId}:cp:0`;
  const keys = Array.from({ length: count }, (_, i) => `${baseKey}:v${i}`);
  return { directory, hub, api, makeRuns, runId, checkpoints, makeSup, passSet,
    completeSession, launchAll, keys,
    inbox: () => makeRuns().inbox({ runId, limit: 100 }).items,
    receipts: () => makeRuns().inbox({ runId, limit: 100 }).items.filter((i) => i.source === 'runtime') };
}

test('T1 spawn N variants: distinct sessions, deterministic keys, restart re-derives same sessions', async (t) => {
  const h = harness(t, { count: 3 });
  const sup = h.makeSup();
  const delegated = [];
  for (let guard = 0; guard < 12 && h.hub.creates < 3; guard += 1) {
    const r = await sup.pass();
    if (r.action === 'delegate') delegated.push(r.variantIndex);
  }
  assert.equal(h.hub.creates, 3);
  assert.deepEqual(delegated, [0, 1, 2], 'one delegate action per pass, lowest missing index first');
  assert.equal(new Set(h.hub.created).size, 3, 'distinct sessions per variant');

  const runs = h.makeRuns();
  const listing = runs.listVariants({ runId: h.runId, checkpointIndex: 0 });
  assert.equal(listing.variants.length, 3);
  assert.deepEqual(listing.variants.map((v) => v.idempotencyKey), h.keys);
  assert.deepEqual(listing.variants.map((v) => v.index), [0, 1, 2]);
  for (const v of listing.variants) {
    assert.equal(v.followupId, expectedFollowupId(projectSessionId, v.idempotencyKey));
    assert.equal(v.sessionId, h.hub.created[v.index]);
  }

  // Replay spawn: same rows, nothing newly created; a different shape conflicts.
  const replay = runs.spawnVariants({ runId: h.runId, projectSessionId, checkpointIndex: 0, count: 3 });
  assert.equal(replay.alreadySpawned, true);
  assert.deepEqual(replay.variants.map((v) => v.followupId), listing.variants.map((v) => v.followupId));
  assert.ok(replay.variants.every((v) => v.created === false));
  assert.throws(() => runs.spawnVariants({ runId: h.runId, projectSessionId, checkpointIndex: 0, count: 2 }),
    codeIs('E_CONFLICT'));

  // Supervisor restart: fresh instance re-derives from durable state, no duplicates.
  const restarted = h.makeSup();
  await restarted.pass();
  await restarted.pass();
  assert.equal(h.hub.creates, 3, 'restart must not relaunch variants');
});

test('T2 budget exhaustion blocks sends and replyWorker; siblings unaffected', async (t) => {
  const h = harness(t, { count: 3, budget: { maxTurns: 2 } });
  const sup = h.makeSup();
  await h.launchAll(sup);
  const [a, b, c] = h.hub.created;
  h.hub.sessions.get(a).turnCount = 3; // A over maxTurns=2 while running

  let exhaustedResult;
  for (let guard = 0; guard < 4 && !exhaustedResult; guard += 1) {
    const r = await sup.pass();
    if (r.reason === 'variant-exhausted') exhaustedResult = r;
  }
  assert.ok(exhaustedResult, 'supervisor pass must record the exhaustion');
  assert.equal(exhaustedResult.variantIndex, 0);
  const listing = h.makeRuns().listVariants({ runId: h.runId, checkpointIndex: 0 });
  assert.equal(listing.variants[0].exhausted, true);
  assert.equal(listing.variants[0].exhaustReason, 'turns');
  assert.equal(listing.variants[1].exhausted, false);
  assert.equal(listing.variants[2].exhausted, false);

  // delegation.send refuses the exhausted variant before any hub dispatch.
  await assert.rejects(h.api.send({ sessionId: a, text: 'more work' }), codeIs('E_BUDGET_EXHAUSTED'));
  assert.equal(h.hub.sends, 0);

  // B (completed, within budget) still accepts sends.
  h.completeSession(1);
  assert.deepEqual(await h.api.send({ sessionId: b, text: 'continue B' }), { sessionId: b, accepted: true });
  assert.equal(h.hub.sends, 1);

  // replyWorker also refuses once the variant is recorded exhausted: complete C,
  // publish its receipt, then mark C exhausted over budget authoritatively.
  h.completeSession(2);
  await sup.pass(); // publish pass observes B/C terminals
  await sup.pass();
  const runs = h.makeRuns();
  const cReceipt = runs.inbox({ runId: h.runId, limit: 100 }).items
    .find((item) => item.source === 'runtime'
      && runs.evidence({ eventId: item.eventId }).execution?.binding?.sessionId === c);
  assert.ok(cReceipt, 'C receipt must exist');
  assert.deepEqual(
    runs.markVariantExhausted({ runId: h.runId, projectSessionId, checkpointIndex: 0, index: 2, turnCount: 1 }),
    { exhausted: false, alreadyExhausted: false, index: 2, checkpointIndex: 0 },
    'within-budget observation is a no-op');
  assert.equal(runs.markVariantExhausted(
    { runId: h.runId, projectSessionId, checkpointIndex: 0, index: 2, turnCount: 3 }).exhausted, true);
  const question = runs.send({ runId: h.runId, text: 'Dot question for C', to: 'dot', replyTo: cReceipt.eventId });
  await assert.rejects(runs.replyWorker({ eventId: question.eventId, text: 'answer C' }),
    codeIs('E_BUDGET_EXHAUSTED'));
});

test('T3 selection: lowest passing variant wins, recorded once, losers intact + T6 telemetry', async (t) => {
  const sink = createMemoryTelemetrySink();
  const h = harness(t, { count: 3, telemetry: sink });
  const sup = h.makeSup();
  await h.launchAll(sup);
  const [, b, c] = h.hub.created;
  h.passSet.add(b); // A fails verify; B and C pass -> B (lowest passing index)
  h.passSet.add(c);
  h.completeSession(0); h.completeSession(1); h.completeSession(2);

  let selected;
  for (let guard = 0; guard < 10 && !selected; guard += 1) {
    const r = await sup.pass();
    if (r.action === 'select-variant') selected = r;
  }
  assert.ok(selected, 'supervisor must select a variant');
  assert.equal(selected.winnerIndex, 1);
  assert.equal(selected.checkpointIndex, 0);

  const runs = h.makeRuns();
  const listing = runs.listVariants({ runId: h.runId, checkpointIndex: 0 });
  assert.equal(listing.selection.winnerIndex, 1);
  assert.equal(listing.selection.followupId, listing.variants[1].followupId);

  // Recorded once: identical replay returns the same winner; a different one conflicts.
  const replay = runs.selectVariant({ runId: h.runId, projectSessionId, checkpointIndex: 0, winnerIndex: 1 });
  assert.equal(replay.alreadySelected, true);
  assert.equal(replay.winnerIndex, 1);
  assert.throws(() => runs.selectVariant({ runId: h.runId, projectSessionId, checkpointIndex: 0, winnerIndex: 2 }),
    codeIs('E_CONFLICT'));
  // An exhausted variant can never be recorded as winner (fresh group, checkpoint 1 shape).
  assert.throws(() => runs.selectVariant({ runId: h.runId, projectSessionId, checkpointIndex: 7, winnerIndex: 0 }),
    codeIs('E_NOT_FOUND'));

  // Losing variants stay inspectable: receipts intact.
  const receipts = h.receipts();
  assert.equal(receipts.length, 3);
  for (const receipt of receipts) {
    assert.equal(runs.evidence({ eventId: receipt.eventId }).state, 'found');
  }
  assert.equal((await h.makeSup().pass()).state, 'complete');

  // T6: spawn + select telemetry present, ids/counts only (no task text bodies).
  const spawned = sink.events.filter((e) => e.name === 'run.variant_spawned');
  assert.ok(spawned.length >= 3);
  assert.ok(spawned.some((e) => e.attributes?.created === true && e.attributes?.variantIndex === 0));
  const selectedEvents = sink.events.filter((e) => e.name === 'run.variant_selected');
  assert.equal(selectedEvents.length, 1);
  assert.equal(selectedEvents[0].attributes.winnerIndex, 1);
  assert.equal(selectedEvents[0].attributes.checkpointIndex, 0);
  assert.ok(!JSON.stringify(sink.events).includes('SECRET-TEXT'), 'telemetry must not carry task text');
});

test('T3b default verifier: variants wait for the operator until one passes or all fail', async (t) => {
  const outcomes = new Map();
  const readStatusEvidence = async ({ sessionId }) => ({ turn: 1, status: 'completed',
    evidence: { verification: { outcome: outcomes.get(sessionId) ?? 'not_verified', artifact: sha('artifact') } } });
  const ready = async () => {
    const h = harness(t, { count: 2 });
    const sup = h.makeSup({ verify: undefined, readStatusEvidence });
    await h.launchAll(sup);
    h.completeSession(0); h.completeSession(1);
    return { h, sup };
  };
  const waiting = async (sup) => {
    const pass = await sup.pass();
    assert.equal(pass.state, 'waiting-verification');
    assert.equal(pass.action, 'noop');
    assert.match(pass.reason, /no trusted verification/);
    const peek = await sup.peek();
    assert.deepEqual([peek.state, peek.ready, peek.active, peek.terminal], ['waiting-verification', false, true, false]);
  };

  const { h, sup } = await ready();
  const [a, b] = h.hub.created;
  await waiting(sup);
  outcomes.set(a, 'failed');
  await waiting(sup); // B can still pass
  outcomes.set(b, 'passed');
  assert.equal((await sup.peek()).action, 'select-variant');
  const selected = await sup.pass();
  assert.equal(selected.state, 'selected');
  assert.equal(selected.winnerIndex, 1);
  assert.equal((await sup.pass()).state, 'complete');
  // The recorded winner already passed. A hub that forgot it does not reopen it.
  outcomes.clear();
  assert.equal((await sup.pass()).state, 'complete');
  const peek = await sup.peek();
  assert.deepEqual([peek.state, peek.terminal], ['complete', true]);

  outcomes.clear();
  const all = await ready();
  for (const sessionId of all.h.hub.created) outcomes.set(sessionId, 'failed');
  const failed = await all.sup.pass();
  assert.deepEqual([failed.state, failed.reason], ['needs-correction', 'no-variant-passed']);
  assert.equal((await all.sup.peek()).state, 'needs-correction');
});

test('T3c waiting for the operator does not spend the wall budget of a finished variant', async (t) => {
  const h = harness(t, { count: 2, budget: { maxWallMs: 60_000 } });
  let skew = 0;
  let outcome = 'not_verified';
  const sup = h.makeSup({ verify: undefined, now: () => Date.now() + skew,
    readStatusEvidence: async () => ({ turn: 1, status: 'completed',
      evidence: { verification: { outcome, artifact: sha('artifact') } } }) });
  await h.launchAll(sup);
  h.completeSession(0); h.completeSession(1);
  assert.equal((await sup.pass()).state, 'waiting-verification');
  skew = 3_600_000;
  assert.equal((await sup.pass()).state, 'waiting-verification');
  outcome = 'passed';
  assert.equal((await sup.pass()).state, 'selected');
  // A variant that never finished is still cut.
  skew = 0;
  const late = harness(t, { count: 2, budget: { maxWallMs: 60_000 } });
  const running = late.makeSup({ now: () => Date.now() + skew });
  await late.launchAll(running);
  skew = 3_600_000;
  assert.equal((await running.pass()).reason, 'variant-exhausted');
});

test('T4 concurrent supervisor passes spawn exactly N variants', async (t) => {
  const h = harness(t, { count: 3 });
  for (let round = 0; round < 8 && h.hub.creates < 3; round += 1) {
    await Promise.all([h.makeSup().pass(), h.makeSup().pass(), h.makeSup().pass()]);
  }
  assert.equal(h.hub.creates, 3);
  assert.equal(new Set(h.hub.created).size, 3);
  h.passSet.add(h.hub.created[2]);
  h.completeSession(0); h.completeSession(1); h.completeSession(2);
  let winner;
  for (let round = 0; round < 8 && winner === undefined; round += 1) {
    const results = await Promise.all([h.makeSup().pass(), h.makeSup().pass()]);
    winner = results.find((r) => r.action === 'select-variant')?.winnerIndex
      ?? winner;
  }
  assert.equal(winner, 2);
  assert.equal(h.hub.creates, 3, 'concurrent selection must not relaunch');
  assert.equal(h.makeRuns().listVariants({ runId: h.runId, checkpointIndex: 0 }).selection.winnerIndex, 2);
});

test('T5 plain delegate/send unchanged; depth gate hides spawn tools; invalid spawns rejected; wall budget', async (t) => {
  // Depth lineage: at max depth only the read-only readings remain visible, so a
  // worker at SILKA_DEPTH=max cannot invoke spawn/select (and the delegation
  // bridge additionally refuses to start inside a subagent at all).
  const atMax = visibleToolNames(
    ['silka_run_spawn_variants', 'silka_run_select_variant', 'silka_run_mark_variant_exhausted', 'silka_delegate', 'silka_state'],
    { depth: 1, max: 1 });
  assert.deepEqual(atMax, ['silka_state']);
  const atRoot = visibleToolNames(['silka_run_spawn_variants'], { depth: 0, max: 1 });
  assert.deepEqual(atRoot, ['silka_run_spawn_variants']);

  const h = harness(t, { count: 2, budget: { maxWallMs: 1000 } });
  const runs = h.makeRuns();
  for (const bad of [
    { count: 1 }, { count: 9 }, { count: 2.5 },
  ]) {
    assert.throws(() => runs.spawnVariants(
      { runId: h.runId, projectSessionId, checkpointIndex: 0, ...bad }), codeIs('E_INPUT'));
  }
  assert.throws(() => runs.spawnVariants(
    { runId: h.runId, projectSessionId, checkpointIndex: -1, count: 2 }), codeIs('E_INPUT'));
  assert.throws(() => runs.spawnVariants(
    { runId: h.runId, projectSessionId, checkpointIndex: 0, count: 2, budget: { maxTurns: 0 } }), codeIs('E_INPUT'));
  assert.throws(() => runs.spawnVariants(
    { runId: h.runId, projectSessionId, checkpointIndex: 0, count: 2, budget: { tokens: 5 } }), codeIs('E_INPUT'));

  // Wall-clock budget marks exhausted only when the observed wall time exceeds it.
  runs.spawnVariants({ runId: h.runId, projectSessionId, checkpointIndex: 0, count: 2, budget: { maxWallMs: 1000 } });
  assert.equal(runs.markVariantExhausted(
    { runId: h.runId, projectSessionId, checkpointIndex: 0, index: 0, wallMs: 1001 }).exhaustReason, 'wall-clock');
  assert.equal(runs.markVariantExhausted(
    { runId: h.runId, projectSessionId, checkpointIndex: 0, index: 1, wallMs: 5 }).exhausted, false);

  // Plain (non-variant) delegate/send through the existing path still works.
  const plain = await h.api.delegate({
    workspace: 'sample-api', role: 'implement', access: 'workspace-write',
    task: 'Plain task.', acceptance: 'Plain acceptance.', idempotencyKey: 'plain-key',
  });
  assert.ok(plain.sessionId);
  h.hub.sessions.get(plain.sessionId).status = 'completed';
  assert.deepEqual(await h.api.send({ sessionId: plain.sessionId, text: 'plain follow-up' }),
    { sessionId: plain.sessionId, accepted: true });
});
