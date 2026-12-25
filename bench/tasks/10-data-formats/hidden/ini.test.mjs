import test from 'node:test';
import assert from 'node:assert/strict';
import { parseIni, formatIni } from '../src/ini.mjs';
const j = v => JSON.parse(JSON.stringify(v));
test('parse', () => {
  assert.deepEqual(j(parseIni('a=b;c\nd = e #f\n; z\nflag\n g = "x;\\n\\"" ; k\r\nempty=\n[s]\nk=1\n[t]\n[s]\nl=a=b\n')), { a: 'b;c', d: 'e', flag: true, g: 'x;\n"', empty: '', s: { k: '1', l: 'a=b' }, t: {} }); assert.equal(Object.getPrototypeOf(parseIni('')), null); assert.equal({}.x, undefined);
  const p = parseIni('[__proto__]\nx=1'); assert.equal(Object.keys(p)[0], '__proto__'); assert.equal({}.x, undefined); assert.equal(parseIni('a=1\na=2').a, '2');
  for (const [t, l] of [['a=1\n[a]', 2], ['[a.b]\n[a]\nb=1', 3], ['\n[a', 2], ['a="x', 1], ['a="\\q"', 1], ['=1', 1]]) assert.throws(() => parseIni(t), e => e.line === l, t);
});
test('round trip', () => { for (const x of [{ a: ' x', b: true, c: ['1', ''], d: { e: { f: 'a;b # c' }, g: {} } }, { s: { t: 'x' }, z: '"q"' }, { a: 'x\ny\\', e: '' , t: 'true' }]) assert.deepEqual(j(parseIni(formatIni(x))), x); assert.equal(formatIni({ d: { e: { f: '1' } }, a: '1' }), 'a = 1\n\n[d.e]\nf = 1\n'); assert.equal(formatIni({ d: {} }), '[d]\n'); });
