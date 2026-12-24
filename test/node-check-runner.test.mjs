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

test('every named file needs a passing test of its own', t => {
  const { root } = fixture(t);
  assert.deepEqual(brief(runNodeChecks(root, ['good.mjs'])), { outcome: 'passed' });
  assert.deepEqual(brief(runNodeChecks(root, ['bad.mjs'])), { outcome: 'failed' });
  for (const file of ['empty.mjs', 'skip.mjs', 'todo.mjs']) {
    assert.deepEqual(brief(runNodeChecks(root, [file])), { outcome: 'not_run', reason: 'no-tests' }, file);
    assert.deepEqual(brief(runNodeChecks(root, ['good.mjs', file])), { outcome: 'not_run', reason: 'no-tests' }, file);
  }
});
