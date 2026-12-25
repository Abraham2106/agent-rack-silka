import test from 'node:test';
import assert from 'node:assert/strict';
import { parseQuery, formatQuery } from '../src/query.mjs';
import { parseCookies, formatCookie } from '../src/cookies.mjs';
const j = t => JSON.parse(JSON.stringify(parseQuery(t)));
test('parse', () => {
  assert.equal(Object.getPrototypeOf(parseQuery('')), null);
  assert.deepEqual(j('a[]=1'), { a: ['1'] }); assert.deepEqual(j('a[b][c]=1&a[b][d]=2'), { a: { b: { c: '1', d: '2' } } }); assert.deepEqual(j('a&&b=&=x'), { a: '', b: '', '': 'x' });
  assert.deepEqual(j('a=1&a[b]=2'), { a: { b: '2' } }); assert.deepEqual(j('a[b]=2&a=1'), { a: '1' }); assert.deepEqual(j('a=%zz&b=a=b'), { a: '%zz', b: 'a=b' });
  assert.deepEqual(j('__proto__=1&a[__proto__][x]=1&constructor=2&ok=1'), { ok: '1' }); assert.equal({}.x, undefined);
  assert.deepEqual(j('a[b][c][d][e][f][g]=1'), { 'a[b][c][d][e][f][g]': '1' }); assert.deepEqual(j('a%5Bb%5D=1'), { a: { b: '1' } });
});
test('format', () => {
  assert.equal(formatQuery({ 'a&b': 'c=d', n: null, u: undefined, z: 0, l: [1, 2] }), 'a%26b=c%3Dd&z=0&l[]=1&l[]=2'); assert.equal(formatQuery({}), '');
  const v = { a: { b: { c: '1' } }, l: ['x', 'y&'] }; assert.deepEqual(j(formatQuery(v)), v);
});
test('cookies', () => {
  const c = parseCookies('a=1; a=2; x; q="a b"; e=%20; bad=%zz; eq=a=b; __proto__=1');
  assert.equal(Object.getPrototypeOf(c), null); assert.deepEqual([c.a, c.x, c.q, c.e, c.bad, c.eq], ['1', undefined, 'a b', ' ', '%zz', 'a=b']); assert.deepEqual(Object.keys(parseCookies(undefined ?? '')), []);
  assert.equal(formatCookie('a', '', { httpOnly: true, secure: true, sameSite: 'none', domain: 'x.y', expires: new Date(0), maxAge: 0, path: '/' }), 'a=; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Path=/; Domain=x.y; HttpOnly; Secure; SameSite=None');
  for (const [n, o] of [['a b', {}], ['', {}], ['a;', {}], ['a', { sameSite: 'none' }], ['a', { path: '/;x' }], ['a', { domain: 'a\r\nb' }], ['a', { maxAge: 1.5 }], ['a', { sameSite: 'other' }]]) assert.throws(() => formatCookie(n, 'v', o), n);
});
