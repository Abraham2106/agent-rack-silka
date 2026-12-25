// The checks of a grant over real worktrees and the real verifier. Only the process that runs `silka verify` is replaced.
import assert from 'node:assert/strict';
import test from 'node:test';
import { startCheck, validPlan } from '../src/silka/ensemble-checks.mjs';
import { bad, fixture, good } from './worker-fixture.mjs';

const plan = { tests: ['accept.mjs', { file: 'page.test.mjs', needs: ['feature.mjs', 'page.mjs'] }], protect: ['accept.mjs'], minutes: 3 };

test('the hub checks what the coordinator submits, with the tests of the operator, one at a time', async t => {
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
  const next = () => startCheck(f.auth, f.grant, run);
  assert.equal(next(), undefined, 'nobody submitted it');

  await f.answer({ submit: [one, two] });
  const first = next();
  assert.equal(next(), undefined, 'one at a time');
  release();
  await first;
  await next();
  await f.pass();
  assert.deepEqual(asked.map(args => args.slice(1)), [[a.id, one], [b.id, two]].map(of => [...of, 'accept.mjs', '--protect', 'accept.mjs', '--minutes', '3']), 'the page does not exist yet');
  assert.deepEqual(f.events('verdict').map(f.delivery).map(v => [v.commit, v.outcome]), [[one, 'failed'], [two, 'passed']]);
  assert.equal(next(), undefined, 'each has its verdict');
});

test('a check that gives nothing is tried twice, and then it is for the operator', async t => {
  const f = fixture(t, { workers: { check: { tests: ['accept.mjs'] } } });
  f.post('build it');
  await f.answer({ workers: [{ task: 'A' }] });
  const commit = f.deliver(f.running()[0], good);
  await f.pass();
  await f.answer({ submit: commit });
  let runs = 0;
  const again = () => startCheck(f.auth, f.grant, async () => { runs += 1; });
  await again();
  assert.equal(again(), undefined, 'its verdict may be on the way');
  for (let i = 0; i < 3; i++) { t.mock.timers.tick(31000); await again(); }
  assert.equal(runs, 2);
  assert.equal(f.events('verdict').length, 0);
});

test('a plan that is not clear stops the hub', t => {
  assert.throws(() => fixture(t, { workers: { check: { tests: ['accept.mjs'], protect: ['test/'] } } }), /Invalid workers\.check.*without one at the end/);
});

test('only a grant with a clear plan starts checks', t => {
  const { auth, grant } = fixture(t);
  assert.equal(startCheck(auth, grant), undefined);
  assert.equal(validPlan(plan), true);
  for (const wrong of [null, [], {}, { tests: [] }, { tests: ['--minutes'] }, { tests: ['a.mjs'], minutes: 90 }, { tests: ['a.mjs'], protect: 'a' }, { tests: ['a.mjs'], shell: 'x' },
    { tests: ['a.test.ts'] }, { tests: ['a.mjs'], protect: ['test/'] }, { tests: ['../a.mjs'] }, { tests: [null] }, { tests: [{ file: 'a.mjs', needs: ['src/'] }] }, { tests: [{ file: 'a.mjs' }] }, { tests: [{ file: 'a.mjs', needs: ['b'], command: 'x' }] }]) assert.equal(validPlan(wrong), false, JSON.stringify(wrong));
});
