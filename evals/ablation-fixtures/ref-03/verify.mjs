// Verifier for ref-03. Exits 0 only when test/temperature.test.mjs
// exists, contains at least four test cases, passes under node --test,
// and both conversions keep their exact behaviour.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const cwd = process.cwd();
const mod = await import(pathToFileURL(join(cwd, 'src', 'temperature.mjs')).href);
assert.equal(mod.celsiusToFahrenheit(0), 32);
assert.equal(mod.celsiusToFahrenheit(100), 212);
assert.equal(mod.celsiusToFahrenheit(-40), -40);
assert.equal(mod.fahrenheitToCelsius(32), 0);
assert.equal(mod.fahrenheitToCelsius(212), 100);
assert.equal(mod.fahrenheitToCelsius(-40), -40);

const testPath = join(cwd, 'test', 'temperature.test.mjs');
assert.ok(existsSync(testPath), 'test/temperature.test.mjs must exist');
const source = readFileSync(testPath, 'utf8');
const caseCount = (source.match(/\btest\s*\(/g) ?? []).length;
assert.ok(caseCount >= 4, `expected at least 4 test() cases, found ${caseCount}`);
const assertionCount = (source.match(/\bassert\./g) ?? []).length;
assert.ok(assertionCount >= 5, `expected at least 5 assertions, found ${assertionCount}`);

const run = spawnSync(process.execPath, ['--test', 'test/temperature.test.mjs'], { cwd, encoding: 'utf8', timeout: 60000 });
assert.equal(run.status, 0, `node --test failed:\n${run.stdout ?? ''}\n${run.stderr ?? ''}`);
console.log('ref-03 verifier: PASS');
