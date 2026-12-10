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
import {
  TELEMETRY_EVENT_NAMES, createJsonlTelemetrySink, createMemoryTelemetrySink,
  createTelemetryEmitter, noopTelemetrySink, readTelemetryJsonl, resolveTelemetryEmitter,
  summarizeTelemetryFile,
} from '../src/silka/telemetry.mjs';

const projectSessionId = '00000000-0000-4000-8000-000000000001';
const sessionId = 'session-00000001';
const target = { projectSessionId, repo: 'fixture/repo', pr: 11 };
const FIXED_TS = '2026-01-01T00:00:00.000Z';
const fixedNow = () => FIXED_TS;
const sha = (value) => createHash('sha256').update(value).digest('hex');
const names = (events) => events.map((event) => event.name);
const named = (events, name) => events.filter((event) => event.name === name);

// Minimal real persistent-runs fixture (decision-gate style): fake observe only.
function directFixture(t, { telemetry, status = 'completed' } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-telemetry-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  let currentStatus = status;
  const runs = createPersistentRuns({
    directory, actor: 'fixture', completionTarget: { ...target, pr: 9 },
    now: fixedNow, telemetry,
    authorize: (id) => assert.equal(id, projectSessionId),
    observe: async () => ({ sessionId, turn: 1, status: currentStatus, evidence: { observed: { exitCode: 0 } } }),
  });
  return {
    directory, runs,
    setStatus(value) { currentStatus = value; },
    open() { return runs.open({ projectSessionId }).runId; },
  };
}

// Mission fixture copied in style from test/mission-supervisor.test.mjs:
// real delegation ledger + real persistent-runs + stateful fake hub + fake publisher.
function missionHarness(t, { telemetry } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-telemetry-mission-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const runsDirectory = path.join(directory, 'runs');
  const deliveryDirectory = path.join(directory, 'delivery');
  fs.mkdirSync(deliveryDirectory, { recursive: true });
  const hub = { sessions: new Map(), created: [], creates: 0 };
  const artifacts = new Map();
  const ledgerFile = path.join(directory, 'ledger.json');
  let api;
  const makeRuns = () => createPersistentRuns({
    directory: runsDirectory, completionTarget: target, actor: 'fixture',
    now: fixedNow, telemetry,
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
  api = createDelegation({
    file: ledgerFile, launchPollMs: 10, launchWaitMs: 250,
    resolveWorkspace: () => directory,
    selectAgent: () => ({ agent: 'codex' }),
    stamp: (prompt) => 'from-test ' + prompt,
    async callHub(name, args) {
      if (name === 'agent_session_create') {
        hub.creates += 1;
        const id = 'mission-session-' + hub.creates;
        hub.sessions.set(id, { status: 'running', turnCount: 1, exitCode: 0 });
        hub.created.push(id);
        return { status: 'running', sessionId: id, agentId: 'codex' };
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
  const { runId } = makeRuns().open({ projectSessionId });
  const checkpoints = [{ workspace: 'sample-api', role: 'implement', access: 'workspace-write',
    task: 'Mission checkpoint 1 task.', acceptance: 'Checkpoint 1 acceptance.' }];
  const call = async (name, args) => {
    const runs = makeRuns();
    if (name === 'silka_run_followups') return runs.followups(args);
    if (name === 'silka_run_observe') return runs.observe(args);
    if (name === 'silka_run_inbox') return runs.inbox(args);
    if (name === 'silka_run_evidence') return runs.evidence(args);
    throw new Error('unexpected call ' + name);
  };
  const verify = async ({ evidence }) => {
    const artifact = artifacts.get(evidence.execution.binding.sessionId);
    return evidence.execution.status === 'completed' && evidence.execution.exitCode === 0
      && typeof artifact === 'string' && /^[a-f0-9]{64}$/.test(artifact);
  };
  const makeSup = (overrides = {}) => createMissionSupervisor({
    projectSessionId, runId, checkpoints, target, directory: deliveryDirectory,
    call, telemetry, now: fixedNow,
    delegate: (args, beforeLaunch) => api.delegate(args, beforeLaunch),
    reserveDelegation: (id, pid, key) => makeRuns().reserveDelegation(id, pid, key),
    publisher, verify,
    ...overrides,
  });
  const completeCheckpoint = (i) => {
    const id = hub.created[i];
    assert.ok(id, 'checkpoint ' + i + ' was not delegated yet');
    artifacts.set(id, sha('artifact-' + i));
    hub.sessions.get(id).status = 'completed';
  };
  const receipts = () => makeRuns().inbox({ runId, limit: 100 }).items.filter((item) => item.source === 'runtime');
  const decisionFor = (i, receiptEventId) => makeRuns().acceptDecision({
    runId, eventId: receiptEventId, commentId: 9000 + i, draftSha256: sha('draft-' + i),
    criterion: 'Accept checkpoint ' + (i + 1) + '.',
  });
  return { directory, hub, publisher, runId, checkpoints, makeRuns, makeSup, call,
    completeCheckpoint, receipts, decisionFor, deliveryDirectory };
}

test('T1: scripted mission emits the lifecycle sequence with ids, durations and no text bodies', async (t) => {
  const sink = createMemoryTelemetrySink();
  const h = missionHarness(t, { telemetry: sink });
  const sup = h.makeSup();

  const delegated = await sup.pass();
  assert.equal(delegated.state, 'waiting-worker');
  assert.equal(delegated.action, 'delegate');

  h.completeCheckpoint(0);
  const published = await h.makeSup().pass();
  assert.equal(published.state, 'published');
  assert.equal(h.publisher.publishCalls, 1);

  const receiptEventId = h.receipts()[0].eventId;
  const accepted = h.decisionFor(0, receiptEventId);
  assert.equal(accepted.alreadyAccepted, false);

  const done = await h.makeSup().pass();
  assert.equal(done.state, 'complete');

  assert.deepEqual(names(sink.events), [
    'run.delegation_reserved',
    'supervisor.pass',
    'run.observe_terminal',
    'publish.claim_acquired',
    'publish.posted',
    'supervisor.pass',
    'run.decision_accepted',
    'supervisor.pass',
  ]);
  for (const event of sink.events) {
    assert.equal(event.runId, h.runId, event.name);
    assert.equal(event.ts, FIXED_TS, event.name);
    assert.equal(typeof event.durationMs, 'number', event.name);
    assert.ok(Number.isFinite(event.durationMs) && event.durationMs >= 0, event.name);
  }
  const [reserved] = named(sink.events, 'run.delegation_reserved');
  assert.equal(reserved.projectSessionId, projectSessionId);
  assert.equal(reserved.outcome, 'created');
  assert.match(reserved.followupId, /^[a-f0-9]{64}$/);

  const [observed] = named(sink.events, 'run.observe_terminal');
  assert.equal(observed.eventId, receiptEventId);
  assert.equal(observed.sessionId, h.hub.created[0]);
  assert.equal(observed.turn, 1);
  assert.deepEqual(
    { status: observed.attributes.status, execution: observed.attributes.execution, exitCode: observed.attributes.exitCode },
    { status: 'completed', execution: 'exited', exitCode: 0 });

  const [posted] = named(sink.events, 'publish.posted');
  assert.equal(posted.eventId, receiptEventId);
  assert.equal(typeof posted.attributes.commentId, 'number');

  const [decision] = named(sink.events, 'run.decision_accepted');
  assert.equal(decision.eventId, accepted.eventId);
  assert.equal(decision.attributes.receiptEventId, receiptEventId);
  assert.equal(decision.attributes.commentId, 9000);

  assert.deepEqual(named(sink.events, 'supervisor.pass').map((e) => [e.attributes.action, e.attributes.state]), [
    ['delegate', 'waiting-worker'],
    ['publish', 'published'],
    ['noop', 'complete'],
  ]);

  const serialized = JSON.stringify(sink.events);
  for (const forbidden of ['Mission checkpoint 1 task', 'Checkpoint 1 acceptance',
    'Accept checkpoint 1', sha('draft-0'), 'from-test']) {
    assert.ok(!serialized.includes(forbidden), 'event payload leaked text: ' + forbidden);
  }
});

test('T2: no-op default sink leaves send/observe/decision/pass results unchanged', async (t) => {
  assert.equal(resolveTelemetryEmitter(undefined).enabled, false);
  assert.equal(resolveTelemetryEmitter(noopTelemetrySink).enabled, false);
  assert.equal(createTelemetryEmitter(noopTelemetrySink).enabled, false);
  assert.equal(createTelemetryEmitter(undefined)('run.sent', { runId: 'x' }), false);

  const fx = directFixture(t, {});
  const runId = fx.open();
  const { eventId } = fx.runs.send({ runId, text: 'plain note' });
  fx.setStatus('running');
  assert.deepEqual(await fx.runs.observe({ runId, projectSessionId, sessionId, turn: 1 }), { state: 'pending' });
  fx.setStatus('completed');
  const terminal = await fx.runs.observe({ runId, projectSessionId, sessionId, turn: 1 });
  assert.equal(terminal.state, 'terminal');
  const accepted = fx.runs.acceptDecision({ runId, eventId: terminal.eventId, commentId: 42,
    draftSha256: sha('draft'), criterion: 'done' });
  assert.equal(accepted.accepted, true);
  assert.ok(eventId);

  const h = missionHarness(t, {});
  assert.equal((await h.makeSup().pass()).state, 'waiting-worker');
  h.completeCheckpoint(0);
  assert.equal((await h.makeSup().pass()).state, 'published');
  assert.equal(h.publisher.publishCalls, 1);
});

test('T3: a throwing sink never breaks send/observe/decision or a supervisor pass', async (t) => {
  const throwing = { event() { throw new Error('sink boom'); } };
  const emitter = createTelemetryEmitter(throwing, { now: fixedNow });
  assert.equal(emitter.enabled, true);
  assert.equal(emitter('run.sent', { runId: 'x' }), false);
  assert.equal(emitter.dropped(), 1);

  const fx = directFixture(t, { telemetry: throwing, status: 'running' });
  const runId = fx.open();
  const { eventId } = fx.runs.send({ runId, text: 'note through throwing sink' });
  assert.ok(eventId);
  assert.deepEqual(await fx.runs.observe({ runId, projectSessionId, sessionId, turn: 1 }), { state: 'pending' });
  fx.setStatus('completed');
  const terminal = await fx.runs.observe({ runId, projectSessionId, sessionId, turn: 1 });
  assert.equal(terminal.state, 'terminal');
  const accepted = fx.runs.acceptDecision({ runId, eventId: terminal.eventId, commentId: 7,
    draftSha256: sha('draft'), criterion: 'done' });
  assert.equal(accepted.accepted, true);

  const h = missionHarness(t, { telemetry: throwing });
  assert.equal((await h.makeSup().pass()).state, 'waiting-worker');
  h.completeCheckpoint(0);
  assert.equal((await h.makeSup().pass()).state, 'published');
  assert.equal(h.publisher.publishCalls, 1);
});

test('T4: JSONL sink appends parseable redacted lines and the summary reader totals them', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-telemetry-jsonl-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'nested', 'telemetry.jsonl');
  const sink = createJsonlTelemetrySink(file);
  const fx = directFixture(t, { telemetry: sink });
  const runId = fx.open();
  fx.runs.send({ runId, text: 'launch token=supersecretvalue999 sk-live-12345678 criterion-body' });
  const terminal = await fx.runs.observe({ runId, projectSessionId, sessionId, turn: 1 });
  assert.equal(terminal.state, 'terminal');

  assert.ok(fs.existsSync(file));
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(path.dirname(file)).mode & 0o777, 0o700);
  }
  const lines = fs.readFileSync(file, 'utf8').trim().split('\n');
  const parsed = lines.map((line) => JSON.parse(line));
  assert.deepEqual(names(parsed), ['run.sent', 'run.observe_terminal']);
  for (const event of parsed) assert.ok(TELEMETRY_EVENT_NAMES.includes(event.name), event.name);
  assert.deepEqual(readTelemetryJsonl(file), parsed);

  const summary = summarizeTelemetryFile(file);
  assert.equal(summary.total, 2);
  assert.deepEqual(summary.counts, { 'run.sent': 1, 'run.observe_terminal': 1 });
  assert.equal(summary.durations['run.sent'].count, 1);
  assert.ok(summary.durations['run.sent'].totalMs >= 0);

  // Direct sink use is defense-in-depth redacted too.
  const emitter = createTelemetryEmitter(sink, { now: fixedNow });
  emitter('run.sent', { runId, outcome: 'sk-live-12345678' });
  const raw = fs.readFileSync(file, 'utf8');
  assert.ok(!raw.includes('supersecretvalue999'), 'secret leaked into JSONL');
  assert.ok(!raw.includes('sk-live-12345678'), 'secret leaked into JSONL');
  assert.ok(!raw.includes('criterion-body'), 'free text leaked into JSONL');
});

test('T5: decision replay and duplicate publish emit distinct events without duplicates', async (t) => {
  const sink = createMemoryTelemetrySink();
  const fx = directFixture(t, { telemetry: sink });
  const runId = fx.open();
  const terminal = await fx.runs.observe({ runId, projectSessionId, sessionId, turn: 1 });
  const payload = { runId, eventId: terminal.eventId, commentId: 55,
    draftSha256: sha('draft'), criterion: 'done' };
  const first = fx.runs.acceptDecision(payload);
  const replay = fx.runs.acceptDecision(payload);
  assert.equal(first.alreadyAccepted, false);
  assert.equal(replay.alreadyAccepted, true);
  assert.equal(replay.eventId, first.eventId);
  assert.equal(named(sink.events, 'run.decision_accepted').length, 1);
  assert.equal(named(sink.events, 'run.decision_replayed').length, 1);
  assert.equal(named(sink.events, 'run.decision_replayed')[0].eventId, first.eventId);
  assert.equal(named(sink.events, 'run.decision_replayed')[0].outcome, 'replayed');

  const missionSink = createMemoryTelemetrySink();
  const h = missionHarness(t, { telemetry: missionSink });
  await h.makeSup().pass();
  h.completeCheckpoint(0);
  assert.equal((await h.makeSup().pass()).state, 'published');
  const before = {
    claimed: named(missionSink.events, 'publish.claim_acquired').length,
    posted: named(missionSink.events, 'publish.posted').length,
  };
  assert.deepEqual(before, { claimed: 1, posted: 1 });
  const again = await runFollowupPass({
    target, directory: h.deliveryDirectory, call: h.call, publisher: h.publisher,
    telemetry: missionSink, now: fixedNow,
  });
  assert.equal(again[0].state, 'sent');
  assert.equal(h.publisher.publishCalls, 1, 'duplicate pass must not publish again');
  assert.equal(named(missionSink.events, 'publish.posted').length, 1);
  assert.equal(named(missionSink.events, 'publish.claim_acquired').length, 1);
});

test('observe pending then terminal, and send replay, are distinct named outcomes', async (t) => {
  const sink = createMemoryTelemetrySink();
  const fx = directFixture(t, { telemetry: sink, status: 'running' });
  const runId = fx.open();
  const args = { runId, text: 'note' };
  const first = fx.runs.send(args, 'op-1');
  const replay = fx.runs.send(args, 'op-1');
  assert.deepEqual(replay, first);

  assert.deepEqual(await fx.runs.observe({ runId, projectSessionId, sessionId, turn: 1 }), { state: 'pending' });
  fx.setStatus('completed');
  assert.equal((await fx.runs.observe({ runId, projectSessionId, sessionId, turn: 1 })).state, 'terminal');
  assert.equal((await fx.runs.observe({ runId, projectSessionId, sessionId, turn: 1 })).state, 'terminal');

  assert.deepEqual(named(sink.events, 'run.sent').map((e) => e.outcome), ['created', 'replayed']);
  assert.equal(named(sink.events, 'run.observe_pending').length, 1);
  assert.deepEqual(named(sink.events, 'run.observe_terminal').map((e) => e.outcome), ['terminal', 'replayed']);
});
