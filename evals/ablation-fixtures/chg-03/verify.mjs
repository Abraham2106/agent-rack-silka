// Verifier for chg-03. Exits 0 only when uniqueSorted exists, meets the
// frozen acceptance criterion, does not mutate its input, and sum is
// unchanged.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const mod = await import(pathToFileURL(join(process.cwd(), 'src', 'lists.mjs')).href);
assert.equal(typeof mod.sum, 'function', 'sum must stay exported');
assert.equal(typeof mod.uniqueSorted, 'function', 'uniqueSorted must be exported');
assert.equal(mod.sum([1, 2, 3]), 6);
assert.equal(mod.sum([]), 0);
const input = [3, 1, 3, -2, 1, 10];
assert.deepEqual(mod.uniqueSorted(input), [-2, 1, 3, 10]);
assert.deepEqual(input, [3, 1, 3, -2, 1, 10], 'uniqueSorted must not mutate its input');
assert.deepEqual(mod.uniqueSorted([]), []);
assert.deepEqual(mod.uniqueSorted([7, 7, 7]), [7]);
console.log('chg-03 verifier: PASS');
