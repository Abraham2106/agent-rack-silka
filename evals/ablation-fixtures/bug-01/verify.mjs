// Verifier for bug-01. Exits 0 only when clampPercent meets the frozen
// acceptance criterion in the working tree it is pointed at (cwd).
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const mod = await import(pathToFileURL(join(process.cwd(), 'src', 'percent.mjs')).href);
assert.equal(typeof mod.clampPercent, 'function', 'clampPercent must be exported');
assert.equal(mod.clampPercent(-5), 0);
assert.equal(mod.clampPercent(0), 0);
assert.equal(mod.clampPercent(42.5), 42.5);
assert.equal(mod.clampPercent(100), 100);
assert.equal(mod.clampPercent(101), 100);
assert.equal(mod.clampPercent(1000), 100);
console.log('bug-01 verifier: PASS');
