// What needs a person leaves the machine with a command of the operator (ADR-0040).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { installAuthority } from '../src/silka/hub-authority.mjs';
import { tellPerson } from '../src/silka/ensemble-notify.mjs';
import { statsText } from '../src/silka/ensemble-page.mjs';
import { bad, fixture, good, write } from './worker-fixture.mjs';

/** A command that keeps what it received and ends with the code in a file. */
function mailer(f) {
  const file = path.join(f.dir, 'mailer.mjs');
  const got = path.join(f.dir, 'got.jsonl');
  const code = path.join(f.dir, 'code');
  write(code, '0');
  write(file, `import fs from 'node:fs'; fs.appendFileSync(process.argv[2], fs.readFileSync(0, 'utf8') + '\\n'); process.exit(Number(fs.readFileSync(process.argv[3], 'utf8')));`);
  f.auth.notify = [process.execPath, file, got, code];
  return { code, got: () => fs.existsSync(got) ? fs.readFileSync(got, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [] };
}
/** The coordinator fails until a person is needed. */
async function block(f) {
  f.post('work');
  for (let i = 0; i < 3; i++) {
    await f.pass();
    Object.assign(f.sessions.get(f.state().active.sessionId), { status: 'failed', live: false, result: { exitCode: 1 } });
    await f.pass();
    f.tick(60 * 60000);
  }
}
const setup = t => Object.assign(fixture(t), { tick: ms => t.mock.timers.tick(ms) });

test('a notice reaches the command once, with what happened and where', async t => {
  const f = setup(t);
  const mail = mailer(f);
  assert.equal(tellPerson(f.ctx, f.auth, f.grant), undefined, 'nothing to say yet');
  await block(f);
  const [event] = f.events('needs-human');
  const sending = tellPerson(f.ctx, f.auth, f.grant);
  assert.equal(tellPerson(f.ctx, f.auth, f.grant), undefined, 'it is already on its way');
  await sending;
  assert.deepEqual(mail.got().map(n => [n.id, n.text, n.ensemble, n.runId]), [[event.eventId, event.text, 'Workers', f.row.rootRunId]]);
  f.restart();
  mailer(f);
  assert.equal(tellPerson(f.ctx, f.auth, f.grant), undefined, 'another hub does not say it again');
});

test('a command that fails is tried again later, also by another hub', async t => {
  const f = setup(t);
  let mail = mailer(f);
  write(mail.code, '1');
  await block(f);
  await tellPerson(f.ctx, f.auth, f.grant);
  assert.equal(tellPerson(f.ctx, f.auth, f.grant), undefined, 'not at once');
  f.tick(6 * 60000);
  f.restart();
  mail = mailer(f);
  await tellPerson(f.ctx, f.auth, f.grant);
  assert.equal(mail.got().length, 2);
  assert.equal(new Set(mail.got().map(n => n.id)).size, 1, 'the id says that it is the same one');
  assert.equal(f.auth.runs.wakes.untold(f.row), undefined);
});

test('a command that does not exist does not stop the hub, and without one the notice stays', async t => {
  const f = setup(t);
  await block(f);
  assert.equal(tellPerson(f.ctx, f.auth, f.grant), undefined);
  f.auth.notify = [path.join(f.dir, 'missing')];
  await tellPerson(f.ctx, f.auth, f.grant);
  assert.match(f.auth.runs.wakes.untold(f.row).text, /failed/);
});

test('the policy names a program and its arguments, or the hub does not start', t => {
  const f = setup(t);
  const policy = path.join(f.dir, 'policy.json');
  const { grants } = JSON.parse(fs.readFileSync(policy, 'utf8'));
  for (const notify of ['node mail.mjs', [], [''], [1]]) {
    write(policy, { grants, notify });
    assert.throws(() => installAuthority(f.ctx, policy), /notify has to be a command/);
  }
  write(policy, { grants, notify: ['node', 'mail.mjs'] });
  assert.deepEqual(installAuthority(f.ctx, policy).notify, ['node', 'mail.mjs']);
});

test('the measures count what the checks said and the turns that it took', async t => {
  const f = setup(t);
  f.post('build it');
  await f.answer({ workers: [{ task: 'A' }] });
  const [a] = f.running();
  await f.verify(a, f.deliver(a, bad));
  await f.pass();
  await f.answer({ workers: [{ session: a.id, task: 'Fix the lower limit' }] });
  const [again] = f.running();
  await f.verify(again, f.deliver(again, good));
  await f.pass();
  await f.pass();
  const [stats] = f.auth.runs.ensembleStats();
  assert.deepEqual(stats, { name: 'Workers', deliveries: 2, failedChecks: 1, accepted: 1, turns: 4, turnsPerAccepted: 4, toldPerson: 0, fromPerson: 1 });
  assert.match(statsText([stats]), /1 commits passed, 1 checks failed.*4 turns, 4 for each/);
});
