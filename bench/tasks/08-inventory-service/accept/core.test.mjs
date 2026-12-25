import test from 'node:test';
import assert from 'node:assert/strict';
import { check } from '../src/validate.mjs';
import { createInventory } from '../src/inventory.mjs';
test('check', () => { assert.deepEqual(check({ type: 'object', fields: { a: { type: 'integer', min: 1 }, b: { type: 'string' } }, optional: ['b'] }, { a: 0, c: 1 }), [{ path: 'a', message: 'too small' }, { path: 'c', message: 'unknown field' }]); });
test('reserve', () => {
  let t = Date.parse('2026-01-01T00:00:00Z'); const i = createInventory({ now: () => new Date(t) });
  i.addProduct({ sku: 'A', name: 'Pen', price: 100, stock: 5 }); const r = i.reserve({ items: [{ sku: 'A', quantity: 3 }] });
  assert.deepEqual([r.expiresAt, i.getProduct('A').available], ['2026-01-01T00:15:00.000Z', 2]); i.confirm(r.id); assert.deepEqual([i.getProduct('A').stock, i.getProduct('A').reserved], [2, 0]);
  assert.throws(() => i.reserve({ items: [{ sku: 'A', quantity: 3 }] }), e => e.code === 'E_STOCK' && e.missing[0].available === 2);
});
