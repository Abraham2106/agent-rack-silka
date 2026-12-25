import test from 'node:test';
import assert from 'node:assert/strict';
import { merge, free } from '../src/slots.mjs'; import { conflicts } from '../src/conflicts.mjs'; import { agenda } from '../src/agenda.mjs';
const z = (d, t = '00:00') => `2026-01-${d}T${t}:00Z`, r = (a, b) => ({ start: a, end: b }), ev = (uid, start, end, more = {}) => ({ uid, summary: uid, description: '', start, end, allDay: false, rrule: null, exdates: [], ...more });
test('slots', () => {
  assert.deepEqual(merge([r(z('02', '05:00'), z('02', '06:00')), r(z('02', '01:00'), z('02', '03:00')), r(z('02', '02:00'), z('02', '02:30')), r(z('02', '03:00'), z('02', '04:00')), r(z('02', '09:00'), z('02', '09:00'))]), [r(z('02', '01:00'), z('02', '04:00')), r(z('02', '05:00'), z('02', '06:00'))]); assert.throws(() => merge([r(z('03'), z('02'))]));
  const s = free({ busy: [], from: z('02', '09:10'), to: z('05', '10:00'), minutes: 45, open: '09:00', close: '10:30', days: [5, 1], step: 15 }); assert.deepEqual(s.map(v => v.start.slice(8, 16)), ['02T09:15', '02T09:30', '02T09:45', '05T09:00', '05T09:15']); assert.equal(free({ busy: [], from: z('02'), to: z('03'), minutes: 720 }).length, 2); assert.equal(free({ busy: [r(z('02', '00:00'), z('02', '12:00')), r(z('02', '11:00'), z('02', '12:01'))], from: z('02'), to: z('03'), minutes: 720 }).length, 0);
});
test('conflicts', () => {
  const l = [ev('b', z('01', '23:00'), z('02', '03:00')), ev('a', z('02', '02:00'), z('02', '04:00')), ev('c', z('02', '04:00'), z('02', '05:00')), ev('a', z('02', '02:30'), z('02', '03:30'))]; assert.deepEqual(conflicts(l, z('02'), z('03')).map(c => [c.a, c.b, c.start.slice(11, 16), c.end.slice(11, 16)]), [['a', 'b', '02:00', '03:00'], ['a', 'b', '02:30', '03:00']]);
  assert.deepEqual(conflicts([ev('x', z('01', '20:00'), z('02', '10:00')), ev('y', z('01', '21:00'), z('02', '01:00'))], z('02'), z('03')), [{ a: 'x', b: 'y', start: z('02'), end: z('02', '01:00') }]); const many = Array.from({ length: 5000 }, (_, i) => { const t = Date.UTC(2026, 0, 1) + i * 3600000, f = v => new Date(v).toISOString().slice(0, 19) + 'Z'; return ev('e' + i, f(t), f(t + 3600000)); }); const t = performance.now(); assert.equal(conflicts(many, z('01'), '2027-01-01T00:00:00Z').length, 0); assert.ok(performance.now() - t < 2000);
});
test('agenda', () => {
  const l = [ev('p', z('02', '22:00'), z('04')), ev('q', z('02', '03:04'), z('02', '03:04'), { summary: 'a\nb' }), ev('w', z('03'), z('04'), { allDay: true, summary: '' }), ev('d', z('04', '01:00'), z('04', '02:00'), { rrule: 'FREQ=DAILY;COUNT=9' })];
  assert.equal(agenda(l, z('01'), z('05')), '2026-01-02 Friday\n  03:04       a b\n  22:00-24:00 p\n\n2026-01-03 Saturday\n  all day    (no title)\n  00:00-24:00 p\n\n2026-01-04 Sunday\n  01:00-02:00 d\n'); assert.equal(agenda([], z('01'), z('02')), 'Nothing\n'); assert.equal(agenda([l[0]], z('03'), z('04')), '2026-01-03 Saturday\n  00:00-24:00 p\n');
});
