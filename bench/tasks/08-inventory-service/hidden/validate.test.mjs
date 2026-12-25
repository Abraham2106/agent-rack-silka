import test from 'node:test';
import assert from 'node:assert/strict';
import { check } from '../src/validate.mjs';
const one = (s, v) => check(s, v).map(p => p.path + ':' + p.message);
test('messages', () => {
  for (const [s, v, m] of [[{ type: 'string' }, 1, 'must be a string'], [{ type: 'integer' }, 1.5, 'must be an integer'], [{ type: 'integer' }, '1', 'must be an integer'], [{ type: 'boolean' }, 0, 'must be a boolean'], [{ type: 'list', of: { type: 'string' } }, {}, 'must be a list'], [{ type: 'object', fields: {} }, [], 'must be an object'], [{ type: 'object', fields: {} }, null, 'must be an object'], [{ type: 'string', min: 1 }, '', 'too short'], [{ type: 'string', max: 1 }, 'ab', 'too long'], [{ type: 'string', pattern: '^a+$' }, 'b', 'has a wrong format'], [{ type: 'integer', max: 1 }, 2, 'too large'], [{ type: 'one', values: ['a', 'b'] }, 'c', 'must be one of a, b'], [{ type: 'list', of: { type: 'string' }, max: 1 }, ['a', 1], 'too long']]) assert.deepEqual(one(s, v), [':' + m]);
  const s = { type: 'object', fields: { items: { type: 'list', of: { type: 'object', fields: { name: { type: 'string' }, toString: { type: 'string' } } } } } };
  assert.deepEqual(one(s, { z: 1, items: [{ name: 1 }, 5] }), ['items[0].name:must be a string', 'items[0].toString:required', 'items[1]:must be an object', 'z:unknown field']); assert.deepEqual(one(s, {}), ['items:required']);
});
