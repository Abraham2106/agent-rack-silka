// Verifier for chg-01. Exits 0 only when discountedTotal exists, meets
// the frozen acceptance criterion, and cartTotal is unchanged.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const mod = await import(pathToFileURL(join(process.cwd(), 'src', 'cart.mjs')).href);
assert.equal(typeof mod.cartTotal, 'function', 'cartTotal must stay exported');
assert.equal(typeof mod.discountedTotal, 'function', 'discountedTotal must be exported');
assert.equal(mod.cartTotal([{ price: 10, quantity: 2 }, { price: 3, quantity: 1 }]), 23);
assert.equal(mod.cartTotal([]), 0);
assert.equal(mod.discountedTotal([{ price: 100, quantity: 1 }], 0), 100);
assert.equal(mod.discountedTotal([{ price: 100, quantity: 1 }], 25), 75);
assert.equal(mod.discountedTotal([{ price: 100, quantity: 1 }], 100), 0);
assert.equal(mod.discountedTotal([{ price: 10, quantity: 2 }], 150), 0);
assert.equal(mod.discountedTotal([{ price: 10, quantity: 2 }], -20), 20);
assert.equal(mod.discountedTotal([], 50), 0);
console.log('chg-01 verifier: PASS');
