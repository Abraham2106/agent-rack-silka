import test from 'node:test';
import assert from 'node:assert/strict';
import { deliveredSession } from './verifier-fixture.mjs';

const good = 'test/good.test.mjs';
const brief = ({ outcome, reason }) => ({ outcome, ...(reason ? { reason } : {}) });
const support = { 'test/support/helper.mjs': 'export default 1;', 'tools/fake.mjs': 'export default 1;' };

test('--protect holds a changed file or directory for review like a named test', async t => {
  const s = deliveredSession(t, { access: 'workspace-write', base: support,
    delivery: { 'test/support/helper.mjs': 'export default 2;', 'src/app.mjs': 'export default 1;' } });
  const review = { outcome: 'not_run', reason: 'needs-human-review' };
  assert.deepEqual(brief(await s.check(good, '--protect', 'test/support/helper.mjs')), review);
  assert.deepEqual(brief(await s.check('--protect', 'tools', '--protect', 'test/support', good)), review);
  // A path that matches nothing protects nothing: a typo must not look safe.
  assert.deepEqual(brief(await s.check(good, '--protect', 'test/suport')), { outcome: 'not_run', reason: 'missing-protected' });
  for (const bad of ['../outside', 'test/', '/abs', 'a\\b', '']) {
    await assert.rejects(s.check(good, '--protect', bad), /Usage: silka verify/, bad);
  }
  await assert.rejects(s.check(good, '--protect'), /Usage: silka verify/);
});

test('changed test support is listed as unreviewed without changing the outcome', async t => {
  const s = deliveredSession(t, { access: 'workspace-write', base: support, delivery: {
    'test/support/helper.mjs': 'export default 2;', 'package.json': '{}', 'package-lock.json': '{}', '.npmrc': '',
    'vite.config.mjs': 'export default {};', 'pkg/__tests__/setup.mjs': '', 'src/app.mjs': 'export default 1;', 'src/test.mjs': '',
  } });
  const result = await s.check(good, '--protect', 'tools');
  assert.deepEqual(brief(result), { outcome: 'passed' });
  assert.deepEqual([...result.unreviewed].sort(), ['.npmrc', 'package-lock.json', 'package.json',
    'pkg/__tests__/setup.mjs', 'test/support/helper.mjs', 'vite.config.mjs']);
  assert.equal(s.verification(), 'passed');
});

test('a change beside a named test is listed too', async t => {
  const s = deliveredSession(t, { base: { 'src/app.check.mjs': "import test from 'node:test'; test('app', () => {});" },
    delivery: { 'src/app.mjs': 'export default 1;', 'src/deep/other.mjs': '', 'lib/other.mjs': '' } });
  assert.deepEqual((await s.check('src/app.check.mjs')).unreviewed, ['src/app.mjs']);
});

test('--protect refuses a link, because a change to its target would not show', async t => {
  const s = deliveredSession(t, { access: 'workspace-write', base: { 'lib/helper.mjs': 'export default 1;' },
    links: { 'test/linked/helper.mjs': '../../lib/helper.mjs' }, delivery: { 'lib/helper.mjs': 'export default 2;' } });
  const refused = { outcome: 'not_run', reason: 'unsupported-protected' };
  assert.deepEqual(brief(await s.check(good, '--protect', 'test/linked/helper.mjs')), refused);
  assert.deepEqual(brief(await s.check(good, '--protect', 'test/linked')), refused);
  assert.deepEqual(brief(await s.check(good, '--protect', 'lib')), { outcome: 'not_run', reason: 'needs-human-review' });
});
