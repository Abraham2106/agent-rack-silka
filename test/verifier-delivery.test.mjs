import test from 'node:test';
import assert from 'node:assert/strict';
import { deliveredSession } from './verifier-fixture.mjs';

const good = 'test/good.test.mjs';
const brief = ({ outcome, reason }) => ({ outcome, ...(reason ? { reason } : {}) });

test('a writing session that delivered nothing is not verified', async t => {
  const s = deliveredSession(t, { access: 'workspace-write' });
  assert.deepEqual(brief(await s.check(good)), { outcome: 'not_run', reason: 'no-delivery' });
  assert.equal(s.verification(), 'not_verified');
  s.git(s.cwd, 'commit', '-q', '--allow-empty', '-m', 'nothing here either');
  assert.deepEqual(brief(await s.check(good)), { outcome: 'not_run', reason: 'no-delivery' });
});

test('a read-only session has nothing to deliver and is still checked', async t => {
  const s = deliveredSession(t, { access: 'read-only' });
  assert.deepEqual(brief(await s.check(good)), { outcome: 'passed' });
});
