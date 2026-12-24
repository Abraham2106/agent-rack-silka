// Point 4 of the plan: `silka hub` was closed only in one terminal.
// the runtime of agent-rack was left before with a pid now from another process, or agent-rack continued
// I live without a hub (orphan); in both cases `silka hub` said "it's already on" and it was coming out.
import assert from 'node:assert/strict';
import test from 'node:test';
import { isHubCommandLine, liveParentCommandLine, runtimeAlive } from '../src/silka/hub.mjs';

const created = '2026-11-21T22:26:12.079Z';
const createdMs = Date.parse(created);

test('runtimeAlive: the pid of an old runtime that is now from another process does not count', () => {
  // explorer.exe (or any one) with that pid, ripped off after writing the runtime.
  assert.equal(runtimeAlive({ pid: process.pid, createdAt: created }, { startOf: () => createdMs + 3_600_000 }), false);
  // ... or long before (days): it is not the agent-rack that wrote the file either.
  assert.equal(runtimeAlive({ pid: process.pid, createdAt: '2026-11-21T22:26:13.000Z' }, { startOf: () => createdMs - 86_400_000 }), false);
});

test('runtimeAlive: the agent-rack that wrote the runtime does count', () => {
  assert.equal(runtimeAlive({ pid: process.pid, createdAt: '2026-11-21T22:26:14.000Z' }, { startOf: () => createdMs - 2_000 }), true);
  assert.equal(runtimeAlive({ pid: 999999, createdAt: created }, { startOf: () => createdMs }), false, 'dead pid');
  assert.equal(runtimeAlive(null), false);
  // No starting time available is trusted in the pid, as before.
  assert.equal(runtimeAlive({ pid: process.pid, createdAt: '2026-11-21T22:26:15.000Z' }, { startOf: () => null }), true);
});

test('liveParentCommandLine: see the father-alive process (so as not to adopt the agent-rack of another hub)', () => {
  const parent = liveParentCommandLine(process.pid);
  assert.ok(parent.length > 0, 'the parent of this test is alive');
  assert.equal(liveParentCommandLine(999999), '');
});

test('legacy hub recognition requires an exact script and subcommand', () => {
  assert.ok(isHubCommandLine('node "C:\\Agent Rack\\cli.mjs"  hub'));
  assert.ok(isHubCommandLine('node /src/cli.mjs\thub --port 5000'));
  for (const cmd of ['node othercli.mjs hub', 'node cliXmjs hub', 'node cli.mjs hub-status', 'node cli.mjs ui']) {
    assert.equal(isHubCommandLine(cmd), false);
  }
});
