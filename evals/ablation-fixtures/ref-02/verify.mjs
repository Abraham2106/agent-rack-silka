// Verifier for ref-02. Exits 0 only when both formatters keep their exact
// behaviour and the shared entry template appears exactly once in source.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const cwd = process.cwd();
const mod = await import(pathToFileURL(join(cwd, 'src', 'report.mjs')).href);
assert.equal(mod.formatUserEntry({ id: 1, name: 'Ada', status: 'active' }), '1: Ada (active)');
assert.equal(mod.formatGuestEntry({ id: 2, name: 'Guest', status: 'waiting' }), '2: Guest (waiting)');
assert.equal(mod.formatUserEntry({ id: 3, name: 'Bo', status: 'off' }), '3: Bo (off)');

const source = readFileSync(join(cwd, 'src', 'report.mjs'), 'utf8');
const templateCount = source.split('} (${').length - 1;
assert.equal(templateCount, 1, `expected the shared entry template exactly once, count=${templateCount}`);
console.log('ref-02 verifier: PASS');
