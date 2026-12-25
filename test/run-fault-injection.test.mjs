import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createPersistentRuns } from '../src/silka/persistent-runs.mjs';
import { createMissionSupervisor } from '../src/silka/mission-supervisor.mjs';
import { runFollowupPass } from '../src/silka/run-followup.mjs';
import { watchCompletion, githubCompletionPublisher } from '../src/silka/project-completion.mjs';
import { journalState } from './journal-files.mjs';

// Named fault-injection tests for the persistent-run loop. Temp dirs and
// fakes only; no network, no gh. Faults:
//   F1 kill (drop all instances) between receipt and publish
//   F2 duplicate + reordered deliveries
//   F3 slow claimant beyond the stale window, and stale-claimant fallback
//   F4 corrupt state fails closed
//   F5 concurrent acceptDecision + supervisor pass race
//   M1 bounded exhaustive model check of the publisher claim
const projectSessionId = '00000000-0000-4000-8000-000000000001';
const sessionId = '00000000-0000-4000-8000-000000000002';
const target = { projectSessionId, repo: 'fixture/repo', pr: 11 };
const sha = (value) => createHash('sha256').update(value).digest('hex');
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const fileHash = (file) => sha(fs.readFileSync(file, 'utf8'));

// Lite mission world (same shape as test/run-invariants.test.mjs): real
// persistent-runs store + real supervisor + counting fake publisher; the
// fake delegate honours reserve-before-create and one session per key.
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
    const sid = 'fault-session-' + seq;
    sessions.set(sid, { status: 'running', turnCount: 1, exitCode: 0 });
    byKey.set(args.idempotencyKey, sid);
    createsByKey.set(args.idempotencyKey, (createsByKey.get(args.idempotencyKey) ?? 0) + 1);
    return { sessionId: sid };
  }
  const call = async (name, args) => {
    const runs = makeRuns();
    if (name === 'silka_run_followups') return runs.followups(args);
    if (name === 'silka_run_observe') return runs.observe(args);
    if (name === 'silka_run_inbox') return runs.inbox(args);
    if (name === 'silka_run_evidence') return runs.evidence(args);
    throw Object.assign(new Error('unexpected call ' + name), { code: 'E_INPUT' });
  };
  const verify = async ({ evidence }) => {
    const artifact = artifacts.get(evidence.execution.binding.sessionId);
    return evidence.execution.status === 'completed' && evidence.execution.exitCode === 0
      && typeof artifact === 'string';
  };
  const makeSup = (runId, checkpoints) => createMissionSupervisor({
    projectSessionId, runId, checkpoints, target, directory: deliveryDirectory, call,
    delegate: fakeDelegate,
    reserveDelegation: (id, pid, key) => makeRuns().reserveDelegation(id, pid, key),
    publisher, verify,
  });
  const completeSession = (sid) => {
    const s = sessions.get(sid);
    if (s && s.status === 'running') { artifacts.set(sid, sha('artifact:' + sid)); s.status = 'completed'; }
  };
  return { runsDirectory, deliveryDirectory, sessions, byKey, createsByKey, artifacts,
    publisher, bodies, makeRuns, fakeDelegate, call, makeSup, completeSession };
}
const cpKey = (runId, i) => `mission:${runId}:cp:${i}`;
const cpFields = (runId, i) => ({
  workspace: 'sample-api', role: 'implement', access: 'workspace-write',
  task: `Fault checkpoint ${i + 1} task.`, acceptance: `Fault checkpoint ${i + 1} acceptance.`,
  idempotencyKey: cpKey(runId, i),
});
const checkpointsOf = (runId, n) => Array.from({ length: n }, (_, i) => {
  const { idempotencyKey, ...rest } = cpFields(runId, i);
  return rest;
});
const decisionPayload = (runId, eventId) => ({
  runId, eventId, commentId: 9100, draftSha256: sha('draft:' + eventId),
  criterion: 'Accept under fault ' + eventId.slice(0, 8) + '.',
});

// Direct runs harness (no supervisor) for delivery-shape faults.
function directRuns(directory, sessions) {
  return () => createPersistentRuns({
    directory, completionTarget: target, actor: 'fixture',
    authorize: (id) => {
      if (id !== projectSessionId) throw Object.assign(new Error('unavailable'), { code: 'E_NOT_FOUND' });
    },
    findRackSession: (_id, key) => sessions.byKey?.get(key) ?? null,
    observe: async (_pid, sid) => {
      const s = sessions.map.get(sid);
      if (!s) return { sessionId: sid, status: 'unavailable' };
      const terminal = ['completed', 'failed', 'cancelled'].includes(s.status);
      return { sessionId: sid, turn: s.turnCount, status: s.status,
        ...(terminal ? { evidence: { observed: { exitCode: s.exitCode ?? 0 } } } : {}) };
    },
  });
}

// Stubbed `gh` exec for the real githubCompletionPublisher: records POSTs,
// serves the target check, the author lookup and the comment listing.
function ghStub({ postDelayMs = 70 } = {}) {
  const comments = [];
  const posts = [];
  let enteredResolve;
  const entered = new Promise((resolve) => { enteredResolve = resolve; });
  const exec = async (_file, args) => {
    if (args.at(-1).endsWith('/pulls/11')) {
      return { stdout: JSON.stringify({ number: 11, state: 'open', base: { repo: { full_name: 'fixture/repo' } } }) };
    }
    if (args.at(-1) === 'user') return { stdout: '{"login":"fixture"}' };
    if (args.includes('POST')) {
      // Body travels via -F body=@<tempfile> (never argv); read it like gh.
      const spec = args.at(-1);
      const body = spec.startsWith('body=@')
        ? fs.readFileSync(spec.slice('body=@'.length), 'utf8')
        : spec.slice('body='.length);
      posts.push(body);
      enteredResolve(body);
      await delay(postDelayMs);
      const comment = { id: 900 + posts.length, body, user: { login: 'fixture' } };
      comments.push(comment);
      return { stdout: JSON.stringify({ id: comment.id }) };
    }
    return { stdout: JSON.stringify([comments]) };
  };
  return { exec, comments, posts, entered };
}

test('F1a: kill supervisor between receipt and publish; recreated supervisor publishes exactly once (same state files)', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-fault-f1a-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const world = missionWorld(directory);
  const { runId } = world.makeRuns().open({ projectSessionId });
  const checkpoints = checkpointsOf(runId, 2);
  let sup = world.makeSup(runId, checkpoints);
  await sup.pass(); // delegates checkpoint 0
  const sid0 = world.byKey.get(cpKey(runId, 0));
  world.completeSession(sid0);
  // Receipt becomes durable; nothing is published yet. Then kill: drop every
  // in-memory instance (supervisor and runs handles alike).
  const receipt = await world.makeRuns().observe({ runId, projectSessionId, sessionId: sid0, turn: 1 });
  assert.equal(receipt.state, 'terminal');
  assert.equal(world.bodies.length, 0, 'no publish may happen before the kill point');
  sup = null;
  const recreated = world.makeSup(runId, checkpoints);
  const [a, b] = await Promise.all([recreated.pass(), world.makeSup(runId, checkpoints).pass()]);
  assert.equal(a.state, 'published');
  assert.equal(b.state, 'published');
  assert.equal(world.bodies.filter((x) => x === 'silka:completed ' + receipt.eventId).length, 1,
    'recreated supervisors must publish the durable receipt exactly once');
  // A second recreation still does not republish, and the mission advances.
  assert.equal((await world.makeSup(runId, checkpoints).pass()).state, 'waiting-decision');
  assert.equal(world.bodies.length, 1);
  world.makeRuns().acceptDecision(decisionPayload(runId, receipt.eventId));
  const advanced = await world.makeSup(runId, checkpoints).pass();
  assert.equal(advanced.action, 'delegate');
  assert.equal(world.createsByKey.get(cpKey(runId, 1)), 1);
});

test('F1b: kill between receipt and publish, same state file, real githubCompletionPublisher (stubbed exec) posts once', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-fault-f1b-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const sessions = { map: new Map([[sessionId, { status: 'completed', turnCount: 1, exitCode: 0 }]]) };
  const makeRuns = directRuns(path.join(directory, 'runs'), sessions);
  const { runId } = makeRuns().open({ projectSessionId });
  const receipt = await makeRuns().observe({ runId, projectSessionId, sessionId, turn: 1 });
  assert.equal(receipt.state, 'terminal');
  // Kill: the runs handle above is dropped. Only durable files survive.
  const deliveryDirectory = path.join(directory, 'shared');
  const gh = ghStub({ postDelayMs: 70 });
  const makePublisher = () => githubCompletionPublisher(
    { repo: 'fixture/repo', pr: 11 }, { exec: gh.exec, deliveryDirectory });
  const opts = {
    projectSessionId, sessionId, turn: 1, repo: 'fixture/repo', pr: 11,
    stateFile: path.join(directory, 'state.json'), timeoutMs: 5000, runId,
  };
  const status = () => makeRuns().observe({ runId, projectSessionId, sessionId, turn: 1 });
  const first = await watchCompletion(opts, { publisher: makePublisher(), status });
  assert.equal(first.eventId, receipt.eventId);
  assert.equal(gh.posts.length, 1);
  const replay = await watchCompletion(opts, { publisher: makePublisher(), status });
  assert.deepEqual(replay, first);
  assert.equal(gh.posts.length, 1, 'recreated watcher with the same state file must not repost');
  assert.deepEqual(gh.posts, ['silka:completed ' + receipt.eventId]);
});

test('F1c: kill between receipt and publish, different state files, real githubCompletionPublisher (stubbed exec) posts once', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-fault-f1c-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const sessions = { map: new Map([[sessionId, { status: 'completed', turnCount: 1, exitCode: 0 }]]) };
  const makeRuns = directRuns(path.join(directory, 'runs'), sessions);
  const { runId } = makeRuns().open({ projectSessionId });
  const receipt = await makeRuns().observe({ runId, projectSessionId, sessionId, turn: 1 });
  assert.equal(receipt.state, 'terminal');
  const deliveryDirectory = path.join(directory, 'shared');
  const gh = ghStub({ postDelayMs: 90 });
  const makePublisher = () => githubCompletionPublisher(
    { repo: 'fixture/repo', pr: 11 }, { exec: gh.exec, deliveryDirectory });
  const base = {
    projectSessionId, sessionId, turn: 1, repo: 'fixture/repo', pr: 11,
    timeoutMs: 5000, runId,
  };
  const status = () => makeRuns().observe({ runId, projectSessionId, sessionId, turn: 1 });
  const first = watchCompletion({ ...base, stateFile: path.join(directory, 'a.json') },
    { publisher: makePublisher(), status });
  await gh.entered; // first POST in flight; receipt already durable
  const second = watchCompletion({ ...base, stateFile: path.join(directory, 'b.json') },
    { publisher: makePublisher(), status });
  const [r1, r2] = await Promise.all([first, second]);
  assert.equal(gh.posts.length, 1, 'two state files must share one POST through the publisher claim');
  assert.equal(r1.commentId, r2.commentId);
  assert.equal(r1.eventId, receipt.eventId);
  const replay = await watchCompletion({ ...base, stateFile: path.join(directory, 'b.json') },
    { publisher: makePublisher(), status });
  assert.equal(replay.commentId, r1.commentId);
  assert.equal(gh.posts.length, 1);
});

test('F2: duplicate and reordered deliveries post once per receipt and preserve inbox order', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-fault-f2-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const sessions = { map: new Map([[sessionId, { status: 'completed', turnCount: 1, exitCode: 0 }]]) };
  const makeRuns = directRuns(path.join(directory, 'runs'), sessions);
  const { runId } = makeRuns().open({ projectSessionId });
  const receipt1 = await makeRuns().observe({ runId, projectSessionId, sessionId, turn: 1 });
  sessions.map.get(sessionId).turnCount = 2;
  const receipt2 = await makeRuns().observe({ runId, projectSessionId, sessionId, turn: 2 });
  assert.equal(receipt1.state, 'terminal');
  assert.equal(receipt2.state, 'terminal');
  assert.notEqual(receipt1.eventId, receipt2.eventId);

  const comments = new Map();
  const posts = [];
  const publisher = {
    checkTarget: async () => {},
    find: async (body) => comments.get(body),
    publish: async (body) => {
      posts.push(body);
      if (!comments.has(body)) comments.set(body, 300 + posts.length);
      return comments.get(body);
    },
  };
  const deliver = (turn) => watchCompletion({
    projectSessionId, sessionId, turn, repo: 'fixture/repo', pr: 11,
    stateFile: path.join(directory, `state-${turn}.json`), timeoutMs: 5000, runId,
  }, { publisher, status: () => makeRuns().observe({ runId, projectSessionId, sessionId, turn }) });
  // Out of order across the two receipts, each delivered three times.
  for (const turn of [2, 1, 2, 1, 1, 2]) await deliver(turn);
  assert.deepEqual(posts, ['silka:completed ' + receipt2.eventId, 'silka:completed ' + receipt1.eventId],
    'exactly one POST per receipt, first attempts in reversed order');
  const items = makeRuns().inbox({ runId }).items;
  const runtime = items.filter((x) => x.source === 'runtime');
  assert.deepEqual(runtime.map((x) => x.eventId), [receipt1.eventId, receipt2.eventId],
    'inbox order per run is preserved regardless of delivery order');
  assert.equal(items.length, 2, 'no events lost or duplicated');
});

test('F3a: slow claimant past the stale window (heartbeat alive) — loser waits, no double post', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-fault-f3a-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  // CLAIM_STALE_MS is 2000 in project-completion.mjs; the claimant heartbeats
  // every 200 ms while its POST is in flight, so a 2600 ms POST must not let
  // the loser treat the claim as abandoned. Delays kept <= ~3 s.
  const stateFile = path.join(directory, 'state.json');
  const opts = {
    projectSessionId, sessionId, turn: 1, repo: 'fixture/repo', pr: 11,
    stateFile, timeoutMs: 15000,
  };
  const status = async () => ({ sessionId, turn: 1, status: 'completed' });
  let publishes = 0;
  let enteredResolve;
  const entered = new Promise((resolve) => { enteredResolve = resolve; });
  const publisher = {
    checkTarget: async () => {},
    find: async () => undefined,
    publish: async () => {
      publishes += 1;
      enteredResolve();
      await delay(2600);
      return 77;
    },
  };
  const startedAt = Date.now();
  const first = watchCompletion(opts, { status, publisher, sleep: async () => {} });
  await entered;
  const second = watchCompletion(opts, { status, publisher, sleep: async () => {} });
  const [r1, r2] = await Promise.all([first, second]);
  const elapsed = Date.now() - startedAt;
  t.diagnostic?.(`F3a elapsed=${elapsed}ms publishes=${publishes}`);
  assert.equal(publishes, 1, 'loser must not double-post while the slow claimant heartbeats');
  assert.equal(r1.commentId, 77);
  assert.deepEqual(r2, r1, 'loser resolves with the claimant sent record');
  assert.ok(elapsed >= 2500, `loser must have waited for the slow POST, elapsed=${elapsed}`);
});

test('F3b: abandoned stale claim falls back to exact-marker reconciliation only (never a blind repost)', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-fault-f3b-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const stateFile = path.join(directory, 'state.json');
  const opts = {
    projectSessionId, sessionId, turn: 1, repo: 'fixture/repo', pr: 11,
    stateFile, timeoutMs: 5000,
  };
  const status = async () => ({ sessionId, turn: 1, status: 'completed' });
  let serverComment = null;
  const crashing = {
    checkTarget: async () => {},
    find: async () => serverComment,
    publish: async () => { serverComment = 88; throw new Error('lost response'); },
  };
  await assert.rejects(watchCompletion(opts, { status, publisher: crashing }), /lost response/);
  assert.ok(fs.existsSync(stateFile), 'uncertain POST leaves a pending claim');
  // Simulate a dead claimant: heartbeat stopped long past CLAIM_STALE_MS.
  const past = new Date(Date.now() - 10000);
  fs.utimesSync(stateFile, past, past);
  let publishes = 0;
  const blind = {
    checkTarget: async () => {},
    find: async () => undefined,
    publish: async () => { publishes += 1; return 99; },
  };
  await assert.rejects(watchCompletion(opts, { status, publisher: blind }),
    /E_DELIVERY_UNKNOWN/, 'stale claim with no server comment stays unresolved, not reposted');
  assert.equal(publishes, 0);
  const reconciling = { ...blind, find: async () => serverComment };
  const done = await watchCompletion(opts, { status, publisher: reconciling });
  assert.equal(done.phase, 'sent');
  assert.equal(done.commentId, 88);
  assert.equal(publishes, 0, 'fallback must reconcile by marker, never publish again');
});

// M1: bounded exhaustive model check of the shared publisher claim.
// Actors: A = mayPost claimant, B = concurrent reconciler/loser (never
// posts). The file-lock mutual exclusion of the claim write is modelled as
// one atomic claim transition; heartbeat/tick ageing is explicit. BFS over
// ALL interleavings up to depth 18; asserts no reachable state posts twice.
// This bounds, not proves, the real claim: it covers the claim/heartbeat/
// stale-fallback protocol shape, not the filesystem or gh layers.
test('M1 exhaustive bounded model check: no double-post reachable in the publisher claim protocol (depth 18)', async (t) => {
  const DEPTH = 18;
  const keyOf = (s) => [s.a, s.b, s.claim, s.age, s.posted, s.server ? 1 : 0].join('|');
  function successors(s) {
    const out = [];
    const push = (patch) => out.push({ ...s, ...patch });
    if (s.claim === 'pending' && s.age < 2) push({ age: s.age + 1 }); // tick
    if (s.a === 'idle' && s.claim === 'none') push({ a: 'posting', claim: 'pending', age: 0 });
    if (s.a === 'posting') {
      if (s.age > 0) push({ age: 0 }); // heartbeat
      push({ a: 'marking', posted: s.posted + 1, server: true }); // POST lands
      push({ a: 'dead' }); // claimant crashes, heartbeat stops
    }
    if (s.a === 'marking') push({ a: 'done', claim: 'sent' });
    if (s.b === 'idle') {
      if (s.claim === 'sent') push({ b: 'doneSent' });
      else if (s.claim === 'pending') push({ b: 'waiting' });
      else push({ b: 'fallback' });
    } else if (s.b === 'waiting') {
      if (s.claim === 'sent') push({ b: 'doneSent' });
      else if (s.age >= 2) push({ b: 'fallback' }); // stale: reconcile only
    } else if (s.b === 'fallback') {
      if (s.server) push({ b: 'doneSent', claim: 'sent' }); // find hit -> markSent
      else push({ b: 'unresolved' }); // find miss -> E_DELIVERY_UNKNOWN outcome
    }
    return out;
  }
  const initial = { a: 'idle', b: 'idle', claim: 'none', age: 0, posted: 0, server: false };
  const visited = new Map([[keyOf(initial), initial]]);
  let frontier = [initial];
  let maxPosted = 0;
  let sawSent = false;
  let sawUnresolved = false;
  let sawPostedPending = false;
  for (let depth = 0; depth < DEPTH && frontier.length; depth += 1) {
    const next = [];
    for (const state of frontier) {
      for (const succ of successors(state)) {
        const key = keyOf(succ);
        if (visited.has(key)) continue;
        visited.set(key, succ);
        next.push(succ);
        maxPosted = Math.max(maxPosted, succ.posted);
        if (succ.claim === 'sent' && succ.posted >= 1) sawSent = true;
        if (succ.claim === 'pending' && succ.posted >= 1) sawPostedPending = true;
        if (succ.b === 'unresolved') sawUnresolved = true;
      }
    }
    frontier = next;
  }
  const stateCount = visited.size;
  t.diagnostic?.(`M1 reachable states (depth<=${DEPTH}): ${stateCount}; maxPosts=${maxPosted}`);
  assert.ok(stateCount > 40, `model exploration too small to mean anything: ${stateCount} states`);
  assert.ok(stateCount < 100000, `model unexpectedly large: ${stateCount}`);
  assert.equal(maxPosted, 1, 'no reachable state may post twice');
  assert.ok(sawSent, 'sent outcome must be reachable');
  assert.ok(sawUnresolved, 'unresolved (stale + find miss) outcome must be reachable');
  assert.ok(sawPostedPending, 'posted-but-pending (lost-response window) must be reachable');
});

test('F4a: corrupt runs.json fails closed with E_STATE and is never silently reset or modified', async (t) => {
  process.env.SILKA_RUN_STORE = 'file'; // run-store-log.test.mjs breaks the other format
  t.after(() => { delete process.env.SILKA_RUN_STORE; });
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-fault-f4a-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const sessions = { map: new Map([[sessionId, { status: 'completed', turnCount: 1, exitCode: 0 }]]) };
  const makeRuns = directRuns(directory, sessions);
  const { runId } = makeRuns().open({ projectSessionId });
  const receipt = await makeRuns().observe({ runId, projectSessionId, sessionId, turn: 1 });
  makeRuns().send({ runId, text: 'before corruption' });
  const file = path.join(directory, 'runs.json');
  const valid = fs.readFileSync(file, 'utf8');
  const variants = [
    'broken',
    valid.slice(0, 60), // truncated mid-JSON
    JSON.stringify({ version: 2, runs: {}, events: {}, attempts: {}, operations: {} }),
    JSON.stringify({ version: 1, runs: [], events: {}, attempts: {}, operations: {} }),
    '',
  ];
  for (const content of variants) {
    fs.writeFileSync(file, content);
    const before = fileHash(file);
    assert.throws(() => makeRuns().inbox({ runId }), { code: 'E_STATE' });
    assert.throws(() => makeRuns().evidence({ eventId: receipt.eventId }), { code: 'E_STATE' });
    assert.throws(() => makeRuns().followups(), { code: 'E_STATE' });
    assert.throws(() => makeRuns().open({ projectSessionId }), { code: 'E_STATE' });
    await assert.rejects(makeRuns().observe({ runId, projectSessionId, sessionId, turn: 2 }), { code: 'E_STATE' });
    assert.equal(fileHash(file), before, 'failed reads must leave the corrupt file byte-identical');
    assert.equal(fs.readFileSync(file, 'utf8'), content);
  }
});

test('F4b: corrupt delivery state fails closed with E_STATE, never converts to sent, file untouched', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-fault-f4b-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const opts = {
    projectSessionId, sessionId, turn: 1, repo: 'fixture/repo', pr: 11,
    stateFile: path.join(directory, 'state.json'), timeoutMs: 5000,
  };
  const status = async () => ({ sessionId, turn: 1, status: 'completed' });
  let publishes = 0;
  const publisher = { checkTarget: async () => {}, find: async () => undefined,
    publish: async () => { publishes += 1; return 42; } };
  const sent = await watchCompletion(opts, { status, publisher });
  assert.equal(sent.phase, 'sent');
  fs.writeFileSync(opts.stateFile, 'garbled{');
  const garbledHash = fileHash(opts.stateFile);
  const forbidden = () => assert.fail('must not contact publisher on corrupt state');
  await assert.rejects(
    watchCompletion(opts, { status, publisher: { checkTarget: forbidden, publish: forbidden, find: forbidden } }),
    /E_STATE/);
  assert.equal(fileHash(opts.stateFile), garbledHash);
  assert.equal(publishes, 1, 'no additional publish after corruption');

  // The shared GitHub claim file fails the same way through publisher.deliver.
  const deliveryDirectory = path.join(directory, 'shared');
  const gh = ghStub({ postDelayMs: 1 });
  const real = githubCompletionPublisher({ repo: 'fixture/repo', pr: 11 },
    { exec: gh.exec, deliveryDirectory });
  const signal = 'silka:completed 00000000-0000-4000-8000-0000000000aa';
  assert.equal(await real.deliver(signal, { mayPost: true }), 901);
  const claimFiles = fs.readdirSync(deliveryDirectory).filter((f) => f.endsWith('.json'));
  assert.equal(claimFiles.length, 1);
  const claimFile = path.join(deliveryDirectory, claimFiles[0]);
  fs.writeFileSync(claimFile, 'garbled{');
  const claimHash = fileHash(claimFile);
  const postsBefore = gh.posts.length;
  await assert.rejects(real.deliver(signal, { mayPost: true }), /E_STATE/);
  assert.equal(fileHash(claimFile), claimHash);
  assert.equal(gh.posts.length, postsBefore);

  // Through runFollowupPass the same corruption surfaces as an unresolved row
  // carrying the E_STATE code — never as a sent row.
  const runsDir = path.join(directory, 'runs');
  const deliveryDir = path.join(directory, 'delivery');
  fs.mkdirSync(deliveryDir, { recursive: true });
  const fSessions = { map: new Map([[sessionId, { status: 'completed', turnCount: 1, exitCode: 0 }]]), byKey: new Map() };
  const makeFr = directRuns(runsDir, fSessions);
  const { runId } = makeFr().open({ projectSessionId });
  const { followupId } = makeFr().reserveDelegation(runId, projectSessionId, 'f4-key');
  fSessions.byKey.set('f4-key', sessionId);
  await makeFr().observe({ runId, projectSessionId, sessionId, turn: 1 });
  const followupState = path.join(deliveryDir, followupId + '.json');
  fs.writeFileSync(followupState, 'garbled{');
  const followupHash = fileHash(followupState);
  let followupPosts = 0;
  const rows = await runFollowupPass({
    target, directory: deliveryDir,
    call: async (name, args) => (name === 'silka_run_followups' ? makeFr().followups(args) : makeFr().observe(args)),
    publisher: { checkTarget: async () => {}, find: async () => undefined,
      publish: async () => { followupPosts += 1; return 1; } },
  });
  assert.deepEqual(rows, [{ id: followupId, state: 'unresolved', code: 'E_STATE' }]);
  assert.equal(followupPosts, 0);
  assert.equal(fileHash(followupState), followupHash, 'corrupt follow-up state must be left untouched');
});

test('F5: concurrent acceptDecision + supervisor passes yield exactly one acceptance and one next delegation', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-fault-f5-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const world = missionWorld(directory);
  const { runId } = world.makeRuns().open({ projectSessionId });
  const checkpoints = checkpointsOf(runId, 2);
  await world.makeSup(runId, checkpoints).pass();
  world.completeSession(world.byKey.get(cpKey(runId, 0)));
  assert.equal((await world.makeSup(runId, checkpoints).pass()).state, 'published');
  const receipt = world.makeRuns().inbox({ runId }).items.find((x) => x.source === 'runtime');
  const payload = decisionPayload(runId, receipt.eventId);
  // Race: two passes in flight while the same decision is accepted twice
  // (identical payload, different handles). Limit, stated honestly: this is
  // in-process instance concurrency over the shared directory + file lock;
  // the synchronous lock serializes transactions, so true multi-process
  // scheduling is not exercised here.
  const passA = world.makeSup(runId, checkpoints).pass();
  const passB = world.makeSup(runId, checkpoints).pass();
  const acceptA = Promise.resolve().then(() => world.makeRuns().acceptDecision(payload));
  const acceptB = Promise.resolve().then(() => world.makeRuns().acceptDecision(payload, 'f5-op'));
  const settled = await Promise.allSettled([passA, passB, acceptA, acceptB]);
  assert.equal(settled[2].status, 'fulfilled', `accept A: ${settled[2].reason}`);
  assert.equal(settled[3].status, 'fulfilled', `accept B: ${settled[3].reason}`);
  assert.equal(settled[2].value.eventId, settled[3].value.eventId);
  for (let attempt = 0; attempt < 3 && !world.byKey.has(cpKey(runId, 1)); attempt += 1) {
    await world.makeSup(runId, checkpoints).pass();
  }
  const items = world.makeRuns().inbox({ runId, limit: 100 }).items;
  assert.equal(items.filter((x) => x.decision).length, 1, 'exactly one acceptance event');
  assert.equal(world.createsByKey.get(cpKey(runId, 0)), 1);
  assert.equal(world.createsByKey.get(cpKey(runId, 1)), 1, 'exactly one next delegation');
  assert.equal(Object.values(journalState(world.runsDirectory).followups).filter((r) => r.runId === runId).length, 2);
});
