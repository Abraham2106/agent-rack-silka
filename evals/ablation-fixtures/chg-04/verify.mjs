// Verifier for chg-04. Exits 0 only when normalizeTags exists, meets the
// frozen acceptance criterion, and joinTags is unchanged.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const mod = await import(pathToFileURL(join(process.cwd(), 'src', 'tags.mjs')).href);
assert.equal(typeof mod.joinTags, 'function', 'joinTags must stay exported');
assert.equal(typeof mod.normalizeTags, 'function', 'normalizeTags must be exported');
assert.equal(mod.joinTags(['a', 'b']), 'a,b');
assert.deepEqual(mod.normalizeTags(['  Foo ', 'bar', 'FOO', '', '  ', 'Bar']), ['foo', 'bar']);
assert.deepEqual(mod.normalizeTags([]), []);
assert.deepEqual(mod.normalizeTags(['One', 'one', 'ONE']), ['one']);
assert.deepEqual(mod.normalizeTags(['  spaced  ']), ['spaced']);
console.log('chg-04 verifier: PASS');
