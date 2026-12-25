import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { open } from '../src/store.mjs';
const temp = t => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'store-')); t.after(() => fs.rmSync(d, { recursive: true, force: true, maxRetries: 5 })); return d; };
test('it keeps what was written', async t => {
  const dir = path.join(temp(t), 'a', 'b');
  let s = await open(dir);
  await s.set('b', '2'); await s.batch([{ set: 'a', value: '1' }, { delete: 'b' }, { set: 'c\n', value: 'é"' }]);
  await assert.rejects(open(dir), { code: 'E_LOCKED' });
  await s.close();
  s = await open(dir);
  assert.deepEqual(s.keys(), ['a', 'c\n']); assert.equal(s.get('c\n'), 'é"'); assert.equal(s.size, 2);
  await s.close();
});
