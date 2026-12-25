import test from 'node:test';
import assert from 'node:assert/strict';
import { parseMoney, formatMoney, share } from '../src/money.mjs';
test('money', () => {
  assert.equal(parseMoney('1,234.5'), 123450);
  assert.equal(formatMoney(-123450), '-1,234.50');
  assert.deepEqual(share(100, [1, 1, 1]), [34, 33, 33]);
  assert.throws(() => parseMoney('1,23'));
});
