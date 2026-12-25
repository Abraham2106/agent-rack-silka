import test from 'node:test';
import assert from 'node:assert/strict';
import { parseToml } from '../src/toml.mjs';
const j = v => JSON.parse(JSON.stringify(v));
test('values', () => {
  assert.deepEqual(j(parseToml(`"a b".'c' = 'x\\y'\nu = "\\u00e9\\t"\nh = 0xFF\no = 0o17\nb = 0b11\nf = -1.5e3\nn = +7\nt = {x = 1, y.z = [true, {w = 2}]}\nd = 2026-01-02\n`)), { 'a b': { c: 'x\\y' }, u: 'é\t', h: 255, o: 15, b: 3, f: -1500, n: 7, t: { x: 1, y: { z: [true, { w: 2 }] } }, d: '2026-01-02' });
  const v = parseToml('a = inf\nb = -inf\nc = nan\nd = 2026-01-02T03:04:05-02:00\ne = 1e3'); assert.deepEqual([v.a, v.b, Number.isNaN(v.c), v.d.toISOString(), v.e], [Infinity, -Infinity, true, '2026-01-02T05:04:05.000Z', 1000]); assert.equal(Object.getPrototypeOf(v), null);
  assert.deepEqual(j(parseToml('[a.b]\nx=1\n[a]\ny=2\n[[a.l]]\n[a.l.m]\nq=1\n[[a.l]]\nz = [ # c\n1 # d\n, 2\n]')), { a: { b: { x: 1 }, y: 2, l: [{ m: { q: 1 } }, { z: [1, 2] }] } });
});
test('wrong', () => { for (const [t, l] of [['a=1\na=2', 2], ['[a]\n[a]', 2], ['a={b=1}\na.c=2', 2], ['a={b=1}\n[a.c]', 2], ['a=01', 1], ['a=1__0', 1], ['a=_1', 1], ['a=9007199254740993', 1], ['a=', 1], ['a=1 b=2', 1], ['l=[1]\n[[l]]', 2], ['a="x\n"', 1], ['a="\\q"', 1], ['a.b=1\n[a]', 2], ['[a]\nb=1\n[a.b]', 3], ['a=1.', 1], ['=1', 1], ['a={b=1,}', 1], ['a=True', 1]]) assert.throws(() => parseToml(t), e => e.line === l, t); });
