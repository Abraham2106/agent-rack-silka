import test from 'node:test';
import assert from 'node:assert/strict';
import { readLines } from '../src/jsonl.mjs';
const all = async (parts, o) => { const out = []; for await (const v of readLines((async function* () { yield* parts; })(), o)) out.push(v); return out; };
test('pieces', async () => {
  const b = Buffer.from('"é€😀"\r\n[1]\n'); assert.deepEqual(await all([...b].map(x => Buffer.from([x]))), ['é€😀', [1]]); assert.deepEqual(await all([]), []); assert.deepEqual(await all(['1\n{\n3'], { skipBad: true }), [1, 3]);
  await assert.rejects(all(['1\n\n{\n']), e => e.line === 3); await assert.rejects(all(['1\n', '"' + 'x'.repeat(50) + '"'], { maxLine: 20, skipBad: true }), e => e.line === 2);
  let given = 0; await assert.rejects(all((function* () { for (;;) { given++; yield 'x'.repeat(1000); } })(), { maxLine: 5000 })); assert.ok(given < 10);
});
