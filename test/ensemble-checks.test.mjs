// The checks of a grant over real worktrees and the real verifier. Most of them replace only the thread that runs it.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { checkInThread, startCheck, validPlan } from '../src/silka/ensemble-checks.mjs';
import { bad, fixture, good } from './worker-fixture.mjs';

const plan = { tests: ['accept.mjs', { file: 'page.test.mjs', needs: ['feature.mjs', 'page.mjs'] }], protect: ['accept.mjs'], minutes: 3 };

test('the hub checks each delivery when it arrives, with the tests of the operator, and as many at once as there is room for', async t => {
  const f = fixture(t, { workers: { maxActive: 2, check: plan } });
  f.post('build it');
  await f.answer({ workers: [{ name: 'a', task: 'A' }, { name: 'b', task: 'B' }] });
  const [a, b] = f.running();
  const [one, two] = [f.deliver(a, bad), f.deliver(b, good)];
  await f.pass();
  const asked = [];
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const run = async args => { asked.push(args); await gate; return f.verify(f.sessions.get(args[1]), args[2]); };
  const next = () => startCheck(f.auth, f.grant, run, 2);
  assert.equal(f.launches.filter(l => l.mode === 'read-only').length, 1, 'no turn only to ask for the check or to read half of the news');
  assert.deepEqual(f.events('verification-request').map(e => [e.source, e.text]), [[ 'hub', one], ['hub', two]]);
  const first = next();
  assert.equal(startCheck(f.auth, f.grant, run, 1), undefined, 'no room for another one');
  const second = next();
  assert.ok(second, 'the other delivery does not wait for the first');
  assert.equal(startCheck(f.auth, f.grant, run, 3), undefined, 'none twice');
  release();
  await Promise.all([first, second]);
  await f.pass();
  assert.deepEqual(asked.map(args => args.slice(1)), [[a.id, one], [b.id, two]].map(of => [...of, 'accept.mjs', '--protect', 'accept.mjs', '--minutes', '3']), 'the page does not exist yet');
  assert.deepEqual(f.events('verdict').map(f.delivery).map(v => [v.commit, v.outcome]), [[one, 'failed'], [two, 'passed']]);
  assert.equal(next(), undefined, 'each has its verdict');
  const { messages } = await f.settle({ note: 'read' });
  assert.deepEqual(messages.map(m => m.kind).sort(), ['verdict', 'verdict', 'worker-finished', 'worker-finished'], 'one turn reads each delivery with its verdict');
});

test('a check that gives nothing is tried twice, and then it is for the operator', async t => {
  const f = fixture(t, { workers: { check: { tests: ['accept.mjs'] } } });
  f.post('build it');
  await f.answer({ workers: [{ task: 'A' }] });
  const commit = f.deliver(f.running()[0], good);
  await f.pass();
  let runs = 0;
  const again = () => startCheck(f.auth, f.grant, async () => { runs += 1; });
  await again();
  assert.equal(again(), undefined, 'its verdict may be on the way');
  for (let i = 0; i < 3; i++) { t.mock.timers.tick(31000); await again(); }
  assert.equal(runs, 2);
  assert.deepEqual(f.events('verdict').map(f.delivery).map(v => [v.commit, v.outcome, v.reason]), [[commit, 'not_run', 'check-did-not-run']], 'the coordinator is told once');
});

test('finished work of a turn that ran out of time is checked, and what waits for it starts', async t => {
  const f = fixture(t, { workers: { maxActive: 2, timeoutMs: 5000, check: { tests: ['accept.mjs'] } } });
  f.post('build it');
  await f.answer({ workers: [{ name: 'a', task: 'A' }, { name: 'b', task: 'B', after: ['a'] }] });
  const [slow] = f.running();
  const commit = f.deliver(slow, good);
  Object.assign(slow, { status: 'running', live: true, result: undefined });
  await f.pass();
  t.mock.timers.tick(5001);
  await f.pass();
  await f.pass();
  assert.deepEqual(f.events('worker-finished').map(f.delivery).map(d => [d.reason, d.commit]), [['timeout', commit]]);
  await startCheck(f.auth, f.grant, async args => f.verify(f.sessions.get(args[1]), args[2]));
  await f.pass();
  assert.deepEqual(f.events('verdict').map(f.delivery).map(v => v.outcome), ['passed']);
  assert.equal(f.workers().length, 2);
});

test('the coordinator hears once that a commit it submitted got no verdict', async t => {
  const f = fixture(t, { workers: { check: { tests: ['accept.mjs'] } } });
  f.post('build it');
  await f.answer({ workers: [{ task: 'A' }] });
  const [a] = f.running();
  const commit = f.deliver(a, good);
  fs.writeFileSync(path.join(a.args.workspace, 'left.txt'), 'x');
  await f.pass();
  assert.equal(f.events('verification-request').length, 0, 'a worktree with loose files cannot be checked');
  await f.answer({ submit: commit });
  for (let i = 0; i < 4; i++) { await startCheck(f.auth, f.grant, async args => f.verify(a, args[2])); t.mock.timers.tick(31000); }
  assert.deepEqual(f.events('verdict').map(f.delivery).map(v => v.reason), ['check-did-not-run']);
  assert.equal((await f.settle({ note: 'read' })).workers.checking, undefined, 'no verdict is on its way');
});

test('a delivery that no test of the plan fits goes to the coordinator at once', async t => {
  const f = fixture(t, { workers: { check: { tests: [{ file: 'accept.mjs', needs: ['page.mjs'] }] } } });
  f.post('build it');
  await f.answer({ workers: [{ task: 'A' }] });
  f.deliver(f.running()[0], good);
  await f.pass();
  assert.equal(f.events('verification-request').length, 0);
  assert.deepEqual((await f.settle({ note: 'read' })).messages.map(m => m.kind), ['worker-finished']);
});

test('what waits for a part starts as soon as it passes, without a turn of the coordinator', async t => {
  const f = fixture(t, { workers: { maxActive: 2, check: { tests: ['accept.mjs'] } } });
  f.post('build it');
  await f.answer({ workers: [{ name: 'a', task: 'A' }, { name: 'b', task: 'B', after: ['a'] }] });
  f.deliver(f.running()[0], good);
  await f.pass();
  await startCheck(f.auth, f.grant, async args => f.verify(f.sessions.get(args[1]), args[2]));
  await f.pass();
  assert.equal(f.workers().length, 2);
});

test('the thread of the hub gives the verdict of the verifier, and none when the worker went on', async t => {
  const f = fixture(t, { workers: { maxActive: 2, check: { tests: ['accept.mjs'] } } });
  f.post('build it');
  await f.answer({ workers: [{ name: 'a', task: 'A' }, { name: 'b', task: 'B' }] });
  const [a, b] = f.running();
  const [one, two] = [f.deliver(a, good), f.deliver(b, bad)];
  await f.pass();
  const asked = [];
  const turns = new Map([[a.id, [1, 1]], [b.id, [1, 2]]]);
  const run = checkInThread({ sessionManager: { getSession: id => ({ getInfo: () => { asked.push(id); return { status: 'completed', turnCount: turns.get(id).shift() }; } }) } }, f.auth);
  let ticks = 0;
  const free = setInterval(() => { ticks += 1; }, 5);
  await Promise.all([startCheck(f.auth, f.grant, run, 2), startCheck(f.auth, f.grant, run, 2)]);
  clearInterval(free);
  await f.pass();
  assert.deepEqual(f.events('verdict').map(f.delivery).map(v => [v.commit, v.outcome]), [[one, 'passed']], 'another turn of b began while its commit was checked');
  assert.deepEqual(asked.toSorted(), [a.id, a.id, b.id, b.id].toSorted(), 'the hub is asked before and after');
  assert.ok(two && ticks > 20, 'the hub attends the others meanwhile');
});

test('a plan that is not clear stops the hub', t => {
  assert.throws(() => fixture(t, { workers: { check: { tests: ['accept.mjs'], protect: ['test/'] } } }), /Invalid workers\.check.*without one at the end/);
});

test('only a grant with a clear plan starts checks', t => {
  const { auth, grant } = fixture(t);
  assert.equal(startCheck(auth, grant, async () => {}), undefined);
  assert.equal(validPlan(plan), true);
  for (const wrong of [null, [], {}, { tests: [] }, { tests: ['--minutes'] }, { tests: ['a.mjs'], minutes: 90 }, { tests: ['a.mjs'], protect: 'a' }, { tests: ['a.mjs'], shell: 'x' },
    { tests: ['a.test.ts'] }, { tests: ['a.mjs'], protect: ['test/'] }, { tests: ['../a.mjs'] }, { tests: [null] }, { tests: [{ file: 'a.mjs', needs: ['src/'] }] }, { tests: [{ file: 'a.mjs' }] }, { tests: [{ file: 'a.mjs', needs: ['b'], command: 'x' }] }]) assert.equal(validPlan(wrong), false, JSON.stringify(wrong));
});
