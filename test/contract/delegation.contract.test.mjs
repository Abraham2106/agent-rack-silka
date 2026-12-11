// Contract: delegate, wait and follow-up through the real stack — stdio MCP
// bridge -> authenticated agent-rack hub on an ephemeral port -> deterministic
// synthetic CLI. Drives scripts/e2e-delegation.mjs and pins its milestones.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../../scripts/e2e-delegation.mjs', import.meta.url));

function runE2e(timeoutMs) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [script], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, out }); });
  });
}

test('contract: delegate -> wait -> follow-up -> reconnect, exactly one marker per event', { timeout: 300_000 }, async () => {
  const { code, out } = await runE2e(280_000);
  assert.equal(code, 0, out.slice(-4000));
  // Hub really started and answered authenticated MCP.
  assert.match(out, /OK: hub aislado listo por MCP autenticado/);
  // Delegate + a second turn (follow-up) on the same session, across two projects.
  assert.match(out, /OK: stdio, hub authenticated, sandbox in argv, unduplicated reconnection, two turns and two projects/);
  // Waiting for completion survives a reconnect and emits each event once.
  assert.match(out, /OK: setup, question and completion recover after reconnect; one marker per event/);
  // Explicit OpenCode worker: one terminal wake after reconnect.
  assert.match(out, /OK: explicit OpenCode worker, pinned worktree and one terminal wake after reconnect/);
});
