import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { runNodeChecks } from '../src/silka/tasks/verify.mjs';

const files = {
  'good.mjs': "import test from 'node:test'; test('works', () => {});",
  'bad.mjs': "import test from 'node:test'; test('fine', () => {}); test('broken', () => { throw Error(); });",
  'helper.mjs': "import test from 'node:test'; export const suite = () => test('registered by a helper', () => {});",
  'via-helper.mjs': "import { suite } from './helper.mjs'; suite();",
  'empty.mjs': '// no tests',
  'skip.mjs': "import test from 'node:test'; test.skip('skip', () => {}); test('late skip', t => t.skip(''));",
  'todo.mjs': "import test from 'node:test'; test.todo('todo', () => { throw Error(); });",
  // The first test passes, then the delivery ends the process before the
  // failing one runs. The exit code alone says that nothing went wrong.
  'cut-short.mjs': "import test from 'node:test'; test('first', () => { setTimeout(() => process.exit(0), 20); });"
    + " test('slow', () => new Promise(done => setTimeout(done, 5000))); test('never reached', () => { throw Error(); });",
  'fails-then-exits.mjs': "import test from 'node:test'; test('broken', () => { setTimeout(() => process.exit(0), 200); throw Error(); });"
    + " test('slow', () => new Promise(done => setTimeout(done, 5000)));",
};

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-runner-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  const root = path.join(dir, 'real');
  fs.mkdirSync(root);
  for (const [name, body] of Object.entries(files)) fs.writeFileSync(path.join(root, name), body);
  return { dir, root };
}
const brief = ({ outcome, reason }) => ({ outcome, ...(reason ? { reason } : {}) });

test('a file that ends the process before its tests finish is never a pass', t => {
  const { root } = fixture(t);
  assert.deepEqual(brief(runNodeChecks(root, ['cut-short.mjs'])), { outcome: 'not_run', reason: 'incomplete-run' });
  assert.deepEqual(brief(runNodeChecks(root, ['good.mjs', 'cut-short.mjs'])), { outcome: 'not_run', reason: 'incomplete-run' });
  // A failure that was seen stays a failure, whatever happened afterwards.
  assert.deepEqual(brief(runNodeChecks(root, ['fails-then-exits.mjs'])), { outcome: 'failed' });
});

test('a check that ran out of time says so instead of blaming the delivery', t => {
  const { root } = fixture(t);
  fs.writeFileSync(path.join(root, 'slow.mjs'), "import test from 'node:test'; test('slow', () => new Promise(done => setTimeout(done, 6000)));");
  const late = runNodeChecks(root, ['good.mjs', 'slow.mjs'], 2500);
  assert.deepEqual(brief(late), { outcome: 'not_run', reason: 'timeout' });
  assert.deepEqual(late.failures, [{ file: 'slow.mjs', test: 'slow', error: 'did not end before the time of the check did' }]);
});

test('tests registered by an imported helper count for the named file', t => {
  const { root } = fixture(t);
  assert.deepEqual(brief(runNodeChecks(root, ['via-helper.mjs'])), { outcome: 'passed' });
});

test('a working directory reached through a junction does not hide the tests', t => {
  const { dir, root } = fixture(t);
  const link = path.join(dir, 'link');
  fs.symlinkSync(root, link, 'junction');
  assert.deepEqual(brief(runNodeChecks(link, ['good.mjs'])), { outcome: 'passed' });
  assert.deepEqual(brief(runNodeChecks(link, ['empty.mjs'])), { outcome: 'not_run', reason: 'no-tests' });
});

test('a check finds the installed programs, and gets no token', t => {
  const { root } = fixture(t);
  const before = { ...process.env };
  t.after(() => { for (const name of ['ProgramFiles', 'LOCALAPPDATA', 'SOME_TOKEN']) if (before[name] === undefined) delete process.env[name]; else process.env[name] = before[name]; });
  Object.assign(process.env, { ProgramFiles: 'c:/programs', LOCALAPPDATA: 'c:/local', SOME_TOKEN: 'x' });
  fs.writeFileSync(path.join(root, 'env.mjs'), `import assert from 'node:assert/strict'; import test from 'node:test';
    test('env', () => assert.deepEqual([process.env.ProgramFiles, process.env.LOCALAPPDATA, process.env.SOME_TOKEN], ['c:/programs', 'c:/local', undefined]));`);
  const { outcome, failures } = runNodeChecks(root, ['env.mjs']);
  assert.equal(outcome, 'passed', JSON.stringify(failures));
});

test('a failure names the test and what it printed, short and without paths, secrets or control characters', t => {
  const { root } = fixture(t);
  fs.writeFileSync(path.join(root, 'why.mjs'), `import assert from 'node:assert/strict'; import test, { suite, after } from 'node:test';
    test('fine', () => {});
    suite('orders', () => { test('counts them', () => assert.equal(1, 2, 'one\\u001b[31m is\\nnot two')); });
    test('opens a file', () => { throw Error('cannot open ' + process.cwd() + ' ' + 'x'.repeat(5000)); });
    test('throws text', () => { throw 'Authorization: Bearer abcdefghijklmnopqrstuvwxyz0123456789'; });
    test('is the fourth', () => { throw Error('not kept'); });`);
  const { outcome, failures, moreFailures, outputHash } = runNodeChecks(root, ['why.mjs']);
  assert.equal(outcome, 'failed');
  assert.equal(moreFailures, 1, 'the fourth is counted');
  assert.deepEqual(failures.map(f => [f.file, f.test]), [['why.mjs', 'counts them'], ['why.mjs', 'opens a file'], ['why.mjs', 'throws text']]);
  assert.equal(failures[0].error, 'one is not two 1 !== 2');
  assert.match(failures[1].error, /^cannot open \. x+$/);
  assert.equal(failures[1].error.length, 200);
  assert.doesNotMatch(failures[2].error, /abcdefghijklmnop/);
  assert.equal(runNodeChecks(root, ['why.mjs']).outputHash, outputHash);
  assert.equal(runNodeChecks(root, ['good.mjs']).failures, undefined);

  fs.writeFileSync(path.join(root, 'hook.mjs'), "import test, { after } from 'node:test'; test('fine', () => {}); after(() => { throw Error('left a file behind'); });");
  fs.writeFileSync(path.join(root, 'broken.mjs'), "import './missing.mjs';");
  assert.match(JSON.stringify(runNodeChecks(root, ['hook.mjs']).failures), /left a file behind/, 'also when only a hook failed');
  assert.equal(runNodeChecks(root, ['broken.mjs']).failures.length, 1, 'also when the file cannot start');
});

test('every named file needs a passing test of its own', t => {
  const { root } = fixture(t);
  assert.deepEqual(brief(runNodeChecks(root, ['good.mjs'])), { outcome: 'passed' });
  assert.deepEqual(brief(runNodeChecks(root, ['bad.mjs'])), { outcome: 'failed' });
  for (const file of ['empty.mjs', 'skip.mjs', 'todo.mjs']) {
    assert.deepEqual(brief(runNodeChecks(root, [file])), { outcome: 'not_run', reason: 'no-tests' }, file);
    assert.deepEqual(brief(runNodeChecks(root, ['good.mjs', file])), { outcome: 'not_run', reason: 'no-tests' }, file);
  }
});
