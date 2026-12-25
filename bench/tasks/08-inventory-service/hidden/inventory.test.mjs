import test from 'node:test';
import assert from 'node:assert/strict';
import { createInventory } from '../src/inventory.mjs';
const make = () => { const c = { t: Date.parse('2026-01-01T00:00:00Z') }; const i = createInventory({ now: () => new Date(c.t) }); for (const [sku, stock] of [['B', 2], ['A', 5]]) i.addProduct({ sku, name: 'Name ' + sku, price: 1, stock }); return { c, i }; };
const code = (f, c) => assert.throws(f, e => { assert.equal(e.code, c); return true; });
test('all or nothing', () => {
  const { i } = make(); assert.throws(() => i.reserve({ items: [{ sku: 'A', quantity: 3 }, { sku: 'B', quantity: 3 }, { sku: 'A', quantity: 3 }] }), e => { assert.deepEqual(e.missing, [{ sku: 'A', requested: 6, available: 5 }, { sku: 'B', requested: 3, available: 2 }]); return true; });
  assert.equal(i.getProduct('A').reserved, 0); assert.equal(i.getProduct('A').version, 1); const r = i.reserve({ items: [{ sku: 'A', quantity: 1 }, { sku: 'B', quantity: 1 }, { sku: 'A', quantity: 1 }] }); assert.deepEqual(r.items, [{ sku: 'A', quantity: 2 }, { sku: 'B', quantity: 1 }]); assert.equal(i.getProduct('A').version, 2);
  code(() => i.reserve({ items: [{ sku: 'Q', quantity: 1 }] }), 'E_NOT_FOUND'); for (const o of [{}, { items: [] }, { items: [{ sku: 'A', quantity: 0 }] }, { items: [{ sku: 'A', quantity: 1 }], minutes: 0 }]) code(() => i.reserve(o), 'E_INVALID');
});
test('states', () => {
  const { c, i } = make(); const r = i.reserve({ items: [{ sku: 'A', quantity: 2 }], minutes: 1 }), q = i.reserve({ items: [{ sku: 'A', quantity: 1 }], minutes: 5 });
  i.release(q.id); assert.equal(i.release(q.id).state, 'released'); code(() => i.confirm(q.id), 'E_STATE'); c.t += 59999; assert.equal(i.getReservation(r.id).state, 'open'); c.t += 1; assert.equal(i.getProduct('A').available, 5); assert.equal(i.getReservation(r.id).state, 'expired'); code(() => i.confirm(r.id), 'E_EXPIRED');
  const k = i.reserve({ items: [{ sku: 'B', quantity: 2 }] }); i.confirm(k.id); const v = i.getProduct('B').version; i.confirm(k.id); assert.equal(i.getProduct('B').version, v); assert.equal(i.getProduct('B').stock, 0); code(() => i.release(k.id), 'E_STATE'); code(() => i.getReservation('x'), 'E_NOT_FOUND');
  assert.deepEqual(i.events().map(e => [e.id, e.type]), [[1, 'product-added'], [2, 'product-added'], [3, 'reserved'], [4, 'reserved'], [5, 'released'], [6, 'expired'], [7, 'reserved'], [8, 'confirmed']]); assert.equal(i.events(7).length, 1);
});
test('update, copies, list', () => {
  const { i } = make(); code(() => i.updateProduct('A', { price: 2 }, 9), 'E_VERSION'); assert.equal(i.updateProduct('A', { price: 2 }, 1).version, 2); i.reserve({ items: [{ sku: 'A', quantity: 4 }] }); code(() => i.updateProduct('A', { stock: 3 }, 3), 'E_STOCK'); code(() => i.updateProduct('A', { sku: 'C' }, 3), 'E_INVALID');
  i.getProduct('A').stock = 99; assert.equal(i.getProduct('A').stock, 5); code(() => i.addProduct({ sku: 'A', name: 'x', price: 1, stock: 1 }), 'E_EXISTS'); code(() => i.addProduct({ sku: 'a', name: 'x', price: 1, stock: 1 }), 'E_INVALID');
  const p = i.list({ limit: 1 }); assert.deepEqual([p.items[0].sku, p.next], ['A', 'A']); const p2 = i.list({ limit: 1, after: p.next }); assert.deepEqual([p2.items[0].sku, p2.next], ['B', null]); assert.equal(i.list({ text: 'NAME b' }).items.length, 1); code(() => i.list({ limit: 0 }), 'E_INVALID');
});
