// Verifier for chg-02. Exits 0 only when countWords exists, meets the
// frozen acceptance criterion, and initials is unchanged.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const mod = await import(pathToFileURL(join(process.cwd(), 'src', 'text.mjs')).href);
assert.equal(typeof mod.initials, 'function', 'initials must stay exported');
assert.equal(typeof mod.countWords, 'function', 'countWords must be exported');
assert.equal(mod.initials('Ada Lovelace'), 'AL');
assert.equal(mod.initials('  grace   hopper '), 'GH');
assert.equal(mod.countWords(''), 0);
assert.equal(mod.countWords('   '), 0);
assert.equal(mod.countWords('one'), 1);
assert.equal(mod.countWords('one  two\tthree\nfour'), 4);
assert.equal(mod.countWords('  padded words here  '), 3);
console.log('chg-02 verifier: PASS');
