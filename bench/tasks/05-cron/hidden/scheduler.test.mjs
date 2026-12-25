import test from 'node:test';
import assert from 'node:assert/strict';
import { createScheduler } from '../src/scheduler.mjs';
const flush = () => new Promise(r => setImmediate(r));
function clock(start) {
  const c = { t: Date.parse(start), timers: new Set(), asked: [] };
  c.options = { now: () => c.t, setTimer: (f, ms) => { const x = { f, at: c.t + ms }; c.asked.push(ms); c.timers.add(x); return x; }, clearTimer: x => c.timers.delete(x) };
  c.to = async (when, late = false) => { const end = Date.parse(when); if (late) c.t = end; for (;;) { const x = [...c.timers].filter(v => v.at <= end).sort((a, b) => a.at - b.at)[0]; if (!x) break; c.timers.delete(x); c.t = Math.max(c.t, x.at); x.f(); await flush(); } c.t = end; };
  return c;
}
test('late timers call once with the last date', async () => {
  const c = clock('2026-01-01T00:00:00Z'), seen = [], s = createScheduler(c.options); s.add('b', '*/10 * * * *', d => seen.push(d.toISOString()));
  await c.to('2026-01-01T01:05:00Z', true); assert.deepEqual(seen, ['2026-01-01T01:00:00.000Z']); assert.equal(s.list()[0].next, '2026-01-01T01:10:00.000Z'); assert.equal(s.list()[0].runs, 1); await s.stop(); assert.equal(c.timers.size, 0);
});
test('overlap, errors, order', async () => {
  const c = clock('2026-01-01T00:00:00Z'), s = createScheduler(c.options); let end, n = 0;
  s.add('slow', '* * * * *', () => new Promise(r => { end = r; })); s.add('bad', '* * * * *', () => { n++; if (n === 1) throw Error('first'); }); s.add('rej', '* * * * *', async () => { throw Error('no'); });
  await c.to('2026-01-01T00:01:00Z'); assert.deepEqual(s.list().map(v => v.name), ['bad', 'rej', 'slow']); assert.equal(s.list()[0].error, 'first'); assert.equal(s.list()[1].error, 'no');
  await c.to('2026-01-01T00:03:00Z'); const slow = s.list()[2]; assert.deepEqual([slow.runs, slow.skipped], [1, 2]); assert.equal(s.list()[0].error, null); assert.equal(s.list()[0].runs, 3);
  assert.throws(() => s.add('bad', '* * * * *', () => {})); assert.equal(s.remove('bad'), true); assert.equal(s.remove('bad'), false);
  let stopped = false; const p = s.stop().then(() => { stopped = true; }); await flush(); assert.equal(stopped, false); end(); await p; assert.throws(() => s.add('x', '* * * * *', () => {}));
});
test('far dates and early timers', async () => {
  const c = clock('2026-01-01T00:00:00Z'), seen = [], s = createScheduler(c.options); s.add('y', '0 0 1 6 *', d => seen.push(d.toISOString())); s.add('never', '0 0 30 2 *', () => seen.push('x'));
  assert.ok(c.asked.every(ms => ms <= 2147483647)); await c.to('2026-05-31T00:00:00Z'); assert.deepEqual(seen, []); await c.to('2026-06-01T00:00:00Z'); assert.deepEqual(seen, ['2026-06-01T00:00:00.000Z']);
  assert.equal(s.list()[0].next, null); const [x] = c.timers; c.timers.delete(x); x.f(); await flush(); assert.equal(seen.length, 1); assert.ok(c.timers.size >= 1); await s.stop();
});
