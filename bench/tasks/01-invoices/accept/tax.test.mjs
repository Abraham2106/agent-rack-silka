import test from 'node:test';
import assert from 'node:assert/strict';
import { taxOf } from '../src/tax.mjs';
test('tax', () => {
  assert.equal(taxOf(1500, [{ upTo: 1000, rate: 10 }, { upTo: null, rate: 20 }]), 200);
  assert.equal(taxOf(200, [{ upTo: null, rate: 8.25 }]), 16);
});
