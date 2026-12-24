// TRIAGE-B-SECURITY: reliability/security fixes with regression tests first.
// Covers: (1) insecure TLS fails closed behind SILKA_SYNC_TLS_INSECURE=1 +
// loopback + onWarning; (2) per-client revocable token ring; (3) failed-auth
// rate limiting keyed by client IP; (4) oversized-body 413 on mutating sync
// routes; (5) old findings: manager store normalization, NUL handling in
// setup/verify, prompt/body text off argv, English hub banner.
// Tokens start with `test-` so the repo-hygiene credential scan treats them
// as obvious placeholders. Loopback sockets and temp dirs only.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  createSyncServer, fetchSyncPacket, pushSyncPacket, remoteFailover,
  validateSyncBaseUrl, DEFAULT_MAX_BODY_BYTES,
  hashTokenForRing, loadTokenRingFile, createAuthRateLimiter,
} from '../src/silka/run-sync-server.mjs';
import { runSyncCommand } from '../src/silka/run-sync-command.mjs';

// TRIAGE-A2-FLAGS per-suite opt-in (merge collision fix): this B suite
// predates the default-off SILKA_RUN_SYNC gate in runSyncCommand and
// the connector sync extras; like run-sync-network/run-sync-tls it
// enables the flag for its own process only. The off state stays
// proven in test/feature-flags.test.mjs.
process.env.SILKA_RUN_SYNC = '1';

const RUN_ID = '00000000-0000-4000-8000-0000000000aa';
const TOKEN = 'test-triage-b-token-aaaa1111';
const TOKEN_A = 'test-triage-b-client-a-2222';
const TOKEN_B = 'test-triage-b-client-b-3333';
const WRONG = 'test-triage-b-wrong-4444';
const sha = (v) => createHash('sha256').update(v).digest('hex');

function tempRoot(t, prefix) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  // Windows can hold just-executed temp files briefly (AV/indexer scans,
  // child-process handles draining); retry the removal instead of failing
  // the test hook on a transient EPERM.
  t.after(async () => {
    for (let attempt = 0; attempt < 30; attempt += 1) {
      try { fs.rmSync(root, { recursive: true, force: true }); break; }
      catch {
        if (attempt === 29) throw new Error('could not remove temp dir ' + root);
        await new Promise((r) => { setTimeout(r, 100); });
      }
    }
  });
  return root;
}

function fakeHandlers(calls = {}) {
  return {
    exportPacket: async (runId) => { calls.exports = (calls.exports || 0) + 1; return { runId, kind: 'silka-run-sync' }; },
    importPacket: async (packet) => { calls.imports = (calls.imports || 0) + 1; calls.lastPacket = packet; return { appendedCount: 1, runId: packet?.runId ?? RUN_ID }; },
    failoverPacket: async (runId) => { calls.failovers = (calls.failovers || 0) + 1; return { writeEpoch: 1, runId }; },
  };
}

async function startServer(t, opts = {}) {
  const calls = opts.calls ?? {};
  const server = createSyncServer({ handlers: fakeHandlers(calls), token: opts.token ?? TOKEN, host: '127.0.0.1', ...opts.serverOpts });
  await server.listen();
  t.after(async () => { await server.close(); });
  return { server, calls, url: server.url };
}

function withEnv(t, patch) {
  const prev = {};
  for (const [k, v] of Object.entries(patch)) {
    prev[k] = process.env[k];
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
  t.after(() => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  });
}

async function waitFor(predicate, what, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = predicate();
    if (value) return value;
    await new Promise((r) => { setTimeout(r, 25); });
  }
  throw new Error('Timed out waiting for ' + what);
}

// --- openssl self-signed loopback cert (skip-gated like run-sync-tls) -------
const OPENSSL_OK = (() => {
  try {
    const r = spawnSync('openssl', ['version'], { encoding: 'utf8' });
    return r.status === 0 && /openssl/i.test(r.stdout ?? '');
  } catch { return false; }
})();
const CERT_SKIP = !OPENSSL_OK && 'openssl unavailable on this host (cert-dependent TLS cases blocked, not faked)';

function selfSigned(dir) {
  const keyPath = path.join(dir, 'key.pem');
  const certPath = path.join(dir, 'cert.pem');
  const r = spawnSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-keyout', keyPath, '-out', certPath,
    '-days', '2', '-nodes', '-subj', '/CN=localhost', '-addext', 'subjectAltName=IP:127.0.0.1,DNS:localhost'], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error('openssl failed: ' + String(r.stderr ?? '').slice(0, 300));
  return { keyPath, certPath, key: fs.readFileSync(keyPath), cert: fs.readFileSync(certPath) };
}

async function startHttpsLoopback(t, serverOpts = {}) {
  const root = tempRoot(t, 'silka-triageb-tls-');
  const mat = selfSigned(root);
  const server = createSyncServer({
    handlers: fakeHandlers(), token: TOKEN, host: '127.0.0.1',
    tls: { key: mat.key, cert: mat.cert }, ...serverOpts,
  });
  await server.listen();
  t.after(async () => { await server.close(); });
  return { server, mat, url: server.url };
}

// ============================ Item 1: TLS fail-closed =======================

test('TLS insecure: default refused in library (loopback too) before any dial', async (t) => {
  withEnv(t, { SILKA_SYNC_TLS_INSECURE: undefined });
  assert.throws(
    () => validateSyncBaseUrl('https://127.0.0.1:8443', { tls: { rejectUnauthorized: false } }),
    (err) => err.code === 'E_POLICY' && /SILKA_SYNC_TLS_INSECURE/.test(err.message),
  );
  let dialed = false;
  await assert.rejects(
    fetchSyncPacket({
      baseUrl: 'https://127.0.0.1:9', token: TOKEN, runId: RUN_ID,
      tls: { rejectUnauthorized: false },
      fetch: async () => { dialed = true; throw new Error('must not dial'); },
    }),
    (err) => err.code === 'E_POLICY',
  );
  assert.equal(dialed, false);
});

test('TLS insecure: non-loopback refused even with env opt-in; env value must be exactly "1"', async (t) => {
  withEnv(t, { SILKA_SYNC_TLS_INSECURE: '1' });
  assert.throws(
    () => validateSyncBaseUrl('https://203.0.113.10:8443', { tls: { rejectUnauthorized: false } }),
    (err) => err.code === 'E_POLICY' && /loopback/i.test(err.message),
  );
  await assert.rejects(
    fetchSyncPacket({
      baseUrl: 'https://203.0.113.10:8443', token: TOKEN, runId: RUN_ID,
      tls: { rejectUnauthorized: false },
    }),
    (err) => err.code === 'E_POLICY',
  );
  // Exact-value rule: "yes"/"true" do not count.
  process.env.SILKA_SYNC_TLS_INSECURE = 'yes';
  assert.throws(
    () => validateSyncBaseUrl('https://127.0.0.1:8443', { tls: { rejectUnauthorized: false } }),
    (err) => err.code === 'E_POLICY',
  );
  process.env.SILKA_SYNC_TLS_INSECURE = '1';
  // Loopback + opt-in passes validation (no dial here).
  assert.equal(
    validateSyncBaseUrl('https://127.0.0.1:8443', { tls: { rejectUnauthorized: false } }).protocol,
    'https:',
  );
});

test('TLS insecure: loopback + env opt-in succeeds and warns at least once per connection', { skip: CERT_SKIP }, async (t) => {
  withEnv(t, { SILKA_SYNC_TLS_INSECURE: '1' });
  const { url } = await startHttpsLoopback(t);
  const warnings = [];
  const onWarning = (line) => warnings.push(String(line));
  const packet = await fetchSyncPacket({
    baseUrl: url, token: TOKEN, runId: RUN_ID,
    tls: { rejectUnauthorized: false }, onWarning,
  });
  assert.equal(packet.runId, RUN_ID);
  assert.ok(warnings.length >= 1, 'warning captured for first connection');
  assert.match(warnings[0], /SILKA_SYNC_TLS_INSECURE|insecure/i);
  await fetchSyncPacket({
    baseUrl: url, token: TOKEN, runId: RUN_ID,
    tls: { rejectUnauthorized: false }, onWarning,
  });
  assert.ok(warnings.length >= 2, 'warning captured again for second connection');
});

test('TLS insecure: CLI --insecure follows same rule (LAN refused; loopback needs env; loopback+env warns and works)', { skip: CERT_SKIP }, async (t) => {
  const root = tempRoot(t, 'silka-triageb-cli-tls-');
  const profile = path.join(root, 'profile.json');
  fs.writeFileSync(profile, JSON.stringify({ persistentRuns: true }));
  const { url } = await startHttpsLoopback(t);
  const warnings = [];
  const warn = (line) => warnings.push(String(line));
  const print = () => {};
  let connects = 0;
  const connect = async () => {
    connects += 1;
    return {
      call: async (name) => (name === 'silka_run_sync_import' ? { appendedCount: 1, runId: RUN_ID } : { runId: RUN_ID }),
      close: async () => {},
    };
  };

  // LAN + --insecure: refused before any dial (no server at that address needed).
  withEnv(t, { SILKA_SYNC_TLS_INSECURE: '1' });
  await assert.rejects(
    runSyncCommand(['pull', '--url', 'https://203.0.113.10:8443', '--run', RUN_ID, '--config', profile, '--insecure'],
      { token: TOKEN, print, warn, connect }),
    (err) => err.code === 'E_POLICY',
  );
  assert.equal(connects, 0);

  // Loopback --insecure without env opt-in: refused.
  process.env.SILKA_SYNC_TLS_INSECURE = '0';
  await assert.rejects(
    runSyncCommand(['pull', '--url', url, '--run', RUN_ID, '--config', profile, '--insecure'],
      { token: TOKEN, print, warn, connect }),
    (err) => err.code === 'E_POLICY',
  );
  assert.equal(connects, 0);

  // Loopback --insecure with env opt-in: works, warning reaches stderr channel.
  process.env.SILKA_SYNC_TLS_INSECURE = '1';
  warnings.length = 0;
  const pulled = await runSyncCommand(
    ['pull', '--url', url, '--run', RUN_ID, '--config', profile, '--insecure'],
    { token: TOKEN, print, warn, connect },
  );
  assert.equal(pulled.verb, 'pull');
  assert.equal(connects, 1);
  assert.ok(warnings.some((w) => /WARNING/.test(w) && /insecure/i.test(w)), 'CLI warns loudly');
});

test('TLS bridge: MCP silka_run_sync_fetch refuses non-loopback https without bridge CA env (today rule)', async (t) => {
  const { createRunTools } = await import('../src/silka/run-connector.mjs');
  const projectSessionId = '00000000-0000-4000-8000-000000000001';
  const fakeProjects = {
    requireProject(id) {
      if (id !== projectSessionId) throw Object.assign(new Error('unavailable'), { code: 'E_NOT_FOUND' });
      return { id, root: tempRoot(t, 'silka-triageb-bridge-') };
    },
    delegation: () => ({ async observeRuntime() { throw Object.assign(new Error('unused'), { code: 'E_POLICY' }); } }),
  };
  const schema = (name, description, properties, required = Object.keys(properties)) => ({
    name, description, inputSchema: { type: 'object', properties, required, additionalProperties: false },
  });
  const runTools = createRunTools({
    settings: {}, projects: fakeProjects, ensureReady: async () => {},
    connectorId: 'fixture', schema,
    projectSessionIdProp: { type: 'string', pattern: '^[0-9a-f-]{36}$' },
    sessionIdProp: { type: 'string', pattern: '^[A-Za-z0-9_-]{8,128}$' },
  });
  withEnv(t, { SILKA_SYNC_TOKEN: TOKEN, SILKA_SYNC_TLS_CA: undefined });
  await assert.rejects(
    runTools.actions.get('silka_run_sync_fetch')({ url: 'https://203.0.113.10:8443', runId: RUN_ID }),
    (err) => err.code === 'E_POLICY',
  );
});

// ============ SECFIX-B F1: TLS validation/dispatch bind one snapshot ========
// Judge probe: a tls object whose rejectUnauthorized getter flips from true
// to false after N reads dialed with verification disabled and the opt-in
// env unset, because validateSyncBaseUrl checked the RAW object (reading
// true) while syncRequest re-normalized separately (reading false). The
// flip schedule below is tuned to the judge-proven vulnerable read counts
// (true for the first 4 reads: the discarded normalization's 3 reads plus
// the raw check; false afterwards, i.e. at dispatch normalization). After
// the fix, validation and dispatch bind the SAME normalized snapshot,
// captured with exactly one read of the caller property, so the flip can
// never switch verification off: the request dials with verification ON
// and the self-signed handshake fails (E_NETWORK), the warning hook never
// fires, and the server handler is never reached.

test('TLS TOCTOU: stateful rejectUnauthorized getter flipping between reads cannot disable verification (no warning, handler never reached, exactly one caller read)', { skip: CERT_SKIP }, async (t) => {
  withEnv(t, { SILKA_SYNC_TLS_INSECURE: undefined, NODE_TLS_REJECT_UNAUTHORIZED: undefined });
  const calls = {};
  const { url } = await startHttpsLoopback(t, { handlers: fakeHandlers(calls) });
  let reads = 0;
  const tls = {};
  Object.defineProperty(tls, 'rejectUnauthorized', {
    enumerable: true,
    get() { reads += 1; return reads <= 4; },
  });
  const warnings = [];
  await assert.rejects(
    fetchSyncPacket({
      baseUrl: url, token: TOKEN, runId: RUN_ID, tls,
      onWarning: (line) => warnings.push(String(line)),
    }),
    (err) => err.code === 'E_NETWORK',
    'secure handshake against the self-signed server must fail verification (no silent insecure dial)',
  );
  assert.equal(warnings.length, 0, 'insecure-dial warning hook must never fire');
  assert.equal(calls.exports || 0, 0, 'server handler never reached');
  assert.equal(reads, 1, 'caller rejectUnauthorized read exactly once (single normalized snapshot binds validate + dispatch)');
});

// ============ SECFIX-B F6: process-env TLS downgrade cannot bypass =========

test('process-env TLS bypass (SECFIX F6): NODE_TLS_REJECT_UNAUTHORIZED=0 cannot downgrade verification on https or fetch transports; documented loopback opt-in still succeeds with warning', { skip: CERT_SKIP }, async (t) => {
  // withEnv restores both variables after the test (finally-equivalent).
  withEnv(t, { NODE_TLS_REJECT_UNAUTHORIZED: '0', SILKA_SYNC_TLS_INSECURE: undefined });
  const calls = {};
  const { url } = await startHttpsLoopback(t, { handlers: fakeHandlers(calls) });
  const warnings = [];
  const onWarning = (line) => warnings.push(String(line));
  // https.request transport (caller tls options supplied, default CA
  // verification): explicit rejectUnauthorized:true must override env=0.
  await assert.rejects(
    fetchSyncPacket({ baseUrl: url, token: TOKEN, runId: RUN_ID, tls: {}, onWarning }),
    (err) => err.code === 'E_NETWORK', 'https transport must fail cert validation despite env=0',
  );
  await assert.rejects(
    pushSyncPacket({ baseUrl: url, token: TOKEN, packet: { runId: RUN_ID }, tls: {}, onWarning }),
    (err) => err.code === 'E_NETWORK', 'push helper (same dispatch) must fail cert validation despite env=0',
  );
  // Fetch transport (no tls options, https loopback): global fetch cannot
  // express per-request TLS options and undici is not importable here, so
  // the fix routes https-without-injected-fetch through the explicit-true
  // https transport; either way env=0 must not accept the self-signed cert.
  await assert.rejects(
    fetchSyncPacket({ baseUrl: url, token: TOKEN, runId: RUN_ID, onWarning }),
    (err) => err.code === 'E_NETWORK', 'fetch-path https must fail cert validation despite env=0',
  );
  assert.equal(warnings.length, 0, 'no downgrade warning hook fired (refusals are silent cert failures, not opt-ins)');
  assert.equal(calls.exports || 0, 0, 'server handler never reached');
  assert.equal(calls.imports || 0, 0, 'server handler never reached (push)');
  // The documented opt-in (env exactly "1" + loopback + warning) remains
  // the ONLY path to rejectUnauthorized=false and still succeeds.
  process.env.SILKA_SYNC_TLS_INSECURE = '1';
  const packet = await fetchSyncPacket({
    baseUrl: url, token: TOKEN, runId: RUN_ID, tls: { rejectUnauthorized: false }, onWarning,
  });
  assert.equal(packet.runId, RUN_ID);
  assert.ok(warnings.length >= 1, 'opt-in connection warned');
});

// ============ SECFIX-B F5e: insecure refusal on push/failover helpers =======

test('insecure TLS refusal covers pushSyncPacket and remoteFailover (E_POLICY pre-dial, env unset, non-loopback and loopback; no warning/dial)', async (t) => {
  withEnv(t, { SILKA_SYNC_TLS_INSECURE: undefined });
  const warnings = [];
  const onWarning = (line) => warnings.push(String(line));
  const tls = { rejectUnauthorized: false };
  for (const baseUrl of ['https://203.0.113.10:8443', 'https://127.0.0.1:9']) {
    await assert.rejects(
      pushSyncPacket({ baseUrl, token: TOKEN, packet: { runId: RUN_ID }, tls, onWarning }),
      (err) => err.code === 'E_POLICY', 'pushSyncPacket ' + baseUrl,
    );
    await assert.rejects(
      remoteFailover({ baseUrl, token: TOKEN, runId: RUN_ID, expectedEpoch: 0, tls, onWarning }),
      (err) => err.code === 'E_POLICY', 'remoteFailover ' + baseUrl,
    );
  }
  assert.equal(warnings.length, 0, 'no connection attempted under the opt-out');
});

// ============================ Item 2: token ring ============================

test('token ring: hashTokenForRing + loadTokenRingFile closed validation (bad hash, duplicate id, junk refused; no raw token anywhere)', async (t) => {
  const root = tempRoot(t, 'silka-triageb-ring-');
  const hash = hashTokenForRing(TOKEN_A);
  assert.match(hash, /^[0-9a-f]{64}$/);
  assert.equal(hash, sha(TOKEN_A));
  assert.throws(() => hashTokenForRing(''), (err) => err.code === 'E_INPUT');
  assert.throws(() => hashTokenForRing(42), (err) => err.code === 'E_INPUT');

  const good = path.join(root, 'ring.json');
  const goodText = JSON.stringify([
    { clientId: 'client-a', tokenHash: hash, revoked: false },
    { clientId: 'client-b', tokenHash: hashTokenForRing(TOKEN_B), revoked: true },
  ]);
  fs.writeFileSync(good, goodText);
  assert.ok(!goodText.includes(TOKEN_A) && !goodText.includes(TOKEN_B), 'fixture carries hashes only');
  const ring = loadTokenRingFile(good);
  assert.deepEqual(ring, {
    'client-a': { tokenHash: hash, revoked: false },
    'client-b': { tokenHash: hashTokenForRing(TOKEN_B), revoked: true },
  });

  const badHash = path.join(root, 'bad-hash.json');
  fs.writeFileSync(badHash, JSON.stringify([{ clientId: 'client-a', tokenHash: 'not-a-hash', revoked: false }]));
  assert.throws(() => loadTokenRingFile(badHash),
    (err) => err.code === 'E_INPUT' && !err.message.includes(TOKEN_A));

  const dup = path.join(root, 'dup.json');
  fs.writeFileSync(dup, JSON.stringify([
    { clientId: 'client-a', tokenHash: hash, revoked: false },
    { clientId: 'client-a', tokenHash: hash, revoked: true },
  ]));
  assert.throws(() => loadTokenRingFile(dup), (err) => err.code === 'E_INPUT');

  const junk = path.join(root, 'junk.json');
  fs.writeFileSync(junk, JSON.stringify([{ clientId: 'client-a', tokenHash: hash, revoked: false, extra: 1 }]));
  assert.throws(() => loadTokenRingFile(junk), (err) => err.code === 'E_INPUT');

  const notJson = path.join(root, 'notjson.json');
  fs.writeFileSync(notJson, 'nope');
  assert.throws(() => loadTokenRingFile(notJson), (err) => err.code === 'E_INPUT');
  assert.throws(() => loadTokenRingFile(path.join(root, 'missing.json')), (err) => err.code === 'E_INPUT');
});

test('token ring: two clients authenticate distinctly; revoked client 401s on reuse while other still works (getter, no restart)', async (t) => {
  const ringState = {
    'client-a': { tokenHash: hashTokenForRing(TOKEN_A), revoked: false },
    'client-b': { tokenHash: hashTokenForRing(TOKEN_B), revoked: false },
  };
  const calls = {};
  const server = createSyncServer({
    handlers: fakeHandlers(calls),
    tokenRing: () => ringState,
    host: '127.0.0.1',
  });
  await server.listen();
  t.after(async () => { await server.close(); });
  const url = server.url;

  assert.equal((await fetchSyncPacket({ baseUrl: url, token: TOKEN_A, runId: RUN_ID })).runId, RUN_ID);
  assert.equal((await fetchSyncPacket({ baseUrl: url, token: TOKEN_B, runId: RUN_ID })).runId, RUN_ID);

  ringState['client-a'].revoked = true;
  await assert.rejects(
    fetchSyncPacket({ baseUrl: url, token: TOKEN_A, runId: RUN_ID }),
    (err) => err.status === 401 && err.code === 'E_UNAUTHORIZED' && !err.message.includes(TOKEN_A),
  );
  assert.equal((await fetchSyncPacket({ baseUrl: url, token: TOKEN_B, runId: RUN_ID })).runId, RUN_ID);
});

test('token ring: legacy token accepted only with matching ring entry; legacy-only mode unchanged', async (t) => {
  // Ring configured, legacy token has no entry: refused.
  const ringNoLegacy = { 'client-a': { tokenHash: hashTokenForRing(TOKEN_A), revoked: false } };
  const s1 = createSyncServer({ handlers: fakeHandlers(), token: TOKEN, tokenRing: ringNoLegacy, host: '127.0.0.1' });
  await s1.listen();
  t.after(async () => { await s1.close(); });
  await assert.rejects(
    fetchSyncPacket({ baseUrl: s1.url, token: TOKEN, runId: RUN_ID }),
    (err) => err.status === 401,
  );
  assert.equal((await fetchSyncPacket({ baseUrl: s1.url, token: TOKEN_A, runId: RUN_ID })).runId, RUN_ID);

  // Ring configured WITH an entry hashing the legacy token: accepted.
  const ringWithLegacy = { legacy: { tokenHash: hashTokenForRing(TOKEN), revoked: false } };
  const s2 = createSyncServer({ handlers: fakeHandlers(), token: TOKEN, tokenRing: ringWithLegacy, host: '127.0.0.1' });
  await s2.listen();
  t.after(async () => { await s2.close(); });
  assert.equal((await fetchSyncPacket({ baseUrl: s2.url, token: TOKEN, runId: RUN_ID })).runId, RUN_ID);

  // No ring: legacy single-token mode exactly as today.
  const { url } = await startServer(t);
  assert.equal((await fetchSyncPacket({ baseUrl: url, token: TOKEN, runId: RUN_ID })).runId, RUN_ID);
  await assert.rejects(
    fetchSyncPacket({ baseUrl: url, token: WRONG, runId: RUN_ID }),
    (err) => err.status === 401 && err.code === 'E_UNAUTHORIZED',
  );
});

test('token ring CLI: serve --token-ring file (mtime re-read) revokes without restart; no env token needed', async (t) => {
  const root = tempRoot(t, 'silka-triageb-ringcli-');
  const profile = path.join(root, 'profile.json');
  fs.writeFileSync(profile, JSON.stringify({ persistentRuns: true }));
  const ringFile = path.join(root, 'ring.json');
  const writeRing = (revokedA) => {
    fs.writeFileSync(ringFile, JSON.stringify([
      { clientId: 'client-a', tokenHash: hashTokenForRing(TOKEN_A), revoked: revokedA },
      { clientId: 'client-b', tokenHash: hashTokenForRing(TOKEN_B), revoked: false },
    ]));
    const future = new Date(Date.now() + 5000);
    fs.utimesSync(ringFile, future, future);
  };
  writeRing(false);
  withEnv(t, { SILKA_SYNC_TOKEN: undefined });
  const printed = [];
  const controller = new AbortController();
  const servePromise = runSyncCommand(
    ['serve', '--config', profile, '--token-ring', ringFile],
    {
      print: (line) => printed.push(String(line)),
      warn: () => {},
      abortSignal: controller.signal,
      connect: async () => ({
        call: async (name, args) => (name === 'silka_run_sync_export' ? { runId: args.runId, kind: 'silka-run-sync' } : {}),
        close: async () => {},
      }),
    },
  );
  try {
    const ready = JSON.parse(await waitFor(() => printed[0], 'serve ready line'));
    assert.equal((await fetchSyncPacket({ baseUrl: ready.url, token: TOKEN_A, runId: RUN_ID })).runId, RUN_ID);
    writeRing(true);
    await assert.rejects(
      fetchSyncPacket({ baseUrl: ready.url, token: TOKEN_A, runId: RUN_ID }),
      (err) => err.status === 401,
    );
    assert.equal((await fetchSyncPacket({ baseUrl: ready.url, token: TOKEN_B, runId: RUN_ID })).runId, RUN_ID);
  } finally {
    controller.abort();
    await servePromise;
  }
});

// ============ SECFIX-B F5a/F5b: ring getter/reload failure denies ===========

test('token ring getter failure modes (SECFIX F5a): throws / malformed / null ring all deny 401 even with the correct legacy token presented', async (t) => {
  let mode = 'throws';
  const getter = () => {
    if (mode === 'throws') throw new Error('ring backend down');
    if (mode === 'malformed') return { 'client-a': { tokenHash: 'not-a-hash', revoked: false } };
    if (mode === 'null') return null;
    return { legacy: { tokenHash: sha(TOKEN), revoked: false } };
  };
  const server = createSyncServer({
    handlers: fakeHandlers(), token: TOKEN, tokenRing: getter, host: '127.0.0.1',
  });
  await server.listen();
  t.after(async () => { await server.close(); });
  for (const m of ['throws', 'malformed', 'null']) {
    mode = m;
    await assert.rejects(
      fetchSyncPacket({ baseUrl: server.url, token: TOKEN, runId: RUN_ID }),
      (err) => err.status === 401 && err.code === 'E_UNAUTHORIZED',
      'getter mode ' + m + ' must deny even the correct legacy token (no fallback)',
    );
  }
  mode = 'ok';
  assert.equal((await fetchSyncPacket({ baseUrl: server.url, token: TOKEN, runId: RUN_ID })).runId, RUN_ID,
    'same server accepts once the getter returns a valid ring with a legacy entry');
});

test('token ring CLI reload failure (SECFIX F5b): corrupt ring file after start denies via empty ring (legacy token present, no fallback) and recovers when fixed', async (t) => {
  const root = tempRoot(t, 'silka-triageb-ringreload-');
  const profile = path.join(root, 'profile.json');
  fs.writeFileSync(profile, JSON.stringify({ persistentRuns: true }));
  const ringFile = path.join(root, 'ring.json');
  const good = JSON.stringify([{ clientId: 'client-a', tokenHash: hashTokenForRing(TOKEN_A), revoked: false }]);
  const writeRing = (text) => {
    fs.writeFileSync(ringFile, text);
    const future = new Date(Date.now() + 5000);
    fs.utimesSync(ringFile, future, future);
  };
  writeRing(good);
  // Legacy env token present on purpose: reload failure must NOT fall back to it.
  withEnv(t, { SILKA_SYNC_TOKEN: TOKEN });
  const printed = [];
  const controller = new AbortController();
  const servePromise = runSyncCommand(
    ['serve', '--config', profile, '--token-ring', ringFile],
    {
      print: (line) => printed.push(String(line)),
      warn: () => {},
      abortSignal: controller.signal,
      connect: async () => ({
        call: async (name, args) => (name === 'silka_run_sync_export' ? { runId: args.runId, kind: 'silka-run-sync' } : {}),
        close: async () => {},
      }),
    },
  );
  try {
    const ready = JSON.parse(await waitFor(() => printed[0], 'serve ready line'));
    assert.equal((await fetchSyncPacket({ baseUrl: ready.url, token: TOKEN_A, runId: RUN_ID })).runId, RUN_ID);
    writeRing('this is not json{{');
    await assert.rejects(
      fetchSyncPacket({ baseUrl: ready.url, token: TOKEN_A, runId: RUN_ID }),
      (err) => err.status === 401, 'corrupt ring file -> empty ring denies the previously valid client',
    );
    await assert.rejects(
      fetchSyncPacket({ baseUrl: ready.url, token: TOKEN, runId: RUN_ID }),
      (err) => err.status === 401, 'legacy env token gets no fallback on reload failure',
    );
    writeRing(good);
    assert.equal((await fetchSyncPacket({ baseUrl: ready.url, token: TOKEN_A, runId: RUN_ID })).runId, RUN_ID,
      'fixed ring file is picked up again without restart');
  } finally {
    controller.abort();
    await servePromise;
  }
});

// ========================= Item 3: failed-auth rate limit ===================

test('rate limiter unit: lockout engages, correct token refused during lockout, recovery after clock, success resets, backoff doubles, distinct IPs isolated', async (_t) => {
  let nowMs = 1_000_000;
  const limiter = createAuthRateLimiter({
    maxFailures: 3, windowMs: 10_000, baseBackoffMs: 1000, maxBackoffMs: 10_000, lockoutMs: 500,
    now: () => nowMs,
  });
  const ip = '192.0.2.10';
  assert.equal(limiter.check(ip).allowed, true);
  assert.equal(limiter.recordFailure(ip).locked, false);
  assert.equal(limiter.recordFailure(ip).locked, false);
  const third = limiter.recordFailure(ip);
  assert.equal(third.locked, true);
  assert.equal(third.retryAfterMs, 1000, 'first lockout: max(lockoutMs=500, base=1000)');
  // During lockout every attempt is refused (check precedes auth).
  nowMs += 400;
  const during = limiter.check(ip);
  assert.equal(during.allowed, false);
  assert.equal(during.retryAfterMs, 600);
  // Distinct IP unaffected.
  assert.equal(limiter.check('192.0.2.11').allowed, true);
  limiter.recordFailure('192.0.2.11');
  limiter.recordFailure('192.0.2.11');
  assert.equal(limiter.check('192.0.2.11').allowed, true, 'two failures on other IP do not lock');

  // Past lockout: correct succeeds; success resets counter and cycle.
  nowMs += 601;
  assert.equal(limiter.check(ip).allowed, true);
  limiter.recordSuccess(ip);
  limiter.recordFailure(ip);
  limiter.recordFailure(ip);
  assert.equal(limiter.check(ip).allowed, true, 'success reset the failure count');
  const relock = limiter.recordFailure(ip);
  assert.equal(relock.locked, true);
  assert.equal(relock.retryAfterMs, 1000, 'cycle reset by success: back to first-cycle duration');

  // Without intervening success, next cycle doubles: drive ip2 to second lockout.
  const ip2 = '192.0.2.12';
  limiter.recordFailure(ip2); limiter.recordFailure(ip2); limiter.recordFailure(ip2);
  assert.equal(limiter.check(ip2).retryAfterMs, 1000);
  nowMs += 1001;
  assert.equal(limiter.check(ip2).allowed, true);
  limiter.recordFailure(ip2); limiter.recordFailure(ip2);
  const second = limiter.recordFailure(ip2);
  assert.equal(second.locked, true);
  assert.equal(second.retryAfterMs, 2000, 'second consecutive cycle doubles');

  // Window expiry resets the count lazily (cycle untouched without success).
  const ip3 = '192.0.2.13';
  limiter.recordFailure(ip3);
  limiter.recordFailure(ip3);
  nowMs += 10_001;
  limiter.recordFailure(ip3);
  limiter.recordFailure(ip3);
  assert.equal(limiter.check(ip3).allowed, true, 'expired window restarted the count');
});

test('rate limiter HTTP: brute force engages 429 + Retry-After, correct token 429 during lockout, succeeds after manual clock passes lockout', async (t) => {
  let nowMs = 5_000_000;
  const calls = {};
  const server = createSyncServer({
    handlers: fakeHandlers(calls), token: TOKEN, host: '127.0.0.1',
    authRateLimit: {
      maxFailures: 3, windowMs: 60_000, baseBackoffMs: 1000, maxBackoffMs: 30_000, lockoutMs: 4000,
      now: () => nowMs,
    },
  });
  await server.listen();
  t.after(async () => { await server.close(); });
  const post = (token) => fetch(server.url + '/runs/' + RUN_ID + '/packet', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: '{}',
  });

  for (let i = 0; i < 3; i += 1) {
    const res = await post(WRONG);
    assert.equal(res.status, 401, 'failure ' + (i + 1) + ' is a plain 401');
  }
  const lockedWrong = await post(WRONG);
  assert.equal(lockedWrong.status, 429);
  assert.equal(lockedWrong.headers.get('retry-after'), '4');
  const lockedBody = await lockedWrong.json();
  assert.equal(lockedBody.error.code, 'E_RATE_LIMITED');

  // Correct token during lockout is still refused 429 (stated semantics).
  const lockedRight = await post(TOKEN);
  assert.equal(lockedRight.status, 429);
  assert.equal(calls.exports || 0, 0, 'handler never reached during lockout');

  nowMs += 4001;
  const ok = await post(TOKEN);
  assert.equal(ok.status, 200);
  assert.equal(calls.exports, 1);
});

// ============ SECFIX-B F5d: X-Forwarded-For never keys the limiter =========

test('rate limiter keying (SECFIX F5d): spoofed X-Forwarded-For headers do not change the limiter key (socket address keys; header ignored)', async (t) => {
  const nowMs = 6_000_000;
  const calls = {};
  const server = createSyncServer({
    handlers: fakeHandlers(calls), token: TOKEN, host: '127.0.0.1',
    authRateLimit: {
      maxFailures: 3, windowMs: 60_000, baseBackoffMs: 1000, maxBackoffMs: 30_000, lockoutMs: 4000,
      now: () => nowMs,
    },
  });
  await server.listen();
  t.after(async () => { await server.close(); });
  const url = new URL(server.url);
  const post = (token, xff) => new Promise((resolve, reject) => {
    const req = http.request({
      hostname: url.hostname, port: url.port, path: '/runs/' + RUN_ID + '/packet', method: 'POST',
      headers: {
        authorization: 'Bearer ' + token, 'content-type': 'application/json',
        'x-forwarded-for': xff,
      },
    }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', reject);
    req.end('{}');
  });
  // Limitation: loopback clients all share ONE socket address (127.0.0.1),
  // so two distinct socket IPs cannot be produced against a loopback-only
  // plaintext server; rotating XFF proves the header is never consulted
  // for keying (distinct-IP isolation is covered by the limiter unit test
  // above). If the key came from XFF, three failures under three
  // different headers would never lock.
  for (const xff of ['203.0.113.1', '203.0.113.2', '198.51.100.9']) {
    assert.equal(await post(WRONG, xff), 401, 'failure under XFF ' + xff);
  }
  assert.equal(await post(TOKEN, '203.0.113.77'), 429,
    'correct token refused under a fourth XFF: lockout keyed by socket IP, header ignored');
  assert.equal(calls.exports || 0, 0, 'handler never reached');
});

// ============ SECFIX-B F2/F3: limiter defaults coherence + bounded retention

test('rate limiter defaults (SECFIX F2/F5c): shipped lockout stays 30000 ms effective cycle1 and cycle2 (floor == cap dominates; doubling only when operator lowers lockoutMs below maxBackoffMs); incoherent lockoutMs > maxBackoffMs rejected E_INPUT', async () => {
  let nowMs = 1_000_000;
  // Shipped defaults (what CLI serve runs with no authRateLimit):
  // maxFailures=5, windowMs=60000, baseBackoffMs=1000, maxBackoffMs=30000,
  // lockoutMs=30000 (floor == cap). Documented semantics: duration =
  // min(cap, max(floor, base*2^(cycle-1))) = 30000 for every cycle, so the
  // first-lockout duration is unchanged from the pre-fix effective posture
  // (previously min(30000, max(60000, ...)) also yielded 30000, with the
  // 60s floor dead). Exponential doubling becomes observable only when an
  // operator sets lockoutMs below maxBackoffMs (covered above with
  // lockoutMs=500 < maxBackoffMs=10000, where cycle2 doubles to 2000).
  const limiter = createAuthRateLimiter({ now: () => nowMs });
  const ip = '192.0.2.20';
  for (let i = 0; i < 4; i += 1) assert.equal(limiter.recordFailure(ip).locked, false);
  const first = limiter.recordFailure(ip);
  assert.equal(first.locked, true);
  assert.equal(first.retryAfterMs, 30000, 'cycle1: min(cap 30000, max(floor 30000, base 1000))');
  nowMs += 30001; // past cycle1 lockout, still inside the 60000 ms window
  for (let i = 0; i < 4; i += 1) assert.equal(limiter.recordFailure(ip).locked, false);
  const second = limiter.recordFailure(ip);
  assert.equal(second.locked, true);
  assert.equal(second.retryAfterMs, 30000, 'cycle2: floor == cap dominates under shipped defaults');
  // Incoherent options refuse typed at construction (floor above cap made
  // both the documented floor and the doubling dead before this fix).
  assert.throws(() => createAuthRateLimiter({ lockoutMs: 60001 }),
    (err) => err.code === 'E_INPUT');
  assert.throws(() => createAuthRateLimiter({ lockoutMs: 20000, maxBackoffMs: 10000 }),
    (err) => err.code === 'E_INPUT');
});

test('rate limiter bounded retention (SECFIX F3): locked entries survive eviction churn; brand-new IPs fail open only when every tracked entry is locked', async () => {
  const nowMs = 2_000_000;
  const limiter = createAuthRateLimiter({
    maxFailures: 2, windowMs: 60_000, baseBackoffMs: 1000, maxBackoffMs: 10_000,
    lockoutMs: 1000, maxTrackedIps: 3, now: () => nowMs,
  });
  const lock = (ip) => { limiter.recordFailure(ip); return limiter.recordFailure(ip); };
  assert.equal(lock('192.0.2.30').locked, true);
  // Rotate many single-failure IPs past the cap: unlocked churn entries are
  // evicted, the locked entry must never be evicted early (that would
  // reopen brute force against it).
  for (let i = 0; i < 10; i += 1) limiter.recordFailure('192.0.2.4' + i);
  const still = limiter.check('192.0.2.30');
  assert.equal(still.allowed, false, 'locked entry survives unbounded-looking rotation churn');
  assert.ok(still.retryAfterMs > 0 && still.retryAfterMs <= 1000);
  // Fill every slot with a locked entry, then a brand-new IP is not tracked
  // (fail-open for brand-new IPs only, documented): its failures never lock.
  lock('192.0.2.48');
  lock('192.0.2.49');
  for (let i = 0; i < 3; i += 1) {
    assert.equal(limiter.recordFailure('192.0.2.99').locked, false, 'new IP untracked while all slots locked (attempt ' + (i + 1) + ')');
  }
  assert.equal(limiter.check('192.0.2.99').allowed, true);
  assert.equal(limiter.check('192.0.2.30').allowed, false, 'original locked IP still locked');
});

test('rate limiter bounded retention (SECFIX F3): oldest unlocked evicted first under cap pressure; expired entry re-tracks fresh', async () => {
  let nowMs = 3_000_000;
  const limiter = createAuthRateLimiter({
    maxFailures: 2, windowMs: 10_000, baseBackoffMs: 1000, maxBackoffMs: 10_000,
    lockoutMs: 1000, maxTrackedIps: 3, now: () => nowMs,
  });
  const a = '192.0.2.50'; const b = '192.0.2.51'; const c = '192.0.2.52'; const d = '192.0.2.53';
  limiter.recordFailure(a); limiter.recordFailure(b); limiter.recordFailure(c);
  limiter.recordFailure(d); // cap pressure: evict oldest unlocked (a)
  assert.equal(limiter.recordFailure(b).locked, true, 'b retained its earlier failure (only the oldest unlocked was evicted)');
  assert.equal(limiter.recordFailure(a).locked, false, 'a was evicted: this failure is its first again, not its second');
  // Past the window and past b's lockout: b expired -> re-tracks fresh with
  // the cycle reset (first-cycle duration again, not doubled).
  nowMs += 10_001;
  assert.equal(limiter.check(b).allowed, true, 'expired entry no longer locked');
  assert.equal(limiter.recordFailure(b).locked, false);
  const relock = limiter.recordFailure(b);
  assert.equal(relock.locked, true);
  assert.equal(relock.retryAfterMs, 1000, 'fresh cycle after expiry: max(lockoutMs=1000, base=1000), not doubled');
});

// ========================= Item 4: oversized bodies =========================

test('oversized bodies: over-cap Content-Length 413 typed on every mutating route, nothing imported, server healthy after', async (t) => {
  const calls = {};
  const server = createSyncServer({
    handlers: fakeHandlers(calls), token: TOKEN, host: '127.0.0.1', maxBodyBytes: 1024,
  });
  await server.listen();
  t.after(async () => { await server.close(); });
  const big = JSON.stringify({ packet: { pad: 'x'.repeat(4096) } });
  const post = (route, body) => fetch(server.url + route, {
    method: 'POST',
    headers: { authorization: 'Bearer ' + TOKEN, 'content-type': 'application/json' },
    body,
  });

  for (const route of ['/runs/' + RUN_ID + '/packet', '/runs/import', '/runs/' + RUN_ID + '/failover']) {
    const res = await post(route, big);
    assert.equal(res.status, 413, route);
    const parsed = await res.json();
    assert.equal(parsed.error.code, 'E_TOO_LARGE', route);
  }
  assert.equal(calls.imports || 0, 0, 'nothing imported');
  assert.equal(calls.exports || 0, 0);
  assert.equal(calls.failovers || 0, 0);

  const ok = await post('/runs/' + RUN_ID + '/packet', '{}');
  assert.equal(ok.status, 200, 'server answers a normal request afterwards');
});

test('oversized bodies: chunked under-declared body over cap also 413 (actual byte count enforced)', async (t) => {
  const calls = {};
  const server = createSyncServer({
    handlers: fakeHandlers(calls), token: TOKEN, host: '127.0.0.1', maxBodyBytes: 1024,
  });
  await server.listen();
  t.after(async () => { await server.close(); });
  const url = new URL(server.url);
  const result = await new Promise((resolve, reject) => {
    const req = http.request({
      hostname: url.hostname, port: url.port, path: '/runs/import', method: 'POST',
      headers: { authorization: 'Bearer ' + TOKEN, 'content-type': 'application/json' },
      // No content-length: node streams this chunked.
    }, (res) => {
      let text = '';
      res.on('data', (c) => { text += c; });
      res.on('end', () => resolve({ status: res.statusCode, text }));
    });
    req.on('error', reject);
    req.write(JSON.stringify({ packet: { pad: 'y'.repeat(2048) } }));
    req.end();
  });
  assert.equal(result.status, 413);
  assert.equal(JSON.parse(result.text).error.code, 'E_TOO_LARGE');
  assert.equal(calls.imports || 0, 0);
});

test('oversized bodies (SECFIX F5f): chunked oversized body on the EXPORT route also 413 typed, handler not reached, server healthy after', async (t) => {
  const calls = {};
  const server = createSyncServer({
    handlers: fakeHandlers(calls), token: TOKEN, host: '127.0.0.1', maxBodyBytes: 1024,
  });
  await server.listen();
  t.after(async () => { await server.close(); });
  const url = new URL(server.url);
  const result = await new Promise((resolve, reject) => {
    const req = http.request({
      hostname: url.hostname, port: url.port, path: '/runs/' + RUN_ID + '/packet', method: 'POST',
      headers: { authorization: 'Bearer ' + TOKEN, 'content-type': 'application/json' },
      // No content-length: node streams this chunked (complementing the
      // import-route chunked coverage above).
    }, (res) => {
      let text = '';
      res.on('data', (c) => { text += c; });
      res.on('end', () => resolve({ status: res.statusCode, text }));
    });
    req.on('error', reject);
    req.write(JSON.stringify({ cursor: 'x'.repeat(2048) }));
    req.end();
  });
  assert.equal(result.status, 413);
  assert.equal(JSON.parse(result.text).error.code, 'E_TOO_LARGE');
  assert.equal(calls.exports || 0, 0, 'export handler not reached for chunked oversized body');
  const ok = await fetch(server.url + '/runs/' + RUN_ID + '/packet', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + TOKEN, 'content-type': 'application/json' },
    body: '{}',
  });
  assert.equal(ok.status, 200, 'server answers a normal export afterwards');
  assert.equal(calls.exports, 1);
});

test('oversized bodies: DEFAULT_MAX_BODY_BYTES cap enforced on import route', async (t) => {
  const calls = {};
  const server = createSyncServer({ handlers: fakeHandlers(calls), token: TOKEN, host: '127.0.0.1' });
  await server.listen();
  t.after(async () => { await server.close(); });
  const big = JSON.stringify({ packet: { pad: 'z'.repeat(DEFAULT_MAX_BODY_BYTES + 1024) } });
  assert.ok(Buffer.byteLength(big) > DEFAULT_MAX_BODY_BYTES);
  const res = await fetch(server.url + '/runs/import', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + TOKEN, 'content-type': 'application/json' },
    body: big,
  });
  assert.equal(res.status, 413);
  assert.equal((await res.json()).error.code, 'E_TOO_LARGE');
  assert.equal(calls.imports || 0, 0);
  const ok = await fetch(server.url + '/runs/import', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + TOKEN, 'content-type': 'application/json' },
    body: JSON.stringify({ packet: { runId: RUN_ID } }),
  });
  assert.equal(ok.status, 200);
  assert.equal(calls.imports, 1);
});

// ========================= Item 5a: manager normalization ===================

test('manager normalization: no-op setSessionAlive and schedule persist canonical tasks.json form', async (t) => {
  const { createTaskManager } = await import('../src/silka/tasks/manager.mjs');
  const { tasksRoot } = await import('../src/silka/tasks/store.mjs');
  const { STATES } = await import('../src/silka/tasks/states.mjs');
  const repo = tempRoot(t, 'silka-triageb-norm-');
  const file = path.join(tasksRoot(repo), 'tasks.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const writeLegacy = () => fs.writeFileSync(file, JSON.stringify({
    version: '1', maxConcurrentTasks: '5',
    tasks: [{ id: 'w', state: STATES.WORKING, sessionAlive: true, transitions: [] }],
  }, null, 2) + '\n');
  const readDisk = () => JSON.parse(fs.readFileSync(file, 'utf8'));

  writeLegacy();
  const mgr = createTaskManager(repo);
  mgr.setSessionAlive('w', true);
  let disk = readDisk();
  assert.equal(disk.tasks[0].sessionAlive, true);
  assert.deepEqual(disk.plans, [], 'setSessionAlive no-op must persist read normalization (plans)');
  assert.equal(disk.maxConcurrentTasks, 5, 'maxConcurrentTasks normalized to a number on disk');
  assert.equal(disk.version, 1, 'version normalized to a number on disk');

  writeLegacy();
  mgr.schedule();
  disk = readDisk();
  assert.deepEqual(disk.plans, [], 'schedule no-op must persist read normalization (plans)');
  assert.equal(disk.maxConcurrentTasks, 5);
  assert.equal(disk.version, 1);
});

// ============ SECFIX-B F5g: canonical store stays write-free ===============

test('manager normalization (SECFIX F5g): canonical tasks store stays byte- and mtime-identical on no-op setSessionAlive/schedule (no rewrite)', async (t) => {
  const { createTaskManager } = await import('../src/silka/tasks/manager.mjs');
  const { tasksRoot } = await import('../src/silka/tasks/store.mjs');
  const { STATES } = await import('../src/silka/tasks/states.mjs');
  const repo = tempRoot(t, 'silka-triageb-canon-');
  const file = path.join(tasksRoot(repo), 'tasks.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // Start legacy, canonicalize once through the manager (the persist
  // behavior proven by the Item 5a test), then pin bytes + mtime.
  fs.writeFileSync(file, JSON.stringify({
    version: '1', maxConcurrentTasks: '5',
    tasks: [{ id: 'w', state: STATES.WORKING, sessionAlive: true, transitions: [] }],
  }, null, 2) + '\n');
  const mgr = createTaskManager(repo);
  mgr.setSessionAlive('w', true);
  const canonicalBytes = fs.readFileSync(file, 'utf8');
  const past = new Date('2020-01-01T00:00:00Z');
  fs.utimesSync(file, past, past);
  const before = fs.statSync(file);
  mgr.setSessionAlive('w', true); // no-op against a canonical store
  const started = mgr.schedule(); // no-op: WORKING task is not pickable, nothing changed
  assert.deepEqual(started, []);
  assert.equal(fs.readFileSync(file, 'utf8'), canonicalBytes, 'canonical bytes unchanged (no rewrite)');
  assert.equal(fs.statSync(file).mtimeMs, before.mtimeMs, 'canonical mtime unchanged (file not rewritten)');
});

// ========================= Item 5b: NUL handling ============================

test('NUL handling: tasks/setup.mjs source has no raw NUL bytes and lockfileHash still separates contents', async (t) => {
  const srcPath = path.join(process.cwd(), 'src', 'silka', 'tasks', 'setup.mjs');
  const bytes = fs.readFileSync(srcPath);
  assert.equal(bytes.includes(0), false, 'setup.mjs must not embed raw NUL bytes (use \\0 escapes)');
  const { lockfileHash } = await import('../src/silka/tasks/setup.mjs');
  const dir = tempRoot(t, 'silka-triageb-lock-');
  const empty = lockfileHash(dir);
  fs.writeFileSync(path.join(dir, 'package-lock.json'), '{"a":1}');
  const withA = lockfileHash(dir);
  fs.writeFileSync(path.join(dir, 'package-lock.json'), '{"a":2}');
  const withB = lockfileHash(dir);
  assert.notEqual(withA, empty);
  assert.notEqual(withB, withA);
  assert.equal(lockfileHash(dir), withB, 'hash is stable for unchanged contents');
});

test('NUL handling: verify rejects NUL/non-string commands typed before spawn', async (t) => {
  const { runVerifyCommands } = await import('../src/silka/tasks/verify.mjs');
  const dir = tempRoot(t, 'silka-triageb-verify-');
  assert.throws(
    () => runVerifyCommands(dir, ['echo a\u0000b']),
    (err) => err.code === 'E_TASK_INVALID' && /null|NUL/i.test(err.message),
  );
  assert.throws(
    () => runVerifyCommands(dir, [42]),
    (err) => err.code === 'E_TASK_INVALID',
  );
  const ok = runVerifyCommands(dir, ['echo verify-ok']);
  assert.equal(ok.ok, true);
  assert.match(ok.log, /verify-ok/);
});

// ============ SECFIX-B F4: archive-path typing at the spawn seam ============

test('archive path typing (SECFIX F4): spawnShellCommand rejects NUL/non-string commands typed E_TASK_INVALID before any spawn; runArchiveCommands inherits it', async (t) => {
  const { spawnShellCommand } = await import('../src/silka/tasks/verify.mjs');
  const { runArchiveCommands } = await import('../src/silka/tasks/workspace.mjs');
  const dir = tempRoot(t, 'silka-triageb-archive-');
  const marker = path.join(dir, 'spawned.txt');
  // Direct seam: before the fix these surfaced as raw spawnSync errors
  // (ERR_INVALID_ARG_VALUE) or reached the shell.
  assert.throws(
    () => spawnShellCommand(dir, 'echo spawned > ' + marker + '\u0000'),
    (err) => err.code === 'E_TASK_INVALID' && /null/i.test(err.message),
  );
  assert.equal(fs.existsSync(marker), false, 'no spawn attempted for NUL command');
  assert.throws(() => spawnShellCommand(dir, 42), (err) => err.code === 'E_TASK_INVALID');
  assert.throws(() => spawnShellCommand(dir, null), (err) => err.code === 'E_TASK_INVALID');
  // Archive path (workspace.mjs runArchiveCommands calls the seam directly
  // and previously bypassed the verify funnel's typing).
  assert.throws(
    () => runArchiveCommands(dir, ['echo a\u0000b']),
    (err) => err.code === 'E_TASK_INVALID' && /null/i.test(err.message),
  );
  assert.throws(() => runArchiveCommands(dir, [42]), (err) => err.code === 'E_TASK_INVALID');
  const ok = runArchiveCommands(dir, ['echo archive-ok']);
  assert.deepEqual(ok, [{ cmd: 'echo archive-ok', ok: true, exitCode: 0 }], 'valid archive commands still run');
});

// ============ SECFIX-B F7: archive failure must not skip cleanup ===========

test('archive cleanup on failure (SECFIX F7): NUL archive command throws typed E_TASK_INVALID AND cleanup still removes the worktree; benign archive still cleans up as before', async (t) => {
  const gitProbe = spawnSync('git', ['--version'], { encoding: 'utf8' });
  if (gitProbe.status !== 0) { t.skip('git unavailable on this host'); return; }
  const { createTaskManager } = await import('../src/silka/tasks/manager.mjs');
  const { tasksRoot } = await import('../src/silka/tasks/store.mjs');
  const { STATES } = await import('../src/silka/tasks/states.mjs');
  const { createTaskWorktree } = await import('../src/silka/tasks/worktree.mjs');
  const repo = tempRoot(t, 'silka-triageb-f7-');
  const git = (...args) => spawnSync('git', args, { cwd: repo, encoding: 'utf8' });
  git('init', '-b', 'main');
  git('config', 'user.email', 't@example.com');
  git('config', 'user.name', 'test');
  fs.writeFileSync(path.join(repo, 'README.md'), 'base\n');
  git('add', '-A');
  git('commit', '-m', 'base');
  const head = git('rev-parse', 'HEAD').stdout.trim();
  const recipeFile = path.join(repo, 'silka.json');
  const tasksFile = path.join(tasksRoot(repo), 'tasks.json');
  const mgr = createTaskManager(repo);
  const stageTask = (id, archiveCmd) => {
    fs.writeFileSync(recipeFile, JSON.stringify({ archive: archiveCmd }));
    const wt = createTaskWorktree(repo, id, head, { denylist: [] }).worktreePath;
    fs.mkdirSync(path.dirname(tasksFile), { recursive: true });
    let store = { version: 1, maxConcurrentTasks: 5, plans: [], tasks: [] };
    if (fs.existsSync(tasksFile)) store = JSON.parse(fs.readFileSync(tasksFile, 'utf8'));
    store.tasks.push({
      id, title: id, state: STATES.WORKING, sessionAlive: false,
      worktreePath: wt, transitions: [],
    });
    fs.writeFileSync(tasksFile, JSON.stringify(store, null, 2) + '\n');
    return wt;
  };

  // Throwing archive path: typed error surfaces AND cleanup ran.
  const badWt = stageTask('f7-arch', 'echo a\u0000b');
  assert.ok(fs.existsSync(badWt), 'fixture worktree exists before archive');
  assert.throws(
    () => mgr.archiveTaskWorkspace('f7-arch'),
    (err) => err.code === 'E_TASK_INVALID' && /null/i.test(err.message),
    'typed archive error still propagates after cleanup',
  );
  assert.equal(fs.existsSync(badWt), false, 'worktree removed despite archive throw (cleanup via finally)');

  // Benign path unchanged: archive runs, cleanup removes the worktree.
  const okWt = stageTask('f7-benign', 'echo archive-ok');
  const res = mgr.archiveTaskWorkspace('f7-benign');
  assert.equal(res.archive[0].ok, true, 'benign archive command ran');
  assert.equal(res.worktreeRemoved, true, 'benign archive still removes the worktree');
  assert.equal(fs.existsSync(okWt), false);
});

// ===================== Item 5c: text off argv (gh + shim) ===================

test('argv hygiene: gh publish body travels in a temp file (-F body=@file), never in argv; temp file removed', async (t) => {
  const { githubCompletionPublisher } = await import('../src/silka/project-completion.mjs');
  const body = 'UNIQUE-BODY-MARKER-98765';
  const seen = [];
  const publisher = githubCompletionPublisher({ repo: 'owner/repo', pr: 7 }, {
    deliveryDirectory: tempRoot(t, 'silka-triageb-gh-'),
    async exec(file, args) {
      seen.push({ file, args: [...args] });
      if (args.includes('POST')) {
        const spec = args.at(-1);
        seen.spec = spec;
        if (spec.startsWith('body=@')) {
          const filePath = spec.slice('body=@'.length);
          seen.fileContent = fs.readFileSync(filePath, 'utf8');
          seen.filePath = filePath;
        }
        return { stdout: '{"id":37}' };
      }
      return { stdout: '{"id":1}' };
    },
  });
  assert.equal(await publisher.publish(body), 37);
  assert.match(seen.spec, /^body=@.+$/, 'publish must pass the body by file reference');
  const joined = seen[0].args.join(' ');
  assert.equal(joined.includes(body), false, 'body text must not appear in argv');
  assert.equal(seen.fileContent, body, 'body text is in the temp file gh reads');
  assert.equal(fs.existsSync(seen.filePath), false, 'temp body file removed after publish');
});

const FAKE_BIN_SOURCE = `
import fs from 'node:fs';
const capture = process.env.FAKE_CAPTURE;
if (process.argv.includes('--help')) { process.stdout.write('fake help (no standalone flag)\\n'); process.exit(0); }
let stdin = '';
process.stdin.on('data', (c) => { stdin += c; });
process.stdin.on('end', () => {
  if (capture) fs.writeFileSync(capture, JSON.stringify({ argv: process.argv.slice(2), stdin, cwd: process.cwd(), pwd: process.env.PWD }));
  const kind = process.env.FAKE_KIND;
  if (kind === 'codex') {
    process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: 't1' }) + '\\n');
    process.stdout.write(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'done' } }) + '\\n');
  } else if (kind === 'opencode') {
    process.stdout.write(JSON.stringify({ type: 'text', part: { text: 'done' } }) + '\\n');
    process.stdout.write(JSON.stringify({ type: 'step_finish', part: { tokens: {}, cost: 0 } }) + '\\n');
  } else {
    process.stdout.write(JSON.stringify({ type: 'assistant', text: 'done' }) + '\\n');
    process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', result: 'done' }) + '\\n');
  }
});
`;

async function runShimWithFake(t, { target, envBin, kind, prompt }) {
  const root = tempRoot(t, 'silka-triageb-shim-');
  const fakePath = path.join(root, 'fake-bin.mjs');
  fs.writeFileSync(fakePath, FAKE_BIN_SOURCE);
  const capture = path.join(root, 'capture.json');
  const work = path.join(root, 'work');
  fs.mkdirSync(work);
  const shimPath = path.join(process.cwd(), 'shims', 'agent-shim.mjs');
  const child = spawn(process.execPath, [shimPath, target, prompt], {
    cwd: work,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      [envBin]: fakePath,
      FAKE_CAPTURE: capture,
      FAKE_KIND: kind,
      AGENT_SHIM_NO_LOG: '1',
      PWD: root,
    },
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (c) => { stdout += c; });
  child.stderr.on('data', (c) => { stderr += c; });
  const code = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('shim timed out: ' + stderr.slice(0, 400))); }, 30_000);
    child.on('error', (err) => { clearTimeout(timer); reject(err); });
    child.on('close', (c) => { clearTimeout(timer); resolve(c); });
  });
  assert.ok(fs.existsSync(capture), 'fake binary was invoked (target=' + target + ', code=' + code + ', stderr=' + stderr.slice(0, 300) + ')');
  return { capture: JSON.parse(fs.readFileSync(capture, 'utf8')), code, stdout, stderr };
}

test('argv hygiene: shim codex prompt travels on stdin (argv carries "-" placeholder)', async (t) => {
  const prompt = 'UNIQUE-CODEX-PROMPT-MARKER-12345';
  const { capture } = await runShimWithFake(t, { target: 'codex', envBin: 'CODEX_BIN', kind: 'codex', prompt });
  // Shim itself receives the prompt by argv from agent-rack (its own inbound
  // interface); what must not leak is the *outbound* spawn to the real CLI.
  assert.equal(capture.argv.join(' ').includes(prompt), false, 'prompt must not be in codex argv');
  assert.equal(capture.argv.at(-1), '-', 'codex prompt slot is the stdin placeholder');
  assert.ok(capture.stdin.includes(prompt), 'prompt arrives on codex stdin');
});

test('argv hygiene: shim opencode prompt travels on stdin, not argv', async (t) => {
  const prompt = 'UNIQUE-OPENCODE-PROMPT-MARKER-67890';
  const { capture } = await runShimWithFake(t, { target: 'opencode', envBin: 'OPENCODE_BIN', kind: 'opencode', prompt });
  assert.equal(capture.argv.join(' ').includes(prompt), false, 'prompt must not be in opencode argv');
  assert.ok(capture.stdin.includes(prompt), 'prompt arrives on opencode stdin');
});

test('an agent sees its own folder in PWD, not the one of the shell that started the hub', async (t) => {
  for (const [target, envBin] of [['opencode', 'OPENCODE_BIN'], ['codex', 'CODEX_BIN'], ['cursor', 'CURSOR_AGENT_BIN']]) {
    const { capture } = await runShimWithFake(t, { target, envBin, kind: target, prompt: 'x' });
    assert.equal(path.basename(capture.cwd), 'work');
    assert.equal(capture.pwd, capture.cwd, target);
  }
});

// Residual, by design: cursor-agent's CLI takes the prompt as a positional
// argv argument only. Captured 2026-12-10: `cursor-agent --help` shows
// "Usage: agent [options] [command] [prompt...]" / "prompt  Initial prompt
// for the agent" and NO stdin or prompt-file option anywhere in the help.
// Until Cursor ships one, this site stays argv (process-list visible) —
// documented here and in docs/reports/triage-branch-b.md, not faked.
test('argv hygiene residual: shim cursor prompt stays argv (cursor-agent --help has no stdin/file prompt option)', async (t) => {
  const prompt = 'UNIQUE-CURSOR-PROMPT-MARKER-24680';
  const { capture } = await runShimWithFake(t, { target: 'cursor', envBin: 'CURSOR_AGENT_BIN', kind: 'cursor', prompt });
  assert.ok(capture.argv.join(' ').includes(prompt), 'cursor: prompt is argv by the CLI interface (residual)');
});

// ========================= Item 5d: English hub banner ======================

test('display text: the Spanish hub banner literal does not appear under src/', async (_t) => {
  const literal = 'Arrancando' + ' hub';
  const srcRoot = path.join(process.cwd(), 'src');
  const hits = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.mjs') && fs.readFileSync(full, 'utf8').includes(literal)) hits.push(full);
    }
  };
  walk(srcRoot);
  assert.deepEqual(hits, [], 'Spanish hub banner must be replaced with English display text');
});
