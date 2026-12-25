import test from 'node:test';
import assert from 'node:assert/strict';
import { taxOf } from '../src/tax.mjs';
test('exact and even', () => {
  const flat = rate => [{ upTo: null, rate }];
  assert.equal(taxOf(600, flat(8.25)), 50); // 49.5
  assert.equal(taxOf(1, flat(50)), 0); assert.equal(taxOf(3, flat(50)), 2);
  assert.equal(taxOf(50, flat(1.1)), 1); assert.equal(taxOf(1000, flat(1.15)), 12); // 0.55, 11.5
  assert.equal(taxOf(-5, flat(10)), 0); assert.equal(taxOf(0, flat(10)), 0);
  assert.equal(taxOf(1000, [{ upTo: 1000, rate: 10 }, { upTo: null, rate: 50 }]), 100);
  assert.equal(taxOf(15, [{ upTo: 5, rate: 10 }, { upTo: 10, rate: 10 }, { upTo: null, rate: 10 }]), 2); // rounded once
});
test('rules', () => {
  for (const r of [[], [{ upTo: 100, rate: 1 }], [{ upTo: 100, rate: 1 }, { upTo: 100, rate: 1 }, { upTo: null, rate: 1 }], [{ upTo: null, rate: 1 }, { upTo: null, rate: 1 }]]) assert.throws(() => taxOf(5, r));
});
