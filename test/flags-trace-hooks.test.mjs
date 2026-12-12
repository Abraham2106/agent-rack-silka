// flags-trace-hooks.mjs is a Node module-customization hook (the loader worker
// resolves `initialize` and `resolve` by name), so nothing imports it. This pins
// the trace contract the feature-flag tests depend on.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { initialize, resolve } from './flags-trace-hooks.mjs';

test('resolve traces only src/silka modules, and only once initialize gave it a trace file', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-trace-hooks-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const trace = path.join(dir, 'trace.txt');
  const next = async (specifier) => ({ url: specifier });

  initialize({});
  await resolve('file:///repo/src/silka/paths.mjs', {}, next);
  assert.equal(fs.existsSync(trace), false, 'no trace file configured: nothing is written');

  initialize({ traceFile: trace });
  await resolve('file:///repo/src/silka/paths.mjs', {}, next);
  await resolve('file:///repo/src/silka/runs/run-store.mjs', {}, next);
  await resolve('file:///repo/test/other.mjs', {}, next);
  await resolve('node:fs', {}, next);
  assert.deepEqual(fs.readFileSync(trace, 'utf8').trim().split('\n'),
    ['/repo/src/silka/paths.mjs', '/repo/src/silka/runs/run-store.mjs']);
});
