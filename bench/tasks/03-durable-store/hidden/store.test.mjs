import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process'; import { pathToFileURL } from 'node:url';
import { open } from '../src/store.mjs';
const temp = t => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'store-')); t.after(() => fs.rmSync(d, { recursive: true, force: true, maxRetries: 5 })); return path.join(d, 's'); };
const all = d => fs.readdirSync(d, { recursive: true, withFileTypes: true }).filter(e => e.isFile()).map(e => path.join(e.parentPath, e.name));
const bytes = d => all(d).reduce((n, f) => n + fs.statSync(f).size, 0);
const biggest = d => all(d).sort((a, b) => fs.statSync(b).size - fs.statSync(a).size)[0];
const url = pathToFileURL(path.resolve('src/store.mjs')).href;
test('reads', async t => {
  const s = await open(temp(t));
  const p = s.set('x1', 'a'); assert.equal(s.get('x1'), 'a'); await p;
  await Promise.all(['x3', 'x2', 'y', '', '\u{1F600}'].map(k => s.set(k, k)));
  assert.deepEqual(s.keys({ prefix: 'x', after: 'x1', limit: 1 }), ['x2']); assert.deepEqual(s.keys({ limit: 0 }), []);
  assert.equal(s.has(''), true); assert.equal(s.get('toString'), undefined); assert.equal(s.has('__proto__'), false);
  await s.set('__proto__', 'p'); assert.equal(s.get('__proto__'), 'p');
  const shot = s.snapshot(); await s.set('y', 'new'); await s.delete('x1');
  assert.equal(shot.get('y'), 'y'); assert.equal(shot.has('x1'), true); assert.equal(shot.size, 7); assert.equal(s.size, 6);
  assert.equal(await s.delete('nope'), false); assert.equal(await s.delete('y'), true);
  await s.close(); await s.close(); assert.throws(() => s.get('x2')); await assert.rejects(async () => s.set('a', 'b'));
});
test('shared fsync', async t => {
  let n = 0; const dir = temp(t);
  const s = await open(dir, { fsync: async h => { n++; await h.sync(); } });
  await Promise.all(Array.from({ length: 1000 }, (_, i) => s.set('k' + i, 'v'))); assert.ok(n > 0 && n < 50, String(n));
  await s.close(); const again = await open(dir); assert.equal(again.size, 1000); await again.close();
});
test('failed write', async t => {
  let fail = false; const s = await open(temp(t), { fsync: async h => { if (fail) throw Error('disk'); await h.sync(); } });
  await s.set('a', '1'); fail = true;
  await assert.rejects(Promise.resolve().then(() => s.set('a', '2')), /disk/); assert.equal(s.get('a'), '1');
  fail = false; await s.set('b', '3'); assert.equal(s.get('b'), '3'); await s.close();
});
test('torn end', async t => {
  const dir = temp(t); let s = await open(dir);
  for (let i = 0; i < 5; i++) await s.set('k' + i, 'v'.repeat(50));
  await s.batch([{ set: 'p', value: '1' }, { set: 'q', value: '2' }]); await s.close();
  const file = biggest(dir), whole = fs.readFileSync(file);
  for (const cut of [1, 5, 20]) {
    fs.writeFileSync(file, whole.subarray(0, whole.length - cut));
    s = await open(dir); assert.equal(s.size, 5, 'cut ' + cut); assert.equal(s.has('p'), false); await s.set('z', '1'); await s.close();
    s = await open(dir); assert.equal(s.size, 6); await s.close();
  }
});
test('damage in the middle', async t => {
  const dir = temp(t); let s = await open(dir);
  for (let i = 0; i < 20; i++) await s.set('key' + i, 'v'.repeat(50));
  await s.close();
  const file = biggest(dir), data = fs.readFileSync(file); const place = data.indexOf('v'.repeat(50), data.length >> 2);
  data[place + 10] ^= 1; fs.writeFileSync(file, data);
  await assert.rejects(open(dir), { code: 'E_CORRUPT' });
});
test('compact', async t => {
  const dir = temp(t); let s = await open(dir, { compactAt: 20000 });
  for (let i = 0; i < 600; i++) await s.set('same', 'x'.repeat(200) + i);
  await new Promise(r => setTimeout(r, 200)); assert.ok(bytes(dir) < 60000, 'by itself ' + bytes(dir));
  const c = s.compact(); const w = s.set('during', '1'); await Promise.all([c, w]); await s.compact(); assert.ok(bytes(dir) < 2000, String(bytes(dir)));
  await s.close(); s = await open(dir); assert.equal(s.get('during'), '1'); assert.equal(s.get('same'), 'x'.repeat(200) + 599); await s.close();
});
test('another process', async t => {
  const dir = temp(t); fs.mkdirSync(dir);
  const child = spawn(process.execPath, ['--input-type=module', '-e', `import { open } from ${JSON.stringify(url)}; const s = await open(${JSON.stringify(dir)}); await s.set('a', '1'); console.log('ready'); setInterval(() => {}, 1000);`], { stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise(r => child.stdout.once('data', r));
  await assert.rejects(open(dir), { code: 'E_LOCKED' });
  child.kill('SIGKILL'); await new Promise(r => child.once('exit', r));
  const s = await open(dir); assert.equal(s.get('a'), '1'); await s.close(); void spawnSync;
});
