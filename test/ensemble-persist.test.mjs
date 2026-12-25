// A team that has to go on until one commit passes every check of the operator (ADR-0035, `persist`).
import assert from 'node:assert/strict';
import test from 'node:test';
import { startCheck } from '../src/silka/ensemble-checks.mjs';
import { bad, fixture, good } from './worker-fixture.mjs';

const setup = (t, extra = {}) => fixture(t, { workers: { check: { tests: ['accept.mjs'] } }, coordinator: { persist: true, maxAttempts: 2, ...extra } });
const check = f => startCheck(f.auth, f.grant, async args => f.verify(f.sessions.get(args[1]), args[2]));
const crash = f => Object.assign(f.sessions.get(f.state().active.sessionId), { status: 'failed', live: false, result: { exitCode: 1 }, summary: 'network error' });

test('a coordinator that keeps failing tells a person once and goes on when the cause is gone', async t => {
  const f = setup(t);
  f.post('work');
  for (let i = 0; i < 6; i++) {
    await f.pass();
    crash(f);
    await f.pass();
    assert.equal(f.state().blocked, undefined);
    if (i === 2) assert.match(f.auth.runs.wakes.state(f.row), /^failing: failed, next try at /);
    t.mock.timers.tick(60 * 60000);
  }
  assert.equal(f.events('needs-human').length, 1);
  const { messages } = await f.settle({ note: 'back' });
  assert.deepEqual(messages.map(m => m.text), ['work'], 'nothing was lost');
  await f.pass();
  await f.pass();
  assert.equal(f.state().failing, undefined);
});

test('what the operator refused still stops it', async t => {
  const f = setup(t);
  f.post('work');
  await f.pass();
  t.mock.timers.tick(2 * 86400000); // The grant expired.
  crash(f);
  await f.pass();
  t.mock.timers.tick(5000);
  await f.pass();
  assert.equal(f.state().blocked, 'E_BUDGET_EXHAUSTED');
});

test('it is woken while the goal is not reached, and rests when one commit passed every check', async t => {
  const f = setup(t);
  f.post('build it');
  await f.answer({ note: 'I give up' });
  const first = await f.settle({ workers: [{ task: 'A' }] });
  assert.deepEqual([first.messages, first.goal], [[], { reached: false, tests: ['accept.mjs'] }], 'woken at once');
  await f.pass();
  await f.pass();
  const [a] = f.running();
  await f.pass();
  assert.equal(f.state().active, undefined, 'a worker is running, so nobody has to be woken');

  f.deliver(a, bad);
  await f.pass();
  await check(f);
  await f.answer({ note: 'it failed and I stop' });
  await f.settle({ note: 'still nothing' });
  await f.pass();
  for (let i = 0; i < 3; i++) await f.pass();
  assert.equal(f.state().active, undefined, 'the next time it waits longer');
  t.mock.timers.tick(5 * 60000 + 1);
  await f.answer({ workers: [{ task: 'fix', session: a.id }] });

  const commit = f.deliver(f.running()[0], good);
  await f.pass();
  await check(f);
  await f.pass();
  assert.deepEqual(f.events('goal-reached').map(e => e.text), [commit]);
  const last = await f.settle({ finished: true });
  assert.equal(last.messages.length, 2, 'the delivery and its verdict');
  await f.pass();
  await f.pass();
  t.mock.timers.tick(5 * 3600000);
  for (let i = 0; i < 3; i++) await f.pass();
  assert.equal(f.state().active, undefined);
});

test('it does not end before its coordinator heard the verdict, and a correction takes the place of what passed', async t => {
  const f = setup(t);
  f.post('build it');
  await f.settle({ workers: [{ task: 'A' }] });
  await f.pass();
  await f.pass();
  const [a] = f.running();
  const first = f.deliver(a, good);
  await f.pass();
  await check(f);
  await f.pass();
  assert.deepEqual([f.state().reached, f.state().settled], [first, undefined], 'it only passed what the tests cover');
  await f.answer({ workers: [{ task: 'n can be a text too', session: a.id }] });
  assert.equal(f.state().settled, undefined);
  const second = f.deliver(f.running()[0], { 'feature.mjs': good['feature.mjs'].replace('Math.max(0, n)', 'Math.max(0, Number(n))') });
  await f.pass();
  await check(f);
  await f.settle({ finished: true });
  for (let i = 0; i < 3; i++) await f.pass();
  assert.deepEqual(f.events('goal-reached').map(e => e.text), [first, second]);
  assert.deepEqual(f.events('goal-settled').map(e => e.text), [second]);
  f.post('one more thing');
  await f.pass();
  assert.equal(f.state().settled, undefined, 'somebody wrote, so it is not at rest');
});

test('a defect that its coordinator only wrote down does not end it', async t => {
  const f = setup(t);
  f.post('build it');
  await f.answer({ workers: [{ task: 'A' }] });
  const [a] = f.running();
  const first = f.deliver(a, good);
  await f.pass();
  await check(f);
  await f.pass();
  await f.answer({ note: 'the review found a defect' });
  assert.equal(f.state().settled, undefined, 'silence is not the end');
  const again = await f.answer({ workers: [{ task: 'n can be a text too', session: a.id }] });
  assert.deepEqual([again.messages, again.goal.reached], [[], first], 'it is asked once more');
  const second = f.deliver(f.running()[0], { 'feature.mjs': good['feature.mjs'].replace('Math.max(0, n)', 'Math.max(0, Number(n))') });
  await f.pass();
  await check(f);
  await f.pass();
  await f.answer({ finished: true });
  await f.pass();
  assert.deepEqual(f.events('goal-settled').map(e => e.text), [second], 'its word is enough');
  f.post('and this?');
  await f.answer({ note: 'an answer' });
  for (let i = 0; i < 3; i++) await f.pass();
  assert.equal(f.state().settled, second);
  assert.equal(f.state().active, undefined);
});

test('a coordinator that says nothing twice ends it, and cannot finish what is not reached', async t => {
  const f = setup(t);
  f.post('build it');
  await f.answer({ finished: true });
  await f.answer({ workers: [{ task: 'A' }] });
  const commit = f.deliver(f.running()[0], good);
  await f.pass();
  await check(f);
  await f.pass();
  await f.answer({ note: 'fine' });
  assert.equal(f.state().settled, undefined);
  await f.answer({ note: 'still fine' });
  for (let i = 0; i < 3; i++) await f.pass();
  assert.deepEqual(f.events('goal-settled').map(e => e.text), [commit]);
});

test('a hub does not start with persist and no checks', t => {
  assert.throws(() => fixture(t, { coordinator: { persist: true } }), /workers\.check/);
});
