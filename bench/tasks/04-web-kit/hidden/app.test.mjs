import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http'; import net from 'node:net';
import { createApp } from '../src/app.mjs';
const start = async (t, build) => { const app = createApp(); build(app); const s = await app.listen(0); t.after(() => s.close()); return ['http://127.0.0.1:' + s.port, s]; };
test('answers', async t => {
  const [b] = await start(t, a => { a.route('GET', '/t', async () => 'é'); a.route('GET', '/b', async () => Buffer.from([1])); a.route('GET', '/n', async () => null); a.route('GET', '/j', async c => ({ q: c.query, k: c.cookies.k, p: c.path }));
    a.route('GET', '/h', async c => { c.headers['Content-Type'] = 'text/html'; c.status = 201; c.setCookie('a', '1'); c.setCookie('b', '2'); return '<p>'; }); a.route('GET', '/zero', async () => 0); });
  let r = await fetch(b + '/t'); assert.equal(r.headers.get('content-type'), 'text/plain; charset=utf-8'); assert.equal(await r.text(), 'é');
  r = await fetch(b + '/b'); assert.equal(r.headers.get('content-type'), 'application/octet-stream');
  r = await fetch(b + '/n'); assert.equal(r.status, 204);
  r = await fetch(b + '/j?a=1', { headers: { cookie: 'k=v' } }); assert.deepEqual(await r.json(), { q: { a: '1' }, k: 'v', p: '/j' });
  r = await fetch(b + '/h'); assert.deepEqual([r.status, r.headers.get('content-type'), r.headers.getSetCookie()], [201, 'text/html', ['a=1', 'b=2']]);
  assert.equal(await (await fetch(b + '/zero')).text(), '0');
  r = await fetch(b + '/t', { method: 'HEAD' }); assert.deepEqual([r.status, r.headers.get('content-length'), await r.text()], [200, '2', '']);
  r = await fetch(b + '/t', { method: 'POST' }); assert.deepEqual([r.status, r.headers.get('allow'), await r.json()], [405, 'GET, HEAD', { error: 'Method not allowed' }]);
});
test('errors and middleware', async t => {
  const seen = [];
  const [b] = await start(t, a => {
    a.use(async (c, next) => { seen.push('in'); const v = await next(); seen.push('out'); return v; });
    a.use(async (c, next) => { if (c.path === '/twice') { await next(); return next(); } return next(); });
    a.route('GET', '/twice', async () => 'x'); a.route('GET', '/bad', async () => { throw Object.assign(Error('no tea'), { status: 418 }); }); a.route('GET', '/boom', async () => { throw Error('secret'); });
    a.route('POST', '/echo', async c => { await c.body(); return { v: await c.body() ?? 'none' }; });
  });
  let r = await fetch(b + '/bad'); assert.deepEqual([r.status, await r.json()], [418, { error: 'no tea' }]);
  r = await fetch(b + '/boom'); assert.deepEqual([r.status, await r.json()], [500, { error: 'Internal error' }]); assert.equal((await fetch(b + '/twice')).status, 500);
  seen.length = 0; assert.equal((await fetch(b + '/none')).status, 404); assert.ok(seen.includes('in'));
  const post = (type, body) => fetch(b + '/echo', { method: 'POST', headers: type ? { 'content-type': type } : {}, body });
  assert.deepEqual(await (await post('Application/JSON; charset=utf-8', '[1]')).json(), { v: [1] }); assert.deepEqual(await (await post('application/x-www-form-urlencoded', 'a=1')).json(), { v: { a: '1' } });
  assert.deepEqual(await (await post('text/plain', 'hey')).json(), { v: 'hey' }); assert.deepEqual(await (await post(undefined, undefined)).json(), { v: 'none' });
  assert.equal((await post('application/json', '{')).status, 400); assert.equal((await post('text/plain', Buffer.from([0xff]))).status, 400); assert.equal((await post('text/plain', 'x'.repeat(100001))).status, 413); assert.equal((await post('text/plain', 'x'.repeat(100000))).status, 200);
});
test('chunked too large, and close waits', async t => {
  const app = createApp(); app.route('POST', '/e', async c => { await c.body(); return 'ok'; }); app.route('GET', '/slow', async () => { await new Promise(r => setTimeout(r, 300)); return 'done'; });
  const s = await app.listen(0); void t;
  const status = await new Promise((resolve, reject) => { const q = http.request({ port: s.port, host: '127.0.0.1', path: '/e', method: 'POST', headers: { 'content-type': 'text/plain' } }, r => { r.resume(); resolve(r.statusCode); }); q.on('error', reject); for (let i = 0; i < 11; i++) q.write('x'.repeat(10000)); q.end(); });
  assert.equal(status, 413);
  const idle = net.connect(s.port, '127.0.0.1'); await new Promise(r => idle.once('connect', r)); idle.on('error', () => {});
  const slow = fetch('http://127.0.0.1:' + s.port + '/slow'); await new Promise(r => setTimeout(r, 100));
  const t0 = Date.now(); await s.close(); assert.ok(Date.now() - t0 < 3000); assert.equal(await (await slow).text(), 'done'); idle.destroy();
});
