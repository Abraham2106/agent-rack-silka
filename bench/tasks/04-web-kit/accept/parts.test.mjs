import test from 'node:test';
import assert from 'node:assert/strict';
import { createRouter } from '../src/router.mjs';
import { parseQuery, formatQuery } from '../src/query.mjs';
import { parseCookies, formatCookie } from '../src/cookies.mjs';
test('router', () => {
  const r = createRouter(); r.add('GET', '/users/:id', 'one'); r.add('GET', '/users/me', 'me');
  assert.deepEqual({ ...r.find('GET', '/users/me') }.handler, 'me');
  assert.equal(r.find('GET', '/users/a%20b').params.id, 'a b');
  assert.deepEqual(r.find('POST', '/users/me').allowed, ['GET', 'HEAD']);
  assert.equal(r.find('GET', '/x'), null);
});
test('query and cookies', () => {
  assert.equal(JSON.stringify(parseQuery('a=1&a=2&b[c]=x+y')), '{"a":["1","2"],"b":{"c":"x y"}}');
  assert.equal(formatQuery({ a: ['x y'], b: { c: 1 } }), 'a[]=x%20y&b[c]=1');
  assert.equal(parseCookies('a=1; b="2"').b, '2');
  assert.equal(formatCookie('s', 'a b', { maxAge: 5, path: '/', sameSite: 'lax' }), 's=a%20b; Max-Age=5; Path=/; SameSite=Lax');
});
