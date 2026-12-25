import test from 'node:test';
import assert from 'node:assert/strict';
import { createInventory } from '../src/inventory.mjs';
import { startServer } from '../src/server.mjs';
import { createClient } from '../src/client.mjs';
test('client and server', async t => {
  const s = await startServer({ inventory: createInventory(), token: 'k' }); t.after(() => s.close()); const c = createClient({ base: 'http://127.0.0.1:' + s.port, token: 'k' });
  await c.addProduct({ sku: 'A', name: 'Pen', price: 100, stock: 5 }); const r = await c.reserve({ items: [{ sku: 'A', quantity: 3 }] }); assert.equal((await c.confirm(r.id)).state, 'confirmed');
  await assert.rejects(c.getProduct('Z'), { code: 'E_NOT_FOUND', status: 404 }); const names = []; for await (const p of c.products()) names.push(p.name); assert.deepEqual(names, ['Pen']);
});
