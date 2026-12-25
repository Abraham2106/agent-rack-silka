import test from 'node:test';
import assert from 'node:assert/strict';
import { next, previous, between } from '../src/next.mjs';
const d = s => new Date(s + 'Z'), i = v => v && v.toISOString().slice(0, 16);
test('next', () => {
  assert.equal(i(next('0 0 13 * fri', d('2026-01-01T00:00'))), '2026-01-02T00:00'); assert.equal(i(next('0 0 */1 * fri', d('2026-01-02T00:00'))), '2026-01-09T00:00');
  assert.equal(i(next('* * * * *', new Date('2026-01-01T00:00:59.999Z'))), '2026-01-01T00:01'); assert.equal(i(next('59 23 31 12 *', d('2026-12-31T23:59'))), '2027-12-31T23:59');
  assert.equal(next('0 0 30 2 *', d('2026-01-01T00:00')), null); assert.equal(i(next('0 0 29 2 *', d('2026-03-01T00:00'))), '2028-02-29T00:00');
  const t = performance.now(); assert.equal(i(next('0 0 29 2 */1', d('2096-03-01T00:00'))), '2104-02-29T00:00'); assert.equal(i(next('0 0 */29 2 mon', d('2026-01-01T00:00'))), '2027-02-01T00:00'); assert.ok(performance.now() - t < 100);
  assert.throws(() => next('* * * * *', new Date(NaN)));
});
test('previous and between', () => {
  assert.equal(i(previous('0 12 * * *', d('2026-01-01T12:00'))), '2025-12-31T12:00'); assert.equal(i(previous('0 12 * * *', new Date('2026-01-01T12:00:00.001Z'))), '2026-01-01T12:00'); assert.equal(previous('0 0 31 4 *', d('2026-01-01T00:00')), null);
  const l = between('0 0 * * *', d('2026-01-01T00:00'), d('2026-01-04T00:00')); assert.deepEqual(l.map(i), ['2026-01-01T00:00', '2026-01-02T00:00', '2026-01-03T00:00']);
  assert.equal(between('* * * * *', d('2026-01-01T00:00'), d('2026-01-03T00:00')).length, 1000); assert.deepEqual(between('* * * * *', d('2026-01-01T00:00'), d('2026-01-01T00:00')), []);
});
