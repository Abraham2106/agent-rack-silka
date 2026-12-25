import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { deliveredSession } from './verifier-fixture.mjs';

const good = 'test/good.test.mjs';

test('a record says what ran, who ran it, when and with which output', async t => {
  const s = deliveredSession(t, { access: 'workspace-write', delivery: { 'src/app.mjs': 'export default 1;' },
    base: { 'test/two.test.mjs': "import test from 'node:test'; test('a', () => {}); test('b', () => {}); test.skip('c', () => {});" } });
  const before = Date.now();
  const record = await s.check(good, 'test/two.test.mjs');
  assert.equal(record.outcome, 'passed');
  assert.equal(record.executor, 'operator');
  assert.equal(record.exitCode, 0);
  assert.equal(record.testsRun, 3, 'a skipped test did not run');
  assert.equal(record.command[0], process.execPath);
  assert.equal(path.basename(record.command[1]), 'node-check-runner.mjs');
  assert.deepEqual(record.command.slice(2), [good, 'test/two.test.mjs']);
  assert.match(record.outputHash, /^[a-f0-9]{64}$/);
  const [started, finished] = [record.startedAt, record.finishedAt].map(at => Date.parse(at));
  assert.ok(before <= started && started <= finished && finished <= Date.now());
  assert.deepEqual(s.stored(), record);
  assert.deepEqual(s.attempt(record.ref), { ...record, files: [good, 'test/two.test.mjs'], protect: [] });

  // The same check on the same commit can be repeated and compared.
  const again = await s.check(good, 'test/two.test.mjs');
  assert.notEqual(again.ref, record.ref);
  assert.equal(again.outputHash, record.outputHash);
});

test('the copy of a check that died with its hub does not stay for ever', async t => {
  const s = deliveredSession(t, { access: 'workspace-write', delivery: { 'src/app.mjs': 'export default 1;' } });
  const [old, recent] = [4, 1].map(hours => { const copy = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-check-')), at = new Date(Date.now() - hours * 3600000); fs.writeFileSync(path.join(copy, 'file'), ''); fs.utimesSync(copy, at, at); return copy; });
  t.after(() => fs.rmSync(recent, { recursive: true, force: true }));
  assert.equal((await s.check(good)).outcome, 'passed');
  assert.deepEqual([old, recent].map(copy => fs.existsSync(copy)), [false, true], 'the recent one may be of a check that still runs');
});

test('the operator can give slow tests more minutes, within an hour', async t => {
  const s = deliveredSession(t, { access: 'workspace-write', delivery: { 'src/app.mjs': 'export default 1;' } });
  assert.equal((await s.check(good, '--minutes', '10')).outcome, 'passed');
  for (const wrong of ['0', '61', 'ten', '']) await assert.rejects(s.check(good, '--minutes', wrong), /--minutes <1-60>/);
});

test('a check that never ran says so instead of naming a command', async t => {
  const s = deliveredSession(t, { access: 'workspace-write' });
  const { command, exitCode, testsRun, outputHash, startedAt, finishedAt } = await s.check(good);
  assert.deepEqual({ command, exitCode, testsRun, outputHash }, { command: null, exitCode: null, testsRun: 0, outputHash: null });
  assert.ok(Date.parse(startedAt) <= Date.parse(finishedAt));
});

test('a failed check keeps which test failed, within what the gate can read', async t => {
  const wide = '\u6f22'.repeat(500);
  const s = deliveredSession(t, { access: 'workspace-write', base: { 'feature.mjs': '', 'wide.test.mjs': "import test from 'node:test'; for (const n of [1, 2, 3, 4]) test('part ' + n, () => import('./feature.mjs'));" },
    delivery: { 'feature.mjs': `throw Error('${wide}');`, ...Object.fromEntries(Array.from({ length: 120 }, (_, i) => [`test/support/generated-${i}.mjs`, ''])) } });
  const record = await s.check('wide.test.mjs');
  assert.equal(record.outcome, 'failed');
  const stored = s.stored();
  assert.ok(Buffer.byteLength(JSON.stringify(stored)) <= 4096);
  assert.deepEqual([stored.outcome, stored.failures], ['failed', record.failures]);
  assert.deepEqual(record.failures.map(f => f.test), ['part 1', 'part 2', 'part 3']);
  assert.equal(s.verification(), 'failed');
});

test('a long audit and an older record both still open the gate', async t => {
  const generated = Object.fromEntries(Array.from({ length: 120 }, (_, i) => [`test/support/generated-fixture-number-${i}.mjs`, '']));
  const s = deliveredSession(t, { access: 'workspace-write', delivery: generated });
  const record = await s.check(good);
  assert.equal(record.outcome, 'passed');
  assert.equal(record.unreviewed.length, 120);
  assert.equal(s.attempt(record.ref).unreviewed.length, 120, 'the attempt keeps the whole list');
  assert.equal(s.verification(), 'passed');

  const { version, sessionId, turn, artifact, criterionDigest, source, ref, commit, outcome } = record;
  fs.writeFileSync(path.join(s.verificationDir, s.sessionId + '.json'),
    JSON.stringify({ version, sessionId, turn, artifact, criterionDigest, source, ref, commit, outcome }));
  assert.equal(s.verification(), 'passed');
});

test('a person can accept a commit, and the record does not pretend that a test ran', async t => {
  const s = deliveredSession(t, { access: 'workspace-write', delivery: { 'src/app.mjs': 'export default 1;' } });
  assert.equal(s.verification(), 'not_verified');
  const record = await s.approve('I read it and', 'it does what I asked');
  assert.deepEqual([record.outcome, record.source, record.reason, record.testsRun, record.command], ['passed', 'human', 'I read it and it does what I asked', 0, null]);
  assert.equal(s.verification(), 'passed');
  assert.deepEqual(s.attempt(record.ref), record);

  await assert.rejects(s.approve(), /<why>/);
  fs.writeFileSync(path.join(s.cwd, 'src/app.mjs'), 'changed later');
  assert.equal((await s.approve('again')).outcome, 'stale', 'only what is in the commit');
  assert.equal(s.verification(), 'not_verified');
});
