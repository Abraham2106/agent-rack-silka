import test from 'node:test';
import assert from 'node:assert/strict';
import { parseIcs, formatIcs } from '../src/ics.mjs';
const cal = s => 'BEGIN:VCALENDAR\r\n' + s.trim().replaceAll('\n', '\r\n') + '\r\nEND:VCALENDAR\r\n';
test('parse', () => {
  const [a, b, c] = parseIcs(cal('BEGIN:VEVENT\nUID:1\nSUMMARY;X="a:b;c";LANGUAGE=en:Hi\\, y\n ou\\nq\\\\n\nDTSTART;VALUE=DATE:20260102\nBEGIN:VALARM\nSUMMARY:no\nDTSTART:20200101T000000Z\nEND:VALARM\nEND:VEVENT\nBEGIN:VTODO\nUID:t\nEND:VTODO\nBEGIN:VEVENT\nuid:2\nDTSTART:20260102T030400Z\nDURATION:PT1H30M\nRRULE:FREQ=DAILY\nEXDATE:20260103T030400Z,20260104T030400Z\nEXDATE:20260105T030400Z\nEND:VEVENT\nBEGIN:VEVENT\nUID:3\nDTSTART:20260102T030400Z\nEND:VEVENT'));
  assert.deepEqual(a, { uid: '1', summary: 'Hi, you\nq\\n', description: '', start: '2026-01-02T00:00:00Z', end: '2026-01-03T00:00:00Z', allDay: true, rrule: null, exdates: [] }); assert.equal(b.end, '2026-01-02T04:34:00Z'); assert.equal(b.exdates.length, 3); assert.equal(b.uid, '2'); assert.equal(c.end, c.start);
  for (const s of ['BEGIN:VEVENT\nUID:1\nEND:VEVENT', 'BEGIN:VEVENT\nDTSTART:20260102T030400Z\nEND:VEVENT', 'BEGIN:VEVENT\nUID:1\nDTSTART:20260102T030400Z']) assert.throws(() => parseIcs(cal(s)));
});
test('format', () => { const x = [{ uid: 'é1', summary: '😀é,;\\\n'.repeat(30), description: ' x ', start: '2026-01-02T00:00:00Z', end: '2026-01-04T00:00:00Z', allDay: true, rrule: 'FREQ=DAILY;COUNT=3', exdates: ['2026-01-03T00:00:00Z'] }]; const t = formatIcs(x); assert.deepEqual(parseIcs(t), x); assert.ok(t.split('\r\n').every(l => Buffer.byteLength(l) <= 75)); assert.ok(!t.includes('\ufffd')); assert.ok(!/[^\r]\n/.test(t)); assert.match(t, /VERSION:2\.0\r\n/); assert.match(t, /PRODID:/); });
