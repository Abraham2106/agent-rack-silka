import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  briefLines,
  exitedFromRuntimeFileSync,
  probeAuthenticatedMcp,
  scrubText,
  waitForHubReady,
} from '../scripts/hub-ready.mjs';

const SECRET = 'test-secret-token-0123456789abcdef';

// Fake clock: time only advances when the waiter sleeps, so the simulated
// timeline is exact and the test never touches the network or real timers.
function fakeClock() {
  let current = 0;
  return {
    now: () => current,
    sleep: async (ms) => { current += ms; },
    get time() { return current; },
  };
}

test('slow start resolves after the old ~10 s window, within a 60 s deadline', async () => {
  const clock = fakeClock();
  const ready = await waitForHubReady({
    probe: async () => {
      if (clock.now() < 15_000) throw new Error('connect ECONNREFUSED (not listening yet)');
      return { tools: [] };
    },
    isExited: () => null,
    timeoutMs: 60_000,
    intervalMs: 250,
    now: clock.now,
    sleep: clock.sleep,
  });
  assert.equal(ready.elapsedMs, 15_000);
  assert.ok(ready.elapsedMs >= 15_000);
  assert.equal(ready.attempts, 61);
  assert.deepEqual(ready.result, { tools: [] });
});

test('hub that exits fails immediately with E_HUB_EXITED and scrubbed diagnostics', async () => {
  const clock = fakeClock();
  const stderr = [
    'Arrancando hub en http://127.0.0.1:1234/sse',
    `Authorization: Bearer ${SECRET}`,
    `boom token=${SECRET}`,
  ].join('\n');
  await assert.rejects(
    waitForHubReady({
      probe: async () => { throw new Error(`connect failed Authorization: Bearer ${SECRET}`); },
      isExited: () => (clock.now() >= 1_000 ? { code: 7, signal: null } : null),
      timeoutMs: 60_000,
      intervalMs: 250,
      now: clock.now,
      sleep: clock.sleep,
      secrets: [SECRET],
      getStderr: () => stderr,
    }),
    (err) => {
      assert.equal(err.code, 'E_HUB_EXITED');
      assert.deepEqual(err.exit, { code: 7, signal: null, pid: null });
      assert.ok(err.elapsedMs < 2_000, `elapsed ${err.elapsedMs} should be far below the deadline`);
      assert.ok(err.attempts >= 1 && err.attempts <= 5);
      assert.match(err.message, /code=7/);
      assert.doesNotMatch(err.message, /test-secret-token-0123456789abcdef/);
      assert.doesNotMatch(err.lastError, /test-secret-token-0123456789abcdef/);
      assert.doesNotMatch(err.lines.join('\n'), /test-secret-token-0123456789abcdef/);
      assert.match(err.lines.join('\n'), /\[REDACTED\]/);
      return true;
    },
  );
});

test('live process that never becomes ready times out with bounded attempts', async () => {
  const clock = fakeClock();
  await assert.rejects(
    waitForHubReady({
      probe: async () => { throw new Error(`still connecting, token=${SECRET}`); },
      isExited: () => null,
      timeoutMs: 1_000,
      intervalMs: 250,
      now: clock.now,
      sleep: clock.sleep,
      secrets: [SECRET],
      getStderr: () => `boot\nBearer ${SECRET}`,
    }),
    (err) => {
      assert.equal(err.code, 'E_HUB_READY_TIMEOUT');
      assert.equal(err.exit, null);
      assert.equal(err.timeoutMs, 1_000);
      assert.equal(err.elapsedMs, 1_000);
      // C4: attempts at 0/250/500/750 only — none is launched at the deadline.
      assert.equal(err.attempts, 4);
      assert.ok(err.attempts <= 4);
      assert.doesNotMatch(err.message, /test-secret-token-0123456789abcdef/);
      assert.doesNotMatch(err.lastError, /test-secret-token-0123456789abcdef/);
      assert.doesNotMatch(err.lines.join('\n'), /test-secret-token-0123456789abcdef/);
      return true;
    },
  );
});

test('a non-retryable probe error (401) fails on the first attempt', async () => {
  const clock = fakeClock();
  let calls = 0;
  await assert.rejects(
    waitForHubReady({
      probe: async () => { calls += 1; throw Object.assign(new Error('401 Unauthorized'), { status: 401 }); },
      isExited: () => null,
      timeoutMs: 60_000,
      intervalMs: 250,
      now: clock.now,
      sleep: clock.sleep,
      // Injectable classifier, as the E2E script supplies its own.
      isRetryable: (err) => err.status !== 401 && err.status !== 403,
    }),
    (err) => {
      assert.equal(err.code, 'E_HUB_PROBE_FAILED');
      assert.equal(err.attempts, 1);
      assert.equal(err.elapsedMs, 0);
      return true;
    },
  );
  assert.equal(calls, 1);
});

test('invalid timeout or interval are rejected before any probe', async () => {
  let calls = 0;
  const probe = async () => { calls += 1; };
  await assert.rejects(waitForHubReady({ probe, timeoutMs: 0 }), /timeoutMs/);
  await assert.rejects(waitForHubReady({ probe, timeoutMs: Number.NaN }), /timeoutMs/);
  await assert.rejects(waitForHubReady({ probe, intervalMs: -1 }), /intervalMs/);
  await assert.rejects(waitForHubReady({ probe, intervalMs: Number.POSITIVE_INFINITY }), /intervalMs/);
  assert.equal(calls, 0);
});

test('scrubber redacts Authorization/Bearer/token values and the raw secret', () => {
  const authLine = `Authorization: Bearer ${SECRET}`;
  assert.deepEqual(briefLines(authLine), ['Authorization: [REDACTED]']);
  assert.equal(scrubText(`raw ${SECRET} raw`, { secrets: [SECRET] }), 'raw [REDACTED] raw');
  assert.equal(scrubText(`Bearer ${SECRET}`, {}), 'Bearer [REDACTED]');
  assert.equal(scrubText(`token=${SECRET}`, {}), 'token=[REDACTED]');
  assert.equal(scrubText(`"token": "${SECRET}"`, {}), '"token": "[REDACTED]"');
});

test('briefLines keeps only the last N non-empty lines and caps line length', () => {
  const text = [
    'one',
    '',
    `Authorization: Bearer ${SECRET}`,
    `raw ${SECRET} end`,
    `token=${SECRET}`,
    'x'.repeat(500),
    'last',
  ].join('\n');
  const lines = briefLines(text, { secrets: [SECRET], maxLines: 3, maxLineLength: 80 });
  assert.equal(lines.length, 3);
  assert.deepEqual(lines.map((line) => line.length <= 80), [true, true, true]);
  assert.equal(lines[0], 'token=[REDACTED]');
  assert.equal(lines[2], 'last');
  assert.doesNotMatch(lines.join('\n'), /test-secret-token-0123456789abcdef/);
});

test('a probe that never settles is cut by the hard deadline (real clock)', async () => {
  await assert.rejects(
    waitForHubReady({
      probe: () => new Promise(() => {}),
      timeoutMs: 75,
      intervalMs: 10,
      // Real now/sleep defaults on purpose: this is the regression for a
      // hung probe outliving the waiter's deadline.
    }),
    (err) => {
      assert.equal(err.code, 'E_HUB_READY_TIMEOUT');
      assert.equal(err.attempts, 1);
      assert.ok(err.elapsedMs < 2_000, `elapsed ${err.elapsedMs} should be far below 2000 ms`);
      assert.match(err.lastError, /E_HUB_PROBE_TIMEOUT/);
      return true;
    },
  );
});

test('deadline not divisible by the interval still lands exactly on it', async () => {
  const clock = fakeClock();
  await assert.rejects(
    waitForHubReady({
      probe: async () => { throw new Error('still not listening'); },
      isExited: () => null,
      timeoutMs: 1_000,
      intervalMs: 300,
      now: clock.now,
      sleep: clock.sleep,
    }),
    (err) => {
      assert.equal(err.code, 'E_HUB_READY_TIMEOUT');
      assert.equal(err.elapsedMs, 1_000);
      // C4: attempts at 0/300/600/900 only — none is launched at the deadline.
      assert.equal(err.attempts, 4);
      assert.equal(clock.time, 1_000);
      return true;
    },
  );
});

// --- WP-A regressions ---

async function startWedgedServer(t, onRequest) {
  const state = { closed: false };
  let signalClosed;
  const closedPromise = new Promise((resolve) => { signalClosed = resolve; });
  const server = http.createServer((req, res) => {
    req.socket.on('close', () => { state.closed = true; signalClosed(); });
    onRequest(req, res);
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(() => resolve()));
  });
  return { port: server.address().port, state, closedPromise };
}

async function assertProbeTimeoutAndClose(t, onRequest, budgetMs) {
  const wedged = await startWedgedServer(t, onRequest);
  const startedAt = Date.now();
  await assert.rejects(
    probeAuthenticatedMcp({
      url: `http://127.0.0.1:${wedged.port}/sse`,
      token: 'test-token',
      budgetMs,
    }),
    (err) => {
      assert.equal(err.code, 'E_HUB_PROBE_TIMEOUT');
      return true;
    },
  );
  assert.ok(Date.now() - startedAt < 2_000, 'probe should be cut by its budget, not hang');
  await Promise.race([
    wedged.closedPromise,
    new Promise((resolve) => setTimeout(resolve, 1_500)),
  ]);
  assert.equal(wedged.state.closed, true, 'server should observe the socket closing');
}

test('wedged SSE endpoint (headers ok, never emits endpoint) times out and closes', async (t) => {
  await assertProbeTimeoutAndClose(t, (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    // Never emit the endpoint event: transport.start() hangs here.
  }, 200);
});

test('wedged server that never responds at all times out and closes', async (t) => {
  await assertProbeTimeoutAndClose(t, () => {
    // Accept the request and never respond.
  }, 300);
});

test('exit during an in-flight probe is detected without waiting for it to settle', async () => {
  let exited = false;
  const flip = setTimeout(() => { exited = true; }, 300);
  try {
    await assert.rejects(
      waitForHubReady({
        probe: () => new Promise(() => {}),
        isExited: () => (exited ? { code: 3, signal: null } : null),
        timeoutMs: 4_000,
        intervalMs: 250,
        // Real clock defaults on purpose.
      }),
      (err) => {
        assert.equal(err.code, 'E_HUB_EXITED');
        assert.equal(err.attempts, 1);
        assert.ok(err.elapsedMs < 1_500, `elapsed ${err.elapsedMs} should be far below the deadline`);
        assert.deepEqual(err.exit, { code: 3, signal: null, pid: null });
        return true;
      },
    );
  } finally {
    clearTimeout(flip);
  }
});

test('standalone process: hung probe still settles via the hard deadline', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-hub-ready-child-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const hubReadyUrl = new URL('../scripts/hub-ready.mjs', import.meta.url).href;
  const script = path.join(dir, 'child.mjs');
  fs.writeFileSync(script, [
    `import { waitForHubReady } from ${JSON.stringify(hubReadyUrl)};`,
    'try {',
    '  await waitForHubReady({ probe: () => new Promise(() => {}), timeoutMs: 300, intervalMs: 50 });',
    "  console.log('UNEXPECTED_OK');",
    '} catch (err) {',
    "  console.log('CHILD_CODE:' + err.code);",
    '}',
    '',
  ].join('\n'));
  const child = spawn(process.execPath, [script], { windowsHide: true });
  let stdout = '';
  let stderrText = '';
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.on('data', (chunk) => { stderrText += chunk; });
  const guard = setTimeout(() => child.kill('SIGKILL'), 5_000);
  const code = await new Promise((resolve) => child.once('exit', resolve));
  clearTimeout(guard);
  assert.equal(code, 0, stderrText);
  assert.match(stdout, /CHILD_CODE:E_HUB_READY_TIMEOUT/);
});

async function deadPid() {
  const child = spawn(process.execPath, ['-e', ''], { windowsHide: true });
  const pid = child.pid;
  await new Promise((resolve) => child.once('exit', resolve));
  return pid;
}

test('exitedFromRuntimeFileSync: live pid is null, dead pid reports its pid', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-hub-ready-runtime-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'sse-1234.json');
  assert.equal(exitedFromRuntimeFileSync(file), null); // missing file is not an exit
  fs.writeFileSync(file, JSON.stringify({ pid: process.pid, token: 't', createdAt: new Date(Date.now() - 1_000).toISOString() }));
  assert.equal(exitedFromRuntimeFileSync(file), null); // own live pid
  const pid = await deadPid();
  fs.writeFileSync(file, JSON.stringify({ pid, token: 't', createdAt: new Date().toISOString() }));
  assert.equal(exitedFromRuntimeFileSync(file).pid, pid);
  // Injected start semantics (runtimeAlive windows): started long before the
  // file (stale/reused) or after it (reused pid) both read as exited.
  fs.writeFileSync(file, JSON.stringify({ pid: process.pid, token: 't', createdAt: new Date().toISOString() }));
  assert.equal(
    exitedFromRuntimeFileSync(file, { pidAlive: () => true, startOf: () => Date.now() - 700_000 }).pid,
    process.pid,
  );
  assert.equal(
    exitedFromRuntimeFileSync(file, { pidAlive: () => true, startOf: () => Date.now() + 60_000 }).pid,
    process.pid,
  );
  assert.equal(
    exitedFromRuntimeFileSync(file, { pidAlive: () => true, startOf: () => null }),
    null,
  );
});

test('dead grandchild (runtime helper) during a hung probe fails E_HUB_EXITED fast', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-hub-ready-grandchild-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'sse-1234.json');
  const pid = await deadPid();
  const publish = setTimeout(() => {
    fs.writeFileSync(file, JSON.stringify({ pid, token: 't', createdAt: new Date().toISOString() }));
  }, 150);
  try {
    await assert.rejects(
      waitForHubReady({
        probe: () => new Promise(() => {}),
        isExited: () => exitedFromRuntimeFileSync(file),
        timeoutMs: 4_000,
        intervalMs: 250,
      }),
      (err) => {
        assert.equal(err.code, 'E_HUB_EXITED');
        assert.equal(err.attempts, 1);
        assert.equal(err.exit.pid, pid);
        assert.match(err.message, new RegExp(`pid=${pid}`));
        assert.ok(err.elapsedMs < 1_500, `elapsed ${err.elapsedMs} should be far below the deadline`);
        return true;
      },
    );
  } finally {
    clearTimeout(publish);
  }
});

test('no attempt is launched at the deadline even if the probe would answer there', async () => {
  const clock = fakeClock();
  await assert.rejects(
    waitForHubReady({
      probe: async () => {
        if (clock.now() >= 1_000) return { tools: [] };
        throw new Error('still not listening');
      },
      isExited: () => null,
      timeoutMs: 1_000,
      intervalMs: 250,
      now: clock.now,
      sleep: clock.sleep,
    }),
    (err) => {
      assert.equal(err.code, 'E_HUB_READY_TIMEOUT');
      assert.equal(err.elapsedMs, 1_000);
      assert.equal(err.attempts, 4);
      assert.equal(clock.time, 1_000);
      return true;
    },
  );
});

test('default classifier walks the cause chain: nested 401 is non-retryable', async () => {
  const clock = fakeClock();
  await assert.rejects(
    waitForHubReady({
      probe: async () => {
        throw Object.assign(new Error('connect failed'), {
          cause: Object.assign(new Error('401 Unauthorized'), { status: 401 }),
        });
      },
      isExited: () => null,
      timeoutMs: 1_000,
      intervalMs: 250,
      now: clock.now,
      sleep: clock.sleep,
      // No isRetryable passed: the unified default must walk causes.
    }),
    (err) => {
      assert.equal(err.code, 'E_HUB_PROBE_FAILED');
      assert.equal(err.attempts, 1);
      return true;
    },
  );
});
