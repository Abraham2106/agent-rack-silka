// SANDBOX-SAFETY (§7.10 smallest honest slice): pure policy evaluator +
// one-time approval gates in the persistent-runs store + delegation dispatch
// enforcement. Temp stores and fake hubs only; no real agents are spawned.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { createDelegation } from '../src/silka/delegation.mjs';
import { auditFile } from '../src/silka/containment.mjs';
import {
  evaluateSafetyPolicy, auditSafetyDecision, createSafetyAssertion,
} from '../src/silka/safety-policy.mjs';
import { createPersistentRuns } from '../src/silka/persistent-runs.mjs';
import { createMemoryTelemetrySink, createTelemetryEmitter } from '../src/silka/telemetry.mjs';
import { journalBytes } from './journal-files.mjs';

const projectA = '00000000-0000-4000-8000-000000000001';
const projectB = '00000000-0000-4000-8000-000000000002';
const shim = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'shims', 'agent-shim.mjs');
const eligibleCodex = { command: 'node', args: [shim, 'codex', 'exec', '--json'], transport: 'codex_exec_json' };
const dangerCodex = { ...eligibleCodex, args: [...eligibleCodex.args, '--sandbox=danger-full-access'] };
const ineligibleCodex = { ...eligibleCodex, args: [...eligibleCodex.args, '--full-auto'] };

function runsFixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-safety-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const sink = createMemoryTelemetrySink();
  let clockMs = Date.parse('2026-01-01T00:00:00.000Z');
  const now = () => new Date(clockMs).toISOString();
  const target = { projectSessionId: projectA, repo: 'fixture/repo', pr: 7, wakeOnMessages: true };
  const make = (actor = 'alice') => createPersistentRuns({
    directory, actor, now, telemetry: sink, completionTarget: target,
    authorize(id) {
      if (![projectA, projectB].includes(id)) throw Object.assign(new Error('unavailable'), { code: 'E_NOT_FOUND' });
    },
  });
  return { directory, sink, make, now, advance: (ms) => { clockMs += ms; } };
}

function skillsOf(decision) { return decision.reasons; }

test('T1 policy matrix: honest backend/enforcement labeling per kind x backend', () => {
  // Codex workspace-write with an eligible template: OS sandbox does the
  // enforcing; Silka only verifies the template shape. Never claim more.
  const codex = evaluateSafetyPolicy(
    { kind: 'delegate', agent: 'codex', access: 'workspace-write', template: eligibleCodex, shim });
  assert.equal(codex.decision, 'allow');
  assert.equal(codex.backend, 'codex-sandbox');
  assert.equal(codex.enforcement, 'os');
  assert.equal(codex.silkaGuarantee, 'template-shape verified');
  assert.ok(skillsOf(codex).includes('sandboxed-codex-template-eligible'));

  // Danger-full-access templates stay denied (already rejected upstream).
  const danger = evaluateSafetyPolicy(
    { kind: 'delegate', agent: 'codex', access: 'workspace-write', template: dangerCodex, shim });
  assert.equal(danger.decision, 'deny');
  assert.ok(danger.reasons.includes('danger-full-access'));
  const dangerAccess = evaluateSafetyPolicy({ kind: 'delegate', agent: 'opencode', access: 'danger-full-access' });
  assert.equal(dangerAccess.decision, 'deny');
  assert.ok(dangerAccess.reasons.includes('danger-full-access'));

  // Ineligible / unverified Codex templates never get workspace-write.
  const ineligible = evaluateSafetyPolicy(
    { kind: 'delegate', agent: 'codex', access: 'workspace-write', template: ineligibleCodex, shim });
  assert.equal(ineligible.decision, 'deny');
  assert.ok(ineligible.reasons.includes('codex-template-not-eligible'));
  const unverified = evaluateSafetyPolicy({ kind: 'delegate', agent: 'codex', access: 'workspace-write' });
  assert.equal(unverified.decision, 'deny');
  assert.ok(unverified.reasons.includes('codex-template-unverified'));

  // OpenCode/Cursor without an OS sandbox: workspace-write needs human
  // approval by default; the scary opt-in flag accepts the risk explicitly
  // and the labeling stays worktree-only / no enforcement.
  const oc = evaluateSafetyPolicy({ kind: 'delegate', agent: 'opencode', access: 'workspace-write' });
  assert.equal(oc.decision, 'approve-required');
  assert.equal(oc.backend, 'worktree-only');
  assert.equal(oc.enforcement, 'none');
  assert.ok(oc.reasons.includes('unsandboxed-workspace-write'));
  const optIn = evaluateSafetyPolicy(
    { kind: 'delegate', agent: 'cursor', access: 'workspace-write' },
    { acceptUnsandboxedAgentWorkspaceWriteRisk: true });
  assert.equal(optIn.decision, 'allow');
  assert.equal(optIn.backend, 'worktree-only');
  assert.equal(optIn.enforcement, 'none');
  assert.ok(optIn.reasons.includes('unsandboxed-write-risk-accepted'));

  // Read-only is allowed, labeled by what actually backs it.
  const ocRead = evaluateSafetyPolicy({ kind: 'delegate', agent: 'opencode', access: 'read-only' });
  assert.equal(ocRead.decision, 'allow');
  assert.equal(ocRead.backend, 'worktree-only');
  assert.equal(ocRead.enforcement, 'none');
  const planned = evaluateSafetyPolicy(
    { kind: 'delegate', agent: 'opencode', access: 'read-only', planLauncherVerified: true });
  assert.equal(planned.decision, 'allow');
  assert.equal(planned.backend, 'plan-launcher');
  assert.equal(planned.enforcement, 'harness');

  // Codemode shell/file-write runs under the Node permission model.
  const codemode = evaluateSafetyPolicy({ kind: 'shell', agent: 'codemode' });
  assert.equal(codemode.decision, 'allow');
  assert.equal(codemode.backend, 'codemode-permissions');
  assert.equal(codemode.enforcement, 'harness');

  // Secret paths deny via the SEC-17 denylist (reuse, not a copy).
  const secret = evaluateSafetyPolicy(
    { kind: 'file-write', agent: 'codex', access: 'workspace-write', template: eligibleCodex, shim, targetPath: 'config/.env.production' });
  assert.equal(secret.decision, 'deny');
  assert.ok(secret.reasons.includes('secret-path-denied'));
  const benign = evaluateSafetyPolicy(
    { kind: 'file-write', agent: 'codex', access: 'workspace-write', template: eligibleCodex, shim, targetPath: 'src/app.mjs' });
  assert.equal(benign.decision, 'allow');

  // Cross-task access denies via the existing containment scope check.
  const cross = evaluateSafetyPolicy(
    { kind: 'send', agent: 'codex', access: 'read-only', ownTaskId: 'mine', method: 'card', methodArgs: ['other'] });
  assert.equal(cross.decision, 'deny');
  assert.ok(cross.reasons.includes('cross-task-access-denied'));
  const own = evaluateSafetyPolicy(
    { kind: 'send', agent: 'codex', access: 'read-only', ownTaskId: 'mine', method: 'card', methodArgs: ['mine'] });
  assert.equal(own.decision, 'allow');

  // Publish markers are opaque notifications, not content: no gate.
  // Content publish / merge / spend always need approval (or a standing one).
  const marker = evaluateSafetyPolicy({ kind: 'publish', markerOnly: true, target: 'opaque-marker' });
  assert.equal(marker.decision, 'allow');
  assert.ok(marker.reasons.includes('publish-marker-only'));
  for (const kind of ['publish', 'merge', 'spend']) {
    const gated = evaluateSafetyPolicy({ kind, target: 'thing-1' });
    assert.equal(gated.decision, 'approve-required', kind);
    const standing = evaluateSafetyPolicy({ kind, target: 'thing-1', hasStandingApproval: true });
    assert.equal(standing.decision, 'allow', kind);
    assert.ok(standing.reasons.includes('standing-approval'), kind);
  }

  assert.equal(evaluateSafetyPolicy({ kind: 'teleport' }).decision, 'deny');
});

function delegationFixture(t, { agent = 'opencode', guard = undefined } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-safety-delegation-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const root = path.join(directory, 'fixture');
  const sessionId = 'session-safety-1';
  const calls = [];
  const options = {
    file: path.join(directory, 'ledger.json'),
    ...(guard ? { assertSafetyAllowed: guard } : {}),
    launchPollMs: 10,
    launchWaitMs: 250,
    resolveWorkspace(alias) {
      if (alias !== 'sample-api') throw Object.assign(new Error('invalid alias'), { code: 'E_SCOPE' });
      return root;
    },
    selectAgent: () => ({ agent }),
    stamp: (prompt) => prompt,
    async callHub(name, payload) {
      calls.push([name, payload]);
      if (name === 'agent_session_create') return { status: 'running', sessionId, agentId: agent };
      if (name === 'agent_session_status') {
        return { status: 'running', sessionId, agentId: agent, supportsFollowUp: true, turnCount: 1, summary: '' };
      }
      if (name === 'agent_session_send') return 'ok';
      throw new Error('unexpected tool');
    },
  };
  const creates = () => calls.filter(([name]) => name === 'agent_session_create').length;
  return { options, calls, creates, root };
}

const writeSpec = { workspace: 'sample-api', role: 'implement', task: 'Write the fixture.',
  access: 'workspace-write', acceptance: 'It works.', idempotencyKey: 'safety-write-1' };

test('T2 approval flow: blocked before approval (hub untouched), proceeds once after, one-time use', async (t) => {
  const fx = runsFixture(t);
  const alice = fx.make('alice'); // requester (owner after seeding)
  const dave = fx.make('dave'); // coordinator approver
  const { runId } = alice.open({ projectSessionId: projectA });
  alice.grantRun({ runId, participantId: 'dave', role: 'coordinator' }); // seeds alice owner
  const emit = createTelemetryEmitter(fx.sink, { now: fx.now });
  const guard = createSafetyAssertion({
    projectSessionId: projectA,
    profileFn: () => ({}),
    consumeApproval: (args) => alice.consumeApproval({ ...args, projectSessionId: projectA }),
    emit, now: fx.now,
  });
  const hub = delegationFixture(t, { agent: 'opencode', guard });
  const api = createDelegation(hub.options);
  const beforeLaunch = () => alice.reserveDelegation(runId, projectA, writeSpec.idempotencyKey);

  const request = alice.requestApproval({
    projectSessionId: projectA, runId, actionKind: 'delegate', targetKey: writeSpec.idempotencyKey, ttlMs: 60_000,
  });
  assert.equal(request.state, 'pending');
  assert.equal(request.created, true);
  const replay = alice.requestApproval({
    projectSessionId: projectA, runId, actionKind: 'delegate', targetKey: writeSpec.idempotencyKey, ttlMs: 60_000,
  });
  assert.equal(replay.approvalId, request.approvalId, 'idempotent replay returns the same row');
  assert.equal(replay.created, false);

  // Before approval: typed error, zero hub side effects, reservation cleared.
  await assert.rejects(api.delegate(writeSpec, beforeLaunch),
    (err) => err.code === 'E_APPROVAL_REQUIRED' && Array.isArray(err.safetyReasons));
  assert.equal(hub.creates(), 0);

  const decided = dave.decideApproval({ approvalId: request.approvalId, decision: 'approved' });
  assert.equal(decided.state, 'approved');
  assert.equal(decided.decidedBy, 'dave');

  const launched = await api.delegate(writeSpec, beforeLaunch);
  assert.equal(launched.sessionId, 'session-safety-1');
  assert.equal(hub.creates(), 1);

  // One-time use: the consumed approval cannot authorize a second action,
  // and a fresh delegation (new key) without a new approval stays blocked.
  assert.throws(() => alice.consumeApproval({
    projectSessionId: projectA, runId, actionKind: 'delegate', targetKey: writeSpec.idempotencyKey,
  }), { code: 'E_APPROVAL_REQUIRED' });
  const rows = alice.listApprovals({ projectSessionId: projectA, runId });
  const row = rows.approvals.find((item) => item.approvalId === request.approvalId);
  assert.equal(row.state, 'approved', 'state stays approved; consumedAt marks the single use');
  assert.ok(row.consumedAt, 'approval was consumed exactly once by the dispatch');
  await assert.rejects(
    api.delegate({ ...writeSpec, idempotencyKey: 'safety-write-2' },
      () => alice.reserveDelegation(runId, projectA, 'safety-write-2')),
    { code: 'E_APPROVAL_REQUIRED' });
  assert.equal(hub.creates(), 1);
});

test('T3 boundaries: other project/run never inherits an approval; expired/denied block; editor cannot approve', async (t) => {
  const fx = runsFixture(t);
  const alice = fx.make('alice');
  const carol = fx.make('carol'); // editor
  const dave = fx.make('dave'); // coordinator
  const { runId: runA } = alice.open({ projectSessionId: projectA });
  const { runId: runB } = alice.open({ projectSessionId: projectB });
  alice.grantRun({ runId: runA, participantId: 'carol', role: 'editor' }); // alice owner
  alice.grantRun({ runId: runA, participantId: 'dave', role: 'coordinator' });

  // Editor requests a spend approval; editor cannot decide it (coordinator+).
  const spend = carol.requestApproval({
    projectSessionId: projectA, runId: runA, actionKind: 'spend', targetKey: 'spend-1', ttlMs: 60_000,
  });
  assert.equal(spend.requestedBy, 'carol');
  assert.throws(() => carol.decideApproval({ approvalId: spend.approvalId, decision: 'approved' }),
    { code: 'E_FORBIDDEN' });
  assert.equal(dave.decideApproval({ approvalId: spend.approvalId, decision: 'approved' }).state, 'approved');

  // Same approval does not authorize project B, nor a different run.
  assert.throws(() => carol.consumeApproval({
    projectSessionId: projectB, actionKind: 'spend', targetKey: 'spend-1',
  }), { code: 'E_APPROVAL_REQUIRED' });
  assert.throws(() => carol.consumeApproval({
    projectSessionId: projectA, runId: runB, actionKind: 'spend', targetKey: 'spend-1',
  }), { code: 'E_APPROVAL_REQUIRED' });
  // The owning project/run consumption works exactly once.
  assert.equal(carol.consumeApproval({
    projectSessionId: projectA, runId: runA, actionKind: 'spend', targetKey: 'spend-1',
  }).approvalId, spend.approvalId);

  // Denied approvals block consumption with a typed error.
  const denied = alice.requestApproval({
    projectSessionId: projectA, runId: runA, actionKind: 'merge', targetKey: 'merge-1', ttlMs: 60_000,
  });
  dave.decideApproval({ approvalId: denied.approvalId, decision: 'denied' });
  assert.throws(() => alice.consumeApproval({
    projectSessionId: projectA, runId: runA, actionKind: 'merge', targetKey: 'merge-1',
  }), { code: 'E_APPROVAL_DENIED' });

  // Expiry is driven by the injected clock (no timers).
  const expiring = alice.requestApproval({
    projectSessionId: projectA, runId: runA, actionKind: 'publish', targetKey: 'pub-1', ttlMs: 1000,
  });
  fx.advance(1001);
  assert.throws(() => dave.decideApproval({ approvalId: expiring.approvalId, decision: 'approved' }),
    { code: 'E_APPROVAL_EXPIRED' });
  assert.throws(() => alice.consumeApproval({
    projectSessionId: projectA, runId: runA, actionKind: 'publish', targetKey: 'pub-1',
  }), { code: 'E_APPROVAL_EXPIRED' });
  const rows = alice.listApprovals({ projectSessionId: projectA, runId: runA });
  assert.equal(rows.approvals.find((item) => item.approvalId === expiring.approvalId).state, 'expired');
  // Listing project B never leaks project A approvals.
  assert.equal(alice.listApprovals({ projectSessionId: projectB }).approvals
    .some((item) => item.approvalId === spend.approvalId), false);
});

test('T4 audit: every decision reaches telemetry + containment audit with codes only (secret redaction)', async (t) => {
  const fx = runsFixture(t);
  const emit = createTelemetryEmitter(fx.sink, { now: fx.now });
  const cases = [
    evaluateSafetyPolicy({ kind: 'delegate', agent: 'codex', access: 'workspace-write', template: eligibleCodex, shim }),
    evaluateSafetyPolicy({ kind: 'delegate', agent: 'opencode', access: 'workspace-write' }),
    evaluateSafetyPolicy({ kind: 'delegate', agent: 'codex', access: 'workspace-write', template: dangerCodex, shim }),
    evaluateSafetyPolicy({ kind: 'file-write', agent: 'codex', access: 'workspace-write', template: eligibleCodex, shim, targetPath: 'config/.env.production' }),
  ];
  const secretTarget = 'sk-supersecretvalue123456';
  const secretDecision = evaluateSafetyPolicy(
    { kind: 'delegate', agent: 'opencode', access: 'workspace-write', target: secretTarget });
  for (const [index, decision] of [...cases, secretDecision].entries()) {
    auditSafetyDecision(decision, { kind: 'delegate' }, { emit, now: fx.now, taskId: `safety-audit-${index}` });
  }
  const decisions = fx.sink.events.filter((event) => event.name === 'safety.policy_decision');
  assert.equal(decisions.length, 5);
  assert.deepEqual(decisions.map((event) => event.outcome),
    ['allow', 'approve-required', 'deny', 'deny', 'approve-required']);
  for (const event of decisions) {
    assert.ok(event.attributes?.backend, 'backend labeled');
    assert.ok(event.attributes?.enforcement, 'enforcement labeled');
    assert.ok(event.attributes?.reason, 'reason codes carried');
    assert.ok(!('target' in event) && !('targetKey' in event.attributes), 'targets never ride telemetry');
  }
  // The deny rows also landed in the existing containment audit channel.
  const auditRows = fs.readFileSync(auditFile(), 'utf8').trim().split('\n')
    .map((line) => JSON.parse(line)).filter((row) => String(row.action).startsWith('safety:'));
  assert.ok(auditRows.some((row) => row.rule === 'SEC-17'), 'secret-path deny audited as SEC-17');
  assert.ok(auditRows.some((row) => row.taskId === 'safety-audit-4'), 'approve-required block audited');

  // A secret-shaped approval target is hashed at rest: never stored or emitted raw.
  const alice = fx.make('alice');
  const { runId } = alice.open({ projectSessionId: projectA });
  alice.requestApproval({
    projectSessionId: projectA, runId, actionKind: 'spend', targetKey: secretTarget, ttlMs: 60_000,
  });
  const serialized = JSON.stringify(fx.sink.events)
    + journalBytes(fx.directory).toString()
    + fs.readFileSync(auditFile(), 'utf8');
  assert.equal(serialized.includes(secretTarget), false);
  assert.equal(serialized.includes('supersecretvalue'), false);
  assert.equal(serialized.includes('.env.production'), false, 'denied path text never enters audit/telemetry');
});

test('T5 regression: read-only delegations without/with the guard keep identical outcomes', async (t) => {
  const readSpec = { workspace: 'sample-api', role: 'review', task: 'Review it.',
    access: 'read-only', acceptance: 'Cited.', idempotencyKey: 'safety-read-1' };
  // No guard injected (every existing host): unchanged behavior.
  const plain = delegationFixture(t, { agent: 'codex' });
  const plainResult = await createDelegation(plain.options).delegate(readSpec);
  assert.deepEqual(plainResult, { sessionId: 'session-safety-1', status: 'running', agent: 'codex', reused: false });
  assert.equal(plain.creates(), 1);

  // Guard injected: eligible Codex read-only allows through the policy path.
  const fx = runsFixture(t);
  const emit = createTelemetryEmitter(fx.sink, { now: fx.now });
  const guard = createSafetyAssertion({
    profileFn: () => ({ template: eligibleCodex, shim }),
    consumeApproval: () => { throw new Error('read-only allow must not consume approvals'); },
    emit, now: fx.now,
  });
  const guarded = delegationFixture(t, { agent: 'codex', guard });
  const guardedResult = await createDelegation(guarded.options).delegate(readSpec);
  assert.deepEqual(guardedResult, plainResult);
  assert.equal(guarded.creates(), 1);
  assert.ok(fx.sink.events.some((event) => event.name === 'safety.policy_decision' && event.outcome === 'allow'));

  // Send path: a workspace-write session's follow-up goes through the guard
  // at dispatch; denial blocks before the hub send.
  const sendFx = runsFixture(t);
  const sendEmit = createTelemetryEmitter(sendFx.sink, { now: sendFx.now });
  const blockingGuard = createSafetyAssertion({
    profileFn: () => ({}), consumeApproval: null, emit: sendEmit, now: sendFx.now,
  });
  const sender = delegationFixture(t, { agent: 'opencode', guard: blockingGuard });
  const api = createDelegation(sender.options);
  await assert.rejects(api.delegate(writeSpec), { code: 'E_APPROVAL_REQUIRED' });
  assert.equal(sender.creates(), 0);
});

test('T6 MCP wiring: run-tools contract exposes request/decide/list approvals bound to the store', async (t) => {
  const { createRunTools } = await import('../src/silka/run-connector.mjs');
  const fx = runsFixture(t);
  const root = fx.directory;
  const projects = {
    requireProject(id) {
      if (![projectA, projectB].includes(id)) throw Object.assign(new Error('unavailable'), { code: 'E_NOT_FOUND' });
      return { root };
    },
    delegation() { return {}; },
  };
  const runTools = createRunTools({
    settings: {}, projects, ensureReady: async () => {}, connectorId: 'connector-test',
    schema: (name, description, properties, required) => ({ name, description,
      inputSchema: { type: 'object', properties, required: required ?? Object.keys(properties), additionalProperties: false } }),
    projectSessionIdProp: { type: 'string', pattern: '^[0-9a-f-]{36}$' },
    sessionIdProp: { type: 'string', pattern: '^[A-Za-z0-9_-]{8,128}$' },
  });
  const names = runTools.tools.map((tool) => tool.name);
  for (const name of ['silka_run_request_approval', 'silka_run_decide_approval', 'silka_run_list_approvals']) {
    assert.ok(names.includes(name), name + ' is exposed');
    assert.ok(runTools.actions.has(name), name + ' is bound');
  }
  const requested = runTools.actions.get('silka_run_request_approval')({
    projectSessionId: projectA, actionKind: 'spend', targetKey: 'spend-mcp-1', ttlMs: 60_000,
  });
  assert.equal(requested.state, 'pending');
  const decided = runTools.actions.get('silka_run_decide_approval')({ approvalId: requested.approvalId, decision: 'approved' });
  assert.equal(decided.state, 'approved');
  const listed = runTools.actions.get('silka_run_list_approvals')({ projectSessionId: projectA });
  assert.equal(listed.approvals[0].approvalId, requested.approvalId);
});
