// The Rack-boundary probe is a Node module-customization hook (`initialize` and
// `load` are resolved by name by the loader worker), so no source file imports
// them. This pins their contract directly: the e2e scripts rely on it to prove
// the Rack lanes never load the TUI or run-store modules.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { initialize, load } from '../scripts/rack-boundary-probe.mjs';

const source = new URL('../src/silka/', import.meta.url).href;

test('initialize rejects an unknown lane and accepts rack and bridge', () => {
  assert.throws(() => initialize({ lane: 'tui', trace: 'x' }), /Invalid Rack boundary lane/);
  assert.doesNotThrow(() => initialize({ lane: 'rack', trace: path.join(os.tmpdir(), 'unused-trace') }));
});

test('load passes foreign URLs through, traces allowed modules and refuses TUI and run modules', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-boundary-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const trace = path.join(dir, 'loaded.txt');
  initialize({ lane: 'bridge', trace });
  const next = async (url) => ({ url, format: 'module', source: '' });

  const foreign = await load('file:///elsewhere/mod.mjs', {}, next);
  assert.equal(foreign.url, 'file:///elsewhere/mod.mjs');
  assert.equal(fs.existsSync(trace), false, 'foreign modules are not traced');

  await load(source + 'paths.mjs', {}, next);
  assert.equal(fs.readFileSync(trace, 'utf8'), 'paths.mjs\n');

  for (const forbidden of ['ui.mjs', 'ui/chat.mjs', 'persistent-runs.mjs', 'runs/run-store.mjs', 'run-tools-v2.json']) {
    await assert.rejects(load(source + forbidden, {}, next), { code: 'E_RACK_BOUNDARY' }, forbidden);
  }
  assert.equal(fs.readFileSync(trace, 'utf8'), 'paths.mjs\n', 'forbidden modules are never traced');
});
