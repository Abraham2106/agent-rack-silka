import test from 'node:test';
import assert from 'node:assert/strict';
import { parseSize, formatSize } from '../src/bytes.mjs'; import { parseDuration, formatDuration } from '../src/duration.mjs'; import { matcher } from '../src/glob.mjs';
test('sizes', () => {
  for (const [t, n] of [['0', 0], ['10', 10], ['2MB', 2000000], ['1 gib', 1073741824], ['0.5b', 1], [' 1.5kb ', 1500]]) assert.equal(parseSize(t), n, t); for (const t of ['', '-1', '1 XB', '1e3', '1.KB', '9999999 TiB', 'KB', '1 K']) assert.throws(() => parseSize(t), t);
  for (const [n, o, t] of [[0, {}, '0 B'], [1023, {}, '1023 B'], [1024 * 1024 - 1, {}, '1 MiB'], [999999, { binary: false }, '1 MB'], [1234567, { decimals: 2 }, '1.18 MiB'], [1024 ** 5, {}, '1024 TiB'], [1536, { decimals: 0 }, '2 KiB'], [10 * 1024, {}, '10 KiB']]) assert.equal(formatSize(n, o), t);
});
test('durations', () => {
  for (const [t, n] of [['1d2h', 93600000], ['1.5h', 5400000], ['5ms', 5], ['-3m', -180000], ['90:00', 5400000], ['1:02:03.5', 3723500], ['100:00:00', 360000000], ['P1DT2H3M4.5S', 93784500], ['PT1M', 60000], ['P2W', 1209600000], ['-PT1S', -1000], ['90m', 5400000]]) assert.equal(parseDuration(t), n, t);
  for (const t of ['', '1', '2m 1h', '1h 1h', '1.5h 2m', '1:60', '1:60:00', 'P', 'PT', 'P1H', '1x', '-', '1 h', 'P1DT']) assert.throws(() => parseDuration(t), t);
  for (const [n, o, t] of [[0, {}, '0ms'], [3599999, { parts: 1 }, '1h'], [86460000, {}, '1d'], [86460000, { parts: 3 }, '1d 1m'], [-90000, {}, '-1m 30s'], [59999, {}, '59s 999ms'], [3599999, {}, '1h'], [1500, { parts: 1 }, '2s'], [86399999, { parts: 1 }, '1d']]) assert.equal(formatDuration(n, o), t, String(n));
});
test('glob', () => {
  for (const [p, y, n] of [['*.js', ['a.js'], ['a/b.js', '.a.js', 'a.jsx']], ['**/*.js', ['a.js', 'x/y/a.js'], ['.x/a.js', 'x/.a.js']], ['a/**', ['a/b', 'a/b/c', 'a'], ['ab', 'a/.b']], ['a/**/b', ['a/b', 'a/x/y/b'], ['a/xb']], ['?[!a-c]', ['xd'], ['xa', '.d', 'x']], ['{a,b{c,d}}.x', ['a.x', 'bd.x'], ['b.x']], ['\\*', ['*'], ['a']], ['!*.md', ['a.js'], ['a.md']], ['.*', ['.a'], ['a']], ['a+(b).$', ['a+(b).$'], ['aab']], ['a**b', ['axxb'], ['a/b']], ['[a-]x', ['-x'], ['bx']]]) { const m = matcher(p); for (const v of y) assert.equal(m(v), true, p + ' ' + v); for (const v of n) assert.equal(m(v), false, p + ' ' + v); }
  const t = performance.now(); assert.equal(matcher('*a*a*a*a*a*b')('a'.repeat(10000)), false); assert.ok(performance.now() - t < 400);
});
