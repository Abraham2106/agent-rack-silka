import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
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

test('disabled run commands refuse before loading observers, but the legacy activator still works', (t) => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-run-opt-in-'));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const cli = new URL('../src/silka/cli.mjs', import.meta.url);
  const preload = new URL('../scripts/rack-boundary-probe.mjs', import.meta.url).href;
  const profile = path.join(temp, 'profile.json');
  const state = path.join(temp, 'receipt.json');
  const id = (i) => '00000000-0000-4000-8000-00000000000' + i;
  const [project, session, runId, eventId] = [1, 2, 3, 4].map(id);
  const receipt = (binding) => fs.writeFileSync(state, JSON.stringify({
    version: 1, binding: JSON.stringify(binding), phase: 'sent', eventId, status: 'completed', commentId: 42,
  }));
  const watch = ['project', 'watch-completion', project, session,
    '--config', profile, '--repo', 'fixture/repo', '--pr', '7', '--state', state];
  const env = { ...process.env, SILKA_BOUNDARY_LANE: 'rack',
    SILKA_BOUNDARY_TRACE: path.join(temp, 'trace.txt') };
  for (const disabled of [{}, { persistentRuns: false }, { persistentRuns: 'true' }]) {
    fs.writeFileSync(profile, JSON.stringify(disabled));
    receipt([project, session, 1, 'fixture/repo', 7, runId]);
    for (const args of [watch.concat('--run', runId), ['project', 'watch-runs', '--config', profile, '--once']]) {
      const r = spawnSync(process.execPath, ['--import', preload, fileURLToPath(cli), ...args],
        { env, encoding: 'utf8', timeout: 10000 });
      assert.equal(r.status, 1, r.error?.message);
      assert.match(r.stderr, /E_POLICY.*persistentRuns/);
      assert.doesNotMatch(r.stderr, /E_RACK_BOUNDARY/);
    }
  }
  receipt([project, session, 1, 'fixture/repo', 7]);
  const legacy = spawnSync(process.execPath, [fileURLToPath(cli), ...watch], { encoding: 'utf8', timeout: 10000 });
  assert.equal(legacy.status, 0, legacy.stderr);
  assert.deepEqual(JSON.parse(legacy.stdout), { status: 'completed', eventId, commentId: 42 });
});
