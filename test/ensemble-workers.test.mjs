// What a coordinator may ask for, and how the hub launches it. Rack is simulated; see worker-fixture.mjs.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import test from 'node:test';
import { MAX_LAUNCHES, reportWorkers, startWorkers } from '../src/silka/ensemble-workers.mjs';
import { makeRoom } from '../src/silka/hub-authority.mjs';
import { parseDecision } from '../src/silka/runs/wake-store.mjs';
import { bad, fixture, good } from './worker-fixture.mjs';

test('requests launch within maxActive, and deliveries and verdicts wake the coordinator', async t => {
  const f = fixture(t, { workers: { maxActive: 1, maxTotal: 3 } });
  f.post('build it');
  const first = await f.answer({ workers: [{ task: 'Write feature A' }, { task: 'Write feature B', doneWhen: 'B works' }] });
  assert.deepEqual(first.workers, { available: 3, open: [] });
  assert.equal(f.events('worker-request').length, 2);
  assert.equal(f.workers().length, 1, 'maxActive holds the second one');
  const [a] = f.running();
  assert.match(a.args.prompt, /Write feature A/);
  assert.match(a.args.prompt, /charter acceptance/);
  assert.match(a.args.prompt, /limits of the operator apply to you: local/);
  assert.match(a.args.prompt, /outside your sandbox and keeps, of all the variables, only PATH/);
  assert.match(a.args.prompt, /You can try as often as you need/);
  assert.equal(a.args.timeoutSeconds, 3660, 'after the limit of the hub, not the ten minutes of Rack');
  assert.equal(a.args.mode, 'workspace-write');
  assert.notEqual(a.args.workspace, path.join(f.dir, 'repo'));

  const commit = f.deliver(a, good, JSON.stringify({ summary: 'done, verified by me', files: [], tests: ['all green'], blockers: [] }));
  const second = await f.answer({ submit: commit });
  const [request] = f.events('worker-request');
  assert.deepEqual(second.messages.map(m => [m.source, m.kind, m.replyTo]), [['worker', 'worker-finished', request.eventId]]);
  assert.deepEqual(JSON.parse(second.messages[0].text), { session: a.id, status: 'completed', turn: 1, commit, uncommitted: false,
    files: ['feature.mjs'], fileCount: 1, claims: { summary: 'done, verified by me', tests: ['all green'], blockers: [] } });
  assert.deepEqual(second.workers.open.map(w => w.task), ['Write feature B']);
  assert.equal(second.workers.available, 1);
  const [b] = f.running();
  assert.match(b.args.prompt, /B works/);
  assert.doesNotMatch(b.args.prompt, /charter acceptance/);
  const wrong = f.deliver(b, bad);
  await f.answer({ submit: wrong });
  assert.equal(f.events('verdict').length, 0, 'a request for a check is not a check');

  assert.equal((await f.verify(a, commit)).outcome, 'passed');
  assert.equal((await f.verify(b, wrong)).outcome, 'failed');
  const third = await f.answer({ note: 'A passed, B failed' });
  assert.deepEqual(third.messages.map(m => [m.source, f.delivery(m).commit, f.delivery(m).outcome]),
    [['verifier', commit, 'passed'], ['verifier', wrong, 'failed']]);
  await f.pass();
  assert.equal(f.state().active, undefined, 'nothing is said twice');
  assert.equal(f.turns(), 6, 'four wakes and two workers');
  assert.deepEqual(f.auth.runs.wakes.workers.summary(f.row), { waiting: 0, unverified: [], sessions: [
    { sessionId: a.id, turn: 1, status: 'completed', commit, verdict: 'passed' }, { sessionId: b.id, turn: 1, status: 'completed', commit: wrong, verdict: 'failed' }] });
});

for (const point of ['worker-prepared', 'receipt', 'worker-launched', 'worker-reported']) {
  test('a hub that dies at ' + point + ' launches once, charges once and reports once', async t => {
    const f = fixture(t);
    const die = () => { throw Error('killed'); };
    if (point === 'receipt') f.afterReceipt = () => { if (f.workers().length) die(); };
    const boundary = at => { if (at === point) die(); };
    f.post('work');
    await f.settle({ workers: [{ task: 'Write it' }] });
    await f.pass(boundary).catch(() => {});
    await f.pass(boundary).catch(() => {});
    if (point === 'worker-reported') {
      f.deliver(f.running()[0], good);
      await assert.rejects(f.pass(boundary), /killed/);
    }
    f.afterReceipt = () => {};
    f.restart();
    for (let i = 0; i < 4; i++) { await f.pass(); t.mock.timers.tick(2000); }
    assert.equal(f.workers().length, 1);
    assert.equal(f.events('worker-request').length, 1);
    const finished = f.events('worker-finished');
    if (point === 'worker-prepared') {
      assert.equal(finished.length, 0);
      assert.equal(f.running().length, 1);
    } else {
      assert.deepEqual(finished.map(e => f.delivery(e).status), [point === 'worker-reported' ? 'completed' : 'interrupted']);
      assert.equal(finished[0].replyTo, f.events('worker-request')[0].eventId);
    }
    // The worker, the wake that asked for it and, once it ended, the wake that reads it.
    assert.equal(f.turns(), 2 + finished.length);
  });
}

test('a copy that Git cannot read for a moment still delivers its commit', async t => {
  const f = fixture(t);
  f.post('work');
  await f.answer({ workers: [{ task: 'one' }] });
  const [worker] = f.running();
  const commit = f.deliver(worker, good);
  const copy = worker.args.workspace;
  const branch = f.git(copy, 'symbolic-ref', '--short', 'HEAD');
  f.git(copy, 'checkout', '-q', '--detach');
  setTimeout(() => f.git(copy, 'checkout', '-q', branch), 200);
  await f.pass();
  assert.deepEqual(f.events('worker-finished').map(f.delivery).map(d => d.commit), [commit]);
});

test('the hub makes room for its grants, unless the operator chose a number', () => {
  const room = (max, grants) => { const ctx = { config: { security: { maxConcurrentSessions: max } } }; makeRoom(ctx, grants); return ctx.config.security.maxConcurrentSessions; };
  const team = maxActive => ({ coordinator: { workers: { maxActive } } });
  assert.equal(room(5, [team(15), team(undefined), { coordinator: {} }, {}]), 33);
  assert.equal(room(5, [team(1)]), 5);
  assert.equal(room(8, [team(15)]), 8);
});

test('a paused ensemble starts nobody, still records what ended, and goes on after the resume', async t => {
  const f = fixture(t, { workers: { maxActive: 1 } });
  f.post('work');
  await f.answer({ workers: [{ task: 'one' }, { task: 'two' }] });
  const halted = value => f.auth.runs.setHalted({ runId: f.row.rootRunId, halted: value });
  halted(true);
  f.deliver(f.running()[0], good);
  await f.pass();
  await f.pass();
  assert.equal(f.events('worker-finished').length, 1);
  assert.equal(f.workers().length, 1);
  halted(false);
  await f.pass();
  assert.equal(f.workers().length, 2);
});

test('a launch without a receipt is retried for free and in the end reported', async t => {
  const f = fixture(t);
  f.post('work');
  await f.settle({ workers: [{ task: 'one' }] });
  f.rackError = 'busy';
  await f.pass();
  await f.pass();
  for (let i = 0; i < MAX_LAUNCHES + 2; i++) { t.mock.timers.tick(31000); await reportWorkers(f.ctx, f.auth, f.grant, () => {}); await startWorkers(f.ctx, f.auth, f.grant, () => {}); }
  assert.equal(f.workers().length, 0);
  assert.equal(f.turns(), 2, 'every attempt used the same reservation');
  assert.deepEqual(f.events('worker-finished').map(f.delivery), [{ session: null, status: 'not-started', reason: 'E_LAUNCH_UNKNOWN' }]);
  assert.equal(f.state().requests[0].state, 'refused');
});

test('a full hub makes a request wait without a turn or an attempt', async t => {
  const f = fixture(t, { max: 1 });
  f.post('work');
  await f.answer({ workers: [{ task: 'one' }] });
  assert.equal(f.workers().length, 1);
  const g = f.running()[0];
  f.post('more');
  await f.pass();
  assert.equal(f.turns(), 2, 'the coordinator waits for the slot of its worker');
  f.deliver(g, good);
  await f.answer({});
  assert.equal(f.turns(), 3);
});

test('the budget bounds what may be asked and a turn stays to read the results', async t => {
  const f = fixture(t, { spec: { maxTurns: 4 } });
  f.post('work');
  await f.pass();
  assert.equal(f.state().active.workers.available, 2);
  const over = JSON.stringify({ epoch: 1, context: 'x', workers: [{ task: 'a' }, { task: 'b' }, { task: 'c' }] });
  let reason;
  assert.equal(parseDecision(over, 1, 1, why => { reason = why; }, { available: 2 }), null);
  assert.equal(reason, 'workers asks for 3 and only 2 can be asked for now');
  await f.answer({ workers: [{ task: 'a' }, { task: 'b' }] });
  assert.equal(f.turns(), 3);
  const commits = f.running().map((s, i) => f.deliver(s, { ...good, ['part' + i]: '' }));
  const last = await f.answer({ submit: commits });
  assert.deepEqual(f.events('verification-request').map(e => e.text), commits);
  assert.equal(last.messages.length, 2);
  assert.equal(last.workers.available, 0);
});

test('the last turn waits for every open worker', async t => {
  const f = fixture(t, { spec: { maxTurns: 4 } });
  f.post('work');
  await f.answer({ workers: [{ task: 'a' }, { task: 'b' }] });
  const [a, b] = f.running();
  f.deliver(a, good);
  await f.pass();
  await f.pass();
  assert.equal(f.turns(), 3, 'b still works and only one turn is left');
  f.deliver(b, good);
  assert.equal((await f.answer({})).messages.length, 2);
  assert.equal(f.auth.runs.wakes.state(f.row), 'active');
});

test('a request the budget no longer covers is reported, not retried', async t => {
  const f = fixture(t, { workers: { maxActive: 1 } });
  f.post('work');
  await f.answer({ workers: [{ task: 'a' }, { task: 'b' }] });
  f.grant.maxTurns = 2;
  f.deliver(f.running()[0], good);
  await reportWorkers(f.ctx, f.auth, f.grant, () => {});
  await startWorkers(f.ctx, f.auth, f.grant, () => {});
  assert.deepEqual(f.events('worker-finished').map(e => [f.delivery(e).status, f.delivery(e).reason]),
    [['completed', undefined], ['not-started', 'E_BUDGET_EXHAUSTED']]);
});

test('a prepared request keeps its text, and a refusal of the hub ends it without retries', async t => {
  const f = fixture(t);
  f.post('work');
  await f.settle({ workers: [{ task: 'a' }] });
  f.rackError = 'busy';
  await f.pass();
  await f.pass();
  assert.equal(f.state().requests[0].state, 'launching');
  // The prompt shows the turns left. A new prompt, once they changed, would be a conflict.
  f.auth.guard.reserve(f.grant, randomUUID(), 'somebody else');
  f.rackError = null;
  t.mock.timers.tick(2000);
  await f.pass();
  assert.equal(f.workers().length, 1);

  f.deliver(f.running()[0], good);
  await f.settle({ workers: [{ task: 'b' }] });
  await f.pass();
  await assert.rejects(f.pass(at => { if (at === 'worker-prepared') throw Error('killed'); }), /killed/);
  f.grant.maxTurns = f.turns();
  await startWorkers(f.ctx, f.auth, f.grant, () => {});
  assert.equal(f.delivery(f.events('worker-finished').at(-1)).reason, 'E_BUDGET_EXHAUSTED');
});

test('maxTotal counts every worker ever asked for', async t => {
  const f = fixture(t, { workers: { maxTotal: 1 } });
  f.post('work');
  await f.answer({ workers: [{ task: 'a' }] });
  f.deliver(f.running()[0], good);
  assert.equal((await f.answer({})).workers.available, 0);
});

test('a worker past its time is cancelled and the report says why', async t => {
  const f = fixture(t, { workers: { timeoutMs: 5000 } });
  f.post('work');
  await f.answer({ workers: [{ task: 'slow' }] });
  const [slow] = f.running();
  await f.pass();
  t.mock.timers.tick(5001);
  await f.pass();
  assert.equal(slow.status, 'cancelled');
  await f.pass();
  const [event] = f.events('worker-finished');
  assert.deepEqual([f.delivery(event).status, f.delivery(event).reason, f.delivery(event).commit], ['cancelled', 'timeout', null]);
});

test('without the opt-in the prompt and the accepted answer do not change', async t => {
  const f = fixture(t, { workers: null });
  f.post('work');
  await f.pass();
  const { prompt } = f.launches[0];
  assert.doesNotMatch(prompt, /worker/i);
  let reason;
  assert.equal(parseDecision('{"epoch":1,"context":"x","workers":[]}', 1, 1, why => { reason = why; }), null);
  assert.equal(reason, 'unknown field "workers"');
});

test('worker requests are checked field by field', () => {
  const reasons = [];
  const parse = workers => parseDecision(JSON.stringify({ epoch: 1, context: 'x', workers }), 1, 1, why => reasons.push(why), { available: 2, open: [{ request: 'r', task: 'x' }] });
  assert.ok(parse([]));
  assert.ok(parse(null));
  assert.ok(parse([{ task: 'a', doneWhen: 'b' }]));
  for (const wrong of [{}, 'a', [null], [{ task: ' ' }], [{ task: 'a', agent: 'codex' }], [{ task: 'a', doneWhen: '' }], [{ task: 'a\0' }]]) assert.equal(parse(wrong), null);
  assert.equal(reasons.length, 7);
  const submit = (value, offer) => parseDecision(JSON.stringify({ epoch: 1, context: 'x', submit: value }), 1, 1, () => {}, offer);
  const [a, b] = ['a'.repeat(40), 'b'.repeat(40)];
  assert.ok(submit([a, b], { available: 0, open: [], canSubmit: [a, b] }));
  assert.equal(submit([a, 'main'], { available: 0, open: [] }), null);
  assert.equal(submit([a, b]), null, 'one commit without the opt-in');
});

test('an answer that says it asked for a worker and did not is discarded instead of losing the request', async t => {
  const f = fixture(t);
  f.post('write the module');
  await f.answer({ context: 'Delegated to a new worker; awaiting its report.' });
  assert.equal(f.state().cursor, 0, 'the request is still unread');
  assert.match(f.state().rejected, /no worker is open and the answer asks for nothing/);
  t.mock.timers.tick(2000);
  const again = await f.answer({ workers: [{ task: 'write it' }] });
  assert.equal(again.messages.length, 1);
  assert.match(again.rejected, /say in a note/);
  assert.equal(f.workers().length, 1);
  f.post('one more thing');
  await f.answer({ context: 'I wait for the worker.' });
  assert.equal(f.state().rejected, undefined, 'the report of an open worker wakes it again');
});

test('a finished or scheduled work may stay quiet, and so may a coordinator without workers', () => {
  const said = (more, offer, alarm) => Boolean(parseDecision(JSON.stringify({ epoch: 1, context: 'x', ...more }), 1, 1, () => {}, offer, alarm));
  const idle = { available: 2, open: [] };
  assert.equal(said({}, idle), false);
  assert.equal(said({ workers: [], submit: [] }, idle), false);
  assert.equal(said({ routes: [{ message: 1, request: false, reason: 'mine' }] }, idle), false);
  assert.equal(said({ note: 'Nothing is left.' }, idle), true);
  assert.equal(said({ wakeAt: new Date().toISOString() }, idle), true);
  assert.equal(said({}, idle, true), true);
  assert.equal(said({}, undefined), true);
});

test('the hub refuses limits with a mistake and an unsandboxed writer nobody accepted', t => {
  for (const workers of [{ maxActive: 0 }, { maxActive: 1.5 }, { maxTotal: 1000001 }, { timeoutMs: 10 }, { maxTotl: 3 }, { acceptUnsandboxedAgentWorkspaceWriteRisk: 'yes' }]) {
    assert.throws(() => fixture(t, { workers }), /Invalid coordinator worker limits/);
    t.mock.timers.reset();
  }
  assert.throws(() => fixture(t, { workers: { acceptUnsandboxedAgentWorkspaceWriteRisk: false } }), /cannot launch workers/);
  t.mock.timers.reset();
  assert.ok(fixture(t, { workers: { acceptUnsandboxedAgentWorkspaceWriteRisk: false }, spec: { mode: 'read-only' } }));
});

test('the coordinator can be another agent, whose account does not hold back the workers', async t => {
  const f = fixture(t, { spec: { agent: 'codex' }, coordinator: { agent: 'claude' }, workers: { maxActive: 1 } });
  f.post('work');
  await f.answer({ workers: [{ task: 'a' }, { task: 'b' }] });
  const [a] = f.running();
  assert.deepEqual(f.launches.map(l => [l.mode, l.agent]), [['read-only', 'claude'], ['workspace-write', 'codex']]);
  f.post('more');
  await f.pass();
  Object.assign(f.sessions.get(f.state().active.sessionId), { status: 'completed', live: false, result: { exitCode: 1 }, summary: "You've hit your usage limit." });
  await f.pass();
  f.deliver(a, { 'a.txt': 'done' });
  await f.pass();
  assert.deepEqual(f.running().map(s => [s.agentId, /\nb\n/.test(s.args.prompt)]), [['codex', true]]);
  assert.ok(f.state().active.waits);
  t.mock.timers.reset();
  assert.throws(() => fixture(t, { coordinator: { agent: 'nobody' } }), /no such coordinator agent/);
});
