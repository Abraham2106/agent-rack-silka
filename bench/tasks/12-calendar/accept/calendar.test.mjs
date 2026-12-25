import test from 'node:test';
import assert from 'node:assert/strict';
import { parseIcs, formatIcs } from '../src/ics.mjs'; import { expand } from '../src/recurrence.mjs'; import { merge, free } from '../src/slots.mjs'; import { conflicts } from '../src/conflicts.mjs'; import { agenda } from '../src/agenda.mjs';
const ev = (uid, start, end, more = {}) => ({ uid, summary: uid, description: '', start, end, allDay: false, rrule: null, exdates: [], ...more });
const e = ev('a', '2026-01-02T03:00:00Z', '2026-01-02T04:00:00Z', { rrule: 'FREQ=DAILY;COUNT=2' });
test('ics', () => { assert.deepEqual(parseIcs(formatIcs([e])), [e]); });
test('expand', () => { assert.deepEqual(expand(e, '2026-01-01T00:00:00Z', '2027-01-01T00:00:00Z'), ['2026-01-02T03:00:00Z', '2026-01-03T03:00:00Z']); });
test('slots', () => { assert.deepEqual(merge([{ start: '2026-01-02T03:00:00Z', end: '2026-01-02T04:00:00Z' }, { start: '2026-01-02T04:00:00Z', end: '2026-01-02T05:00:00Z' }]).length, 1); assert.deepEqual(free({ busy: [{ start: '2026-01-02T09:30:00Z', end: '2026-01-02T10:00:00Z' }], from: '2026-01-02T00:00:00Z', to: '2026-01-03T00:00:00Z', minutes: 60, open: '09:00', close: '12:00' }), [{ start: '2026-01-02T10:00:00Z', end: '2026-01-02T11:00:00Z' }, { start: '2026-01-02T11:00:00Z', end: '2026-01-02T12:00:00Z' }]); });
test('conflicts and agenda', () => { const b = ev('b', '2026-01-02T03:30:00Z', '2026-01-02T05:00:00Z'); assert.deepEqual(conflicts([b, e], '2026-01-01T00:00:00Z', '2026-02-01T00:00:00Z'), [{ a: 'a', b: 'b', start: '2026-01-02T03:30:00Z', end: '2026-01-02T04:00:00Z' }]); assert.equal(agenda([b], '2026-01-01T00:00:00Z', '2026-02-01T00:00:00Z'), '2026-01-02 Friday\n  03:30-05:00 b\n'); });
