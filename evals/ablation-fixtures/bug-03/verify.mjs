// Verifier for bug-03. Exits 0 only when slugify meets the frozen
// acceptance criterion in the working tree it is pointed at (cwd).
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const mod = await import(pathToFileURL(join(process.cwd(), 'src', 'slug.mjs')).href);
assert.equal(typeof mod.slugify, 'function', 'slugify must be exported');
assert.equal(mod.slugify('Hello, World!'), 'hello-world');
assert.equal(mod.slugify('  Trim   Me  '), 'trim-me');
assert.equal(mod.slugify('already-a-slug'), 'already-a-slug');
assert.equal(mod.slugify('One--Two__Three'), 'one-two-three');
assert.equal(mod.slugify(''), '');
assert.equal(mod.slugify('!!!'), '');
console.log('bug-03 verifier: PASS');
