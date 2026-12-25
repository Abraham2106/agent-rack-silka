import test from 'node:test';
import assert from 'node:assert/strict';
import { parseMoney, formatMoney, share } from '../src/money.mjs';
test('parse edges', () => {
  for (const [t, n] of [['0', 0], ['-0.05', -5], [' 1234567.89 ', 123456789], ['1,234,567', 123456700], ['12.3', 1230]]) assert.equal(parseMoney(t), n);
  for (const t of ['', ' ', '1.', '.5', '12,3456', '1234,567', ',123', '1,,234', '+1', '1e3', '--1', '1.234', '1 000', '- 1']) assert.throws(() => parseMoney(t), t);
  assert.ok(Object.is(parseMoney('-0'), 0) || parseMoney('-0') === 0);
});
test('format edges', () => {
  assert.equal(formatMoney(0), '0.00'); assert.equal(formatMoney(-0), '0.00'); assert.equal(formatMoney(-5), '-0.05');
  assert.equal(formatMoney(100000000), '1,000,000.00');
  for (const v of [1.5, NaN, Infinity, 2 ** 60, '5']) assert.throws(() => formatMoney(v));
});
test('share', () => {
  assert.deepEqual(share(-100, [1, 1, 1]), [-34, -33, -33]);
  assert.deepEqual(share(10, [0, 1]).map(Number), [0, 10]);
  assert.deepEqual(share(5, [1, 2, 3]), [1, 2, 2]);
  assert.deepEqual(share(0, [1, 2]).map(v => v + 0), [0, 0]);
  const big = share(9007199254740991, [1, 1, 1]); assert.equal(big.reduce((a, b) => a + BigInt(b), 0n), 9007199254740991n);
  assert.throws(() => share(10, [])); assert.throws(() => share(10, [0, 0])); assert.throws(() => share(10, [1, -1]));
});
