import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createInventory } from '../src/inventory.mjs'; import { startServer } from '../src/server.mjs'; import { createClient } from '../src/client.mjs';
async function up(t, token) { const inventory = createInventory(); inventory.addProduct({ sku: 'A', name: 'Pen', price: 1, stock: 10 }); const s = await startServer({ inventory, token }); t.after(() => s.close()); const base = 'http://127.0.0.1:' + s.port;
  return { inventory, base, call: async (method, path, body, headers = {}) => { const r = await fetch(base + path, { method, headers: { 'content-type': 'application/json', ...headers }, body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body) }); const text = await r.text(); return { status: r.status, headers: r.headers, body: text ? JSON.parse(text) : undefined }; } }; }
test('conditions', async t => {
  const { call } = await up(t); let r = await call('GET', '/products/A'); assert.equal(r.headers.get('etag'), '"1"'); assert.equal((await call('GET', '/products/A', undefined, { 'if-none-match': '"1"' })).status, 304);
  assert.deepEqual([(await call('PATCH', '/products/A', { price: 2 })).status, (await call('PATCH', '/products/A', { price: 2 }, { 'if-match': '"7"' })).status, (await call('PATCH', '/products/A', { price: 2 }, { 'if-match': '"1"' })).status], [428, 412, 200]);
  r = await call('POST', '/products', '{'); assert.deepEqual([r.status, r.body.error.code], [400, 'E_INVALID']); r = await call('POST', '/products', { sku: 'B' }); assert.equal(r.body.error.problems[0].path, 'name'); r = await call('POST', '/products', '"' + 'x'.repeat(70000) + '"'); assert.equal(r.status, 413);
  r = await call('DELETE', '/products/A'); assert.deepEqual([r.status, r.body.error.code, r.headers.get('allow')], [405, 'E_METHOD', 'GET, PATCH']); assert.equal((await call('GET', '/nope')).status, 404); assert.equal((await call('GET', '/products?limit=x')).status, 400); assert.equal((await call('GET', '/events?since=0')).body.length, 2);
  r = await call('POST', '/reservations', { items: [{ sku: 'A', quantity: 99 }] }); assert.deepEqual([r.status, r.body.error.missing[0].available], [409, 10]);
});
test('token and keys', async t => {
  const { call, inventory } = await up(t, 'secret'); const h = { authorization: 'Bearer secret', 'idempotency-key': 'k1' }, order = { items: [{ sku: 'A', quantity: 1 }] };
  assert.equal((await call('POST', '/reservations', order)).status, 401); assert.equal((await call('POST', '/reservations', order, { authorization: 'Bearer secre' })).status, 401); assert.equal((await call('GET', '/products/A')).status, 200);
  const all = await Promise.all([1, 2, 3].map(() => call('POST', '/reservations', order, h))); assert.deepEqual(new Set(all.map(r => r.body.id)).size, 1); assert.ok(all.every(r => r.status === 201)); assert.equal(all[0].headers.get('location'), '/reservations/' + all[0].body.id); assert.equal(inventory.getProduct('A').reserved, 1);
  assert.equal((await call('POST', '/reservations', { items: [{ sku: 'A', quantity: 2 }] }, h)).status, 422); const id = all[0].body.id; assert.equal((await call('POST', `/reservations/${id}/release`, undefined, h)).status, 200); assert.equal((await call('POST', `/reservations/${id}/confirm`, undefined, h)).status, 409);
});
test('client retries', async t => {
  const seen = []; let n = 0; const s = http.createServer((q, r) => { seen.push([q.method, q.headers['idempotency-key']]); n++; if (n <= 2) { q.socket.destroy(); return; } if (n === 3) { r.writeHead(503); r.end('{"error":{"code":"E_BUSY","message":"x"}}'); return; } r.writeHead(201, { 'content-type': 'application/json' }); r.end('{"id":"1"}'); }); await new Promise(r => s.listen(0, '127.0.0.1', r)); t.after(() => s.close());
  const waits = []; const c = createClient({ base: 'http://127.0.0.1:' + s.address().port, wait: async ms => { waits.push(ms); } }); assert.equal((await c.reserve({ items: [] })).id, '1'); assert.deepEqual(waits, [100, 200, 400]); assert.equal(new Set(seen.map(v => v[1])).size, 1); assert.ok(seen[0][1]);
  await c.reserve({}); assert.notEqual(seen.at(-1)[1], seen[0][1]); n = 0; await assert.rejects(c.addProduct({})); assert.equal(n, 1);
});
test('all pages', async t => { const { base, inventory } = await up(t); for (let i = 0; i < 45; i++) inventory.addProduct({ sku: 'P' + String(i).padStart(2, '0'), name: 'x', price: 1, stock: 1 }); const got = []; for await (const p of createClient({ base }).products({ text: 'x' })) got.push(p.sku); assert.equal(new Set(got).size, 45); });
