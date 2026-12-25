import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createPersistentRuns } from '../src/silka/persistent-runs.mjs';
import { createDelegation } from '../src/silka/delegation.mjs';
import { criterionDigest } from '../src/silka/evidence.mjs';
import { createMissionSupervisor, superviseMissionPass, watchMission } from '../src/silka/mission-supervisor.mjs';

const projectSessionId = '00000000-0000-4000-8000-000000000001';
const target = { projectSessionId, repo: 'fixture/repo', pr: 11 };
const sha = (value) => createHash('sha256').update(value).digest('hex');

// Real delegation ledger + real persistent-runs store + stateful fake hub
// workers + counting fake publisher. Temp dirs only, no network/gh.
function harness(t, { checkpointCount = 3, verification = null, worktree } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-mission-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const runsDirectory = path.join(directory, 'runs');
  const deliveryDirectory = path.join(directory, 'delivery');
  fs.mkdirSync(deliveryDirectory, { recursive: true });
  const hub = { sessions: new Map(), created: [], creates: 0 };
  const artifacts = new Map();
  const ledgerFile = path.join(directory, 'ledger.json');
  const makeRuns = () => createPersistentRuns({
    directory: runsDirectory,
    completionTarget: target,
    actor: 'fixture',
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
    taskChanges: () => ({ available: true, files: [] }),
    ...(worktree ? { prepareTask: () => ({ worktreePath: worktree }), validateTask: () => true } : {}),
    artifactIdentity: (entry) => artifacts.get(entry.sessionId),
    readVerification: (sessionId) => verification && {
      version: 1, sessionId, turn: 1, criterionDigest: criterionDigest('Checkpoint 1 acceptance.'),
      artifact: artifacts.get(sessionId), outcome: 'passed', source: 'verifier', ref: 'fixture', ...verification,
    },
    async callHub(name, args) {
      if (name === 'agent_session_create') {
        hub.creates += 1;
        const sessionId = 'mission-session-' + hub.creates;
        hub.sessions.set(sessionId, { status: 'running', turnCount: 1, exitCode: 0 });
        hub.created.push(sessionId);
        return { status: 'running', sessionId, agentId: 'codex' };
      }
      if (name === 'agent_session_status') {
        const s = hub.sessions.get(args.sessionId);
        assert.ok(s, 'unknown fake session ' + args.sessionId);
        if (s.forgotten) throw Object.assign(Error('expired'), { code: 'E_EXPIRED' });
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
  const checkpoints = Array.from({ length: checkpointCount }, (_, i) => ({
    workspace: 'sample-api', role: 'implement', access: 'workspace-write',
    task: 'Mission checkpoint ' + (i + 1) + ' task.', acceptance: 'Checkpoint ' + (i + 1) + ' acceptance.',
  }));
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
    call,
    delegate: (args, beforeLaunch) => api.delegate(args, beforeLaunch),
    reserveDelegation: (id, pid, key) => makeRuns().reserveDelegation(id, pid, key),
    publisher, verify,
    ...overrides,
  });
  const completeCheckpoint = (i) => {
    const sessionId = hub.created[i];
    assert.ok(sessionId, 'checkpoint ' + i + ' was not delegated yet');
    artifacts.set(sessionId, sha('artifact-' + i));
    hub.sessions.get(sessionId).status = 'completed';
  };
  const inbox = () => makeRuns().inbox({ runId, limit: 100 }).items;
  const receipts = () => inbox().filter((item) => item.source === 'runtime');
  const decisionFor = (i, receiptEventId) => makeRuns().acceptDecision({
    runId, eventId: receiptEventId,
    commentId: 9000 + i, draftSha256: sha('draft-' + i),
    criterion: 'Accept checkpoint ' + (i + 1) + '.',
  });
  return { directory, hub, artifacts, api, makeRuns, publisher, runId, checkpoints,
    makeSup, completeCheckpoint, inbox, receipts, decisionFor, deliveryDirectory };
}

test('demo: 3-checkpoint mission survives restart, replay and concurrent publish, ends complete', async (t) => {
  const h = harness(t);
  const sup = h.makeSup();

  // CP1: supervisor delegates, then waits while the worker runs.
  const delegated1 = await sup.pass();
  assert.equal(delegated1.state, 'waiting-worker');
  assert.equal(delegated1.action, 'delegate');
  assert.equal(delegated1.checkpointIndex, 0);
  assert.equal(delegated1.runId, h.runId);
  assert.equal(h.hub.creates, 1);
  const waiting = await sup.pass();
  assert.equal(waiting.state, 'waiting-worker');
  assert.equal(waiting.action, 'noop');
  assert.equal(h.hub.creates, 1);
  assert.equal(h.publisher.publishCalls, 0);

  // Worker finishes CP1. Fault (d)+(a): drop ALL in-memory supervisor/runs
  // state before publish; a fresh instance + fresh runs store must recover
  // from the journal alone. Fault (c): two passes race at the publish step.
  h.completeCheckpoint(0);
  const supRestarted = h.makeSup();
  const supConcurrent = h.makeSup();
  const [pubA, pubB] = await Promise.all([supRestarted.pass(), supConcurrent.pass()]);
  assert.equal(pubA.state, 'published');
  assert.equal(pubB.state, 'published');
  assert.equal(h.publisher.publishCalls, 1, 'concurrent publish must publish exactly once');
  assert.equal(h.hub.creates, 1);

  // Published but undecided: supervisor waits; it never fabricates a decision.
  const waitingDecision = await supRestarted.pass();
  assert.equal(waitingDecision.state, 'waiting-decision');
  assert.equal(waitingDecision.action, 'noop');
  assert.equal(h.publisher.publishCalls, 1);

  // Dot decision injected for receipt 1; fault (b): replaying the identical
  // payload is alreadyAccepted and launches nothing by itself.
  const receipt1 = h.receipts()[0].eventId;
  const accepted1 = h.decisionFor(0, receipt1);
  assert.equal(accepted1.alreadyAccepted, false);
  const replay1 = h.decisionFor(0, receipt1);
  assert.equal(replay1.alreadyAccepted, true);
  assert.equal(replay1.eventId, accepted1.eventId);
  assert.equal(h.hub.creates, 1, 'decision replay alone must not launch');

  // The pass after an accepted decision delegates CP2 (new session, same run).
  const advanced1 = await h.makeSup().pass();
  assert.equal(advanced1.state, 'advanced');
  assert.equal(advanced1.action, 'delegate');
  assert.equal(advanced1.checkpointIndex, 1);
  assert.equal(h.hub.creates, 2);
  // Replaying the decision again + another pass: no duplicate CP2 launch.
  assert.equal(h.decisionFor(0, receipt1).alreadyAccepted, true);
  const stillWaiting = await h.makeSup().pass();
  assert.equal(stillWaiting.state, 'waiting-worker');
  assert.equal(stillWaiting.checkpointIndex, 1);
  assert.equal(h.hub.creates, 2);

  // CP2 completes, publishes with a distinct marker, decision 2 accepted.
  h.completeCheckpoint(1);
  const pub2 = await h.makeSup().pass();
  assert.equal(pub2.state, 'published');
  assert.equal(pub2.checkpointIndex, 1);
  assert.equal(h.publisher.publishCalls, 2);
  assert.equal((await h.makeSup().pass()).state, 'waiting-decision');
  const receipt2 = h.receipts()[1].eventId;
  assert.notEqual(receipt2, receipt1);
  assert.equal(h.decisionFor(1, receipt2).alreadyAccepted, false);

  const advanced2 = await h.makeSup().pass();
  assert.equal(advanced2.state, 'advanced');
  assert.equal(advanced2.checkpointIndex, 2);
  assert.equal(h.hub.creates, 3);

  // CP3 completes, publishes (3rd distinct marker), verifies, mission complete.
  h.completeCheckpoint(2);
  const pub3 = await h.makeSup().pass();
  assert.equal(pub3.state, 'published');
  assert.equal(pub3.checkpointIndex, 2);
  assert.equal(h.publisher.publishCalls, 3);
  const done = await h.makeSup().pass();
  assert.equal(done.state, 'complete');
  assert.equal(done.checkpointIndex, 2);
  const doneAgain = await h.makeSup().pass();
  assert.equal(doneAgain.state, 'complete');
  assert.equal(doneAgain.action, 'noop');

  // End-to-end counts: one delegation per checkpoint, one publish per
  // receipt, two coordinator decisions, sane inbox order.
  assert.equal(h.hub.creates, 3);
  assert.equal(h.publisher.comments.size, 3);
  assert.equal(new Set(h.publisher.comments.keys()).size, 3);
  const items = h.inbox();
  assert.deepEqual(items.map((item) => item.source),
    ['runtime', 'participant', 'runtime', 'participant', 'runtime']);
  assert.deepEqual(items.filter((item) => item.decision).map((item) => item.replyTo),
    [receipt1, receipt2]);
});

test('concurrent passes at delegation time create exactly one session per checkpoint', async (t) => {
  const h = harness(t, { checkpointCount: 2 });
  const [a, b] = await Promise.all([h.makeSup().pass(), h.makeSup().pass()]);
  assert.ok([a, b].every((r) => r.state === 'waiting-worker' && r.action === 'delegate'));
  assert.equal(h.hub.creates, 1, 'two racing supervisors must not double-launch CP1');
  h.completeCheckpoint(0);
  await Promise.all([h.makeSup().pass(), h.makeSup().pass()]);
  assert.equal(h.publisher.publishCalls, 1);
  h.decisionFor(0, h.receipts()[0].eventId);
  await Promise.all([h.makeSup().pass(), h.makeSup().pass()]);
  assert.equal(h.hub.creates, 2, 'racing advance must create exactly one CP2');
  assert.equal(h.makeRuns().followups().targets.length, 2);
});

test('final verification failure is a named terminal stop, never a silent retry', async (t) => {
  const h = harness(t, { checkpointCount: 1 });
  const badVerify = h.makeSup({ verify: async () => ({ passed: false, reason: 'artifact missing' }) });
  await badVerify.pass();
  h.completeCheckpoint(0);
  assert.equal((await badVerify.pass()).state, 'published');
  const stopped = await badVerify.pass();
  assert.equal(stopped.state, 'needs-correction');
  assert.equal(stopped.action, 'noop');
  assert.match(stopped.reason, /artifact missing/);
  assert.equal((await badVerify.pass()).state, 'needs-correction');
  assert.equal(h.hub.creates, 1, 'verification failure must not auto-retry a delegation');
});

// The status comes from the real delegation.status(), so the gate is tested
// against the shape production returns and not against a hand-written one.
for (const [name, record, state, reason] of [
  ['passed', {}, 'complete'],
  ['failed', { outcome: 'failed' }, 'needs-correction', /verification failed/],
  ['passed for another artifact', { artifact: sha('older artifact') }, 'waiting-verification', /no trusted verification/],
  ['failed on an older turn', { outcome: 'failed', turn: 7 }, 'waiting-verification', /no trusted verification/],
  ['not_run', { outcome: 'not_run' }, 'waiting-verification', /no trusted verification/],
  ['stale', { outcome: 'stale' }, 'waiting-verification', /no trusted verification/],
  ['absent', null, 'waiting-verification', /no trusted verification/],
]) {
  test('default verifier over the real status: trusted check ' + name + ' ends ' + state, async (t) => {
    const h = harness(t, { checkpointCount: 1, verification: record });
    const sup = h.makeSup({ verify: undefined, readStatusEvidence: ({ sessionId }) => h.api.status({ sessionId }) });
    await sup.pass();
    h.completeCheckpoint(0);
    assert.equal((await sup.pass()).state, 'published');
    const last = await sup.pass();
    assert.equal(last.state, state);
    if (reason) assert.match(last.reason, reason);
  });
}

test('default verifier fails closed without status evidence', async (t) => {
  const h = harness(t, { checkpointCount: 1 });
  const sup = h.makeSup({ verify: undefined });
  await sup.pass();
  h.completeCheckpoint(0);
  assert.equal((await sup.pass()).state, 'published');
  assert.equal((await sup.pass()).state, 'waiting-verification', 'a receipt alone must not complete by default');
});

const byStatus = (h) => ({ verify: undefined, readStatusEvidence: ({ sessionId }) => h.api.status({ sessionId }) });

test('an unverified delivery waits for the operator; only an explicit failure uses a retry', async (t) => {
  const verification = { outcome: 'not_run' };
  const h = harness(t, { checkpointCount: 1, verification });
  h.checkpoints[0].retries = 1;
  const sup = h.makeSup(byStatus(h));
  await sup.pass();
  h.completeCheckpoint(0);
  assert.equal((await sup.pass()).state, 'published');
  for (let i = 0; i < 3; i += 1) {
    const { state, action, ready, active, terminal, reason, verified } = await sup.peek();
    assert.deepEqual({ state, action, ready, active, terminal, verified },
      { state: 'waiting-verification', action: 'noop', ready: false, active: true, terminal: false, verified: false });
    assert.match(reason, /no trusted verification/);
    const pass = await sup.pass();
    assert.equal(pass.state, 'waiting-verification');
    assert.equal(pass.action, 'noop');
    assert.equal(pass.sessionId, h.hub.created[0], 'the operator needs the session to verify');
  }
  assert.equal(h.hub.creates, 1, 'waiting for the operator must not launch another worker');

  verification.outcome = 'failed';
  assert.equal((await sup.peek()).action, 'delegate');
  assert.equal((await sup.pass()).action, 'delegate');
  assert.equal(h.hub.creates, 2);
  verification.outcome = 'not_run';
  h.completeCheckpoint(1);
  assert.equal((await sup.pass()).state, 'published');
  assert.equal((await sup.pass()).state, 'waiting-verification', 'the retry waits for its own check');
  verification.outcome = 'failed';
  assert.equal((await sup.peek()).terminal, true);
  assert.equal((await sup.pass()).state, 'needs-correction');
  assert.equal(h.hub.creates, 2);
});

test('a worker that failed is a failure without waiting for a check', async (t) => {
  const h = harness(t, { checkpointCount: 1 });
  const sup = h.makeSup(byStatus(h));
  await sup.pass();
  h.completeCheckpoint(0);
  h.hub.sessions.get(h.hub.created[0]).exitCode = 3;
  assert.equal((await sup.pass()).state, 'published');
  assert.equal((await sup.peek()).state, 'needs-correction');
  assert.equal((await sup.pass()).state, 'needs-correction');
});

test('an injected verifier cannot put a mission in waiting-verification', async (t) => {
  const h = harness(t, { checkpointCount: 1 });
  const sup = h.makeSup({ verify: async () => ({ passed: false, pending: true, reason: 'custom' }) });
  await sup.pass();
  h.completeCheckpoint(0);
  assert.equal((await sup.pass()).state, 'published');
  assert.equal((await sup.peek()).state, 'needs-correction');
  assert.equal((await sup.pass()).state, 'needs-correction');
});

// `silka verify` writes its own file, so the run store never wakes the watch.
test('both watch loops keep waiting for a check and find it on the fallback poll', async (t) => {
  const verification = { outcome: 'not_run' };
  const h = harness(t, { checkpointCount: 1, verification });
  const seen = [];
  const react = ({ state }) => {
    if (seen.at(-1) !== state) seen.push(state);
    if (state === 'waiting-worker') h.completeCheckpoint(0);
    else if (state === 'waiting-verification') verification.outcome = 'passed';
  };
  const expected = ['waiting-worker', 'published', 'waiting-verification', 'complete'];
  const local = await h.makeSup(byStatus(h)).watch({ fallbackMs: 5, onPass: react, maxPasses: 20 });
  assert.equal(local.state, 'complete');
  assert.deepEqual(seen, expected);

  const w = harness(t, { checkpointCount: 1, verification });
  verification.outcome = 'not_run';
  const profile = path.join(w.directory, 'profile.json');
  fs.writeFileSync(profile, JSON.stringify({
    persistentRuns: true, runCompletion: target, mission: { runId: w.runId, checkpoints: w.checkpoints },
  }));
  const methods = { silka_run_followups: 'followups', silka_run_observe: 'observe',
    silka_run_inbox: 'inbox', silka_run_evidence: 'evidence' };
  const connection = {
    async call(name, args) {
      if (name === 'silka_delegate') {
        const { projectSessionId: pid, runId, ...rest } = args;
        return w.api.delegate(rest, () => w.makeRuns().reserveDelegation(runId, pid, rest.idempotencyKey));
      }
      if (name === 'silka_delegation_status') return w.api.status({ sessionId: args.sessionId });
      if (!methods[name]) throw new Error('unexpected ' + name);
      return w.makeRuns()[methods[name]](args);
    },
    close: async () => {},
  };
  const states = [], pickedUp = [];
  const remote = await watchMission(profile, { directory: w.deliveryDirectory, connect: async () => connection,
    publisher: w.publisher, quiet: true, fallbackMs: 50, runsDirectory: path.join(w.directory, 'runs'),
    onFallbackPickup: ({ state }) => pickedUp.push(state),
    onPass: ({ state }) => {
      states.push(state);
      if (state === 'waiting-worker' && states.length === 1) w.completeCheckpoint(0);
      // The store tells its last write some milliseconds late. Only then does the check end.
      else if (state === 'waiting-verification') setTimeout(() => { verification.outcome = 'passed'; }, 300);
    } });
  assert.equal(remote.state, 'complete');
  assert.deepEqual(states.filter((s, i) => s !== states[i - 1]), expected);
  assert.equal(pickedUp.at(-1), 'complete', 'the store watch cannot see this change');
});

test('watch loop uses injected sleep, stops at complete, and once mode never sleeps', async (t) => {
  const h = harness(t, { checkpointCount: 1 });
  let sleeps = 0;
  const seen = [];
  const sup = h.makeSup();
  const result = await sup.watch({
    intervalMs: 50,
    onPass: (r) => seen.push(r.state),
    sleep: async (ms) => {
      sleeps += 1;
      assert.equal(ms, 50);
      if (sleeps === 1) h.completeCheckpoint(0);
    },
  });
  assert.equal(result.state, 'complete');
  assert.deepEqual(seen, ['waiting-worker', 'published', 'complete']);
  assert.equal(sleeps, 2, 'no sleep after the terminal pass');
  assert.equal(h.publisher.publishCalls, 1);

  const once = await h.makeSup().pass();
  assert.equal(once.state, 'complete');
  const viaStandalone = await superviseMissionPass({
    projectSessionId, runId: h.runId, checkpoints: h.checkpoints, target,
    directory: h.deliveryDirectory, call: async (name, args) => {
      const runs = h.makeRuns();
      if (name === 'silka_run_followups') return runs.followups(args);
      if (name === 'silka_run_observe') return runs.observe(args);
      if (name === 'silka_run_inbox') return runs.inbox(args);
      if (name === 'silka_run_evidence') return runs.evidence(args);
      throw new Error('unexpected ' + name);
    },
    delegate: (args, before) => h.api.delegate(args, before),
    reserveDelegation: (id, pid, key) => h.makeRuns().reserveDelegation(id, pid, key),
    publisher: h.publisher, verify: async () => true,
  });
  assert.equal(viaStandalone.state, 'complete');
  assert.equal(h.hub.creates, 1);
});

test('watchMission wires a profile (runCompletion + mission) through an injected connection', async (t) => {
  const h = harness(t, { checkpointCount: 1 });
  const profile = path.join(h.directory, 'profile.json');
  fs.writeFileSync(profile, JSON.stringify({
    persistentRuns: true, runCompletion: target,
    mission: { runId: h.runId, checkpoints: h.checkpoints },
  }));
  const connection = {
    async call(name, args) {
      if (name === 'silka_delegate') {
        const { projectSessionId: pid, runId, ...rest } = args;
        assert.equal(pid, projectSessionId);
        return h.api.delegate(rest, () => h.makeRuns().reserveDelegation(runId, pid, rest.idempotencyKey));
      }
      if (name === 'silka_delegation_status') return { evidence: { verification: { outcome: 'not_verified' } } };
      const runs = h.makeRuns();
      if (name === 'silka_run_followups') return runs.followups(args);
      if (name === 'silka_run_observe') return runs.observe(args);
      if (name === 'silka_run_inbox') return runs.inbox(args);
      if (name === 'silka_run_evidence') return runs.evidence(args);
      throw new Error('unexpected ' + name);
    },
    close: async () => {},
  };
  const result = await watchMission(profile, {
    once: true, directory: h.deliveryDirectory, connect: async () => connection,
    publisher: h.publisher, verify: async () => true, onPass: () => {},
  });
  assert.equal(result.state, 'waiting-worker');
  assert.equal(result.action, 'delegate');
  assert.equal(h.hub.creates, 1);
  assert.equal(h.makeRuns().followups().targets.length, 1);
});

test('watchMission reaches complete with its own wiring and the default verifier', async (t) => {
  const h = harness(t, { checkpointCount: 1, verification: {} });
  const profile = path.join(h.directory, 'profile.json');
  fs.writeFileSync(profile, JSON.stringify({
    persistentRuns: true, runCompletion: target, mission: { runId: h.runId, checkpoints: h.checkpoints },
  }));
  const methods = { silka_run_followups: 'followups', silka_run_observe: 'observe',
    silka_run_inbox: 'inbox', silka_run_evidence: 'evidence' };
  const connection = {
    async call(name, args) {
      if (name === 'silka_delegate') {
        const { projectSessionId: pid, runId, ...rest } = args;
        return h.api.delegate(rest, () => h.makeRuns().reserveDelegation(runId, pid, rest.idempotencyKey));
      }
      if (name === 'silka_delegation_status') return h.api.status({ sessionId: args.sessionId });
      if (!methods[name]) throw new Error('unexpected ' + name);
      return h.makeRuns()[methods[name]](args);
    },
    close: async () => {},
  };
  const states = [];
  for (let i = 0; i < 3; i += 1) {
    const result = await watchMission(profile, { once: true, directory: h.deliveryDirectory,
      connect: async () => connection, publisher: h.publisher, onPass: () => {} });
    states.push(result.state);
    if (i === 0) h.completeCheckpoint(0);
  }
  assert.deepEqual(states, ['waiting-worker', 'published', 'complete']);
});

test('a verified mission stays complete after its session and worktree are gone', async (t) => {
  const worktree = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-mission-worktree-'));
  t.after(() => fs.rmSync(worktree, { recursive: true, force: true }));
  const verification = { artifact: sha('artifact-0') };
  const h = harness(t, { checkpointCount: 1, verification, worktree });
  // A fresh supervisor each time, as after a restart.
  const look = async () => {
    const { state, terminal } = await h.makeSup({ verify: undefined,
      readStatusEvidence: ({ sessionId }) => h.api.status({ sessionId }) }).peek();
    return [state, terminal];
  };
  const sup = h.makeSup();
  await sup.pass();
  h.completeCheckpoint(0);
  await sup.pass();
  assert.deepEqual(await look(), ['complete', true]);
  const [sessionId] = h.hub.created;
  h.hub.sessions.get(sessionId).forgotten = true;
  assert.deepEqual(await look(), ['complete', true], 'the hub forgot the session');
  h.artifacts.set(sessionId, sha('changed later'));
  assert.deepEqual(await look(), ['waiting-verification', false], 'the worktree is no longer what was verified');
  fs.rmSync(worktree, { recursive: true });
  h.artifacts.delete(sessionId);
  assert.deepEqual(await look(), ['complete', true], 'the worktree was removed after the merge');
  verification.outcome = 'failed';
  assert.deepEqual(await look(), ['waiting-verification', false]);
  Object.assign(verification, { outcome: 'passed', turn: 0 });
  assert.deepEqual(await look(), ['waiting-verification', false], 'a pass of an earlier turn');
});
