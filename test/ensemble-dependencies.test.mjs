// Tasks that wait for others. Git, the journal and the checks are real; only Rack is simulated. See worker-fixture.mjs.
import assert from 'node:assert/strict';
import test from 'node:test';
import { parseDecision } from '../src/silka/runs/wake-store.mjs';
import { bad, fixture, good } from './worker-fixture.mjs';

const prompts = f => f.workers().map(w => /one part of a larger work:\n(.*)/.exec(w.prompt)[1]);

test('a task starts by itself once the tasks it names passed, and gets their commits', async t => {
  const f = fixture(t, { workers: { maxActive: 2 } });
  f.post('work');
  await f.answer({ workers: [{ name: 'limit', task: 'write limit' }, { name: 'page', task: 'write the page', after: ['limit'] }] });
  assert.deepEqual(prompts(f), ['write limit'], 'there was a free place and it still waits');
  const [a] = f.running();
  const wrong = f.deliver(a, bad);
  const wake = await f.answer({ submit: wrong });
  assert.deepEqual(wake.workers.open.map(o => [o.name, o.waitsFor]), [['page', ['limit']]]);
  assert.deepEqual(wake.workers.named, { limit: 'delivered', page: 'waiting' });
  await f.pass();
  assert.equal(f.workers().length, 1, 'a delivery is not enough');
  assert.equal((await f.verify(a, wrong)).outcome, 'failed');

  // The correction has no name of its own. The name stays with the worker.
  const failed = await f.answer({ workers: [{ task: 'fix the lower limit', session: a.id }] });
  assert.equal(failed.workers.named.limit, 'failed');
  const map = f.auth.runs.ensembleMaps();
  assert.deepEqual(map[0].tasks.map(x => [x.name, x.state, x.after]), [['limit', 'continued', []], ['page', 'blocked', ['limit']], [null, 'running', []]]);
  assert.deepEqual(map[0].tasks[1].waits, ['limit']);
  assert.deepEqual(map[0].parts.map(p => [p.key, p.after, p.attempts.map(x => [x.state, x.outcome])]), [['limit', [], [['continued', 'failed'], ['running', null]]], ['page', ['limit'], [['blocked', null]]]],
    'a correction is another attempt at the same part');
  const right = f.deliver(f.running()[0], good);
  await f.answer({ submit: right });
  assert.equal((await f.verify(f.sessions.get(a.id), right)).outcome, 'passed');

  // A hub that starts now reads all of it from the disk.
  f.restart();
  await f.pass();
  assert.deepEqual(prompts(f), ['write limit', 'write the page']);
  assert.deepEqual(f.auth.runs.ensembleMaps()[0].tasks[1].waits, [], 'it builds on it and no longer waits');
  assert.ok(f.workers()[1].prompt.includes(`git merge --no-edit ${right}  (limit)`));
  const [page] = f.running();
  f.git(page.args.workspace, 'merge', '--no-edit', right);
  assert.equal(f.git(page.args.workspace, 'rev-parse', 'HEAD'), right, 'the commit is there to merge');
  await f.pass();
  assert.equal(f.workers().length, 2);
});

test('a task whose work never passes does not keep anybody waiting', async t => {
  const f = fixture(t, { workers: { maxActive: 1 } });
  f.post('work');
  await f.answer({ workers: [{ name: 'a', task: 'write a' }, { name: 'b', task: 'write b', after: ['a'] }, { name: 'c', task: 'write c' }] });
  const [a] = f.running();
  assert.deepEqual(prompts(f), ['write a']);
  f.deliver(a);
  await f.pass();
  assert.deepEqual(prompts(f), ['write a', 'write c'], 'the one that waits does not hold the place of the next');
  f.deliver(f.running()[0]);
  await f.answer({});
  assert.equal(f.state().rejected, undefined, 'c was still open when this turn began');
  // Now doing nothing would leave b waiting for ever, so that answer is not accepted.
  await f.answer({});
  assert.match(f.state().rejected, /a task with waitsFor does not start alone/);
  t.mock.timers.tick(2000);
  await f.answer({ drop: ['b'], note: 'a cannot be done' });
  assert.deepEqual(f.state().requests.map(r => r.state), ['launched', 'refused', 'launched']);
  assert.deepEqual(f.events('dropped').map(e => e.text), ['b']);
  // The name is free again, and the last task with a name is the one that counts.
  f.post('try again');
  await f.answer({ workers: [{ name: 'a', task: 'write a better' }] });
  assert.equal(prompts(f).at(-1), 'write a better');
});

test('the last turn does not wait for a task that waits itself', async t => {
  const f = fixture(t, { spec: { maxTurns: 5 }, workers: { maxActive: 1 } });
  f.post('work');
  await f.answer({ workers: [{ name: 'a', task: 'write a' }, { name: 'b', task: 'write b', after: ['a'] }] });
  f.deliver(f.running()[0]);
  await f.answer({ note: 'nothing was delivered', wakeAt: new Date(Date.now() + 120000).toISOString() });
  f.post('and now?');
  await f.answer({ note: 'one more' });
  f.post('and now?');
  await f.pass();
  assert.ok(f.state().active, 'the coordinator answers with its last turn');
});

test('names and waits are checked before anything is asked for', () => {
  const offer = { available: 9, open: [{ request: 'r1', name: 'busy', task: 'x' }, { request: 'r2', name: 'later', task: 'y', waitsFor: ['busy'] }], named: { busy: 'running', later: 'waiting', done: 'passed' } };
  const says = more => { let reason = 'accepted'; parseDecision(JSON.stringify({ epoch: 1, context: 'x', ...more }), 1, 1, why => { reason = why; }, offer); return reason; };
  const ask = (...workers) => says({ workers: workers.map(w => ({ task: 'a', ...w })) });
  assert.equal(ask({ name: 'one' }, { name: 'two', after: ['one', 'done', 'busy'] }), 'accepted');
  assert.equal(ask(...Array.from({ length: 9 }, (_, i) => ({ name: 'p' + i, ...(i === 8 ? { after: ['p0', 'p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7', 'done'] } : {}) }))), 'accepted', 'one task can join all the others');
  assert.equal(ask({ name: 'done' }), 'accepted', 'a finished task may be asked for again');
  assert.equal(ask({ name: '01-invoices' }), 'accepted', 'a folder of the task is a good name');
  assert.match(ask({ name: 'busy' }), /belongs to an open task/);
  assert.match(ask({ name: 'one', after: ['two'] }, { name: 'two', after: ['one'] }), /earlier tasks/);
  for (const after of [['nobody'], [], 'done', [1], Array(2).fill('done')]) assert.match(ask({ after }), /earlier tasks/);
  for (const name of ['', 'Two', 'a b', '-a', 'a'.repeat(41), 'coordinator', 'worker', 5]) assert.match(ask({ name }), /name must be/);
  assert.match(ask({ name: 'one' }, { name: 'one' }), /once in the list/);
  assert.equal(says({ drop: ['later'], note: 'x' }), 'accepted');
  assert.equal(says({ drop: ['r2'], note: 'x' }), 'accepted');
  for (const drop of [['busy'], ['done'], 'later', [null]]) assert.match(says({ drop }), /waitsFor/);
});
