// No turn of the coordinator is lost to a limit. Git and the journal are real; only Rack is simulated. See worker-fixture.mjs.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import { fixture } from './worker-fixture.mjs';

const long = (word, n) => (word + ' ').repeat(Math.ceil(n / (word.length + 1))).trim();
const data = launch => JSON.parse(launch.prompt.split('\n').at(-1));

test('a long answer is used whole, and its worker can read what its prompt could not hold', async t => {
  const f = fixture(t);
  f.post('work');
  const task = 'write the module\n' + long('detail', 20000) + '\nthe last rule';
  const doneWhen = long('check', 5000) + ' the last check';
  const context = long('plan', 9000);
  const note = long('note', 5000);
  await f.answer({ context, note, workers: [{ task, doneWhen }, { task: 'a short one' }] });
  assert.equal(f.state().rejected, undefined);
  assert.equal(f.state().context, context, 'stored whole');
  assert.equal(f.events('note').at(-1).text, note);
  assert.equal(f.workers().length, 2);

  const [worker, other] = f.workers();
  assert.match(worker.prompt, /\[truncated: 7500 of \d+ characters shown; before you start, read all of it with: node "/);
  assert.doesNotMatch(other.prompt, /truncated/);
  // The command that the prompt gives, run as the worker would.
  const [, cli, id] = /read all of it with: node "([^"]+)" open ([-\w]+)/.exec(worker.prompt);
  const { view } = JSON.parse(execFileSync(process.execPath, [cli, 'open', id], { cwd: worker.workspace, encoding: 'utf8',
    env: { ...process.env, SILKA_AGENT: worker.agent } }));
  assert.equal(view.text, task + '\nAccept when: ' + doneWhen);
});

test('an answer that cannot be used comes back to be corrected', async t => {
  const f = fixture(t);
  f.post('work');
  const sent = { context: 'my plan', workers: [{ task: 'write it with password=hunter2hunter2' }], verified: true };
  const first = await f.answer(sent);
  assert.equal(first.previousAnswer, undefined);
  assert.equal(f.state().rejected, 'the answer contains something that looks like a secret');
  assert.doesNotMatch(JSON.stringify(f.state()), /hunter2hunter2/, 'a secret is not stored either');
  t.mock.timers.tick(1001);

  const plan = { ...sent, workers: [{ task: long('step', 6000) + ' and the end' }] };
  const second = await f.answer(plan);
  assert.match(second.previousAnswer, /my plan/);
  t.mock.timers.tick(2001);

  const third = await f.answer({ context: 'my plan', workers: plan.workers });
  assert.equal(third.rejected, 'unknown field "verified"');
  assert.deepEqual(JSON.parse(third.previousAnswer).workers, plan.workers, 'nothing of it has to be thought again');
  assert.equal(f.workers().length, 1);
  assert.deepEqual([f.state().rejected, f.state().answer], [undefined, undefined]);
});

test('a returned answer leaves the prompt within its bound', async t => {
  const f = fixture(t);
  f.post('"'.repeat(12000));
  await f.answer({ context: '"\\'.repeat(10000), verified: true });
  t.mock.timers.tick(1001);
  await f.pass();
  const { active } = f.state();
  const launch = [...f.sessions.values()].find(s => s.id === active.sessionId).args;
  assert.ok(JSON.stringify(launch.prompt).length < 24000, 'escaped prompt has ' + JSON.stringify(launch.prompt).length);
  assert.match(data(launch).previousAnswer, /truncated: \d+ of 4\d{4} characters shown/);
  assert.equal(JSON.parse(f.state().answer).context.length, 20000, 'and it is stored whole');
});
