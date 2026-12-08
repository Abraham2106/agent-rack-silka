import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';

test('the Rack load probe rejects lazy imports of TUI and Persistent Runs', (t) => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-rack-boundary-'));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const preload = new URL('../scripts/rack-boundary-probe.mjs', import.meta.url).href;
  const env = { ...process.env, SILKA_BOUNDARY_LANE: 'rack',
    SILKA_BOUNDARY_TRACE: path.join(temp, 'trace.txt') };
  for (const module of ['ui.mjs', 'persistent-runs.mjs']) {
    const url = new URL('../src/silka/' + module, import.meta.url).href;
    const r = spawnSync(process.execPath, ['--import', preload, '--input-type=module', '-e',
      'await import(' + JSON.stringify(url) + ')'], { env, encoding: 'utf8', timeout: 10000 });
    assert.equal(r.status, 1, r.error?.message);
    assert.match(r.stderr, /E_RACK_BOUNDARY/);
    assert.ok(r.stderr.includes(module));
  }
  assert.equal(fs.existsSync(env.SILKA_BOUNDARY_TRACE), false);
});
