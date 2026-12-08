import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const cli = path.resolve(here, '../src/silka/cli.mjs');

function runDoctor(args, env = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-doctor-cfg-'));
  return spawnSync(process.execPath, [cli, 'doctor', ...args], {
    encoding: 'utf8',
    // The doctor consults PowerShell (processes, starting time) several times and, under load, can
    // longer than 60 s; if cut, the JSON It is incomplete.
    // It depends on speed.
    timeout: 240_000,
    env: {
      ...process.env,
      SILKA_CONFIG_DIR: dir,
      SILKA_DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'silka-doctor-data-')),
      // Inexisting config on purpose: the configuration point must fail, do not lower the command.
      SILKA_CONFIG: path.join(dir, 'no-existe.json'),
      ...env,
    },
  });
}

test('DR-05 silka doctor --json returns JSON valid with failure and comes out with code other than zero', () => {
  const r = runDoctor(['--json']);
  assert.notEqual(r.status, 0, 'con una falla, el código de salida no es cero');
  const parsed = JSON.parse(r.stdout);
  assert.equal(parsed.ok, false);
  const failed = parsed.points.filter((p) => p.status === 'falla');
  assert.ok(failed.length >= 1, 'hay al menos un punto en falla');
  assert.ok(failed.every((p) => p.cause && p.fix), 'cada falla trae causa y arreglo');
  assert.ok(parsed.points.some((p) => p.id === 'config' && p.status === 'falla'));
});

test('DR-06 without --json output is text with causes and summary', () => {
  const r = runDoctor([]);
  assert.match(r.stdout, /FAIL/);
  assert.match(r.stdout, /fix:/);
  assert.match(r.stdout, /failure/);
});
