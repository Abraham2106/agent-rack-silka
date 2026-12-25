import test from 'node:test';
import assert from 'node:assert/strict';
import { createRouter } from '../src/router.mjs';
test('choices', () => {
  const r = createRouter();
  r.add('GET', '/*all', 'all'); r.add('GET', '/a/:x/c', 'axc'); r.add('GET', '/a/b/:y', 'aby'); r.add('POST', '/a/b/d', 'post'); r.add('GET', '/', 'home');
  const f = (p, m = 'GET') => { const v = r.find(m, p); return v && (v.allowed ?? [v.handler, { ...v.params }]); };
  assert.deepEqual(f('/a/b/c'), ['aby', { y: 'c' }]); assert.deepEqual(f('/a/z/c'), ['axc', { x: 'z' }]); assert.deepEqual(f('/a/z/d'), ['all', { all: 'a/z/d' }]);
  assert.deepEqual(f('/'), ['home', {}]); assert.deepEqual(f('/a/'), ['all', { all: 'a/' }]); assert.deepEqual(f('/a/b/d'), ['aby', { y: 'd' }]);
  assert.deepEqual(f('/q', 'PUT'), ['GET', 'HEAD']); assert.deepEqual(f('/a/b/d', 'PUT'), ['GET', 'HEAD', 'POST']); assert.deepEqual(f('/a/b/d', 'HEAD'), ['aby', { y: 'd' }]);
});
test('exact, decode, wrong', () => {
  const r = createRouter(); r.add('GET', '/f/:n', 1); r.add('GET', '/s/*rest', 2);
  assert.equal(r.find('GET', '/f/'), null); assert.equal(r.find('GET', '/f/a/'), null); assert.equal(r.find('GET', '/f/%zz'), null);
  assert.equal(r.find('GET', '/f/a%2Fb').params.n, 'a/b'); assert.equal(r.find('GET', '/s/').params.rest, ''); assert.equal(r.find('GET', '/s/a/b').params.rest, 'a/b');
  for (const p of ['/f/:other', 'x', '/:a/:a', '/*a/b']) assert.throws(() => r.add('GET', p, 0), p);
  r.add('HEAD', '/f/:n', 9); assert.equal(r.find('HEAD', '/f/a').handler, 9);
});
