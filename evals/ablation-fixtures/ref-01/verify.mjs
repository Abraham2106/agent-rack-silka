// Verifier for ref-01. Exits 0 only when test/greeter.test.mjs exists,
// contains at least three test cases, passes under node --test, and the
// greet behaviour is unchanged.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const cwd = process.cwd();
const mod = await import(pathToFileURL(join(cwd, 'src', 'greeter.mjs')).href);
assert.equal(mod.greet('Ada'), 'Hello, Ada!');
assert.equal(mod.greet('  Ada  '), 'Hello, Ada!');
assert.equal(mod.greet(''), 'Hello!');
assert.equal(mod.greet('   '), 'Hello!');

const testPath = join(cwd, 'test', 'greeter.test.mjs');
assert.ok(existsSync(testPath), 'test/greeter.test.mjs must exist');
const source = readFileSync(testPath, 'utf8');
const caseCount = (source.match(/\btest\s*\(/g) ?? []).length;
assert.ok(caseCount >= 3, `expected at least 3 test() cases, found ${caseCount}`);

const run = spawnSync(process.execPath, ['--test', 'test/greeter.test.mjs'], { cwd, encoding: 'utf8', timeout: 60000 });
assert.equal(run.status, 0, `node --test failed:\n${run.stdout ?? ''}\n${run.stderr ?? ''}`);
console.log('ref-01 verifier: PASS');
