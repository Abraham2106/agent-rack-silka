import test from 'node:test';
import assert from 'node:assert/strict';
import { parseCron } from '../src/parse.mjs';
import { describe } from '../src/describe.mjs';
test('fields', () => {
  assert.deepEqual(parseCron('0 0 * * fri-mon').weekday, [0, 1, 5, 6]); assert.deepEqual(parseCron('0 0 * * 7,0').weekday, [0]); assert.deepEqual(parseCron('0 0 * * 5-7').weekday, [0, 5, 6]);
  assert.deepEqual(parseCron('50/4 0 * * *').minute, [50, 54, 58]); assert.deepEqual(parseCron('5,1-3,2 0 * * *').minute, [1, 2, 3, 5]); assert.deepEqual(parseCron('1-10/4 0 * * *').minute, [1, 5, 9]);
  assert.deepEqual(parseCron(' 0\t0 1 JAN-Mar * ').month, [1, 2, 3]); assert.equal(parseCron('0 0 */2 * *').anyDay, true); assert.deepEqual(parseCron('@weekly').weekday, [0]);
  assert.deepEqual(parseCron('0 0 1 1 *'), parseCron('@annually'));
});
test('wrong', () => {
  for (const [c, f] of [['60 * * * *', 'minute'], ['* 24 * * *', 'hour'], ['* * 0 * *', 'day'], ['* * * 13 *', 'month'], ['* * * * 8', 'weekday'], ['5-1 * * * *', 'minute'], ['*/0 * * * *', 'minute'], ['1,,2 * * * *', 'minute'], ['* * * foo *', 'month'], ['* mon * * *', 'hour'], ['*/1.5 * * * *', 'minute'], ['- * * * *', 'minute'], ['1/ * * * *', 'minute']]) assert.throws(() => parseCron(c), new RegExp('\\b' + f + '\\b'), c);
  for (const c of ['', '* * * *', '* * * * * *', '@never']) assert.throws(() => parseCron(c), c);
});
test('describe', () => {
  for (const [c, d] of [['5 * * * *', 'At minute 5 past every hour'], ['5 1-3 * * *', 'At minute 5 past hour 1, 2 and 3'], ['* 9 * * *', 'Every minute past hour 9'], ['0,15,30 * * * *', 'At minutes 0, 15 and 30 past every hour'], ['0,30 9,10 * * *', 'At minutes 0 and 30 past hour 9 and 10'],
    ['0 0 1 * mon', 'At 00:00 on day 1 of the month or on Monday'], ['0 0 */30 * mon', 'At 00:00 on days 1 and 31 of the month and on Monday'], ['0 0 1,15 jan,mar *', 'At 00:00 on days 1 and 15 of the month in January and March'], ['@weekly', 'At 00:00 on Sunday'], ['0 0 1-31 * *', 'At 00:00'], ['* * * 2 *', 'Every minute in February']]) assert.equal(describe(c), d, c);
});
