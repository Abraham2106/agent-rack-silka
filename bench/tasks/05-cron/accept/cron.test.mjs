import test from 'node:test';
import assert from 'node:assert/strict';
import { parseCron } from '../src/parse.mjs';
import { next, between } from '../src/next.mjs';
import { describe } from '../src/describe.mjs';
import { createScheduler } from '../src/scheduler.mjs';
test('parse and next', () => {
  assert.deepEqual(parseCron('*/20 9 1 jan mon'), { minute: [0, 20, 40], hour: [9], day: [1], month: [1], weekday: [1], anyDay: false, anyWeekday: false });
  assert.equal(next('30 9 * * mon-fri', new Date('2026-01-02T09:30:00Z')).toISOString(), '2026-01-05T09:30:00.000Z');
  assert.equal(between('@hourly', new Date('2026-01-01T00:00:00Z'), new Date('2026-01-01T03:00:00Z')).length, 3);
});
test('describe', () => { assert.equal(describe('5 9 * * 1,2'), 'At 09:05 on Monday and Tuesday'); assert.equal(describe('* * * * *'), 'Every minute'); });
test('scheduler', async () => {
  let t = Date.parse('2026-01-01T00:00:30Z'), timer; const seen = [];
  const s = createScheduler({ now: () => t, setTimer: (f, ms) => { timer = { f, at: t + ms }; return timer; }, clearTimer: () => { timer = undefined; } });
  s.add('a', '* * * * *', d => { seen.push(d.toISOString()); });
  t = timer.at; timer.f(); await new Promise(r => setImmediate(r));
  assert.deepEqual(seen, ['2026-01-01T00:01:00.000Z']); assert.equal(s.list()[0].next, '2026-01-01T00:02:00.000Z'); await s.stop();
});
