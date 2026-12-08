// BUG-04: a single hub per port (registered owner with pid + start time, start lock).
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import test from 'node:test';
import {
  claimHubOwnership,
  hubOwnerAlive,
  hubOwnerPath,
  readHubOwner,
  releaseHubOwnership,
  shouldSpawnHub,
} from '../src/silka/hub-owner.mjs';

const OWNER_URL = new URL('../src/silka/hub-owner.mjs', import.meta.url).href;

/** Run a piece of code in another node process (same SILKA_CONFIG_DIR) and return its output. */
function runChild(code, { keepAliveMs = 0 } = {}) {
  const body = `import * as o from ${JSON.stringify(OWNER_URL)};\n${code}\n${keepAliveMs ? `setTimeout(() => {}, ${keepAliveMs});` : ''}`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', body], { env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  let err = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { err += d; });
  const firstLine = new Promise((resolve) => {
    child.stdout.on('data', () => { if (out.includes('\n')) resolve(out.trim()); });
    child.on('exit', () => resolve(out.trim() || `(exited with no output) ${err}`));
  });
  const exit = new Promise((resolve) => child.on('exit', () => resolve({ out: out.trim(), err })));
  // If the child dies without printing, the first line is his error (the test fails with the motive).
  exit.then((r) => r.err && console.error(r.err));
  return { child, firstLine, exit };
}

let port = 41000;
const nextPort = () => { port += 1; return port; };

test('BUG-04: a second hub cannot claim the port while the first one lives', async () => {
  const p = nextPort();
  // The owner lives until the test kills him; the 2-minute period only avoids orphaned processes.
  const first = runChild(`console.log(JSON.stringify(o.claimHubOwnership(${p})));`, { keepAliveMs: 120_000 });
  assert.match(await first.firstLine, /"ok":true/);
  const second = claimHubOwnership(p);
  assert.equal(second.ok, false);
  assert.equal(second.owner.pid, first.child.pid);
  first.child.kill();
  await first.exit;
  // Muerto el primero, el puerto queda libre.
  assert.equal(claimHubOwnership(p).ok, true);
  releaseHubOwnership(p);
  assert.equal(readHubOwner(p), null);
});

test('BUG-04: owner with dead or reused pid does not count as alive', () => {
  const ownStart = Math.round(Date.now() - process.uptime() * 1000);
  assert.equal(hubOwnerAlive({ pid: 999999, startedAt: ownStart }), false);
  // Pid alive (another process) but with another time of start: it is another process that reused the pid.
  assert.equal(hubOwnerAlive({ pid: 4242, startedAt: 1000 }, { startOf: () => 9_999_999 }), false);
  assert.equal(hubOwnerAlive({ pid: process.pid, startedAt: ownStart }), true);
  const p = nextPort();
  fs.writeFileSync(hubOwnerPath(p), JSON.stringify({ pid: 999999, startedAt: 1, port: p }));
  assert.equal(claimHubOwnership(p).ok, true, 'un registro de un hub muerto se reemplaza');
  assert.equal(readHubOwner(p).pid, process.pid);
  releaseHubOwnership(p);
});

test('BUG-04: several hubs that start at once → exactly one claims the port', async () => {
  const p = nextPort();
  // Each loser consults the owner (PowerShell, up to 8 s) inside the lock: under load, 6 children
  // It takes more than 15 s to take turns. The winner must remain alive until all have responded.
  const kids = Array.from({ length: 6 }, () => runChild(`console.log(JSON.stringify(o.claimHubOwnership(${p})));`, { keepAliveMs: 120_000 }));
  const results = await Promise.all(kids.map((k) => k.firstLine));
  assert.equal(results.filter((r) => /"ok":true/.test(r)).length, 1, results.join('\n'));
  for (const k of kids) k.child.kill();
  await Promise.all(kids.map((k) => k.exit));
});

test('BUG-04: several customers in ensureHub at the same time → only one launches the hub', async () => {
  const p = nextPort();
  const kids = Array.from({ length: 6 }, () => runChild(`console.log(String(o.shouldSpawnHub(${p})));`));
  const results = (await Promise.all(kids.map((k) => k.exit))).map((r) => r.out);
  assert.equal(results.filter((r) => r === 'true').length, 1, results.join(','));
  // After the grace period without the hub being registered, another client can relaunch it.
  assert.equal(shouldSpawnHub(p, { now: () => Date.now() + 25_000 }), true);
});

test('BUG-04: with a registered live owner, ensureHub expects instead of launching another', () => {
  const p = nextPort();
  assert.equal(claimHubOwnership(p).ok, true);
  assert.equal(shouldSpawnHub(p), false);
  releaseHubOwnership(p);
  assert.equal(shouldSpawnHub(p, { isAlive: () => true }), false, 'if the hub already responds, it is not launched');
});
