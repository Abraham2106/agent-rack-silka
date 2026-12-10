import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createPersistentRuns } from '../src/silka/persistent-runs.mjs';
import { createDelegation } from '../src/silka/delegation.mjs';
import { createMissionSupervisor, callFromRuns } from '../src/silka/mission-supervisor.mjs';
import { createMissionScheduler } from '../src/silka/mission-scheduler.mjs';
import { resolveRouting, parseRouting } from '../src/silka/routing.mjs';
import { normalizeBudget, semanticCacheKey, normalizeTaskText, tokensReportedOf } from '../src/silka/budget.mjs';
import { createMemoryTelemetrySink } from '../src/silka/telemetry.mjs';
import { evaluateSafetyPolicy } from '../src/silka/safety-policy.mjs';

const projectSessionId = '00000000-0000-4000-8000-000000000001';
const target = { projectSessionId, repo: 'fixture/repo', pr: 41 };
const sha = (value) => createHash('sha256').update(value).digest('hex');
const codeIs = (code) => ({ code });

function makeClock(startIso = '2026-01-01T12:00:00.000Z') {
  const clock = {
    t: Date.parse(startIso),
    nowISO() { return new Date(clock.t).toISOString(); },
    advance(ms) { clock.t += ms; },
  };
  return clock;
}

// Real delegation ledger + real persistent-runs store + stateful fake hub
// (mission-supervisor harness pattern). Budget routes ride callFromRuns.
// Temp dirs only; the fake hub reports usage only when a test sets it.
function harness(t, { routing } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-budget-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const runsDirectory = path.join(directory, 'runs');
  const deliveryDirectory = path.join(directory, 'delivery');
  fs.mkdirSync(deliveryDirectory, { recursive: true });
  const clock = makeClock();
  const telemetry = createMemoryTelemetrySink();
  const hub = { sessions: new Map(), created: [], creates: 0, payloads: [] };
  const passSet = new Set();
  const ledgerFile = path.join(directory, 'ledger.json');
  let api;
  const makeRuns = () => createPersistentRuns({
    directory: runsDirectory,
    completionTarget: target,
    actor: 'fixture',
    telemetry,
    now: () => clock.nowISO(),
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
    file: ledgerFile,
    launchPollMs: 10,
    launchWaitMs: 250,
    resolveWorkspace: () => directory,
    // Real routing resolution with the escalation attempt (attempt>=1 picks
    // the next available model in the rule, clamped at the top).
    selectAgent: (_root, role, _access, _harness, attempt = 0) => {
      if (!routing) return { agent: 'codex' };
      const routed = resolveRouting({ role }, { routing, attempt });
      return { agent: routed.agent, ...(routed.model ? { model: routed.model } : {}) };
    },
    stamp: (prompt) => 'from-test ' + prompt,
    assertBudgetSpendable: (followupId) => makeRuns().assertBudgetSpendable(followupId),
    async callHub(name, args) {
      if (name === 'agent_session_create') {
        hub.creates += 1;
        hub.payloads.push({ ...args });
        const sessionId = 'budget-session-' + hub.creates;
        hub.sessions.set(sessionId, { status: 'running', turnCount: 1, exitCode: 0, usage: null });
        hub.created.push(sessionId);
        return { status: 'running', sessionId, agentId: args.agent ?? 'codex' };
      }
      if (name === 'agent_session_status') {
        const s = hub.sessions.get(args.sessionId);
        assert.ok(s, 'unknown fake session ' + args.sessionId);
        return { status: s.status, sessionId: args.sessionId, agentId: 'codex',
          supportsFollowUp: true, turnCount: s.turnCount, summary: 'ok', exitCode: s.exitCode,
          ...(s.usage ? { usage: s.usage } : {}) };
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
  const openRun = ({ budget, checkpoints } = {}) => {
    const { runId } = makeRuns().open({
      projectSessionId, ...(budget !== undefined ? { budget } : {}),
    });
    const cps = checkpoints ?? [{
      workspace: 'sample-api', role: 'implement', access: 'workspace-write',
      task: 'Budget checkpoint task.', acceptance: 'Budget acceptance.',
    }];
    return { runId, checkpoints: cps };
  };
  const makeSup = (run, overrides = {}) => createMissionSupervisor({
    projectSessionId, runId: run.runId, checkpoints: run.checkpoints, target,
    directory: deliveryDirectory,
    call: callFromRuns(makeRuns()),
    delegate: (args, beforeLaunch) => api.delegate(args, beforeLaunch),
    reserveDelegation: (id, pid, key) => makeRuns().reserveDelegation(id, pid, key),
    publisher,
    verify: async ({ sessionId }) => passSet.has(sessionId),
    telemetry,
    now: () => clock.nowISO(),
    ...overrides,
  });
  const completeSession = (i, { pass = false, usage } = {}) => {
    const sessionId = hub.created[i];
    assert.ok(sessionId, 'session ' + i + ' was not delegated yet');
    const s = hub.sessions.get(sessionId);
    s.status = 'completed';
    if (usage !== undefined) s.usage = usage;
    if (pass) passSet.add(sessionId);
    return sessionId;
  };
  const receiptsFor = (runId) => makeRuns().inbox({ runId, limit: 100 }).items
    .filter((item) => item.source === 'runtime');
  const decisionFor = (runId, eventId, i = 0) => makeRuns().acceptDecision({
    runId, eventId, commentId: 9200 + i, draftSha256: sha('budget-draft-' + runId + i),
    criterion: 'Accept receipt.',
  });
  const budgetState = (runId) => makeRuns().budgetState({ runId });
  const cps3 = () => Array.from({ length: 3 }, (_, i) => ({
    workspace: 'sample-api', role: 'implement', access: 'workspace-write',
    task: 'Budget checkpoint ' + (i + 1) + ' task.', acceptance: 'Acceptance ' + (i + 1) + '.',
  }));
  return { directory, clock, telemetry, hub, passSet, api, makeRuns, publisher,
    openRun, makeSup, completeSession, receiptsFor, decisionFor, budgetState, cps3, deliveryDirectory };
}

test('T0 budget validation is field-named and routing attempt escalates clamped at the top', () => {
  assert.deepEqual(normalizeBudget({ maxTurns: 2, maxWallMs: 1000, maxTokensReported: 50 }),
    { maxTurns: 2, maxWallMs: 1000, maxTokensReported: 50 });
  assert.throws(() => normalizeBudget({ maxTurns: 0 }), (e) => e.code === 'E_INPUT' && /budget\.maxTurns/.test(e.message));
  assert.throws(() => normalizeBudget({ maxWallMs: 1.5 }), (e) => e.code === 'E_INPUT' && /budget\.maxWallMs/.test(e.message));
  assert.throws(() => normalizeBudget({ bogus: 1 }), (e) => e.code === 'E_INPUT' && /budget\.bogus/.test(e.message));
  assert.throws(() => normalizeBudget({ maxTokensReported: -3 }), (e) => e.code === 'E_INPUT' && /maxTokensReported/.test(e.message));
  assert.equal(tokensReportedOf({ usage: { input_tokens: 3, output_tokens: 4 } }), 7);
  assert.equal(tokensReportedOf({ usage: { input_tokens: 3 } }), null, 'partial usage is never a total');
  assert.equal(tokensReportedOf({}), null);
  assert.equal(normalizeTaskText('  Do   the\n thing '), 'Do the thing');

  const routing = parseRouting({ rules: { implementar: { media: { agent: 'codex', models: ['cheap', 'mid', 'top'] } } } });
  const pick = (attempt) => resolveRouting({ role: 'implementar' }, { routing, attempt });
  assert.equal(pick(0).model, 'cheap');
  assert.equal(pick(1).model, 'mid');
  assert.equal(pick(2).model, 'top');
  assert.equal(pick(9).model, 'top', 'attempt beyond the list stays at the top model');
  assert.equal(pick(1).fallback.to, 'mid');
  assert.equal(resolveRouting({ role: 'implementar', model: 'explicit' }, { routing, attempt: 2 }).model, 'explicit',
    'an explicit model still wins over escalation');
  assert.throws(() => pick(-1), (e) => e.code === 'E_TASK_INVALID');
});

test('T1 turns budget pauses durably before a third delegate; raising the budget resumes', async (t) => {
  const h = harness(t);
  const run = h.openRun({ budget: { maxTurns: 2 }, checkpoints: h.cps3() });
  const sup = h.makeSup(run);

  assert.equal((await sup.pass()).action, 'delegate');
  h.completeSession(0);
  assert.equal((await sup.pass()).state, 'published');
  assert.equal((await sup.pass()).state, 'waiting-decision');
  h.decisionFor(run.runId, h.receiptsFor(run.runId)[0].eventId, 0);
  assert.equal((await sup.pass()).action, 'delegate');
  assert.equal(h.hub.creates, 2);
  h.completeSession(1);
  assert.equal((await sup.pass()).state, 'published');
  h.decisionFor(run.runId, h.receiptsFor(run.runId)[1].eventId, 1);

  const paused = await sup.pass();
  assert.equal(paused.state, 'paused-budget');
  assert.equal(paused.action, 'noop');
  assert.equal(paused.reason, 'budget-exhausted');
  assert.equal(h.hub.creates, 2, 'no third delegate dispatch while exhausted');
  assert.equal((await sup.pass()).state, 'paused-budget');
  assert.equal(h.hub.creates, 2);

  const fresh = h.budgetState(run.runId);
  assert.equal(fresh.exhausted, true);
  assert.equal(fresh.exhaustReason, 'turns');
  assert.equal(fresh.spend.turns, 2);
  assert.equal(fresh.paused, true);
  assert.ok(h.makeRuns().inbox({ runId: run.runId, limit: 100 }).items
    .some((item) => String(item.text).startsWith('budget:paused:turns')), 'pause is a durable journal event');

  const raised = h.makeRuns().setBudget({ runId: run.runId, budget: { maxTurns: 5 } });
  assert.equal(raised.resumed, true);
  assert.equal(h.budgetState(run.runId).paused, false);
  const resumed = await sup.pass();
  assert.equal(resumed.action, 'delegate');
  assert.equal(resumed.checkpointIndex, 2);
  assert.equal(h.hub.creates, 3);
});

test('T1b wall budget exhausts from the injected clock; token budget with reported usage totals honestly', async (t) => {
  const h = harness(t);
  const wallRun = h.openRun({ budget: { maxWallMs: 1000 } });
  assert.equal(h.budgetState(wallRun.runId).exhausted, false);
  h.clock.advance(1001);
  const wall = h.budgetState(wallRun.runId);
  assert.equal(wall.exhausted, true);
  assert.equal(wall.exhaustReason, 'wall-clock');
  assert.equal(wall.dimensions.wall.state, 'exhausted');

  const tokenRun = h.openRun({ budget: { maxTokensReported: 10 } });
  const sup = h.makeSup(tokenRun);
  await sup.pass();
  h.completeSession(0, { usage: { input_tokens: 8, output_tokens: 5 } });
  await sup.pass(); // publishes the receipt
  const state = h.budgetState(tokenRun.runId);
  assert.equal(state.spend.tokensReported, 13);
  assert.equal(state.dimensions.tokens.state, 'exhausted');
  assert.equal(state.exhausted, true);
  assert.equal(state.exhaustReason, 'tokens-reported');
});

test('T2 token honesty: all-null usage is unmeasurable, never paused and never fabricated', async (t) => {
  const h = harness(t);
  const run = h.openRun({
    budget: { maxTokensReported: 5 },
    checkpoints: h.cps3().slice(0, 2),
  });
  const sup = h.makeSup(run);
  await sup.pass();
  h.completeSession(0); // fake hub reports no usage at all
  assert.equal((await sup.pass()).state, 'published');
  h.decisionFor(run.runId, h.receiptsFor(run.runId)[0].eventId, 0);

  const state = h.budgetState(run.runId);
  assert.equal(state.hasBudget, true);
  assert.equal(state.spend.tokensReported, null, 'unknown spend stays null, never 0');
  assert.equal(state.dimensions.tokens.limit, 5);
  assert.equal(state.dimensions.tokens.spent, null);
  assert.equal(state.dimensions.tokens.state, 'unmeasurable');
  assert.equal(state.exhausted, false, 'an unmeasurable token budget cannot hard-stop');

  const advanced = await sup.pass();
  assert.equal(advanced.action, 'delegate', 'turn/wall-free run keeps advancing on null token spend');
  assert.equal(h.hub.creates, 2);
  assert.equal(h.budgetState(run.runId).paused, false);
});

const routingTable = () => parseRouting({
  rules: { implementar: { media: { agent: 'codex', models: ['cheap', 'mid', 'top'] } } },
});

test('T3 verify failure escalates cheap-first, clamps at the top model, then stops terminally', async (t) => {
  const h = harness(t, { routing: routingTable() });
  const run = h.openRun({
    checkpoints: [{
      workspace: 'sample-api', role: 'implement', access: 'workspace-write',
      task: 'Escalation task.', acceptance: 'Escalation acceptance.', retries: 2,
    }],
  });
  const sup = h.makeSup(run);

  assert.equal((await sup.pass()).action, 'delegate');
  assert.equal(h.hub.payloads[0].model, 'cheap');
  h.completeSession(0);
  assert.equal((await sup.pass()).state, 'published');
  const retry1 = await sup.pass();
  assert.equal(retry1.action, 'delegate');
  assert.equal(retry1.attempt, 1);
  assert.equal(h.hub.payloads[1].model, 'mid', 'attempt 1 routes to the next model in the rule');
  h.completeSession(1);
  assert.equal((await sup.pass()).state, 'published');
  const retry2 = await sup.pass();
  assert.equal(retry2.action, 'delegate');
  assert.equal(retry2.attempt, 2);
  assert.equal(h.hub.payloads[2].model, 'top');
  h.completeSession(2, { pass: true });
  assert.equal((await sup.pass()).state, 'published');
  assert.equal((await sup.pass()).state, 'complete');
  assert.deepEqual(h.hub.payloads.map((p) => p.model), ['cheap', 'mid', 'top']);
  const escalations = h.telemetry.events.filter((e) => e.name === 'route.escalated');
  assert.deepEqual(escalations.map((e) => e.attributes.attempt), [1, 2]);
});

test('T3b retries are bounded (terminal after the last attempt) and a budget blocks escalation', async (t) => {
  const bounded = harness(t, { routing: routingTable() });
  const run = bounded.openRun({
    checkpoints: [{
      workspace: 'sample-api', role: 'implement', access: 'workspace-write',
      task: 'Bounded task.', acceptance: 'Bounded acceptance.', retries: 1,
    }],
  });
  const sup = bounded.makeSup(run);
  await sup.pass();
  bounded.completeSession(0);
  await sup.pass();
  assert.equal((await sup.pass()).action, 'delegate', 'single retry escalates');
  bounded.completeSession(1);
  await sup.pass();
  const stopped = await sup.pass();
  assert.equal(stopped.state, 'needs-correction', 'no further retry once retries are spent');
  assert.equal(bounded.hub.creates, 2);
  assert.equal((await sup.pass()).state, 'needs-correction');
  assert.equal(bounded.hub.creates, 2);

  const blocked = harness(t, { routing: routingTable() });
  const run2 = blocked.openRun({
    budget: { maxTurns: 1 },
    checkpoints: [{
      workspace: 'sample-api', role: 'implement', access: 'workspace-write',
      task: 'Blocked task.', acceptance: 'Blocked acceptance.', retries: 2,
    }],
  });
  const sup2 = blocked.makeSup(run2);
  await sup2.pass();
  blocked.completeSession(0);
  await sup2.pass(); // published, turns spent = 1 = budget
  const paused = await sup2.pass();
  assert.equal(paused.state, 'paused-budget', 'budget exhaustion blocks the escalation delegate');
  assert.equal(blocked.hub.creates, 1);
});

test('T4 semantic cache: exact normalized hash, success-only, artifact guard, TTL expiry; supervisor hit skips launch', async (t) => {
  const h = harness(t);
  // Store level, driven through a real receipt from the supervisor flow.
  const run1 = h.openRun({
    checkpoints: [{
      workspace: 'sample-api', role: 'implement', access: 'workspace-write',
      task: 'Do   the   thing', acceptance: 'Cache acceptance.', semanticCache: true,
    }],
  });
  const sup1 = h.makeSup(run1);
  await sup1.pass();
  h.completeSession(0, { pass: true });
  await sup1.pass();
  assert.equal((await sup1.pass()).state, 'complete');
  const receiptEventId = h.receiptsFor(run1.runId)[0].eventId;
  const runs = h.makeRuns();
  const expectedKey = semanticCacheKey({
    projectSessionId, task: 'Do the thing', access: 'workspace-write', role: 'implement',
  });

  // The supervisor stored the completed receipt on completion (artifact
  // unknown there, so the explicit store below adds one for the guard).
  const before = runs.lookupSemanticCache({
    projectSessionId, task: 'Do the thing', access: 'workspace-write', role: 'implement',
  });
  assert.equal(before.hit, true);
  assert.equal(before.eventId, receiptEventId);
  assert.equal(before.key, expectedKey);

  // Supervisor level (before any artifact ref is recorded, since the
  // supervisor lookup carries no caller-verified artifact): a second run
  // with a different idempotency key but the same normalized task hits the
  // cache instead of launching.
  const createsBefore = h.hub.creates;
  const run2 = h.openRun({
    checkpoints: [{
      workspace: 'sample-api', role: 'implement', access: 'workspace-write',
      task: 'Do the thing', acceptance: 'Cache acceptance.', semanticCache: true,
    }],
  });
  const hitResult = await h.makeSup(run2).pass();
  assert.equal(hitResult.state, 'cache-hit');
  assert.equal(hitResult.action, 'noop');
  assert.equal(hitResult.receiptEventId, receiptEventId);
  assert.equal(h.hub.creates, createsBefore, 'hub creates unchanged on a cache hit');

  // Explicit store with an artifact ref + TTL: the guard requires the
  // caller-verified hash to match.
  const stored = runs.storeSemanticCache({
    projectSessionId, task: 'Do the thing', access: 'workspace-write', role: 'implement',
    eventId: receiptEventId, artifactHash: sha('artifact-1'), ttlMs: 60000,
  });
  assert.equal(stored.cached, true);
  assert.equal(stored.key, expectedKey);
  assert.equal(runs.lookupSemanticCache({
    projectSessionId, task: '  Do the   thing ', access: 'workspace-write', role: 'implement',
    artifactHash: sha('artifact-1'),
  }).hit, true, 'whitespace-normalized identical task hits');
  assert.equal(runs.lookupSemanticCache({
    projectSessionId, task: 'Do the thing', access: 'workspace-write', role: 'implement',
    artifactHash: sha('other'),
  }).hit, false, 'artifact hash mismatch is a miss');
  assert.equal(runs.lookupSemanticCache({
    projectSessionId, task: 'Do the thing', access: 'read-only', role: 'implement',
  }).hit, false, 'different access is a different key');

  // TTL expiry via the injected clock.
  h.clock.advance(60001);
  assert.equal(runs.lookupSemanticCache({
    projectSessionId, task: 'Do the thing', access: 'workspace-write', role: 'implement',
    artifactHash: sha('artifact-1'),
  }).hit, false, 'expired entry re-delegates');
});

test('T4b failed receipts are never cached', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-budget-cache-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const clock = makeClock();
  const sessionA = 'cache-session-a';
  const sessionB = 'cache-session-b';
  const currentBySession = new Map([
    [sessionA, { sessionId: sessionA, turn: 1, status: 'failed', evidence: { observed: { exitCode: 1 } } }],
    [sessionB, { sessionId: sessionB, turn: 1, status: 'completed', evidence: { observed: { exitCode: 0 } } }],
  ]);
  const runs = createPersistentRuns({
    directory, actor: 'fixture', now: () => clock.nowISO(),
    authorize: (id) => assert.equal(id, projectSessionId),
    observe: async (_pid, sid) => currentBySession.get(sid),
  });
  const { runId } = runs.open({ projectSessionId });
  const failed = await runs.observe({ runId, projectSessionId, sessionId: sessionA, turn: 1 });
  assert.equal(failed.status, 'failed');
  const attempt = runs.storeSemanticCache({
    projectSessionId, task: 'Failing task', access: 'workspace-write', role: 'implement',
    eventId: failed.eventId,
  });
  assert.equal(attempt.cached, false, 'failures are never cached');
  assert.equal(runs.lookupSemanticCache({
    projectSessionId, task: 'Failing task', access: 'workspace-write', role: 'implement',
  }).hit, false);
  const ok = await runs.observe({ runId, projectSessionId, sessionId: sessionB, turn: 1 });
  assert.equal(runs.storeSemanticCache({
    projectSessionId, task: 'Failing task', access: 'workspace-write', role: 'implement',
    eventId: ok.eventId,
  }).cached, true);
  assert.equal(runs.lookupSemanticCache({
    projectSessionId, task: 'Failing task', access: 'workspace-write', role: 'implement',
  }).hit, true);
});

test('T5 over-budget delegate pauses exactly once (spend approval-required), zero dispatch, direct guard refuses', async (t) => {
  const h = harness(t);
  const run = h.openRun({ budget: { maxTurns: 1 }, checkpoints: h.cps3().slice(0, 2) });
  const sup = h.makeSup(run);
  await sup.pass();
  h.completeSession(0);
  await sup.pass();
  h.decisionFor(run.runId, h.receiptsFor(run.runId)[0].eventId, 0);

  // The spend decision for an over-budget delegation is approve-required.
  const decision = evaluateSafetyPolicy({ kind: 'spend', runId: run.runId, projectSessionId });
  assert.equal(decision.decision, 'approve-required');

  const paused = await sup.pass();
  assert.equal(paused.state, 'paused-budget');
  assert.equal(h.hub.creates, 1, 'zero dispatch before a budget raise');
  await sup.pass();
  assert.equal(h.hub.creates, 1);

  const names = h.telemetry.events.map((e) => e.name);
  assert.equal(names.filter((n) => n === 'budget.exhausted').length, 1);
  assert.equal(names.filter((n) => n === 'budget.paused').length, 1, 'pause marking is exactly once');
  const spends = h.telemetry.events.filter((e) => e.name === 'safety.policy_decision'
    && e.attributes?.actionKind === 'spend');
  assert.equal(spends.length, 1);
  assert.equal(spends[0].attributes.decision, 'approve-required');
  assert.equal(h.makeRuns().listApprovals({ projectSessionId }).approvals.length, 0,
    'no approval row is consumed or minted by the pause; resume is the budget raise');

  // Direct delegate attempts that bypass the supervisor hit the same guard
  // at dispatch: refused before the hub, reservation stays retryable.
  const directFields = {
    workspace: 'sample-api', role: 'implement', access: 'workspace-write',
    task: 'Direct task.', acceptance: 'Direct acceptance.',
    idempotencyKey: 'direct-budget-1',
  };
  await assert.rejects(
    h.api.delegate(directFields, () => h.makeRuns().reserveDelegation(run.runId, projectSessionId, 'direct-budget-1')),
    codeIs('E_BUDGET_EXHAUSTED'));
  assert.equal(h.hub.creates, 1);
  h.makeRuns().setBudget({ runId: run.runId, budget: { maxTurns: 3 } });
  const launched = await h.api.delegate(directFields,
    () => h.makeRuns().reserveDelegation(run.runId, projectSessionId, 'direct-budget-1'));
  assert.ok(launched.sessionId);
  assert.equal(h.hub.creates, 2, 'the retryable key launches after the raise');
  assert.ok(h.telemetry.events.some((e) => e.name === 'budget.resumed'));
});

test('scheduler skips a budget-paused run and reports backpressured budget-exhausted', async (t) => {
  const h = harness(t);
  const run = h.openRun({ budget: { maxTurns: 1 }, checkpoints: h.cps3().slice(0, 2) });
  const sup = h.makeSup(run);
  await sup.pass();
  h.completeSession(0);
  await sup.pass();
  h.decisionFor(run.runId, h.receiptsFor(run.runId)[0].eventId, 0);
  assert.equal((await sup.pass()).state, 'paused-budget');

  const scheduler = createMissionScheduler({
    projectSessionId,
    runs: h.makeRuns(),
    missions: [{ runId: run.runId, checkpoints: run.checkpoints }],
    now: () => h.clock.nowISO(),
    projectRoot: h.directory,
    telemetry: h.telemetry,
    supervisorDeps: {
      target, directory: h.deliveryDirectory,
      delegate: (args, beforeLaunch) => h.api.delegate(args, beforeLaunch),
      reserveDelegation: (id, pid, key) => h.makeRuns().reserveDelegation(id, pid, key),
      publisher: h.publisher,
      verify: async ({ sessionId }) => h.passSet.has(sessionId),
    },
  });
  const tick = await scheduler.tick();
  assert.equal(tick.state, 'backpressured');
  assert.equal(tick.reason, 'budget-exhausted');
  assert.equal(tick.blockedRunId, run.runId);
  assert.equal(h.hub.creates, 1);
});
