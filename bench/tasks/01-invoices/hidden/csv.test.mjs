import test from 'node:test';
import assert from 'node:assert/strict';
import { parseCsv, toCsv } from '../src/csv.mjs';
test('parse edges', () => {
  assert.deepEqual(parseCsv(''), []);
  assert.deepEqual(parseCsv('a\r\n\r\nb'), [['a'], [''], ['b']]);
  assert.deepEqual(parseCsv('a,\n'), [['a', '']]);
  assert.deepEqual(parseCsv('"x\ny",z'), [['x\ny', 'z']]);
  assert.deepEqual(parseCsv('""'), [['']]);
  assert.deepEqual(parseCsv('a\n\n'), [['a'], ['']]);
  assert.deepEqual(parseCsv('a"b,c'), [['a"b', 'c']]);
  for (const t of ['"a', '"a"b', '"a" ,b']) assert.throws(() => parseCsv(t), t);
});
test('round trip', () => {
  const rows = [['', ' a', 'b '], ['"', 'x\r\ny'], ['']];
  assert.equal(toCsv([[' a', 'b"c', 'd']]), '" a","b""c",d\n');
  assert.deepEqual(parseCsv(toCsv(rows)), rows);
});
