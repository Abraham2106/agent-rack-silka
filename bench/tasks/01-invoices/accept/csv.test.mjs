import test from 'node:test';
import assert from 'node:assert/strict';
import { parseCsv, toCsv } from '../src/csv.mjs';
test('csv', () => {
  assert.deepEqual(parseCsv('a,"b,""c"""\n1,2\n'), [['a', 'b,"c"'], ['1', '2']]);
  assert.equal(toCsv([['a', 'b,c']]), 'a,"b,c"\n');
});
