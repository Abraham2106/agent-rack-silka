import test from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.mjs';
test('app', async () => {
  const app = createApp();
  app.use(async (c, next) => { c.headers['x-a'] = '1'; return next(); });
  app.route('POST', '/sum', async c => { const { a, b } = await c.body(); return { sum: a + b }; });
  const s = await app.listen(0), base = 'http://127.0.0.1:' + s.port;
  const r = await fetch(base + '/sum', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"a":1,"b":2}' });
  assert.deepEqual([r.status, await r.json(), r.headers.get('x-a')], [200, { sum: 3 }, '1']);
  const no = await fetch(base + '/no'); assert.deepEqual([no.status, await no.json()], [404, { error: 'Not found' }]);
  await s.close();
});
