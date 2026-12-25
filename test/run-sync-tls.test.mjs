// SYNC-TLS slice: non-loopback sync transport allowed ONLY over HTTPS
// with the bearer token retained (TLS = confidentiality/integrity,
// token = authorization). Plaintext HTTP stays loopback-only.
// Certificates are generated in-test with openssl when available on the
// host; cert-dependent cases are skipped (labeled, never faked) when
// openssl or a non-loopback IPv4 interface is absent. No internet.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createPersistentRuns } from '../src/silka/persistent-runs.mjs';
import { createMissionSupervisor } from '../src/silka/mission-supervisor.mjs';
import { replayRun } from '../src/silka/run-snapshots.mjs';
import { exportRun, importRun, failoverRun } from '../src/silka/run-sync.mjs';
import { runSyncCommand } from '../src/silka/run-sync-command.mjs';
import {
  createSyncServer, fetchSyncPacket, pushSyncPacket, validateSyncBaseUrl,
} from '../src/silka/run-sync-server.mjs';
import { journalBytes } from './journal-files.mjs';

// TRIAGE-A2-FLAGS per-suite opt-in (see run-sync-network.test.mjs).
process.env.SILKA_RUN_SYNC = '1';

const projectSessionId = '00000000-0000-4000-8000-000000000001';
const target = { projectSessionId, repo: 'fixture/repo', pr: 11 };
// Values start with `test-` so the repo-hygiene credential scan treats
// them as obvious placeholders (see test/repo-hygiene.test.mjs).
const TOKEN = 'test-sync-tls-token-7f3a9c51e2';
const WRONG_TOKEN = 'test-sync-tls-wrong-token-0000000000';
const sha = (value) => createHash('sha256').update(value).digest('hex');

const OPENSSL_OK = (() => {
  try {
    const r = spawnSync('openssl', ['version'], { encoding: 'utf8' });
    return r.status === 0 && /openssl/i.test(r.stdout ?? '');
  } catch { return false; }
})();

// Primary LAN IPv4: prefer RFC1918 LAN addresses (192.168/10/172.16-31),
// excluding CGNAT (100.64/10, e.g. Tailscale) and link-local ranges.
function primaryLanIpv4() {
  const candidates = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list ?? []) {
      if (a.family !== 'IPv4' || a.internal) continue;
      candidates.push(a.address);
    }
  }
  const score = (ip) => (ip.startsWith('192.168.') ? 0
    : ip.startsWith('10.') ? 1
      : /^172\.(1[6-9]|2\d|3[01])\./.test(ip) ? 2 : 99);
  candidates.sort((x, y) => score(x) - score(y));
  const best = candidates.find((ip) => score(ip) < 99);
  return best ?? null;
}
const LAN_IP = primaryLanIpv4();
const CERT_SKIP = !OPENSSL_OK
  ? 'openssl unavailable on this host (cert-dependent TLS cases blocked, not faked)'
  : (!LAN_IP ? 'no non-loopback IPv4 interface on this host' : false);

function tempRoot(t, prefix) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function hashFile(file) {
  const bytes = journalBytes(file);
  return bytes.length ? sha(bytes) : null;
}

function openssl(args) {
  const r = spawnSync('openssl', args, { encoding: 'utf8' });
  if (r.status !== 0) {
    throw new Error('openssl failed (' + args.slice(0, 2).join(' ') + '): ' + String(r.stderr ?? '').slice(0, 400));
  }
}

function selfSigned(dir, sans) {
  const keyPath = path.join(dir, 'key.pem');
  const certPath = path.join(dir, 'cert.pem');
  openssl(['req', '-x509', '-newkey', 'rsa:2048', '-keyout', keyPath, '-out', certPath,
    '-days', '2', '-nodes', '-subj', '/CN=localhost', '-addext', 'subjectAltName=' + sans]);
  return {
    keyPath, certPath,
    key: fs.readFileSync(keyPath), cert: fs.readFileSync(certPath),
  };
}

function makeCa(dir, name) {
  const keyPath = path.join(dir, name + '-ca-key.pem');
  const certPath = path.join(dir, name + '-ca.pem');
  openssl(['req', '-x509', '-newkey', 'rsa:2048', '-keyout', keyPath, '-out', certPath,
    '-days', '2', '-nodes', '-subj', '/CN=' + name + '-ca',
    '-addext', 'basicConstraints=critical,CA:TRUE',
    '-addext', 'keyUsage=critical,keyCertSign,cRLSign']);
  return { keyPath, certPath, key: fs.readFileSync(keyPath), cert: fs.readFileSync(certPath) };
}

function issueCert(dir, ca, name, usage, sans) {
  const keyPath = path.join(dir, name + '-key.pem');
  const csrPath = path.join(dir, name + '.csr');
  const certPath = path.join(dir, name + '.pem');
  const extPath = path.join(dir, name + '.ext');
  openssl(['req', '-newkey', 'rsa:2048', '-keyout', keyPath, '-out', csrPath,
    '-nodes', '-subj', '/CN=' + name]);
  fs.writeFileSync(extPath,
    'subjectAltName=' + sans + '\nbasicConstraints=CA:FALSE\nextendedKeyUsage=' + usage + '\n');
  openssl(['x509', '-req', '-in', csrPath, '-CA', ca.certPath, '-CAkey', ca.keyPath,
    '-CAcreateserial', '-out', certPath, '-days', '2', '-extfile', extPath]);
  return {
    keyPath, certPath,
    key: fs.readFileSync(keyPath), cert: fs.readFileSync(certPath),
  };
}

function makeRuns(root, sub, nodeId, { actor = 'alice' } = {}) {
  const directory = path.join(root, sub);
  const runs = createPersistentRuns({
    directory, nodeId, actor,
    now: () => '2026-01-01T00:00:00.000Z',
    completionTarget: target,
    authorize(id) {
      if (id !== projectSessionId) throw Object.assign(new Error('unavailable'), { code: 'E_NOT_FOUND' });
    },
    findRackSession: () => null,
    observe: async (_id, sid) => ({
      sessionId: sid, turn: 1, status: 'completed', evidence: { observed: { exitCode: 0 } },
    }),
  });
  return { runs, directory, file: directory };
}

async function waitFor(predicate, what, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = predicate();
    if (value) return value;
    await new Promise((resolve) => { setTimeout(resolve, 25); });
  }
  throw new Error('Timed out waiting for ' + what);
}

// Closed means "a connect does not complete": on this Windows host a
// closed LAN port drops the SYN (connect times out) instead of refusing,
// so any non-connect outcome counts as closed. Callers await the child
// exit first, so a timeout here cannot mean a live listener.
async function assertPortClosed(host, port, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const connected = await new Promise((resolve) => {
      const socket = net.connect({ host, port });
      const timer = setTimeout(() => { socket.destroy(); resolve(false); }, 400);
      socket.once('connect', () => { clearTimeout(timer); socket.destroy(); resolve(true); });
      socket.once('error', () => { clearTimeout(timer); resolve(false); });
    });
    if (connected === false) return;
    await new Promise((resolve) => { setTimeout(resolve, 100); });
  }
  throw new Error('Port still accepting connections: ' + host + ':' + port);
}

test('T1 two-process TLS roundtrip on LAN IP: child serves store A over HTTPS, parent store B advances checkpoints exactly once and pushes back', { skip: CERT_SKIP }, async (t) => {
  const root = tempRoot(t, 'silka-synctls-t1-');
  const dirA = path.join(root, 'node-a');
  const dirB = path.join(root, 'node-b');
  const deliveryB = path.join(root, 'delivery-b');
  fs.mkdirSync(deliveryB, { recursive: true });
  const certDir = path.join(root, 'certs');
  fs.mkdirSync(certDir, { recursive: true });
  const sans = 'IP:' + LAN_IP + ',IP:127.0.0.1,DNS:localhost';
  const serverMat = selfSigned(certDir, sans);

  const srcUrl = (rel) => new URL('../src/silka/' + rel, import.meta.url).href;
  const script = [
    "import fs from 'node:fs';",
    "import { createPersistentRuns } from '__RUNS_URL__';",
    "import { createSyncServer } from '__SERVER_URL__';",
    'const directory = process.argv[2];',
    'const projectSessionId = process.argv[3];',
    'const host = process.argv[4];',
    'const cert = fs.readFileSync(process.argv[5]);',
    'const key = fs.readFileSync(process.argv[6]);',
    "const target = { projectSessionId, repo: 'fixture/repo', pr: 11 };",
    'const runs = createPersistentRuns({',
    "  directory, nodeId: 'node-a', actor: 'alice', completionTarget: target,",
    "  authorize(id) { if (id !== projectSessionId) throw Object.assign(new Error('unavailable'), { code: 'E_NOT_FOUND' }); },",
    '  findRackSession: () => null,',
    "  async observe(_id, sid) { return { sessionId: sid, turn: 1, status: 'completed', evidence: { observed: { exitCode: 0 } } }; },",
    '});',
    'const opened = runs.open({ projectSessionId });',
    "runs.send({ runId: opened.runId, text: 'A note from child process over TLS' });",
    "const server = createSyncServer({ runs, token: process.env.SILKA_SYNC_TOKEN, nodeId: 'node-a', host, tls: { cert, key } });",
    'await server.listen();',
    "console.log('SILKA_SYNC_READY ' + JSON.stringify({ url: server.url, port: server.port, address: server.address(), runId: opened.runId }));",
    "const stop = () => { server.close().finally(() => process.exit(0)); };",
    "process.once('SIGINT', stop);",
    "process.once('SIGTERM', stop);",
    '',
  ].join('\n')
    .replaceAll('__RUNS_URL__', srcUrl('persistent-runs.mjs'))
    .replaceAll('__SERVER_URL__', srcUrl('run-sync-server.mjs'));
  const scriptFile = path.join(root, 'sync-tls-server-child.mjs');
  fs.writeFileSync(scriptFile, script);

  const child = spawn(process.execPath,
    [scriptFile, dirA, projectSessionId, LAN_IP, serverMat.certPath, serverMat.keyPath], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, SILKA_SYNC_TOKEN: TOKEN },
    });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const waitExit = (ms) => new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) { resolve(true); return; }
    const timer = setTimeout(() => resolve(false), ms);
    child.once('exit', () => { clearTimeout(timer); resolve(true); });
  });
  const killChild = async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    try { child.kill('SIGINT'); } catch { /* already gone */ }
    if (await waitExit(3000)) return;
    if (child.exitCode === null && child.signalCode === null) {
      child.kill();
      await waitExit(3000);
    }
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  };
  t.after(killChild);

  const readyLine = await waitFor(
    () => stdout.split('\n').find((line) => line.startsWith('SILKA_SYNC_READY ')),
    'child TLS server ready line',
  );
  const ready = JSON.parse(readyLine.slice('SILKA_SYNC_READY '.length));
  assert.equal(ready.address.address, LAN_IP, 'server must bind the non-loopback LAN address');
  assert.ok(ready.port > 0);
  assert.equal(new URL(ready.url).protocol, 'https:');
  assert.equal(new URL(ready.url).hostname, LAN_IP, 'traffic genuinely leaves the loopback stack');
  assert.ok(!stdout.includes(TOKEN) && !stderr.includes(TOKEN), 'token must not appear in child output');
  const { runId } = ready;
  const tls = { ca: serverMat.cert };

  // Parent store B: separate store, fake shared hub, real supervisor.
  const sessions = new Map();
  const sessionByKey = new Map();
  const artifacts = new Map();
  const creates = [];
  let sessionCounter = 0;
  const comments = new Map();
  let publishCalls = 0;
  const bRuns = createPersistentRuns({
    directory: dirB, nodeId: 'node-b', actor: 'alice',
    now: () => '2026-01-01T00:00:00.000Z',
    completionTarget: target,
    authorize(id) {
      if (id !== projectSessionId) throw Object.assign(new Error('unavailable'), { code: 'E_NOT_FOUND' });
    },
    findRackSession: (_id, key) => sessionByKey.get(key) ?? null,
    async observe(_id, sid) {
      const s = sessions.get(sid);
      return { sessionId: sid, turn: s?.turn ?? 1, status: s?.status ?? 'completed', evidence: { observed: { exitCode: 0 } } };
    },
  });
  const publisher = {
    checkTarget: async () => {},
    find: async (body) => comments.get(body),
    publish: async (body) => {
      publishCalls += 1;
      assert.ok(!comments.has(body), 'duplicate publish: ' + body);
      const id = 100 + comments.size + 1;
      comments.set(body, id);
      return id;
    },
  };
  const checkpoints = Array.from({ length: 2 }, (_, i) => ({
    workspace: 'sample-api', role: 'implement', access: 'workspace-write',
    task: 'Mission checkpoint ' + (i + 1) + ' task.', acceptance: 'Checkpoint ' + (i + 1) + ' acceptance.',
  }));
  const supB = createMissionSupervisor({
    projectSessionId, runId, checkpoints, target, directory: deliveryB, runs: bRuns,
    delegate: async (fields, beforeLaunch) => {
      if (beforeLaunch) await beforeLaunch();
      sessionCounter += 1;
      const sessionId = 'session-b-' + sessionCounter;
      sessionByKey.set(fields.idempotencyKey, sessionId);
      sessions.set(sessionId, { status: 'running', turn: 1 });
      creates.push({ key: fields.idempotencyKey, sessionId });
      return { sessionId };
    },
    reserveDelegation: (id, pid, key) => bRuns.reserveDelegation(id, pid, key),
    publisher,
    verify: async ({ evidence }) => {
      const artifact = artifacts.get(evidence.execution.binding.sessionId);
      return evidence.execution.status === 'completed' && evidence.execution.exitCode === 0
        && typeof artifact === 'string' && /^[a-f0-9]{64}$/.test(artifact);
    },
    nodeId: 'node-b',
    now: () => '2026-01-01T00:00:00.000Z',
  });
  const completeCheckpoint = (i) => {
    const sid = sessionByKey.get('mission:' + runId + ':cp:' + i);
    assert.ok(sid, 'checkpoint ' + i + ' delegated');
    artifacts.set(sid, sha('artifact-' + sid));
    sessions.get(sid).status = 'completed';
  };
  const decisionFor = (receiptEventId, i) => bRuns.acceptDecision({
    runId, eventId: receiptEventId, commentId: 9000 + i, draftSha256: sha('draft-' + i),
    criterion: 'Accept checkpoint ' + (i + 1) + '.',
  });

  const packetA = await fetchSyncPacket({ baseUrl: ready.url, token: TOKEN, runId, tls });
  assert.equal(packetA.kind, 'silka-run-sync');
  assert.equal(packetA.sync.writerNodeId, 'node-a');
  assert.equal(packetA.events.length, 1);
  const imported = importRun(bRuns, packetA, { nodeId: 'node-b' });
  assert.equal(imported.fresh, true);
  assert.equal(imported.writerNodeId, 'node-a');
  assert.equal(failoverRun(bRuns, runId, { toNodeId: 'node-b', expectedEpoch: 0 }).writeEpoch, 1);

  assert.equal((await supB.pass()).state, 'waiting-worker');
  completeCheckpoint(0);
  assert.equal((await supB.pass()).state, 'published');
  let receipts = bRuns.inbox({ runId, limit: 100 }).items.filter((i) => i.source === 'runtime');
  assert.equal(decisionFor(receipts[0].eventId, 0).alreadyAccepted, false);
  assert.equal((await supB.pass()).state, 'advanced');
  completeCheckpoint(1);
  assert.equal((await supB.pass()).state, 'published');
  receipts = bRuns.inbox({ runId, limit: 100 }).items.filter((i) => i.source === 'runtime');
  assert.equal(decisionFor(receipts[1].eventId, 1).alreadyAccepted, false);
  const again = await supB.pass();
  assert.notEqual(again.state, 'advanced');
  assert.equal(creates.filter((c) => c.key === 'mission:' + runId + ':cp:0').length, 1, 'cp0 delegated exactly once across both nodes');
  assert.equal(creates.filter((c) => c.key === 'mission:' + runId + ':cp:1').length, 1, 'cp1 delegated exactly once across both nodes');
  assert.equal(publishCalls, 2, 'exactly one publish per checkpoint');
  assert.equal(bRuns.followups().targets.filter((r) => r.runId === runId).length, 2);

  const packetB = exportRun(bRuns, runId, { nodeId: 'node-b', deliveryDirectory: deliveryB });
  const pushed = await pushSyncPacket({ baseUrl: ready.url, token: TOKEN, packet: packetB, tls });
  assert.equal(pushed.writerNodeId, 'node-b');
  assert.equal(pushed.writeEpoch, 1);
  assert.ok(pushed.appendedCount >= 5, 'failover + receipts + decisions adopt on A, got ' + pushed.appendedCount);
  assert.equal(pushed.stateHash, packetB.stateHash);
  const packetA2 = await fetchSyncPacket({ baseUrl: ready.url, token: TOKEN, runId, tls });
  assert.equal(packetA2.stateHash, packetB.stateHash, 'same stateHash lineage back on A over TLS');
  assert.equal(packetA2.events[0].view.text, 'A note from child process over TLS');
  assert.equal((await replayRun(bRuns.runSnapshot({ runId }))).stateHash, packetB.stateHash);

  // Wrong token over TLS is still a typed 401 (defense in depth retained).
  await assert.rejects(
    fetchSyncPacket({ baseUrl: ready.url, token: WRONG_TOKEN, runId, tls }),
    (err) => err.status === 401 && err.code === 'E_UNAUTHORIZED',
  );

  await killChild();
  await assertPortClosed(LAN_IP, ready.port);
});

test('T2 plaintext HTTP non-loopback refused both sides; https non-loopback without tls options refused client-side; zero writes', { skip: !LAN_IP && 'no non-loopback IPv4 interface on this host' }, async (t) => {
  const root = tempRoot(t, 'silka-synctls-t2-');
  const a = makeRuns(root, 'node-a', 'node-a');
  const { runId } = a.runs.open({ projectSessionId });
  a.runs.send({ runId, text: 'policy note' });

  for (const host of [LAN_IP, '0.0.0.0', 'example.com']) {
    assert.throws(
      () => createSyncServer({ runs: a.runs, token: TOKEN, host }),
      (err) => err.code === 'E_POLICY' && /loopback only/.test(err.message),
      'server host ' + host,
    );
  }
  // Incomplete tls refuses at construction on any host.
  assert.throws(
    () => createSyncServer({ runs: a.runs, token: TOKEN, host: LAN_IP, tls: { key: 'x' } }),
    (err) => err.code === 'E_POLICY' && /incomplete|key and cert/i.test(err.message),
  );
  assert.throws(
    () => createSyncServer({ runs: a.runs, token: TOKEN, host: '127.0.0.1', tls: { cert: 'x' } }),
    (err) => err.code === 'E_POLICY' && /incomplete|key and cert/i.test(err.message),
  );
  assert.throws(
    () => createSyncServer({ runs: a.runs, token: TOKEN, host: LAN_IP, tls: {} }),
    (err) => err.code === 'E_POLICY',
  );

  // Client: http non-loopback refused even when tls options are supplied.
  for (const url of ['http://' + LAN_IP + ':8443', 'http://example.com:8443']) {
    assert.throws(() => validateSyncBaseUrl(url), (err) => err.code === 'E_POLICY', url);
    assert.throws(() => validateSyncBaseUrl(url, { tls: {} }), (err) => err.code === 'E_POLICY', url + ' with tls');
  }
  // Client: https non-loopback requires caller-supplied tls options.
  assert.throws(
    () => validateSyncBaseUrl('https://' + LAN_IP + ':8443'),
    (err) => err.code === 'E_POLICY' && /TLS/i.test(err.message),
  );
  assert.equal(validateSyncBaseUrl('https://' + LAN_IP + ':8443', { tls: {} }).protocol, 'https:');
  // Embedded credentials still refused on every scheme/host.
  assert.throws(
    () => validateSyncBaseUrl('https://user:pass@' + LAN_IP + ':8443', { tls: {} }),
    (err) => err.code === 'E_POLICY',
  );
  // Loopback http unchanged; loopback https allowed with or without tls.
  assert.equal(validateSyncBaseUrl('http://127.0.0.1:8443').protocol, 'http:');
  assert.equal(validateSyncBaseUrl('https://127.0.0.1:8443').protocol, 'https:');
  assert.equal(validateSyncBaseUrl('https://127.0.0.1:8443', { tls: {} }).protocol, 'https:');

  // fetchSyncPacket refuses before any network traffic; store B untouched.
  const b = makeRuns(root, 'node-b', 'node-b');
  const { runId: runIdB } = b.runs.open({ projectSessionId });
  b.runs.send({ runId: runIdB, text: 'B local note' });
  const before = hashFile(b.file);
  let fetches = 0;
  await assert.rejects(
    fetchSyncPacket({
      baseUrl: 'http://' + LAN_IP + ':8443', token: TOKEN, runId,
      fetch: async () => { fetches += 1; throw new Error('must not fetch'); },
    }),
    (err) => err.code === 'E_POLICY',
  );
  assert.equal(fetches, 0);
  assert.equal(hashFile(b.file), before);
});

test('T3 broken TLS: bad PEM refuses server typed with zero listening; wrong client CA is a typed handshake failure with B byte-identical', { skip: CERT_SKIP }, async (t) => {
  const root = tempRoot(t, 'silka-synctls-t3-');
  const certDir = path.join(root, 'certs');
  fs.mkdirSync(certDir, { recursive: true });
  const good = selfSigned(certDir, 'IP:127.0.0.1,DNS:localhost');
  const otherDir = path.join(root, 'certs-other');
  fs.mkdirSync(otherDir, { recursive: true });
  const other = selfSigned(otherDir, 'IP:127.0.0.1,DNS:localhost');

  const a = makeRuns(root, 'node-a', 'node-a');
  const { runId } = a.runs.open({ projectSessionId });
  a.runs.send({ runId, text: 'tls server note' });

  const garbage = '-----BEGIN PRIVATE KEY-----\nnot-real-material\n-----END PRIVATE KEY-----\n';
  for (const [label, tls] of [
    ['garbage key', { key: garbage, cert: good.cert }],
    ['garbage cert', { key: good.key, cert: garbage }],
    ['empty key', { key: '', cert: good.cert }],
    ['numeric cert', { key: good.key, cert: 42 }],
  ]) {
    assert.throws(
      () => createSyncServer({ runs: a.runs, token: TOKEN, host: LAN_IP, tls }),
      (err) => err.code === 'E_INPUT',
      label,
    );
    assert.throws(
      () => createSyncServer({ runs: a.runs, token: TOKEN, host: '127.0.0.1', tls }),
      (err) => err.code === 'E_INPUT',
      label + ' (loopback)',
    );
  }

  const server = createSyncServer({
    runs: a.runs, token: TOKEN, nodeId: 'node-a', host: '127.0.0.1',
    tls: { key: good.key, cert: good.cert },
  });
  await server.listen();
  t.after(async () => { await server.close(); });
  assert.equal(new URL(server.url).protocol, 'https:');

  const b = makeRuns(root, 'node-b', 'node-b');
  const { runId: runIdB } = b.runs.open({ projectSessionId });
  b.runs.send({ runId: runIdB, text: 'B untouched note' });
  const before = hashFile(b.file);

  await assert.rejects(
    fetchSyncPacket({ baseUrl: server.url, token: TOKEN, runId, tls: { ca: other.cert } }),
    (err) => err.code === 'E_NETWORK' && err.status === undefined,
    'wrong CA must surface as a typed connection error, not a 401',
  );
  assert.equal(hashFile(b.file), before, 'B store byte-identical after handshake failure');

  // Client mTLS options must be paired; a lone cert refuses before network.
  assert.throws(
    () => validateSyncBaseUrl(server.url, { tls: { cert: good.cert } }),
    (err) => err.code === 'E_INPUT',
  );

  // Correct CA works (loopback https sanity).
  const packet = await fetchSyncPacket({ baseUrl: server.url, token: TOKEN, runId, tls: { ca: good.cert } });
  assert.equal(packet.events[0].view.text, 'tls server note');
});

test('T4 mTLS: server ca requires a valid client cert at handshake; no/wrong cert refuses as connection error, correct cert works', { skip: CERT_SKIP }, async (t) => {
  const root = tempRoot(t, 'silka-synctls-t4-');
  const dir = path.join(root, 'mtls');
  fs.mkdirSync(dir, { recursive: true });
  const ca = makeCa(dir, 'good');
  const badCa = makeCa(dir, 'bad');
  const sans = 'IP:127.0.0.1,DNS:localhost';
  const serverMat = issueCert(dir, ca, 'server', 'serverAuth', sans);
  const clientMat = issueCert(dir, ca, 'client', 'clientAuth', 'DNS:localhost');
  const badClientMat = issueCert(dir, badCa, 'badclient', 'clientAuth', 'DNS:localhost');

  const a = makeRuns(root, 'node-a', 'node-a');
  const { runId } = a.runs.open({ projectSessionId });
  a.runs.send({ runId, text: 'mtls note' });
  const server = createSyncServer({
    runs: a.runs, token: TOKEN, nodeId: 'node-a', host: '127.0.0.1',
    tls: { key: serverMat.key, cert: serverMat.cert, ca: ca.cert },
  });
  await server.listen();
  t.after(async () => { await server.close(); });

  const b = makeRuns(root, 'node-b', 'node-b');
  const { runId: runIdB } = b.runs.open({ projectSessionId });
  b.runs.send({ runId: runIdB, text: 'B local note' });
  const before = hashFile(b.file);

  // No client cert: handshake failure, typed E_NETWORK (never a 401 ambiguity).
  await assert.rejects(
    fetchSyncPacket({ baseUrl: server.url, token: TOKEN, runId, tls: { ca: ca.cert } }),
    (err) => err.code === 'E_NETWORK' && err.status === undefined,
  );
  // Client cert from the wrong CA: handshake failure too.
  await assert.rejects(
    fetchSyncPacket({
      baseUrl: server.url, token: TOKEN, runId,
      tls: { ca: ca.cert, cert: badClientMat.cert, key: badClientMat.key },
    }),
    (err) => err.code === 'E_NETWORK' && err.status === undefined,
  );
  assert.equal(hashFile(b.file), before, 'handshake refusals write nothing');

  // Correct client cert: fetch + push both work over mTLS.
  const mTls = { ca: ca.cert, cert: clientMat.cert, key: clientMat.key };
  const packet = await fetchSyncPacket({ baseUrl: server.url, token: TOKEN, runId, tls: mTls });
  assert.equal(packet.events[0].view.text, 'mtls note');
  importRun(b.runs, packet, { nodeId: 'node-b' });
  const packetB = exportRun(b.runs, runId, { nodeId: 'node-b' });
  const pushed = await pushSyncPacket({ baseUrl: server.url, token: TOKEN, packet: packetB, tls: mTls });
  assert.equal(pushed.stateHash, packetB.stateHash);
});

test('CLI serve/pull TLS: serve refuses non-loopback without tls and with --insecure; tls flags serve the LAN; pull imports with --tls-ca and --insecure to LAN is refused (warning captured)', { skip: CERT_SKIP }, async (t) => {
  const root = tempRoot(t, 'silka-synctls-cli-');
  const profile = path.join(root, 'profile.json');
  fs.writeFileSync(profile, JSON.stringify({ persistentRuns: true }));
  const certDir = path.join(root, 'certs');
  fs.mkdirSync(certDir, { recursive: true });
  const serverMat = selfSigned(certDir, 'IP:' + LAN_IP + ',IP:127.0.0.1,DNS:localhost');
  const a = makeRuns(root, 'node-a', 'node-a');
  const { runId } = a.runs.open({ projectSessionId });
  a.runs.send({ runId, text: 'cli tls note' });
  const printed = [];
  const print = (line) => printed.push(String(line));
  const warnings = [];
  const warn = (line) => warnings.push(String(line));

  // Non-loopback serve without tls refuses at construction, prints nothing.
  await assert.rejects(
    runSyncCommand(['serve', '--config', profile, '--port', '0', '--host', LAN_IP],
      { runs: a.runs, token: TOKEN, print, warn }),
    (err) => err.code === 'E_POLICY' && /loopback only/.test(err.message),
  );
  assert.equal(printed.length, 0);
  // Incomplete tls files refuse too.
  await assert.rejects(
    runSyncCommand(['serve', '--config', profile, '--port', '0', '--host', LAN_IP, '--tls-cert', serverMat.certPath],
      { runs: a.runs, token: TOKEN, print, warn }),
    (err) => err.code === 'E_POLICY',
  );
  // --insecure is client-side only: serve refuses it rather than ignoring it.
  await assert.rejects(
    runSyncCommand(['serve', '--config', profile, '--port', '0', '--host', LAN_IP,
      '--tls-cert', serverMat.certPath, '--tls-key', serverMat.keyPath, '--insecure'],
      { runs: a.runs, token: TOKEN, print, warn }),
    (err) => err.code === 'E_INPUT' && /client-side/.test(err.message),
  );
  assert.equal(printed.length, 0);

  const controller = new AbortController();
  const servePromise = runSyncCommand(['serve', '--config', profile, '--port', '0', '--host', LAN_IP,
    '--tls-cert', serverMat.certPath, '--tls-key', serverMat.keyPath],
    { runs: a.runs, token: TOKEN, print, warn, abortSignal: controller.signal });
  const readyLine = await waitFor(() => printed[0], 'cli tls serve ready line');
  const ready = JSON.parse(readyLine);
  assert.equal(ready.verb, 'serve');
  assert.equal(new URL(ready.url).protocol, 'https:');
  assert.equal(new URL(ready.url).hostname, LAN_IP);
  assert.equal(ready.host, LAN_IP);
  assert.equal(ready.scheme, 'https');
  assert.ok(!readyLine.includes(TOKEN));
  let serveSummary;
  try {
    // Pull with --tls-ca into a fresh store.
    const b = makeRuns(root, 'node-b', 'node-b');
    const pulled = await runSyncCommand(
      ['pull', '--url', ready.url, '--run', runId, '--config', profile, '--tls-ca', serverMat.certPath],
      { runs: b.runs, token: TOKEN, print, warn },
    );
    assert.equal(pulled.verb, 'pull');
    assert.equal(pulled.imported.appendedCount, 1);
    assert.equal(b.runs.runSnapshot({ runId }).events[0].view.text, 'cli tls note');

    // Pull with --insecure to a LAN host: REFUSED before any dial under
    // the fail-closed rule (insecure is loopback-only even with the
    // SILKA_SYNC_TLS_INSECURE=1 opt-in), zero writes, warning emitted.
    // (Changed expectation: --insecure previously disabled verification
    // for LAN hosts; loopback+opt-in success is covered by triage-b tests.)
    const c = makeRuns(root, 'node-c', 'node-c');
    await assert.rejects(
      runSyncCommand(
        ['pull', '--url', ready.url, '--run', runId, '--config', profile, '--insecure'],
        { runs: c.runs, token: TOKEN, print, warn },
      ),
      (err) => err.code === 'E_POLICY' && /loopback/i.test(err.message),
    );
    assert.equal(hashFile(c.file), null, 'refused insecure LAN pull writes nothing');
    assert.ok(warnings.some((w) => /WARNING/.test(w) && /insecure/i.test(w)),
      'insecure pull must warn loudly on stderr channel');

    // Plain http to the LAN address still refuses client-side, zero writes.
    const d = makeRuns(root, 'node-d', 'node-d');
    await assert.rejects(
      runSyncCommand(['pull', '--url', 'http://' + LAN_IP + ':' + ready.port, '--run', runId, '--config', profile],
        { runs: d.runs, token: TOKEN, print, warn }),
      (err) => err.code === 'E_POLICY',
    );
    assert.equal(hashFile(d.file), null);
  } finally {
    controller.abort();
    serveSummary = await servePromise;
  }
  assert.equal(serveSummary.port, ready.port);
});

test('MCP silka_run_sync_fetch over TLS: https non-loopback requires bridge-env SILKA_SYNC_TLS_CA; http non-loopback refused; token never a tool arg', { skip: CERT_SKIP }, async (t) => {
  const root = tempRoot(t, 'silka-synctls-mcp-');
  const certDir = path.join(root, 'certs');
  fs.mkdirSync(certDir, { recursive: true });
  const serverMat = selfSigned(certDir, 'IP:127.0.0.1,DNS:localhost');
  const a = makeRuns(root, 'node-a', 'node-a');
  const { runId } = a.runs.open({ projectSessionId });
  a.runs.send({ runId, text: 'mcp tls note' });
  const server = createSyncServer({
    runs: a.runs, token: TOKEN, nodeId: 'node-a', host: '127.0.0.1',
    tls: { key: serverMat.key, cert: serverMat.cert },
  });
  await server.listen();
  t.after(async () => { await server.close(); });

  const { createRunTools } = await import('../src/silka/run-connector.mjs');
  const fakeProjects = {
    requireProject(id) {
      if (id !== projectSessionId) throw Object.assign(new Error('unavailable'), { code: 'E_NOT_FOUND' });
      return { id, root };
    },
    delegation: () => ({
      async observeRuntime() { throw Object.assign(new Error('unused'), { code: 'E_POLICY' }); },
    }),
  };
  const schema = (name, description, properties, required = Object.keys(properties)) => ({
    name, description, inputSchema: { type: 'object', properties, required, additionalProperties: false },
  });
  const runTools = createRunTools({
    settings: { nodeId: 'node-b' }, projects: fakeProjects, ensureReady: async () => {},
    connectorId: 'fixture', schema,
    projectSessionIdProp: { type: 'string', pattern: '^[0-9a-f-]{36}$' },
    sessionIdProp: { type: 'string', pattern: '^[A-Za-z0-9_-]{8,128}$' },
  });
  const fetchTool = runTools.tools.find((x) => x.name === 'silka_run_sync_fetch');
  assert.ok(fetchTool, 'sync_fetch extra listed');
  assert.deepEqual(Object.keys(fetchTool.inputSchema.properties).sort(), ['runId', 'url'],
    'token/tls material is never a tool argument');

  const prevToken = process.env.SILKA_SYNC_TOKEN;
  const prevCa = process.env.SILKA_SYNC_TLS_CA;
  process.env.SILKA_SYNC_TOKEN = TOKEN;
  delete process.env.SILKA_SYNC_TLS_CA;
  try {
    // Self-signed https without the bridge CA env: handshake failure typed.
    await assert.rejects(
      runTools.actions.get('silka_run_sync_fetch')({ url: server.url, runId }),
      (err) => err.code === 'E_NETWORK',
    );
    // Bridge env carries the CA path: fetch + import succeed.
    process.env.SILKA_SYNC_TLS_CA = serverMat.certPath;
    const fetched = await runTools.actions.get('silka_run_sync_fetch')({ url: server.url, runId });
    assert.equal(fetched.appendedCount, 1);
    assert.equal(fetched.writerNodeId, 'node-a');
    const inbox = runTools.actions.get('silka_run_inbox')({ runId, limit: 100 });
    assert.deepEqual(inbox.items.map((i) => i.text), ['mcp tls note']);

    // Plain http non-loopback: refused even with the CA env set, zero writes.
    await assert.rejects(
      runTools.actions.get('silka_run_sync_fetch')({ url: 'http://' + LAN_IP + ':9999', runId }),
      (err) => err.code === 'E_POLICY',
    );
    assert.equal(runTools.actions.get('silka_run_inbox')({ runId, limit: 100 }).items.length, 1);
  } finally {
    if (prevToken === undefined) delete process.env.SILKA_SYNC_TOKEN;
    else process.env.SILKA_SYNC_TOKEN = prevToken;
    if (prevCa === undefined) delete process.env.SILKA_SYNC_TLS_CA;
    else process.env.SILKA_SYNC_TLS_CA = prevCa;
  }
});
