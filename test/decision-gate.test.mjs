import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createPersistentRuns } from '../src/silka/persistent-runs.mjs';
import { createRunTools } from '../src/silka/run-connector.mjs';
import { registerDelegationTools } from '../src/silka/delegation-bridge.mjs';
import { journalState } from './journal-files.mjs';

const projectSessionId = '00000000-0000-4000-8000-000000000001';
const sessionId = '00000000-0000-4000-8000-000000000002';
const wrongProject = '00000000-0000-4000-8000-000000000003';
const missingEvent = '00000000-0000-4000-8000-000000000004';
const acceptedAt = '2026-12-09T07:48:08.7653456+00:00';
// Values copied from the arm-C2 dot-decision.json reference (read-only there):
// the gate must be able to represent that file's contents losslessly.
const decision = {
  commentId: 7544019499,
  draftSha256: '61da1670b8eae42c952a3d57c65c70a5e070d7072deacb544907dd874add34fb',
  criterion: 'Before the install command, add node --version and require Node >=22.12.0 for the locked Astro version, not Node >=20.',
  rationale: 'The project declares >=20, but its pinned Astro 7.1.6 requires >=22.12.0. The current draft repeats the lower declaration and can mislead someone running it on Node 20.',
  reference: 'package-lock.json:2348-2349,2412 (Astro 7.1.6 and engines.node); package.json (project engines declaration).',
  verification: 'Confirm the pinned lockfile lines against Rosita d681664 and show the corrected prerequisite in the revised guide. Do not claim install or build ran; no commands were executed for this check.',
};

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-decision-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const target = { projectSessionId, repo: 'fixture/repo', pr: 9, wakeOnMessages: true };
  const make = (project = projectSessionId, actor = 'fixture') => createPersistentRuns({
    directory, actor, completionTarget: target,
    now: () => acceptedAt,
    authorize(id) {
      if (id !== project) throw Object.assign(new Error('unavailable'), { code: 'E_NOT_FOUND' });
    },
    async observe(id, sid) {
      assert.equal(id, project);
      assert.equal(sid, sessionId);
      return { sessionId, turn: 1, status: 'completed', evidence: { observed: { exitCode: 0 } } };
    },
  });
  const snapshot = () => {
    const db = journalState(directory);
    return {
      events: Object.keys(db.events).length,
      operations: Object.keys(db.operations).length,
      runs: Object.fromEntries(Object.entries(db.runs).map(([id, run]) => [id, run.events.length])),
    };
  };
  return { make, snapshot, directory };
}

async function receiptRun(t) {
  const fx = fixture(t);
  const a = fx.make();
  const { runId } = a.open({ projectSessionId });
  const receipt = await a.observe({ runId, projectSessionId, sessionId, turn: 1 });
  assert.equal(receipt.state, 'terminal');
  return { ...fx, a, runId, receiptEventId: receipt.eventId };
}

const acceptanceOf = (a, runId) =>
  a.inbox({ runId }).items.filter((item) => item.decision);

test('T1: a valid decision is accepted once and surfaces in the inbox with its exact binding', async (t) => {
  const { a, runId, receiptEventId, make } = await receiptRun(t);
  const payload = { runId, eventId: receiptEventId, ...decision };
  const result = a.acceptDecision(payload, 'decide-1');
  assert.match(result.eventId, /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/);
  assert.equal(result.accepted, true);
  assert.equal(result.alreadyAccepted, false);
  assert.equal(result.queued, false); // acceptance is coordinator-side: it never wakes Dot
  const items = make().inbox({ runId }).items;
  assert.equal(items.length, 2); // receipt + one acceptance event
  const [acceptance] = acceptanceOf(make(), runId);
  assert.deepEqual(acceptance, {
    eventId: result.eventId,
    source: 'participant',
    to: 'coordinator',
    replyTo: receiptEventId,
    text: decision.criterion,
    decision: { ...decision, acceptedAt },
  });
  // No Dot wake was queued for the acceptance.
  assert.deepEqual(make().followups().targets, []);
});

test('T2: replaying the identical payload returns the same acceptance event, with or without an operation id', async (t) => {
  const { a, runId, receiptEventId, make, snapshot } = await receiptRun(t);
  const payload = { runId, eventId: receiptEventId, ...decision };
  const first = a.acceptDecision(payload, 'decide-1');
  const before = snapshot();
  const sameOp = a.acceptDecision(payload, 'decide-1');
  const noOp = make().acceptDecision(payload);
  const otherOp = make().acceptDecision(payload, 'decide-other');
  for (const replay of [sameOp, noOp, otherOp]) {
    assert.equal(replay.eventId, first.eventId);
    assert.equal(replay.accepted, true);
    assert.equal(replay.alreadyAccepted, true);
    assert.equal(replay.queued, false);
  }
  assert.deepEqual(snapshot(), before);
  assert.equal(acceptanceOf(make(), runId).length, 1);
});

test('T3: the same receipt with a different payload is E_CONFLICT and writes nothing', async (t) => {
  const { a, runId, receiptEventId, snapshot } = await receiptRun(t);
  a.acceptDecision({ runId, eventId: receiptEventId, ...decision }, 'decide-1');
  const before = snapshot();
  assert.throws(
    () => a.acceptDecision({ runId, eventId: receiptEventId, ...decision, criterion: 'A different criterion.' }, 'decide-1'),
    { code: 'E_CONFLICT' });
  assert.throws(
    () => a.acceptDecision({ runId, eventId: receiptEventId, ...decision, commentId: decision.commentId + 1 }),
    { code: 'E_CONFLICT' });
  assert.throws(
    () => a.acceptDecision({ runId, eventId: receiptEventId, ...decision, rationale: 'Changed rationale.' }),
    { code: 'E_CONFLICT' });
  assert.deepEqual(snapshot(), before);
});

test('T4: binding and shape mismatches fail typed and write nothing (a valid accept still lands first)', async (t) => {
  const { a, runId, receiptEventId, make, snapshot } = await receiptRun(t);
  const { runId: otherRunId } = a.open({ projectSessionId });
  const { eventId: participantEventId } = a.send({ runId, text: 'A loose participant note.' });
  const base = { runId, eventId: receiptEventId, ...decision };
  const before = snapshot();
  // Wrong run for the event / unknown event: the receipt is not in that run.
  assert.throws(() => a.acceptDecision({ ...base, runId: otherRunId }), { code: 'E_NOT_FOUND' });
  assert.throws(() => a.acceptDecision({ ...base, eventId: missingEvent }), { code: 'E_NOT_FOUND' });
  // The event exists but is not a runtime receipt.
  assert.throws(() => a.acceptDecision({ ...base, eventId: participantEventId }), { code: 'E_NOT_FOUND' });
  // Foreign project: authorize(run.projectId) rejects before anything is recorded.
  assert.throws(() => make(wrongProject).acceptDecision(base), { code: 'E_NOT_FOUND' });
  // commentId must be a positive integer.
  assert.throws(() => a.acceptDecision({ ...base, commentId: '7544019499' }), { code: 'E_INPUT' });
  assert.throws(() => a.acceptDecision({ ...base, commentId: 0 }), { code: 'E_INPUT' });
  assert.throws(() => a.acceptDecision({ ...base, commentId: 1.5 }), { code: 'E_INPUT' });
  // draftSha256 must be 64 lowercase hex.
  assert.throws(() => a.acceptDecision({ ...base, draftSha256: 'not-a-hash' }), { code: 'E_INPUT' });
  assert.throws(() => a.acceptDecision({ ...base, draftSha256: decision.draftSha256.slice(0, 63) }), { code: 'E_INPUT' });
  // Criterion and optionals are bounded, non-empty strings; extra fields are refused.
  assert.throws(() => a.acceptDecision({ ...base, criterion: '   ' }), { code: 'E_INPUT' });
  assert.throws(() => a.acceptDecision({ ...base, criterion: 'x'.repeat(12001) }), { code: 'E_INPUT' });
  assert.throws(() => a.acceptDecision({ ...base, rationale: 42 }), { code: 'E_INPUT' });
  assert.throws(() => a.acceptDecision({ ...base, receipt: {} }), { code: 'E_INPUT' });
  assert.deepEqual(snapshot(), before);
  // Nothing was recorded for the receipt: the first valid accept is still first.
  const result = a.acceptDecision({ runId, eventId: receiptEventId, ...decision });
  assert.equal(result.alreadyAccepted, false);
  assert.equal(acceptanceOf(a, runId).length, 1);
});

test('T5: concurrent identical accepts serialize through the tx lock to exactly one acceptance event', async (t) => {
  const { runId, receiptEventId, make } = await receiptRun(t);
  const payload = { runId, eventId: receiptEventId, ...decision };
  const [one, two] = await Promise.all([
    make().acceptDecision(payload, 'decide-a'),
    make().acceptDecision(payload, 'decide-b'),
  ]);
  assert.equal(one.eventId, two.eventId);
  assert.deepEqual([one.alreadyAccepted, two.alreadyAccepted].sort(), [false, true]);
  assert.equal(acceptanceOf(make(), runId).length, 1);
});

test('T6: evidence for the receipt surfaces the acceptance; legacy events are unchanged', async (t) => {
  const { a, runId, receiptEventId, make } = await receiptRun(t);
  const before = make().evidence({ eventId: receiptEventId });
  assert.equal(before.state, 'found');
  assert.equal(Object.hasOwn(before, 'decision'), false);
  const { eventId: participantEventId } = a.send({ runId, text: 'Not a receipt.' });
  const { eventId } = a.acceptDecision({ runId, eventId: receiptEventId, ...decision });
  const found = make().evidence({ eventId: receiptEventId });
  assert.equal(found.state, 'found');
  assert.deepEqual(found.decision, {
    state: 'accepted',
    eventId,
    ...decision,
    acceptedAt,
  });
  // Execution evidence itself is untouched by the additive field.
  assert.equal(found.execution.binding.adapter, 'agent-rack');
  // A non-receipt event and a foreign project still report unavailable, with no leak.
  assert.equal(make().evidence({ eventId: participantEventId }).state, 'unavailable');
  const foreign = make(wrongProject).evidence({ eventId: receiptEventId });
  assert.equal(foreign.state, 'unavailable');
  assert.equal(Object.hasOwn(foreign, 'decision'), false);
});

test('T7: the bridge exposes silka_run_accept_decision and forwards the operation-id _meta like silka_run_send', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-decision-bridge-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const fakeProjects = {
    requireProject(id) {
      if (id !== projectSessionId) throw Object.assign(new Error('unavailable'), { code: 'E_NOT_FOUND' });
      return { id, root: directory };
    },
    delegation: () => ({
      async observeRuntime({ sessionId: sid }) {
        assert.equal(sid, sessionId);
        return { sessionId, turn: 1, status: 'completed', evidence: { observed: { exitCode: 0 } } };
      },
    }),
  };
  const schema = (name, description, properties, required = Object.keys(properties)) => ({
    name, description, inputSchema: { type: 'object', properties, required, additionalProperties: false },
  });
  const runTools = createRunTools({
    settings: {}, projects: fakeProjects, ensureReady: async () => {}, connectorId: 'fixture',
    schema,
    projectSessionIdProp: { type: 'string', pattern: '^[0-9a-f-]{36}$' },
    sessionIdProp: { type: 'string', pattern: '^[A-Za-z0-9_-]{8,128}$' },
  });
  assert.ok(runTools.actions.has('silka_run_accept_decision'));
  const unused = async () => { throw Object.assign(new Error('unused'), { code: 'E_POLICY' }); };
  const server = new Server({ name: 'silka-test', version: '0.0.0' }, { capabilities: { tools: {} } });
  registerDelegationTools(server, { delegate: unused, status: unused, send: unused }, null, runTools);
  const client = new Client({ name: 'dot-test', version: '0.0.0' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  await client.connect(b);
  t.after(async () => { await client.close(); await server.close(); });
  const listed = (await client.listTools()).tools.find((tool) => tool.name === 'silka_run_accept_decision');
  assert.ok(listed, 'accept-decision tool is listed');
  assert.equal(listed.inputSchema.additionalProperties, false);
  assert.deepEqual([...listed.inputSchema.required].sort(),
    ['commentId', 'criterion', 'draftSha256', 'eventId', 'runId']);
  const call = async (name, args, operation) => {
    const response = await client.callTool({
      name, arguments: args,
      ...(operation ? { _meta: { 'silka/operation-id': operation } } : {}),
    });
    assert.equal(Boolean(response.isError), false, JSON.stringify(response));
    return response.structuredContent;
  };
  const { runId } = await call('silka_run_open', { projectSessionId }, 'open-1');
  const receipt = await call('silka_run_observe', { runId, projectSessionId, sessionId, turn: 1 });
  const payload = { runId, eventId: receipt.eventId, ...decision };
  const first = await call('silka_run_accept_decision', payload, 'decide-bridge-1');
  assert.equal(first.accepted, true);
  assert.equal(first.alreadyAccepted, false);
  assert.equal(first.queued, false);
  const replay = await call('silka_run_accept_decision', payload, 'decide-bridge-1');
  assert.equal(replay.eventId, first.eventId);
  assert.equal(replay.alreadyAccepted, true);
  const noOperation = await call('silka_run_accept_decision', payload);
  assert.equal(noOperation.eventId, first.eventId);
});

test('decision text is stored redacted like participant text', async (t) => {
  const { a, runId, receiptEventId } = await receiptRun(t);
  a.acceptDecision({
    runId, eventId: receiptEventId, ...decision,
    criterion: 'Require pinning before use: token=supersecretvalue9',
  });
  const [acceptance] = acceptanceOf(a, runId);
  assert.equal(acceptance.text, 'Require pinning before use: token=[redactado]');
  assert.equal(acceptance.decision.criterion, 'Require pinning before use: token=[redactado]');
});
