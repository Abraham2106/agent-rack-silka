// A second opinion on a delivery. Git, the journal and the ledgers are real; only Rack is simulated. See worker-fixture.mjs.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { parseDecision } from '../src/silka/runs/wake-store.mjs';
import { bad, fixture, good } from './worker-fixture.mjs';

const looking = f => [...f.sessions.values()].filter(s => /say what is wrong/.test(s.args.prompt));
const end = (session, summary) => Object.assign(session, { status: 'completed', live: false, result: { exitCode: 0 }, summary });

test('another agent looks at a delivery without being able to change it', async t => {
  const f = fixture(t, { spec: { agent: 'codex' }, workers: { checker: 'claude', maxActive: 1 } });
  f.post('work');
  const first = await f.answer({ workers: [{ name: 'limit', task: 'write limit' }] });
  assert.equal(first.workers.canCheck, undefined, 'there is nothing to look at yet');
  const [worker] = f.running();
  const commit = f.deliver(worker, bad, 'I swear that it is perfect');
  const turns = f.turns();
  const wake = await f.answer({ workers: [{ check: worker.id, task: 'negative numbers' }] });
  assert.deepEqual(wake.workers.canCheck, [worker.id]);
  const [checker] = looking(f);
  assert.deepEqual([checker.args.agent, checker.args.mode], ['claude', 'read-only']);
  assert.ok(!fs.existsSync(path.join(checker.args.workspace, 'feature.mjs')), 'its copy has the base only');
  assert.match(f.git(checker.args.workspace, 'diff', 'HEAD', commit), /export const limit/, 'and the commit can be read from it');
  for (const part of [commit, 'negative numbers', 'write limit']) assert.ok(checker.args.prompt.includes(part), part);
  assert.doesNotMatch(checker.args.prompt, /I swear|Commit the finished work|try as often/);
  assert.equal(f.turns(), turns + 2, 'the wake and the opinion');

  // The hub can die here: the opinion is still tied to what was looked at.
  f.restart({ keep: true });
  end(checker, 'limit(-1) gives -1 in feature.mjs:1');
  const next = await f.answer({ workers: [{ session: worker.id, task: 'fix negative numbers' }] });
  const report = f.delivery(next.messages.find(m => m.kind === 'worker-finished'));
  assert.deepEqual([report.checkOf, report.checked, report.claims.summary, 'commit' in report], [worker.id, commit, 'limit(-1) gives -1 in feature.mjs:1', false]);
  assert.deepEqual(next.workers.canContinue, [worker.id], 'nobody continues the one that looked');
  assert.deepEqual(next.workers.canCheck, [worker.id]);
  assert.equal(next.workers.named.limit, 'delivered', 'an opinion is not a verdict');

  const [map] = f.auth.runs.ensembleMaps();
  assert.deepEqual(map.agents.map(a => [a.label, a.checks]), [['A', null], ['B', 'A']]);
  assert.deepEqual(map.parts.map(p => [p.checker, p.after, p.attempts.length]), [[false, [], 2], [true, ['limit'], 1]]);
  assert.ok(map.messages.some(m => m.from === 'B' && /an opinion on A · says: limit\(-1\)/.test(m.text)));
  const fixed = f.deliver(f.running()[0], good);
  await f.answer({ submit: fixed });
  assert.equal((await f.verify(f.sessions.get(worker.id), fixed)).outcome, 'passed');
});

test('the coordinator reads every problem that a check found, also when they are objects', async t => {
  const f = fixture(t, { spec: { agent: 'codex' }, workers: { checker: 'claude', maxActive: 1 } });
  f.post('work');
  await f.answer({ workers: [{ task: 'write limit' }] });
  const [worker] = f.running();
  f.deliver(worker, bad);
  const look = { workers: [{ check: worker.id, task: 'look' }] };
  await f.answer(look);
  /** What the coordinator reads when the check answers this, before it answers `then`. */
  const reads = async (answer, then) => {
    end(looking(f).at(-1), answer);
    const wake = await f.answer(then);
    return f.delivery(wake.messages.find(m => m.kind === 'worker-finished')).claims;
  };
  // The answer of a real check, with other values. Only its first line used to arrive.
  const found = { summary: 'One defect found.', files: [{ path: 'feature.mjs', line: 1, input: { n: -1 }, expected: '0', actual: '-1' }], tests: ['Acceptance passed.'], blockers: [] };
  assert.deepEqual(await reads(JSON.stringify(found, null, 2), look), { summary: 'One defect found.\nfiles:\n- path: feature.mjs; line: 1; input: {"n":-1}; expected: 0; actual: -1\ntests:\n- Acceptance passed.' });
  const { summary } = await reads('Negative numbers fail. '.repeat(400), { note: 'read' });
  assert.match(summary, /^Negative[^]{5900,}\[truncated: 6000 of 9199 characters shown; the rest was cut\]$/);
});

test('only a grant with a checker offers it, and only for what was delivered', async t => {
  const says = (ask, canCheck) => { let reason = 'accepted'; parseDecision(JSON.stringify({ epoch: 1, context: 'x', workers: [{ task: 'a', ...ask }] }), 1, 1, why => { reason = why; }, { available: 3, open: [], canContinue: ['w'], canCheck }); return reason; };
  assert.equal(says({ check: 'w' }, ['w']), 'accepted');
  for (const [ask, canCheck] of [[{ check: 'w' }], [{ check: 'other' }, ['w']], [{ check: 'w', session: 'w' }, ['w']], [{ check: 'w', name: 'n' }, ['w']]]) assert.match(says(ask, canCheck), /^check must be/);

  const f = fixture(t);
  f.post('work');
  await f.answer({ workers: [{ task: 'a' }] });
  f.deliver(f.running()[0], good);
  assert.equal((await f.answer({ note: 'fine' })).workers.canCheck, undefined);
  t.mock.timers.reset();
  assert.throws(() => fixture(t, { workers: { checker: 'nobody' } }), /checker has to be/);
  t.mock.timers.reset();
  assert.throws(() => fixture(t, { workers: { checker: '' } }), /Invalid coordinator worker limits/);
});

test('the agent that checks cannot be launched to write', async t => {
  const f = fixture(t, { spec: { agent: 'codex' }, workers: { checker: 'claude' } });
  f.post('work');
  await f.answer({ workers: [{ task: 'a' }] });
  const file = path.join(f.shared, f.grant.project + '.json');
  const ledger = JSON.parse(fs.readFileSync(file, 'utf8'));
  const [[key, entry]] = Object.entries(ledger.entries);
  // Whoever could edit this ledger still gets no writer that the grant does not name.
  const launchOperation = randomUUID();
  fs.writeFileSync(file, JSON.stringify({ ...ledger, entries: { [key]: { ...entry, agent: 'claude', launchOperation } } }));
  const launch = access => f.auth.admit(f.grant, 'silka_internal_launch', { operation: launchOperation, agent: 'claude', mode: access, workspace: entry.worktreePath, prompt: 'x' });
  assert.match((await launch('workspace-write')).content[0].text, /E_POLICY/);
});
