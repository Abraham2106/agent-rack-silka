// UPSTREAM-VISIBILITY: exitCode + tokensReported end-to-end.
// hub info -> delegation (observeRuntime/status evidence) -> persistent run
// receipt (full + view) -> silka_run_observe result -> replay/snapshot/rack.
// Fake hub infos + temp stores only; no network, no real hub/config.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createPersistentRuns } from '../src/silka/persistent-runs.mjs';
import { createDelegation } from '../src/silka/delegation.mjs';
import { rackSnapshot, formatRackSnapshot } from '../src/silka/rack-view.mjs';
import { rackDashboardHtml } from '../src/silka/rack-dashboard.mjs';
import { deriveRunState } from '../src/silka/run-snapshots.mjs';
import { exportRun, importRun } from '../src/silka/run-sync.mjs';
import { journalState } from './journal-files.mjs';

const project = '00000000-0000-4000-8000-0000000000aa';
const sessionId = '00000000-0000-4000-8000-0000000000bb';
const sha = (value) => createHash('sha256').update(value).digest('hex');

function runsHarness(t, { directory: given, nodeId } = {}) {
  const directory = given ?? fs.mkdtempSync(path.join(os.tmpdir(), 'silka-upstream-vis-'));
  if (!given) t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  let current = { sessionId, turn: 1, status: 'running' };
  const make = () => createPersistentRuns({
    directory, ...(nodeId ? { nodeId } : {}), actor: 'profile-1',
    authorize(id) {
      if (id !== project) throw Object.assign(new Error('unavailable'), { code: 'E_NOT_FOUND' });
    },
    async observe(id, sid) {
      assert.equal(id, project);
      assert.equal(sid, sessionId);
      return current;
    },
  });
  return { make, directory, set: (o) => { current = { sessionId, ...o }; } };
}

// Real delegation stack over a fake hub whose status info is mutable.
function delegationHarness(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-upstream-deleg-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const sid = 'vis-session-0001';
  let info = { status: 'running', turnCount: 1, exitCode: 0 };
  const api = createDelegation({
    file: path.join(directory, 'ledger.json'),
    launchPollMs: 10, launchWaitMs: 250,
    resolveWorkspace: () => directory,
    selectAgent: () => ({ agent: 'codex' }),
    stamp: (prompt) => 'from-test ' + prompt,
    async callHub(name, payload) {
      if (name === 'agent_session_create') {
        return { status: 'running', sessionId: sid, agentId: payload.agent ?? 'codex' };
      }
      if (name === 'agent_session_status') {
        return { sessionId: sid, agentId: 'codex', supportsFollowUp: true, summary: 'ok', ...info };
      }
      throw new Error('unexpected hub tool ' + name);
    },
  });
  const delegateArgs = {
    workspace: 'sample-api', role: 'implement', access: 'workspace-write',
    task: 'Visibility task.', acceptance: 'Visibility acceptance.', idempotencyKey: 'vis-key-1',
  };
  return { api, sid, directory, delegateArgs, setInfo: (o) => { info = o; } };
}

test('T1 hub completed + exitCode 3: receipt exited/3 preserved through observe, never completed', async (t) => {
  const { make, set } = runsHarness(t);
  const runs = make();
  const { runId } = runs.open({ projectSessionId: project });
  const bind = { runId, projectSessionId: project, sessionId, turn: 1 };

  set({ turn: 1, status: 'completed', evidence: { observed: { exitCode: 3 } } });
  const result = await runs.observe(bind);
  assert.equal(result.state, 'terminal');
  assert.equal(result.status, 'failed', 'nonzero exit over completed claim is failed, never completed');
  assert.equal(result.exitCode, 3);
  assert.equal(result.tokensReported, null, 'unreported tokens render null, never 0/absent in the tool result');

  const { execution } = runs.evidence({ eventId: result.eventId });
  assert.equal(execution.execution, 'exited');
  assert.equal(execution.exitCode, 3);
  assert.equal(execution.status, 'failed');
  assert.equal(execution.rackStatus, 'completed');
  assert.equal(Object.hasOwn(execution, 'tokensReported'), false, 'stored receipt: absent = unreported');

  const [item] = runs.inbox({ runId }).items;
  assert.deepEqual(item.receipt, { execution: 'exited', exitCode: 3, verification: 'not_verified' });

  assert.deepEqual(await make().observe(bind), result, 'replay returns the same exitCode/tokensReported');
});

test('T2 complete usage {120+80}: tokensReported 200 on delegation evidence, receipt, observe result, replay derivation', async (t) => {
  const d = delegationHarness(t);
  await d.api.delegate(d.delegateArgs);
  const { make } = runsHarness(t);
  const runs = createPersistentRuns({
    directory: d.directory, actor: 'profile-1',
    authorize(id) { if (id !== project) throw Object.assign(new Error('unavailable'), { code: 'E_NOT_FOUND' }); },
    observe: async (_pid, sid) => d.api.observeRuntime({ sessionId: sid }),
  });
  const { runId } = runs.open({ projectSessionId: project });
  const bind = { runId, projectSessionId: project, sessionId: d.sid, turn: 1 };

  d.setInfo({ status: 'completed', turnCount: 1, exitCode: 0, usage: { input_tokens: 120, output_tokens: 80 } });

  const observedRuntime = await d.api.observeRuntime({ sessionId: d.sid });
  assert.equal(observedRuntime.evidence.observed.tokensReported, 200);
  assert.equal(observedRuntime.evidence.observed.exitCode, 0);

  const status = await d.api.status({ sessionId: d.sid });
  assert.equal(status.evidence.observed.exitCode, 0);
  assert.equal(status.evidence.observed.tokensReported, 200, 'delegation status evidence carries the upstream report');

  const result = await runs.observe(bind);
  assert.deepEqual(
    { state: result.state, status: result.status, exitCode: result.exitCode, tokensReported: result.tokensReported },
    { state: 'terminal', status: 'completed', exitCode: 0, tokensReported: 200 },
  );

  const { execution } = runs.evidence({ eventId: result.eventId });
  assert.equal(execution.tokensReported, 200, 'full receipt is the single source of truth');
  const [item] = runs.inbox({ runId }).items;
  assert.deepEqual(item.receipt, { execution: 'exited', exitCode: 0, verification: 'not_verified', tokensReported: 200 });

  const derived = deriveRunState(runs.runSnapshot({ runId }).events, { runId, projectSessionId: project });
  assert.equal(derived.receipts[0].tokensReported, 200);
  assert.equal(derived.receipts[0].exitCode, 0);

  const reopened = createPersistentRuns({
    directory: d.directory, actor: 'profile-1',
    authorize(id) { if (id !== project) throw Object.assign(new Error('unavailable'), { code: 'E_NOT_FOUND' }); },
    observe: async (_pid, sid) => d.api.observeRuntime({ sessionId: sid }),
  });
  assert.deepEqual(await reopened.observe(bind), result, 'reopen replay returns the same terminal result');
  void make;
});

test('T3 partial usage {input only}: tokensReported null everywhere, never 120, never estimated', async (t) => {
  const d = delegationHarness(t);
  await d.api.delegate(d.delegateArgs);
  const runs = createPersistentRuns({
    directory: d.directory, actor: 'profile-1',
    authorize(id) { if (id !== project) throw Object.assign(new Error('unavailable'), { code: 'E_NOT_FOUND' }); },
    observe: async (_pid, sid) => d.api.observeRuntime({ sessionId: sid }),
  });
  const { runId } = runs.open({ projectSessionId: project });
  const bind = { runId, projectSessionId: project, sessionId: d.sid, turn: 1 };

  d.setInfo({ status: 'completed', turnCount: 1, exitCode: 0, usage: { input_tokens: 120 } });

  const observedRuntime = await d.api.observeRuntime({ sessionId: d.sid });
  assert.equal(Object.hasOwn(observedRuntime.evidence.observed, 'tokensReported'), false);
  const status = await d.api.status({ sessionId: d.sid });
  assert.equal(Object.hasOwn(status.evidence.observed, 'tokensReported'), false);

  const result = await runs.observe(bind);
  assert.equal(result.tokensReported, null, 'partial usage is unknown, not 120 and not 0');
  assert.equal(result.exitCode, 0);

  const { execution } = runs.evidence({ eventId: result.eventId });
  assert.equal(Object.hasOwn(execution, 'tokensReported'), false);
  const [item] = runs.inbox({ runId }).items;
  assert.equal(Object.hasOwn(item.receipt, 'tokensReported'), false);

  const spend = runs.budgetState({ runId }).spend;
  assert.equal(spend.tokensReported, null);
  assert.equal(spend.tokensState, 'unmeasurable');
});

test('T4 no usage/exitCode in hub info: no crash, legacy byte-identical receipt, tool result nulls', async (t) => {
  const { make, set } = runsHarness(t);
  const runs = make();
  const { runId } = runs.open({ projectSessionId: project });
  const bind = { runId, projectSessionId: project, sessionId, turn: 1 };

  assert.deepEqual(await runs.observe(bind), { state: 'pending' }, 'pending shape unchanged');

  set({ turn: 1, status: 'completed' });
  const result = await runs.observe(bind);
  assert.equal(result.status, 'completed');
  assert.equal(result.exitCode, null);
  assert.equal(result.tokensReported, null);

  const { execution } = runs.evidence({ eventId: result.eventId });
  assert.equal(execution.execution, 'terminal_unknown');
  assert.equal(execution.exitCode, null);
  assert.equal(Object.hasOwn(execution, 'tokensReported'), false);

  const [item] = runs.inbox({ runId }).items;
  assert.deepEqual(item.receipt, { execution: 'terminal_unknown', exitCode: null, verification: 'not_verified' },
    'stored view receipt byte-identical to the legacy shape when unreported');
});

test('T5 back-compat: legacy store without tokensReported loads; reported receipt round-trips reopen + sync', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-upstream-sync-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const delivery = path.join(root, 'delivery');
  fs.mkdirSync(delivery, { recursive: true });

  // Legacy-shaped store: a receipt minted without any usage (the pre-existing
  // on-disk shape). Reopen must load it and read tokens as null.
  const legacy = runsHarness(t, { directory: path.join(root, 'a'), nodeId: 'node-a' });
  const aRuns = legacy.make();
  const { runId } = aRuns.open({ projectSessionId: project });
  const bind = { runId, projectSessionId: project, sessionId, turn: 1 };
  legacy.set({ turn: 1, status: 'completed', evidence: { observed: { exitCode: 0 } } });
  const legacyResult = await aRuns.observe(bind);
  const onDisk = journalState(path.join(root, 'a'));
  const storedEvents = Object.values(onDisk.events ?? onDisk.journal ?? {});
  const storedText = JSON.stringify(onDisk);
  assert.doesNotMatch(storedText, /tokensReported/, 'legacy fixture on disk carries no tokensReported');

  const reopened = legacy.make();
  assert.equal(reopened.evidence({ eventId: legacyResult.eventId }).execution.exitCode, 0);
  assert.equal(Object.hasOwn(reopened.evidence({ eventId: legacyResult.eventId }).execution, 'tokensReported'), false);
  assert.equal((await reopened.observe(bind)).tokensReported, null);
  assert.ok(storedEvents.length >= 0);

  // Reported receipt: round-trips through store reopen.
  legacy.set({ turn: 2, status: 'completed', evidence: { observed: { exitCode: 0, tokensReported: 200 } } });
  const reported = await aRuns.observe({ ...bind, turn: 2 });
  assert.equal(reported.tokensReported, 200);
  const reopened2 = legacy.make();
  assert.equal(reopened2.evidence({ eventId: reported.eventId }).execution.tokensReported, 200);
  assert.equal(reopened2.inbox({ runId }).items.find((i) => i.eventId === reported.eventId).receipt.tokensReported, 200);
  assert.equal((await reopened2.observe({ ...bind, turn: 2 })).tokensReported, 200);

  // Sync: a NEW packet (tokens in view + full receipts) imports into a fresh store.
  const packet = exportRun(aRuns, runId, { deliveryDirectory: delivery });
  const bHarness = runsHarness(t, { directory: path.join(root, 'b'), nodeId: 'node-b' });
  const bRuns = bHarness.make();
  importRun(bRuns, packet, { nodeId: 'node-b', deliveryDirectory: delivery });
  assert.equal(bRuns.evidence({ eventId: reported.eventId }).execution.tokensReported, 200);
  const bInbox = bRuns.inbox({ runId }).items.find((i) => i.eventId === reported.eventId);
  assert.equal(bInbox.receipt.tokensReported, 200);

  // Sync: an OLD packet (tokens stripped, events hash recomputed; the canonical
  // state hash excludes tokens so it stays valid) still imports.
  const oldPacket = JSON.parse(JSON.stringify(packet));
  for (const record of oldPacket.events) {
    if (record.receipt) delete record.receipt.tokensReported;
    if (record.view?.receipt) delete record.view.receipt.tokensReported;
  }
  oldPacket.sync.eventsHash = sha(JSON.stringify(oldPacket.events));
  const cHarness = runsHarness(t, { directory: path.join(root, 'c'), nodeId: 'node-c' });
  const cRuns = cHarness.make();
  importRun(cRuns, oldPacket, { nodeId: 'node-c', deliveryDirectory: delivery });
  const cExecution = cRuns.evidence({ eventId: reported.eventId }).execution;
  assert.equal(Object.hasOwn(cExecution, 'tokensReported'), false, 'old packet loads with tokens unreported');
});

test('T6 rack view/dashboard: reported 200 renders 200, null renders unmeasurable', async (t) => {
  const { make, set } = runsHarness(t);
  const runs = make();
  const { runId } = runs.open({ projectSessionId: project });
  set({ turn: 1, status: 'completed', evidence: { observed: { exitCode: 0, tokensReported: 200 } } });
  await runs.observe({ runId, projectSessionId: project, sessionId, turn: 1 });

  const snapshot = await rackSnapshot({ runs, projectIds: [project], checkpointCounts: { [runId]: 1 }, now: () => Date.parse('2026-01-01T12:00:00.000Z') });
  const mission = snapshot.missions.find((m) => m.runId === runId);
  assert.equal(mission.spend.tokensReported, 200);
  assert.equal(mission.receipts[0].tokensReported, 200);
  assert.match(formatRackSnapshot(snapshot), /\b200\b/);
  assert.match(rackDashboardHtml(snapshot), /class="tokens">200</);

  const bare = runsHarness(t);
  const bareRuns = bare.make();
  const { runId: bareRunId } = bareRuns.open({ projectSessionId: project });
  bare.set({ turn: 1, status: 'completed', evidence: { observed: { exitCode: 0 } } });
  await bareRuns.observe({ runId: bareRunId, projectSessionId: project, sessionId, turn: 1 });
  const bareSnapshot = await rackSnapshot({ runs: bareRuns, projectIds: [project], checkpointCounts: { [bareRunId]: 1 }, now: () => Date.parse('2026-01-01T12:00:00.000Z') });
  const bareMission = bareSnapshot.missions.find((m) => m.runId === bareRunId);
  assert.equal(bareMission.spend.tokensReported, null);
  assert.equal(bareMission.receipts[0].tokensReported, null);
  assert.match(formatRackSnapshot(bareSnapshot), /unmeasurable/);
  assert.match(rackDashboardHtml(bareSnapshot), /class="tokens">unmeasurable</);
});

test('preload forwards a reported exitCode whatever the hub status', async (t) => {
  const { AgentSession } = await import('agent-rack/dist/engine/session.js');
  const original = AgentSession.prototype.getInfo;
  t.after(() => { AgentSession.prototype.getInfo = original; });
  AgentSession.prototype.getInfo = function stubGetInfo() { return { sessionId: 'stub', status: this._status }; };
  await import('../src/silka/rack-receipt-preload.mjs');

  const instance = Object.create(AgentSession.prototype);
  instance._status = 'cancelled';
  instance.result = { exitCode: 137 };
  assert.equal(instance.getInfo().exitCode, 137, 'cancelled settle with a result still surfaces its exit code');

  instance._status = 'failed';
  instance.result = { exitCode: 2 };
  assert.equal(instance.getInfo().exitCode, 2, 'failed status with a reported exit code forwards it');

  instance._status = 'completed';
  instance.result = { exitCode: 0 };
  assert.equal(instance.getInfo().exitCode, 0);

  instance.result = {};
  assert.equal(Object.hasOwn(instance.getInfo(), 'exitCode'), false, 'no reported exit code stays absent');
});
