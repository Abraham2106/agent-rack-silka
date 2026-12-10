import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createPersistentRuns } from '../src/silka/persistent-runs.mjs';
import { createDelegation } from '../src/silka/delegation.mjs';
import { registerDelegationTools } from '../src/silka/delegation-bridge.mjs';
import { runFollowupPass } from '../src/silka/run-followup.mjs';

const projectSessionId = '00000000-0000-4000-8000-000000000001';
const sessionId = 'session-123456';
const target = { projectSessionId, repo: 'fixture/repo', pr: 7 };
const delegateArgs = { workspace: 'sample-api', role: 'review', task: 'Revisar un catálogo sintético.',
  access: 'read-only', acceptance: 'Citar la prueba.', idempotencyKey: 'first-key' };

// Stateful fake hub + real delegation ledger + real persistent-runs store +
// fake publisher counting. No network, no gh, temp dirs only.
function harness(t, { withReplyWorker = false } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-send-reserve-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const runsDirectory = path.join(directory, 'runs');
  const deliveryDirectory = path.join(directory, 'delivery');
  fs.mkdirSync(deliveryDirectory, { recursive: true });
  const hub = { turnCount: 1, status: 'running', creates: 0, sends: 0 };
  let bound = false;
  let runs;
  const makeRuns = () => createPersistentRuns({
    directory: runsDirectory,
    completionTarget: target,
    actor: 'fixture',
    authorize: (id) => assert.equal(id, projectSessionId),
    findRackSession: (id, key) => (bound && key === 'first-key' ? sessionId : null),
    observe: async (projectId, sid) => {
      assert.equal(projectId, projectSessionId);
      assert.equal(sid, sessionId);
      return { sessionId: sid, turn: hub.turnCount, status: hub.status,
        evidence: { observed: { exitCode: 0 } } };
    },
    ...(withReplyWorker ? {
      resumeWorker: (projectId, sid, turn, text, runId) => api.send({ sessionId: sid, text }, turn,
        runId ? (nextTurn, id) => runs.reserveSendTurn(runId, projectId, id, nextTurn) : undefined),
    } : {}),
  });
  runs = makeRuns();
  const api = createDelegation({
    file: path.join(directory, 'ledger.json'),
    launchPollMs: 10,
    launchWaitMs: 250,
    resolveWorkspace: () => directory,
    selectAgent: () => ({ agent: 'codex' }),
    stamp: (prompt) => 'from-test ' + prompt,
    async callHub(name) {
      if (name === 'agent_session_create') {
        hub.creates += 1;
        hub.turnCount = 1;
        hub.status = 'running';
        return { status: 'running', sessionId, agentId: 'codex' };
      }
      if (name === 'agent_session_status') {
        return { status: hub.status, sessionId, agentId: 'codex', supportsFollowUp: true,
          turnCount: hub.turnCount, summary: 'ok', exitCode: 0 };
      }
      if (name === 'agent_session_send') {
        hub.sends += 1;
        hub.turnCount += 1;
        hub.status = 'running';
        return 'ok';
      }
      throw new Error('unexpected tool');
    },
  });
  const comments = new Map();
  const publisher = {
    comments,
    checkTarget: async () => {},
    find: async (body) => comments.get(body),
    publish: async (body) => {
      assert.ok(!comments.has(body), 'must not duplicate a comment');
      const id = 100 + comments.size + 1;
      comments.set(body, id);
      return id;
    },
  };
  const sweep = () => runFollowupPass({
    target, directory: deliveryDirectory,
    call: async (name, args) => (name === 'silka_run_followups'
      ? makeRuns().followups(args) : makeRuns().observe(args)),
    publisher,
  });
  const completeTurn = (turn) => { hub.turnCount = turn; hub.status = 'completed'; };
  const reserveSend = (runId) => (nextTurn, sid) => makeRuns().reserveSendTurn(runId, projectSessionId, sid, nextTurn);
  return { directory, hub, api, runs, makeRuns, publisher, sweep, completeTurn, reserveSend,
    setBound: () => { bound = true; } };
}

async function delegateTurn1(h, { runBound = true } = {}) {
  const { runId } = h.makeRuns().open({ projectSessionId });
  if (runBound) {
    const result = await h.api.delegate(delegateArgs, () => {
      assert.equal(h.hub.creates, 0, 'reservation must happen before launch dispatch');
      return h.makeRuns().reserveDelegation(runId, projectSessionId, 'first-key');
    });
    assert.equal(result.sessionId, sessionId);
  } else {
    await h.api.delegate(delegateArgs);
  }
  h.setBound();
  return runId;
}

test('T1: run-bound delegate (turn 1) and run-bound send (turn 2) each publish exactly once', async (t) => {
  const h = harness(t);
  const runId = await delegateTurn1(h);
  let targets = h.makeRuns().followups().targets;
  assert.equal(targets.length, 1);
  assert.equal(targets[0].turn, 1);
  assert.equal(targets[0].sessionId, sessionId);

  h.completeTurn(1);
  const firstSweep = await h.sweep();
  assert.deepEqual(firstSweep.map((r) => r.state), ['sent']);
  assert.equal(h.publisher.comments.size, 1);
  assert.deepEqual((await h.sweep()).map((r) => r.state), ['sent']);
  assert.equal(h.publisher.comments.size, 1, 're-sweep must not republish turn 1');

  // Run-bound send: reservation is made by the callback after the hub lookup
  // inside delegation.send, before agent_session_send dispatch.
  const sent = await h.api.send({ sessionId, text: 'Seguí con el paso dos.' }, undefined, (nextTurn, sid) => {
    assert.equal(nextTurn, 2);
    assert.equal(sid, sessionId);
    assert.equal(h.hub.sends, 0, 'reservation must happen before send dispatch');
    return h.reserveSend(runId)(nextTurn, sid);
  });
  assert.deepEqual(sent, { sessionId, accepted: true });
  assert.equal(h.hub.sends, 1);

  targets = h.makeRuns().followups().targets;
  assert.equal(targets.length, 2);
  const sendRow = targets.find((row) => row.turn === 2);
  assert.ok(sendRow, 'send-turn row must be listed with its exact turn');
  assert.equal(sendRow.sessionId, sessionId);
  assert.notEqual(sendRow.id, targets.find((row) => row.turn === 1).id,
    'send-turn row must not collide with the first-delegation row');

  h.completeTurn(2);
  const secondSweep = await h.sweep();
  assert.deepEqual(secondSweep.map((r) => r.state), ['sent', 'sent']);
  assert.equal(h.publisher.comments.size, 2);
  const bodies = [...h.publisher.comments.keys()];
  assert.equal(new Set(bodies).size, 2, 'distinct receipt events per turn');
  for (const body of bodies) assert.match(body, /^silka:completed [a-f0-9-]{36}$/);
  const turn2Event = secondSweep.find((r) => r.id === sendRow.id);
  assert.ok(bodies.includes('silka:completed ' + turn2Event.eventId));
  assert.equal(h.makeRuns().evidence({ eventId: turn2Event.eventId }).execution.binding.turn, 2);
  assert.deepEqual((await h.sweep()).map((r) => r.state), ['sent', 'sent']);
  assert.equal(h.publisher.comments.size, 2, 're-sweep must not republish either turn');
});

test('T2: duplicate send for the same turn fails closed with exactly one reservation and one dispatch', async (t) => {
  const h = harness(t);
  const runId = await delegateTurn1(h);
  h.completeTurn(1);

  // Reserving twice for the same (run, session, turn) returns the same row.
  const firstReserve = h.makeRuns().reserveSendTurn(runId, projectSessionId, sessionId, 2);
  const secondReserve = h.makeRuns().reserveSendTurn(runId, projectSessionId, sessionId, 2);
  assert.equal(secondReserve.followupId, firstReserve.followupId);

  let reserveCalls = 0;
  const beforeSend = (nextTurn, sid) => {
    reserveCalls += 1;
    assert.equal(nextTurn, 2);
    return h.reserveSend(runId)(nextTurn, sid);
  };
  const sent = await h.api.send({ sessionId, text: 'Turno dos.' }, 1, beforeSend);
  assert.deepEqual(sent, { sessionId, accepted: true });
  assert.equal(h.hub.sends, 1);
  assert.equal(reserveCalls, 1);

  // Same turn prediction again: hub turnCount has advanced to 2, so the
  // expected current turn (1) is stale. Fail closed, no new reservation
  // callback, no second dispatch, still exactly one turn-2 row.
  await assert.rejects(h.api.send({ sessionId, text: 'Turno dos.' }, 1, beforeSend), { code: 'E_STALE_TURN' });
  assert.equal(h.hub.sends, 1);
  assert.equal(reserveCalls, 1);
  const targets = h.makeRuns().followups().targets;
  assert.equal(targets.filter((row) => row.turn === 2).length, 1);
  assert.equal(targets.find((row) => row.turn === 2).id, firstReserve.followupId);
});

test('T3: plain send without run context still works and creates zero follow-up rows', async (t) => {
  const h = harness(t);
  await delegateTurn1(h, { runBound: false });
  h.completeTurn(1);
  const sent = await h.api.send({ sessionId, text: 'Seguí sin run.' });
  assert.deepEqual(sent, { sessionId, accepted: true });
  assert.equal(h.hub.sends, 1);
  assert.deepEqual(h.makeRuns().followups().targets, []);
});

test('T4: run-scoped send with a stale turn prediction fails closed, storing and dispatching nothing', async (t) => {
  const h = harness(t);
  const { runId } = h.makeRuns().open({ projectSessionId });
  await h.api.delegate(delegateArgs);
  h.setBound();

  let reserveCalls = 0;
  const beforeSend = (nextTurn, sid) => {
    reserveCalls += 1;
    return h.reserveSend(runId)(nextTurn, sid);
  };
  // Hub already advanced past the predicted current turn (1 -> turnCount 2).
  h.completeTurn(2);
  await assert.rejects(h.api.send({ sessionId, text: 'No debe salir.' }, 1, beforeSend), { code: 'E_STALE_TURN' });
  assert.equal(reserveCalls, 0);
  assert.equal(h.hub.sends, 0);
  assert.deepEqual(h.makeRuns().followups().targets, []);

  // Hub cannot confirm a turn count at all: a run-scoped send must not guess.
  h.hub.turnCount = undefined;
  h.hub.status = 'completed';
  await assert.rejects(h.api.send({ sessionId, text: 'No debe salir.' }, undefined, beforeSend), { code: 'E_STALE_TURN' });
  assert.equal(reserveCalls, 0);
  assert.equal(h.hub.sends, 0);
  assert.deepEqual(h.makeRuns().followups().targets, []);
});

test('replyWorker resumes a reserved send-turn exactly once and never double-reserves', async (t) => {
  const h = harness(t, { withReplyWorker: true });
  const runId = await delegateTurn1(h);
  h.completeTurn(1);
  const receipt = await h.makeRuns().observe({ runId, projectSessionId, sessionId, turn: 1 });
  assert.equal(receipt.state, 'terminal');
  const { eventId: questionId } = h.makeRuns().send(
    { runId, to: 'dot', text: '¿Qué teclado uso?', replyTo: receipt.eventId });
  const answer = { eventId: questionId, text: 'Usá el estándar.' };
  const reply = await h.makeRuns().replyWorker(answer);
  assert.equal(reply.state, 'sent');
  assert.equal(h.hub.sends, 1);
  let targets = h.makeRuns().followups().targets;
  assert.deepEqual(targets.map((row) => row.turn).sort(), [1, 2]);

  const again = await h.makeRuns().replyWorker(answer);
  assert.equal(again.state, 'sent');
  assert.equal(h.hub.sends, 1, 'idempotent reply must not dispatch again');
  targets = h.makeRuns().followups().targets;
  assert.deepEqual(targets.map((row) => row.turn).sort(), [1, 2], 'idempotent reply must not re-reserve');

  h.completeTurn(2);
  await h.sweep();
  assert.equal(h.publisher.comments.size, 2);
});

test('bridge: silka_delegation_send accepts optional runId, reserves only when run-bound', async (t) => {
  const h = harness(t);
  const runId = await delegateTurn1(h);
  h.completeTurn(1);
  const group = {
    ...h.api,
    delegateProject: (args, beforeLaunch, signal) =>
      h.api.delegate({ ...args, workspace: 'sample-api' }, beforeLaunch, signal),
    sendProject: (args, beforeSend) => h.api.send(args, undefined, beforeSend),
  };
  const fakeProjects = {
    requireProject: (id) => { assert.equal(id, projectSessionId); return { id, root: h.directory }; },
    delegation: () => group,
  };
  const runTools = {
    tools: [],
    actions: new Map(),
    reserveDelegation: (id, project, key) => h.makeRuns().reserveDelegation(id, project, key),
    reserveSendTurn: (id, project, sid, turn) => h.makeRuns().reserveSendTurn(id, project, sid, turn),
  };
  const server = new Server({ name: 'silka-test', version: '0.0.0' }, { capabilities: { tools: {} } });
  registerDelegationTools(server, h.api, fakeProjects, runTools);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'dot-test', version: '0.0.0' });
  await server.connect(a);
  await client.connect(b);
  t.after(async () => { await client.close(); await server.close(); });

  const listed = (await client.listTools()).tools;
  const sendTool = listed.find((tool) => tool.name === 'silka_delegation_send');
  assert.ok(sendTool.inputSchema.properties.runId, 'send tool must expose optional runId when run follow-up is enabled');
  assert.equal(sendTool.inputSchema.required.includes('runId'), false);
  assert.equal(sendTool.inputSchema.required.includes('projectSessionId'), false);

  const call = async (args) => {
    const response = await client.callTool({ name: 'silka_delegation_send', arguments: args });
    return JSON.parse(response.content[0].text);
  };
  const runBound = await call({ projectSessionId, runId, sessionId, text: 'Paso dos por bridge.' });
  assert.deepEqual(runBound, { sessionId, accepted: true });
  assert.equal(h.hub.sends, 1);
  assert.deepEqual(h.makeRuns().followups().targets.map((row) => row.turn).sort(), [1, 2]);

  // Same call without runId: plain project send, dispatches but reserves nothing.
  h.completeTurn(2);
  const plain = await call({ projectSessionId, sessionId, text: 'Paso tres sin run.' });
  assert.deepEqual(plain, { sessionId, accepted: true });
  assert.equal(h.hub.sends, 2);
  assert.deepEqual(h.makeRuns().followups().targets.map((row) => row.turn).sort(), [1, 2]);

  // A runId without its project routing cannot establish a reservation:
  // fail closed, no dispatch, no new row.
  const orphanRun = await call({ runId, sessionId, text: 'Paso huérfano.' });
  assert.equal(orphanRun.code, 'E_INPUT');
  assert.equal(h.hub.sends, 2);
  assert.deepEqual(h.makeRuns().followups().targets.map((row) => row.turn).sort(), [1, 2]);
});
