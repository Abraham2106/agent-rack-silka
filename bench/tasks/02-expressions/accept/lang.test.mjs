import test from 'node:test';
import assert from 'node:assert/strict';
import { run, format, LangError } from '../src/lang.mjs';
test('values', () => {
  assert.equal(run('-2^2'), -4);
  assert.equal(run('let add = (a, b) => a + b\nadd(1, 2) * 3'), 9);
  assert.deepEqual(run('map(range(3), n => n * k)', { k: 2 }), [0, 2, 4]);
  assert.equal(run('let f = n => if n == 0 then 0 else 1 + f(n - 1); f(5000)'), 5000);
});
test('errors and format', () => {
  assert.throws(() => run('1 +\n  x'), e => e instanceof LangError && e.line === 2 && e.column === 3);
  assert.equal(format('let  x=(1+2)*3 ; (x)=>((x))'), 'let x = (1 + 2) * 3\nx => x\n');
});
