// What the coordinator learns when a worker ends or the operator checks it. Rack is simulated; see worker-fixture.mjs.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { recordedTurn } from '../src/silka/ensemble-workers.mjs';
import { createPersistentRuns } from '../src/silka/persistent-runs.mjs';
import { verifySession } from '../src/silka/verifier.mjs';
import { bad, fixture, good, write } from './worker-fixture.mjs';

test('a delivery can be checked after the hub forgot its session', async t => {
  const f = fixture(t);
  f.post('work');
  await f.answer({ workers: [{ task: 'a' }, { task: 'b' }] });
  const [a, b] = f.running();
  const commit = f.deliver(a, good);
  await f.pass();
  f.restart();
  const recorded = (session, sha) => recordedTurn(f.grant.project, session.id, sha);
  assert.deepEqual(recorded(a, commit), { status: 'completed', turnCount: 1, exitCode: 0 });
  assert.equal(recorded(a, '0'.repeat(40)), null, 'only the commit it delivered');
  await f.pass();
  assert.equal(recorded(b, f.git(b.args.workspace, 'rev-parse', 'HEAD')), null, 'an interrupted turn delivered nothing');
  assert.equal((await verifySession(f.shared, [f.grant.project, a.id, commit, 'accept.mjs'], async () => recorded(a, commit))).outcome, 'passed');
  await f.pass();
  assert.deepEqual(f.events('verdict').map(e => [f.delivery(e).session, f.delivery(e).outcome]), [[a.id, 'passed']]);
});

test('a delivery that changes its own check is told, a wrong command of the operator is not', async t => {
  const f = fixture(t);
  f.post('work');
  await f.answer({ workers: [{ task: 'a' }] });
  const [a] = f.running();
  const commit = f.deliver(a, { ...good, 'accept.mjs': 'export {};\n' });
  await f.pass();
  assert.equal((await verifySession(f.shared, [f.grant.project, a.id, commit, 'typo.mjs'], async () => a.getInfo())).reason, 'missing-test');
  await f.pass();
  assert.equal(f.events('verdict').length, 0);
  assert.equal((await f.verify(a, commit)).reason, 'needs-human-review');
  await f.pass();
  assert.deepEqual(f.events('verdict').map(f.delivery), [{ session: a.id, turn: 1, commit, outcome: 'not_run', reason: 'needs-human-review' }]);
});

test('a check that ran out of time wakes the coordinator with the test that did not end, and a later one replaces it', async t => {
  const f = fixture(t);
  f.post('work');
  await f.answer({ workers: [{ task: 'a' }] });
  const [a] = f.running();
  const commit = f.deliver(a, good);
  await f.pass();
  const passed = await f.verify(a, commit);
  const failures = [{ file: 'accept.mjs', test: 'limit', error: 'did not end before the time of the check did' }];
  const record = path.join(f.shared, f.grant.project, 'verification', a.id + '.json');
  write(record, { ...passed, ref: randomUUID(), outcome: 'not_run', reason: 'timeout', failures });
  await f.pass();
  assert.deepEqual(f.events('verdict').map(f.delivery), [{ session: a.id, turn: 1, commit, outcome: 'not_run', reason: 'timeout', failures }]);
  assert.ok(f.state().active, 'it wakes');
  write(record, passed);
  await f.pass();
  assert.equal(f.delivery(f.events('verdict').at(-1)).outcome, 'passed');
});

test('a turn Rack failed carries its error, never the words of the turn before', async t => {
  const f = fixture(t);
  f.post('work');
  await f.answer({ workers: [{ task: 'a' }] });
  const [a] = f.running();
  f.deliver(a, good, 'first answer');
  await f.pass();
  Object.assign(a, { status: 'running', turnCount: 2 });
  await f.pass();
  Object.assign(a, { status: 'failed', error: 'Agent execution timed out after 600 seconds.' });
  await f.pass();
  const last = f.delivery(f.events('worker-finished').at(-1));
  assert.deepEqual([last.turn, last.status, last.reason, last.claims], [2, 'failed', 'Agent execution timed out after 600 seconds.', undefined]);
});

test('a receipt a client recorded for a reported worker does not wake twice', async t => {
  const f = fixture(t);
  f.post('work');
  await f.answer({ workers: [{ task: 'a' }] });
  const [a] = f.running();
  f.deliver(a, good);
  await f.answer({ note: 'read' });
  const client = createPersistentRuns({ directory: path.join(process.env.SILKA_CONFIG_DIR, 'persistent-runs'), authorize: () => {}, actor: 'owner',
    observe: async (_project, sessionId) => ({ sessionId, status: 'completed', turn: 1, evidence: { observed: { exitCode: 0 } } }) });
  const receipt = sessionId => client.observe({ runId: f.row.rootRunId, projectSessionId: f.grant.project, sessionId, turn: 1 });
  await receipt(a.id);
  assert.equal(f.auth.runs.wakes.prepare(f.row).active, undefined);
  await receipt(randomUUID());
  assert.equal(f.auth.runs.wakes.prepare(f.row).active.messages.length, 1, 'a session the hub does not report still wakes');
});

test('uncommitted work and a failed exit are visible, and never look like a delivery', async t => {
  const f = fixture(t);
  f.post('work');
  await f.answer({ workers: [{ task: 'a' }] });
  const [a] = f.running();
  write(path.join(a.args.workspace, 'half.txt'), 'half');
  Object.assign(a, { status: 'completed', live: false, result: { exitCode: 7 }, summary: 'done' });
  await f.pass();
  const seen = f.delivery(f.events('worker-finished')[0]);
  assert.deepEqual([seen.status, seen.reason, seen.commit, seen.uncommitted, seen.files], ['failed', 'exit code 7', null, true, ['half.txt']]);
});

const out = session => Object.assign(session, { status: 'completed', live: false, result: { exitCode: 1 }, summary: 'Free usage limit reached. Connect a provider to keep going.' });

test('while the account of the coordinator is out of usage no worker starts, and what stopped goes on by itself', async t => {
  const f = fixture(t, { workers: { maxActive: 1 } });
  f.post('work');
  await f.answer({ workers: [{ task: 'a' }, { task: 'b' }] });
  const [a] = f.running();
  f.post('more');
  await f.pass();
  out(f.sessions.get(f.state().active.sessionId));
  await f.pass();
  out(a);
  await f.pass();
  assert.deepEqual([f.running().length, f.workers().length], [0, 1]);
  assert.equal(f.delivery(f.events('worker-finished')[0]).reason, 'exit code 1, its account is out of usage');
  t.mock.timers.tick(5 * 60000);
  await f.pass();
  assert.equal(f.running().length, 1);
});

test('workers whose account is empty wait and go on where they were, without a turn of the coordinator', async t => {
  const f = fixture(t, { workers: { maxActive: 3, maxTotal: 3 } });
  f.post('work');
  await f.answer({ workers: [{ name: 'a', task: 'A' }, { name: 'b', task: 'B' }, { name: 'c', task: 'C' }] });
  const three = f.running();
  write(path.join(three[0].args.workspace, 'half.txt'), 'half');
  const wakes = () => f.launches.length - f.workers().length;
  const before = [wakes(), f.turns()];
  three.forEach(out);
  for (let i = 0; i < 4; i++) await f.pass();
  assert.deepEqual([wakes(), f.turns()], before, 'waiting costs nothing');
  assert.match(f.auth.runs.wakes.state(f.row), /^workers out of usage, next try at /);

  // Still empty: one try finds out for all of them, and the next wait is longer.
  t.mock.timers.tick(5 * 60000 + 1);
  await f.pass();
  await f.pass();
  assert.equal(f.running().length, 1);
  t.mock.timers.tick(20000);
  out(f.running()[0]);
  await f.pass();
  t.mock.timers.tick(6 * 60000);
  await f.pass();
  assert.equal(f.running().length, 0);
  assert.equal(f.turns(), before[1] + 1);

  // It is back: once the first one works, the others start.
  t.mock.timers.tick(5 * 60000);
  await f.pass();
  const [first] = f.running();
  t.mock.timers.tick(91000);
  await f.pass();
  assert.equal(f.running().length, 3);
  assert.deepEqual(new Set(f.running().map(s => s.id)), new Set(three.map(s => s.id)), 'the same conversations and copies');
  assert.match(f.sends.at(-1).message, /no usage left/);
  const commit = f.deliver(first, good);
  await f.pass();
  await f.pass();
  assert.equal(f.state().dry, undefined);
  const { workers } = await f.settle({ note: 'ok' });
  assert.deepEqual([workers.available, workers.open.length, workers.outOfUsageUntil], [0, 2, undefined], 'a new try is not a new worker');
  assert.equal(f.delivery(f.events('worker-finished').at(-1)).commit, commit);
});

test('an empty account loses no work when nobody can continue the conversation, and the operator can end the wait', async t => {
  const f = fixture(t);
  f.post('work');
  await f.answer({ workers: [{ task: 'A' }] });
  const [a] = f.running();
  write(path.join(a.args.workspace, 'half.txt'), 'half');
  const { controller } = a;
  controller.adapter = {};
  out(a);
  await f.pass();
  const { kept } = f.delivery(f.events('worker-finished')[0]);
  assert.equal(f.running().length, 0);
  f.auth.runs.wakes.unblock(f.row);
  await f.pass();
  const [next] = f.running();
  assert.notEqual(next.id, a.id);
  assert.ok(next.args.prompt.includes('git merge --no-edit ' + kept));
});

test('a worker the operator started is reported on every turn it ends, and history stays silent', async t => {
  const f = fixture(t, { workers: null });
  const entry = extra => ({ workspace: 'shared-project', root: path.join(f.dir, 'repo'), agent: 'claude', access: 'read-only', status: 'running', ...extra });
  const file = path.join(f.shared, f.grant.project + '.json');
  write(file, { version: 1, entries: { old: entry({ sessionId: randomUUID() }) } });
  await f.pass();
  assert.equal(f.events('worker-finished').length, 0);
  const session = { id: randomUUID(), status: 'running', turnCount: 1, args: { mode: 'read-only', prompt: '' }, controller: { isProcessLive: () => false },
    getInfo: () => ({ sessionId: session.id, status: session.status, turnCount: session.turnCount, summary: 'text' }) };
  f.sessions.set(session.id, session);
  write(file, { version: 1, entries: { spawned: entry({ sessionId: session.id }) } });
  await f.pass();
  assert.equal(f.events('worker-finished').length, 0);
  session.status = 'completed';
  await f.pass();
  await f.pass();
  assert.deepEqual(f.events('worker-finished').map(e => [f.delivery(e).turn, e.replyTo]), [[1, undefined]]);
  Object.assign(session, { status: 'running', turnCount: 2 });
  await f.pass();
  session.status = 'completed';
  await f.pass();
  assert.deepEqual(f.events('worker-finished').map(e => f.delivery(e).turn), [1, 2]);
});

test('a later attempt that removes a pass is told, one that never ran is not', async t => {
  const f = fixture(t);
  f.post('work');
  await f.answer({ workers: [{ task: 'a' }] });
  const [a] = f.running();
  const commit = f.deliver(a, good);
  await f.pass();
  await f.verify(a, commit);
  await f.pass();
  const file = path.join(f.shared, f.grant.project, 'verification', a.id + '.json');
  const passed = JSON.parse(fs.readFileSync(file, 'utf8'));
  const { finishedAt: _finishedAt, ...pending } = { ...passed, ref: randomUUID(), outcome: 'not_run' };
  write(file, pending);
  await f.pass();
  assert.equal(f.events('verdict').length, 1, 'a check in progress says nothing');
  write(file, { ...pending, reason: 'missing-test', finishedAt: new Date().toISOString() });
  await f.pass();
  await f.pass();
  write(file, { ...pending, ref: randomUUID(), reason: 'missing-test' });
  await f.pass();
  assert.deepEqual(f.events('verdict').map(e => f.delivery(e).outcome), ['passed', 'withdrawn']);
});

test('a check stays with the turn and the commit it names', async t => {
  const f = fixture(t);
  f.post('work');
  await f.answer({ workers: [{ task: 'a' }] });
  const [a] = f.running();
  const first = f.deliver(a, { ...good, 'accept.mjs': 'export {};\n' });
  await f.pass();
  await f.verify(a, first);
  await f.pass();
  Object.assign(a, { status: 'running', turnCount: 2 });
  await f.pass();
  const second = f.deliver(a, bad);
  await f.pass();
  await f.answer({ submit: second });
  assert.equal(f.events('verdict').length, 1, 'the old rejection says nothing about the second turn');
  assert.deepEqual(f.auth.runs.wakes.workers.summary(f.row).unverified, [second]);
});

test('a pass counts for the commit it names, also when the worktree is already gone', async t => {
  const f = fixture(t);
  f.post('work');
  await f.answer({ workers: [{ task: 'a' }] });
  const [a] = f.running();
  const cwd = a.args.workspace;
  write(path.join(cwd, 'feature.mjs'), good['feature.mjs']);
  f.deliver(a);
  await f.pass();
  // The worker left its work uncommitted and the operator commits it.
  f.git(cwd, 'add', '.');
  f.git(cwd, 'commit', '-qm', 'by the operator');
  const commit = f.git(cwd, 'rev-parse', 'HEAD');
  assert.equal((await f.verify(a, commit)).outcome, 'passed');
  fs.rmSync(cwd, { recursive: true, force: true });
  await f.answer({ submit: commit });
  await f.pass();
  assert.deepEqual(f.events('verdict').map(e => [f.delivery(e).commit, f.delivery(e).outcome]), [[commit, 'passed']]);
  assert.deepEqual(f.auth.runs.wakes.workers.summary(f.row).unverified, []);
});

test('a turn the operator added is reported even when the hub dies at once', async t => {
  const f = fixture(t);
  f.post('work');
  await f.answer({ workers: [{ task: 'a' }] });
  const [a] = f.running();
  f.deliver(a, good);
  await f.pass();
  await f.auth.admit(f.grant, 'silka_internal_send', { operation: randomUUID(), sessionId: a.id, message: 'go on' });
  f.restart();
  await f.pass();
  const [first, second] = f.events('worker-finished');
  assert.deepEqual([f.delivery(second).turn, f.delivery(second).status, second.replyTo], [2, 'interrupted', first.replyTo]);
});

test('an unread receipt of a session older than the watch still wakes', async t => {
  const f = fixture(t);
  const old = randomUUID();
  write(path.join(f.shared, f.grant.project + '.json'), { version: 1, entries: { old: { sessionId: old } } });
  await createPersistentRuns({ directory: path.join(process.env.SILKA_CONFIG_DIR, 'persistent-runs'), authorize: () => {}, actor: 'owner',
    observe: async (_project, sessionId) => ({ sessionId, status: 'completed', turn: 1 }) })
    .observe({ runId: f.row.rootRunId, projectSessionId: f.grant.project, sessionId: old, turn: 1 });
  await f.pass();
  assert.equal(f.state().active.messages[0].source, 'runtime');
});

test('a delivery that ends the process of its tests wakes the coordinator', async t => {
  const f = fixture(t);
  f.post('work');
  await f.answer({ workers: [{ task: 'a' }] });
  const [a] = f.running();
  const commit = f.deliver(a, { ...good, 'feature.mjs': 'process.exit(0);\n' + good['feature.mjs'] });
  await f.pass();
  await f.answer({ submit: commit });
  await f.verify(a, commit);
  const told = await f.answer({ note: 'seen' });
  assert.equal(told.workers.checking, undefined, 'nobody waits for it any more');
  const { outcome, reason } = f.delivery(f.events('verdict')[0]);
  assert.deepEqual([outcome, reason], ['not_run', 'no-tests']);
});

test('only a commit that a worker delivered can be submitted', async t => {
  const f = fixture(t);
  f.post('work');
  await f.answer({ workers: [{ task: 'a' }] });
  const [a] = f.running();
  const commit = f.deliver(a, good);
  await f.pass();
  // Its verdict could never come, and the work would stop with nobody told.
  await f.answer({ submit: 'a'.repeat(40) });
  assert.match(f.state().rejected, /no worker delivered/);
  assert.equal(f.events('verification-request').length, 0);
  t.mock.timers.tick(2000);
  const again = await f.answer({ submit: commit });
  assert.deepEqual(again.workers.canSubmit, [commit]);
  assert.equal(f.state().rejected, undefined);
  await f.verify(a, commit);
  const told = await f.answer({ submit: commit });
  assert.equal(told.workers.canSubmit, undefined);
  assert.match(f.state().rejected, /so the work would stop/, 'it already had its verdict');
});

test('a check that is still to come lets the coordinator wait in silence', async t => {
  const f = fixture(t);
  f.post('work');
  await f.answer({ workers: [{ name: 'a', task: 'a' }, { name: 'b', task: 'b' }, { name: 'c', task: 'join', after: ['a', 'b'] }] });
  const [a, b] = f.running();
  const commits = [f.deliver(a, good), f.deliver(b, bad)];
  await f.pass();
  await f.answer({ submit: commits });
  await f.verify(a, commits[0]);
  const waiting = await f.answer({});
  assert.deepEqual(waiting.workers.checking, [commits[1]], 'the prompt says whose verdict is missing');
  assert.equal(f.state().rejected, undefined);
  await f.verify(b, commits[1]);
  const told = await f.answer({});
  assert.equal(told.workers.checking, undefined);
  assert.match(f.state().rejected, /so the work would stop/, 'after the last verdict silence would leave c waiting for ever');
  // A commit that its worker replaced gets no verdict, so nobody may wait for it.
  t.mock.timers.tick(2000);
  await f.answer({ submit: commits[1], workers: [{ session: b.id, task: 'correct b' }] });
  f.deliver(f.running()[0], good);
  await f.pass();
  assert.equal((await f.answer({})).workers.checking, undefined);
  assert.match(f.state().rejected, /so the work would stop/);
});
