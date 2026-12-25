import test from 'node:test';
import assert from 'node:assert/strict';
import { parseIni, formatIni } from '../src/ini.mjs'; import { readLines } from '../src/jsonl.mjs'; import { parseToml } from '../src/toml.mjs';
import { parseSize, formatSize } from '../src/bytes.mjs'; import { parseDuration, formatDuration } from '../src/duration.mjs'; import { matcher } from '../src/glob.mjs';
const j = v => JSON.parse(JSON.stringify(v));
test('ini', () => { assert.deepEqual(j(parseIni('a = 1 ; x\n[s.t]\nb[] = "q "\n')), { a: '1', s: { t: { b: ['q '] } } }); assert.equal(formatIni({ a: '1', s: { b: 'x' } }), 'a = 1\n\n[s]\nb = x\n'); });
test('jsonl', async () => { const out = []; for await (const v of readLines((async function* () { yield '{"a":'; yield Buffer.from('1}\n\n2'); })())) out.push(v); assert.deepEqual(out, [{ a: 1 }, 2]); });
test('toml', () => { assert.deepEqual(j(parseToml('a.b = 1_000\n[[l]]\nx = "y" # c\n[[l]]\nx = [1,\n 2,]\n')), { a: { b: 1000 }, l: [{ x: 'y' }, { x: [1, 2] }] }); });
test('small', () => { assert.equal(parseSize('1.5 KiB'), 1536); assert.equal(formatSize(1536), '1.5 KiB'); assert.equal(parseDuration('1h 30m'), 5400000); assert.equal(formatDuration(5400000), '1h 30m'); assert.equal(matcher('src/**/*.{js,mjs}')('src/a/b.mjs'), true); });
