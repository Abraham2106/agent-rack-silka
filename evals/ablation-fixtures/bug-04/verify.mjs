// Verifier for bug-04. Exits 0 only when parseCsvLine meets the frozen
// acceptance criterion in the working tree it is pointed at (cwd).
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const mod = await import(pathToFileURL(join(process.cwd(), 'src', 'csv.mjs')).href);
assert.equal(typeof mod.parseCsvLine, 'function', 'parseCsvLine must be exported');
assert.deepEqual(mod.parseCsvLine('a,b,c'), ['a', 'b', 'c']);
assert.deepEqual(mod.parseCsvLine('"a,b",c'), ['a,b', 'c']);
assert.deepEqual(mod.parseCsvLine('"say ""hi""",x'), ['say "hi"', 'x']);
assert.deepEqual(mod.parseCsvLine('a,,c'), ['a', '', 'c']);
assert.deepEqual(mod.parseCsvLine('""'), ['']);
assert.deepEqual(mod.parseCsvLine('single'), ['single']);
console.log('bug-04 verifier: PASS');
