// Verifier for ref-04. Exits 0 only when shout/whisper keep their exact
// behaviour and trimming happens in exactly one place in source.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const cwd = process.cwd();
const mod = await import(pathToFileURL(join(cwd, 'src', 'shout.mjs')).href);
assert.equal(mod.shout(' hello '), 'HELLO!');
assert.equal(mod.shout(''), '');
assert.equal(mod.shout('   '), '');
assert.equal(mod.whisper(' HeLLo '), 'hello.');
assert.equal(mod.whisper(''), '');
assert.equal(mod.whisper('  '), '');

const source = readFileSync(join(cwd, 'src', 'shout.mjs'), 'utf8');
const trimCount = source.split('.trim()').length - 1;
assert.equal(trimCount, 1, `expected .trim() exactly once, count=${trimCount}`);
console.log('ref-04 verifier: PASS');
