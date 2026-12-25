// A coordinator that continues a worker instead of asking for another one. Rack is simulated; see worker-fixture.mjs.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { startWorkers } from '../src/silka/ensemble-workers.mjs';
import { parseDecision } from '../src/silka/runs/wake-store.mjs';
import { bad, fixture, good } from './worker-fixture.mjs';

/** One worker that delivered the wrong thing, checked by the operator. */
async function rejected(t, options) {
  const f = fixture(t, options);
  f.post('work');
  await f.answer({ workers: [{ task: 'write it' }] });
  const [worker] = f.running();
  const commit = f.deliver(worker, bad);
  await f.answer({ submit: commit });
  assert.equal((await f.verify(worker, commit)).outcome, 'failed');
  return { f, id: worker.id, cwd: worker.args.workspace, commit };
}

test('after a failed check the same worker corrects its own work', async t => {
  const { f, id, cwd, commit } = await rejected(t, { workers: { maxTotal: 10 } });
  const turns = f.turns();
  const wake = await f.answer({ workers: [{ session: id, task: 'Negative numbers must give 0.', doneWhen: 'accept.mjs passes' }] });
  assert.deepEqual(wake.workers.canContinue, [id]);
  assert.equal(f.workers().length, 1, 'no new worker and no new copy');
  assert.equal(f.sends.length, 1);
  assert.match(f.sends[0].message, /Negative numbers must give 0\.\nAccept when: accept\.mjs passes\nCommit the finished work/);
  assert.equal(f.turns(), turns + 2, 'the wake and the message');
  const [worker] = f.running();
  assert.deepEqual([worker.id, worker.turnCount, worker.args.workspace], [id, 2, cwd]);

  const fixed = f.deliver(worker, good);
  const next = await f.answer({ submit: fixed });
  const [, request] = f.events('worker-request');
  assert.deepEqual(next.messages.map(m => [m.kind, m.replyTo, f.delivery(m).session, f.delivery(m).turn, f.delivery(m).commit]),
    [['worker-finished', request.eventId, id, 2, fixed]]);
  assert.equal(next.workers.available, 8, 'a follow-up counts against maxTotal like a worker');
  assert.equal((await f.verify(worker, fixed)).outcome, 'passed');
  await f.pass();
  assert.deepEqual(f.events('verdict').map(e => [f.delivery(e).commit, f.delivery(e).outcome]), [[commit, 'failed'], [fixed, 'passed']]);
});

for (const point of ['worker-prepared', 'receipt', 'receipt, without its conversation', 'worker-launched', 'worker-reported']) {
  test('a hub that dies at ' + point + ' of a follow-up sends it once, charges it once and reports it once', async t => {
    const { f, id } = await rejected(t);
    const turns = f.turns();
    const die = () => { throw Error('killed'); };
    await f.settle({ workers: [{ session: id, task: 'fix it' }] });
    if (point.startsWith('receipt')) f.afterReceipt = () => { if (f.sends.length) die(); };
    await f.pass().catch(() => {});
    if (point === 'worker-reported') {
      await f.pass();
      f.deliver(f.running()[0], good);
    }
    await f.pass(at => { if (at === point) die(); }).catch(() => {});
    f.afterReceipt = () => {};
    if (point.endsWith('conversation')) f.lose(id);
    f.restart();
    t.mock.timers.tick(5000);
    await f.pass();
    await f.pass();
    if (f.running().length) f.deliver(f.running()[0], good);
    await f.pass();
    await f.pass();
    assert.equal(f.sends.length, 1);
    const reports = f.events('worker-finished').map(e => [f.delivery(e).turn, f.delivery(e).status, e.replyTo]);
    const [first, second] = f.events('worker-request');
    const status = point === 'worker-prepared' || point === 'worker-reported' ? 'completed' : 'interrupted';
    assert.deepEqual(reports, [[1, 'completed', first.eventId], [2, status, second.eventId]]);
    assert.equal(f.turns(), turns + 1 + 1 + 1, 'the wake that asked, the message and the wake that reads it');
  });
}

test('a worker the hub lost keeps its copy and can go on from there', async t => {
  const f = fixture(t);
  f.post('work');
  await f.answer({ workers: [{ task: 'write it' }] });
  const [{ id, args }] = f.running();
  f.restart();
  const wake = await f.answer({ workers: [{ session: id, task: 'The computer restarted. Finish.' }] });
  assert.equal(f.delivery(wake.messages[0]).status, 'interrupted');
  assert.deepEqual(wake.workers.canContinue, [id]);
  const [worker] = f.running();
  assert.deepEqual([worker.id, worker.turnCount, worker.args.workspace], [id, 2, args.workspace]);
  const commit = f.deliver(worker, good);
  await f.pass();
  assert.equal(f.delivery(f.events('worker-finished').at(-1)).commit, commit);
});

test('only an idle worker of the coordinator is offered', async t => {
  const f = fixture(t, { workers: { maxActive: 3, timeoutMs: 60000 } });
  f.post('work');
  await f.answer({ workers: [{ task: 'a' }, { task: 'b' }, { task: 'c' }] });
  const [a, b, c] = f.running();
  f.deliver(a, good);
  await f.pass();
  t.mock.timers.tick(61000);
  await f.pass();
  assert.deepEqual([b.status, c.status], ['cancelled', 'cancelled'], 'too slow');
  await f.pass();
  assert.deepEqual(f.state().active.workers.canContinue, [a.id]);
  const reasons = [];
  const parse = workers => parseDecision(JSON.stringify({ epoch: 1, context: 'x', workers }), 1, 1, why => reasons.push(why), f.state().active.workers);
  assert.ok(parse([{ session: a.id, task: 'go on' }, { task: 'new' }]));
  for (const session of [b.id, randomUUID(), '', null, 7]) assert.equal(parse([{ session, task: 'go on' }]), null);
  assert.equal(parse([{ session: a.id, task: 'one' }, { session: a.id, task: 'two' }]), null);
  assert.equal(new Set(reasons).size, 1);
  assert.match(reasons[0], /workers\.canContinue, once each/);
});

test('a follow-up that cannot start waits or is told, and is never charged twice', async t => {
  const { f, id } = await rejected(t);
  await f.settle({ workers: [{ session: id, task: 'fix it' }] });
  f.rackError = Error('Maximum concurrent sessions limit reached.');
  await f.pass();
  await f.pass();
  const turns = f.turns();
  t.mock.timers.tick(5000);
  await f.pass();
  assert.deepEqual([f.sends.length, f.turns()], [0, turns], 'one reservation for every attempt');
  // The operator was faster and is using the worker.
  f.sessions.get(id).status = 'running';
  t.mock.timers.tick(30000);
  await startWorkers(f.ctx, f.auth, f.grant, () => {});
  const report = f.events('worker-finished').at(-1);
  assert.deepEqual([f.delivery(report), report.replyTo], [{ session: null, status: 'not-started', reason: 'E_NOT_READY' }, f.events('worker-request')[1].eventId]);
  assert.equal(f.sends.length, 0);
});

test('a follow-up whose process never started is reported, and the next one still gets its own report', async t => {
  const { f, id } = await rejected(t);
  await f.settle({ workers: [{ session: id, task: 'fix it' }] });
  await f.pass();
  let killed = false;
  f.beforeProcess = () => { killed = true; throw Error('killed'); };
  await f.pass().catch(() => {});
  assert.ok(killed);
  f.beforeProcess = () => {};
  f.restart();
  t.mock.timers.tick(5000);
  await f.pass();
  const wake = await f.answer({ workers: [{ session: id, task: 'fix it now' }] });
  assert.deepEqual([f.delivery(wake.messages[0]).status, wake.workers.canContinue, f.sends.length], ['interrupted', [id], 1]);
  const commit = f.deliver(f.running()[0], good);
  await f.pass();
  await f.pass();
  const reports = f.events('worker-finished').map(e => [f.delivery(e).turn, f.delivery(e).status, e.replyTo]);
  const asked = f.events('worker-request').map(e => e.eventId);
  assert.deepEqual(reports, [[1, 'completed', asked[0]], [2, 'interrupted', asked[1]], [2, 'completed', asked[2]]]);
  assert.equal(f.delivery(f.events('worker-finished').at(-1)).commit, commit);
  assert.equal((await f.verify(f.sessions.get(id), commit)).outcome, 'passed');
  await f.pass();
  assert.deepEqual(f.events('verdict').map(e => [f.delivery(e).commit, f.delivery(e).outcome]).at(-1), [commit, 'passed']);
});

test('a worker that died before it said its id is not offered, and a full hub charges nothing', async t => {
  const f = fixture(t, { workers: { maxActive: 2 }, max: 2 });
  f.post('work');
  await f.answer({ workers: [{ task: 'a' }, { task: 'b' }] });
  const [a, b] = f.running();
  Object.assign(a, { status: 'failed', live: false });
  delete a.controller.adapter.conversationId;
  f.deliver(b, good);
  await f.pass();
  assert.deepEqual(f.state().active.workers.canContinue, [b.id]);
  await f.answer({});
  for (const id of ['x', 'y']) f.sessions.set(id, { id, status: 'running', controller: { isProcessLive: () => true } });
  const turns = f.turns();
  const send = () => f.auth.admit(f.grant, 'silka_internal_send', { operation: randomUUID(), sessionId: b.id, message: 'more' });
  assert.equal(JSON.parse((await send()).content[0].text).code, 'E_NOT_READY');
  assert.equal(f.turns(), turns);
  f.sessions.delete('x');
  assert.equal(JSON.parse((await send()).content[0].text).turn, 2);
});
