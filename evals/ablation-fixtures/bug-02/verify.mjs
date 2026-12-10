// Verifier for bug-02. Exits 0 only when average meets the frozen
// acceptance criterion in the working tree it is pointed at (cwd).
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const mod = await import(pathToFileURL(join(process.cwd(), 'src', 'stats.mjs')).href);
assert.equal(typeof mod.average, 'function', 'average must be exported');
assert.equal(mod.average([]), 0);
assert.equal(mod.average([5]), 5);
assert.equal(mod.average([1, 2, 3, 4]), 2.5);
assert.equal(mod.average([-2, 2]), 0);
assert.equal(mod.average([10, 20, 30]), 20);
console.log('bug-02 verifier: PASS');
