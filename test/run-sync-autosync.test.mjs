// RUN-SYNC-AUTOSYNC slice (§7.13 auto-sync loop): an authenticated loop over
// the existing TLS/HTTP transport pushes/pulls packets until both stores
// converge (same stateHash, same writer epoch lineage), divergence fails
// closed (409 surfaced, never merged), token auth on every hop, and no
// polling beyond the labeled FALLBACK_POLL_MS safety net. Loopback only:
// servers bind 127.0.0.1 on ephemeral ports, stores live in temp dirs, and
// the headline T1 case is two REAL processes over in-test openssl HTTPS.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createPersistentRuns } from '../src/silka/persistent-runs.mjs';
import { createMissionSupervisor, expectedFollowupId } from '../src/silka/mission-supervisor.mjs';
import { exportRun, importRun, failoverRun } from '../src/silka/run-sync.mjs';
import { parseSyncArgs, runSyncCommand } from '../src/silka/run-sync-command.mjs';
import {
  createSyncServer, fetchSyncPacket, pushSyncPacket,
} from '../src/silka/run-sync-server.mjs';
import { createRunSyncLoop } from '../src/silka/run-sync-loop.mjs';
import { FALLBACK_POLL_MS, createCoalescingWake } from '../src/silka/watch-wake.mjs';
import { createMemoryTelemetrySink } from '../src/silka/telemetry.mjs';
import { journalBytes } from './journal-files.mjs';

// TRIAGE-A2-FLAGS per-suite opt-in: this file exercises the autosync loop
// and the sync CLI handler, so it enables both flags for its own process.
process.env.SILKA_RUN_SYNC = '1';
process.env.SILKA_RUN_AUTOSYNC = '1';

const projectSessionId = '00000000-0000-4000-8000-000000000001';
const target = { projectSessionId, repo: 'fixture/repo', pr: 11 };
// Values start with `test-` so the repo-hygiene credential scan treats them
// as obvious placeholders (see test/repo-hygiene.test.mjs).
const TOKEN = 'test-autosync-token-7f3a9c51e2';
const WRONG_TOKEN = 'test-autosync-wrong-token-0000000000';
const sha = (value) => createHash('sha256').update(value).digest('hex');
const FIXED_NOW = () => '2026-01-01T00:00:00.000Z';

const OPENSSL_OK = (() => {
  try {
    const r = spawnSync('openssl', ['version'], { encoding: 'utf8' });
    return r.status === 0 && /openssl/i.test(r.stdout ?? '');
  } catch { return false; }
})();
const CERT_SKIP = !OPENSSL_OK
  && 'openssl unavailable on this host (cert-dependent TLS cases blocked, not faked)';

function tempRoot(t, prefix) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function hashFile(file) {
  const bytes = journalBytes(file);
  return bytes.length ? sha(bytes) : null;
}

function makeRuns(root, sub, nodeId) {
  const directory = path.join(root, sub);
  const runs = createPersistentRuns({
    directory, nodeId, actor: 'alice',
    now: FIXED_NOW,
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

async function startServer(t, runs, { token = TOKEN, nodeId, tls } = {}) {
  const server = createSyncServer({
    runs, token, ...(nodeId ? { nodeId } : {}), ...(tls ? { tls } : {}),
  });
  await server.listen();
  t.after(async () => { await server.close(); });
  return server;
}

async function waitFor(predicate, what, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = predicate();
    if (value) return value;
    await new Promise((resolve) => { setTimeout(resolve, 25); });
  }
  throw new Error('Timed out waiting for ' + what);
}

const settle = (ms = 80) => new Promise((resolve) => { setTimeout(resolve, ms); });

function manualTimers() {
  let now = 0;
  let seq = 0;
  const timers = new Map();
  return {
    setTimeout(fn, ms) {
      const id = ++seq;
      timers.set(id, { fn, ms, due: now + ms, id });
      return id;
    },
    clearTimeout(id) { timers.delete(id); },
    advance(ms) {
      const until = now + ms;
      for (;;) {
        const due = [...timers.values()].filter((x) => x.due <= until)
          .sort((a, b) => a.due - b.due || a.id - b.id);
        if (!due.length) break;
        const x = due[0];
        timers.delete(x.id);
        now = x.due;
        x.fn();
      }
      now = until;
    },
    pending: () => [...timers.values()].map((x) => x.ms),
    pendingCount: () => timers.size,
  };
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

// Common pre-converged pair: A writer epoch0 with one note, B imported it and
// (optionally) failed over to itself. Returns handles for loop tests.
function convergedPair(root) {
  const a = makeRuns(root, 'node-a', 'node-a');
  const { runId } = a.runs.open({ projectSessionId });
  a.runs.send({ runId, text: 'common prefix note' });
  const b = makeRuns(root, 'node-b', 'node-b');
  importRun(b.runs, exportRun(a.runs, runId, { nodeId: 'node-a' }), { nodeId: 'node-b' });
  return { a, b, runId };
}

test('T1 two-process converge over HTTPS loopback: child store A advances checkpoint 0, parent loop on B bootstraps, failover + checkpoint 1 on B pushes back; exactly-once corpus-wide', { skip: CERT_SKIP }, async (t) => {
  const root = tempRoot(t, 'silka-autosync-t1-');
  const dirA = path.join(root, 'node-a');
  const dirB = path.join(root, 'node-b');
  const deliveryA = path.join(root, 'delivery-a');
  const deliveryB = path.join(root, 'delivery-b');
  const ledgerPath = path.join(root, 'child-ledger.txt');
  fs.mkdirSync(deliveryA, { recursive: true });
  fs.mkdirSync(deliveryB, { recursive: true });
  const certDir = path.join(root, 'certs');
  fs.mkdirSync(certDir, { recursive: true });
  const serverMat = selfSigned(certDir, 'IP:127.0.0.1,DNS:localhost');

  // Child script (temp fixture): REAL modules by absolute file URL. Store A
  // (node-a) advances checkpoint 0 through the real supervisor with delegate/
  // publisher fakes that append to a ledger file, accepts the decision, then
  // serves the store over HTTPS loopback. Token arrives via child env only.
  const srcUrl = (rel) => new URL('../src/silka/' + rel, import.meta.url).href;
  const script = [
    "import fs from 'node:fs';",
    "import { createHash } from 'node:crypto';",
    "import { createPersistentRuns } from '__RUNS_URL__';",
    "import { createSyncServer } from '__SERVER_URL__';",
    "import { createMissionSupervisor } from '__SUP_URL__';",
    'const directory = process.argv[2];',
    'const projectSessionId = process.argv[3];',
    'const host = process.argv[4];',
    'const cert = fs.readFileSync(process.argv[5]);',
    'const key = fs.readFileSync(process.argv[6]);',
    'const deliveryDirectory = process.argv[7];',
    'const ledgerPath = process.argv[8];',
    'const sha = (v) => createHash("sha256").update(v).digest("hex");',
    'const ledger = (kind, value) => fs.appendFileSync(ledgerPath, kind + " " + value + "\\n");',
    "const target = { projectSessionId, repo: 'fixture/repo', pr: 11 };",
    'const sessions = new Map();',
    'const sessionByKey = new Map();',
    'const artifacts = new Map();',
    'const comments = new Map();',
    'let sessionCounter = 0;',
    'const runs = createPersistentRuns({',
    "  directory, nodeId: 'node-a', actor: 'alice', completionTarget: target,",
    "  now: () => '2026-01-01T00:00:00.000Z',",
    "  authorize(id) { if (id !== projectSessionId) throw Object.assign(new Error('unavailable'), { code: 'E_NOT_FOUND' }); },",
    '  findRackSession: (_id, key) => sessionByKey.get(key) ?? null,',
    "  async observe(_id, sid) { const s = sessions.get(sid); return { sessionId: sid, turn: s?.turn ?? 1, status: s?.status ?? 'completed', evidence: { observed: { exitCode: 0 } } }; },",
    '});',
    'const publisher = {',
    '  checkTarget: async () => {},',
    '  find: async (body) => comments.get(body),',
    '  publish: async (body) => { const id = 100 + comments.size + 1; comments.set(body, id); ledger("publish", sha(body)); return id; },',
    '};',
    'const opened = runs.open({ projectSessionId });',
    "runs.send({ runId: opened.runId, text: 'A note from child process over TLS' });",
    'const checkpoints = [0, 1].map((i) => ({ workspace: "sample-api", role: "implement", access: "workspace-write", task: "Mission checkpoint " + (i + 1) + " task.", acceptance: "Checkpoint " + (i + 1) + " acceptance." }));',
    'const sup = createMissionSupervisor({',
    '  projectSessionId, runId: opened.runId, checkpoints, target, directory: deliveryDirectory, runs,',
    '  delegate: async (fields, beforeLaunch) => {',
    '    if (beforeLaunch) await beforeLaunch();',
    '    sessionCounter += 1;',
    '    const sessionId = "session-a-" + sessionCounter;',
    '    sessionByKey.set(fields.idempotencyKey, sessionId);',
    '    sessions.set(sessionId, { status: "running", turn: 1 });',
    '    ledger("delegate", fields.idempotencyKey);',
    '    return { sessionId };',
    '  },',
    '  reserveDelegation: (id, pid, key) => runs.reserveDelegation(id, pid, key),',
    '  publisher,',
    '  verify: async ({ evidence }) => {',
    '    const artifact = artifacts.get(evidence.execution.binding.sessionId);',
    '    return evidence.execution.status === "completed" && evidence.execution.exitCode === 0 && typeof artifact === "string" && /^[a-f0-9]{64}$/.test(artifact);',
    '  },',
    "  nodeId: 'node-a',",
    "  now: () => '2026-01-01T00:00:00.000Z',",
    '});',
    'const p1 = await sup.pass();',
    'if (p1.state !== "waiting-worker") throw new Error("child cp0 delegate pass: " + JSON.stringify(p1));',
    'const sid0 = sessionByKey.get("mission:" + opened.runId + ":cp:0");',
    'if (!sid0) throw new Error("child cp0 not delegated");',
    'artifacts.set(sid0, sha("artifact-" + sid0));',
    'sessions.get(sid0).status = "completed";',
    'const p2 = await sup.pass();',
    'if (p2.state !== "published") throw new Error("child cp0 publish pass: " + JSON.stringify(p2));',
    'const receipts = runs.inbox({ runId: opened.runId, limit: 100 }).items.filter((i) => i.source === "runtime");',
    'const accepted = runs.acceptDecision({ runId: opened.runId, eventId: receipts[0].eventId, commentId: 9000, draftSha256: sha("draft-0"), criterion: "Accept checkpoint 1." });',
    'if (accepted.alreadyAccepted) throw new Error("child cp0 decision replayed unexpectedly");',
    "const server = createSyncServer({ runs, token: process.env.SILKA_SYNC_TOKEN, nodeId: 'node-a', host, tls: { cert, key }, deliveryDirectory });",
    'await server.listen();',
    "console.log('SILKA_SYNC_READY ' + JSON.stringify({ url: server.url, port: server.port, address: server.address(), runId: opened.runId }));",
    "const stop = () => { server.close().finally(() => process.exit(0)); };",
    "process.once('SIGINT', stop);",
    "process.once('SIGTERM', stop);",
    '',
  ].join('\n')
    .replaceAll('__RUNS_URL__', srcUrl('persistent-runs.mjs'))
    .replaceAll('__SERVER_URL__', srcUrl('run-sync-server.mjs'))
    .replaceAll('__SUP_URL__', srcUrl('mission-supervisor.mjs'));
  const scriptFile = path.join(root, 'autosync-tls-child.mjs');
  fs.writeFileSync(scriptFile, script);

  const child = spawn(process.execPath,
    [scriptFile, dirA, projectSessionId, '127.0.0.1', serverMat.certPath, serverMat.keyPath, deliveryA, ledgerPath], {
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
  assert.equal(ready.address.address, '127.0.0.1');
  assert.equal(new URL(ready.url).protocol, 'https:');
  assert.equal(new URL(ready.url).hostname, '127.0.0.1');
  assert.ok(!stdout.includes(TOKEN) && !stderr.includes(TOKEN), 'token must not appear in child output');
  const { runId } = ready;
  const tls = { ca: serverMat.cert };

  const packetA = await fetchSyncPacket({ baseUrl: ready.url, token: TOKEN, runId, tls });
  assert.equal(packetA.sync.writerNodeId, 'node-a');
  assert.equal(packetA.events.filter((e) => e.view.decision).length, 1, 'child accepted the cp0 decision before serving');

  // Parent store B starts EMPTY: the loop bootstraps it from the remote
  // packet (fetch + import), then keeps it converged automatically.
  const { runs: bRuns } = makeRuns(root, 'node-b', 'node-b');
  const sink = createMemoryTelemetrySink();
  const loop = createRunSyncLoop({
    runs: bRuns, nodeId: 'node-b', runIds: [runId],
    remote: { baseUrl: ready.url, token: TOKEN, tls },
    deliveryDirectory: deliveryB, telemetry: sink, now: FIXED_NOW,
  });
  t.after(async () => { await loop.stop().catch(() => {}); });

  const sessions = new Map();
  const sessionByKey = new Map();
  const artifacts = new Map();
  const creates = [];
  let publishCalls = 0;
  const comments = new Map();
  const publisher = {
    checkTarget: async () => {},
    find: async (body) => comments.get(body),
    publish: async (body) => {
      publishCalls += 1;
      assert.ok(!comments.has(body), 'duplicate publish on B: ' + body);
      const id = 100 + comments.size + 1;
      comments.set(body, id);
      return id;
    },
  };
  const checkpoints = Array.from({ length: 2 }, (_, i) => ({
    workspace: 'sample-api', role: 'implement', access: 'workspace-write',
    task: 'Mission checkpoint ' + (i + 1) + ' task.', acceptance: 'Checkpoint ' + (i + 1) + ' acceptance.',
  }));
  // B supervisor store instance shares B directory (same file-backed store;
  // the loop's subscribe on bRuns still fires for bSupRuns writes).
  const bSupRuns = createPersistentRuns({
    directory: dirB, nodeId: 'node-b', actor: 'alice', now: FIXED_NOW,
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
  const supB = createMissionSupervisor({
    projectSessionId, runId, checkpoints, target, directory: deliveryB, runs: bSupRuns,
    delegate: async (fields, beforeLaunch) => {
      if (beforeLaunch) await beforeLaunch();
      const sessionId = 'session-b-' + (creates.length + 1);
      sessionByKey.set(fields.idempotencyKey, sessionId);
      sessions.set(sessionId, { status: 'running', turn: 1 });
      creates.push({ key: fields.idempotencyKey, sessionId });
      return { sessionId };
    },
    reserveDelegation: (id, pid, key) => bSupRuns.reserveDelegation(id, pid, key),
    publisher,
    verify: async ({ evidence }) => {
      const artifact = artifacts.get(evidence.execution.binding.sessionId);
      return evidence.execution.status === 'completed' && evidence.execution.exitCode === 0
        && typeof artifact === 'string' && /^[a-f0-9]{64}$/.test(artifact);
    },
    nodeId: 'node-b', now: FIXED_NOW,
  });

  await loop.start();
  await waitFor(() => {
    try { return bRuns.runSnapshot({ runId }).stateHash === packetA.stateHash; }
    catch { return false; }
  }, 'loop bootstraps B to the A stateHash');
  assert.ok(
    sink.events.some((e) => e.name === 'sync.autosync_pass' && (e.outcome === 'synced' || e.outcome === 'nochange')),
    'autosync pass telemetry emitted, got: ' + JSON.stringify(sink.events.map((e) => e.name + ':' + (e.outcome ?? ''))),
  );

  // Writer transfer is explicit (the loop never steals the writer), then the
  // B supervisor advances checkpoint 1; every B mutation wakes the loop,
  // which pushes back to A until the hashes converge again.
  assert.equal(failoverRun(bRuns, runId, { toNodeId: 'node-b', expectedEpoch: 0 }).writeEpoch, 1);
  const delegatePass = await supB.pass();
  assert.equal(delegatePass.state, 'advanced', 'B delegates cp1 after the adopted cp0 decision');
  const sid1 = sessionByKey.get('mission:' + runId + ':cp:1');
  assert.ok(sid1, 'checkpoint 1 delegated on B');
  artifacts.set(sid1, sha('artifact-' + sid1));
  sessions.get(sid1).status = 'completed';
  assert.equal((await supB.pass()).state, 'published');
  const bReceipts = bRuns.inbox({ runId, limit: 100 }).items.filter((i) => i.source === 'runtime');
  assert.equal(bReceipts.length, 2, 'cp0 receipt adopted on B + cp1 receipt minted on B');
  const decision1 = bRuns.acceptDecision({
    runId, eventId: bReceipts[1].eventId, commentId: 9001, draftSha256: sha('draft-1'),
    criterion: 'Accept checkpoint 2.',
  });
  assert.equal(decision1.alreadyAccepted, false);

  const bHash = bRuns.runSnapshot({ runId }).stateHash;
  const deadline = Date.now() + 15000;
  let packetA2 = null;
  while (Date.now() < deadline) {
    packetA2 = await fetchSyncPacket({ baseUrl: ready.url, token: TOKEN, runId, tls });
    if (packetA2.stateHash === bHash) break;
    await settle(25);
  }
  assert.ok(packetA2, 'final packet fetched from A');
  assert.equal(packetA2.stateHash, bHash, 'A and B converge to the same stateHash and writer lineage');
  assert.equal(packetA2.sync.writerNodeId, 'node-b');
  assert.equal(packetA2.sync.writeEpoch, 1);
  assert.equal(packetA2.events.filter((e) => e.view.source === 'runtime').length, 2, 'exactly one receipt per checkpoint corpus-wide');
  assert.equal(packetA2.events.filter((e) => e.view.decision).length, 2, 'exactly one decision per checkpoint corpus-wide');
  assert.equal(packetA2.events[0].view.text, 'A note from child process over TLS');

  const ledgerLines = fs.readFileSync(ledgerPath, 'utf8').trim().split('\n').filter(Boolean);
  assert.equal(ledgerLines.filter((l) => l === 'delegate mission:' + runId + ':cp:0').length, 1, 'cp0 delegated exactly once (child ledger)');
  assert.equal(ledgerLines.filter((l) => l.startsWith('publish ')).length, 1, 'cp0 published exactly once (child ledger)');
  assert.equal(creates.filter((c) => c.key === 'mission:' + runId + ':cp:1').length, 1, 'cp1 delegated exactly once (B)');
  assert.equal(creates.filter((c) => c.key === 'mission:' + runId + ':cp:0').length, 0, 'cp0 never re-delegated on B');
  assert.equal(publishCalls, 1, 'cp1 published exactly once (B); cp0 not re-published');
  assert.ok(
    fs.existsSync(path.join(deliveryA, expectedFollowupId(projectSessionId, 'mission:' + runId + ':cp:1') + '.json')),
    'cp1 delivery claim materialized on A through the loop push',
  );
});

test('T2 idle silence: started loop with no mutations stays at the initial pass; only the FALLBACK_POLL_MS safety net is armed', async (t) => {
  const root = tempRoot(t, 'silka-autosync-t2-');
  const { a, b, runId } = convergedPair(root);
  const server = await startServer(t, a.runs, { nodeId: 'node-a' });

  let pushCalls = 0;
  let fetchCalls = 0;
  const timers = manualTimers();
  const gate = createCoalescingWake();
  const loop = createRunSyncLoop({
    runs: b.runs, nodeId: 'node-b', runIds: [runId], wake: gate, timers,
    remote: {
      baseUrl: server.url, token: TOKEN,
      pushSyncPacket: (opts) => { pushCalls += 1; return pushSyncPacket(opts); },
      fetchSyncPacket: (opts) => { fetchCalls += 1; return fetchSyncPacket(opts); },
    },
    now: FIXED_NOW,
  });
  t.after(async () => { await loop.stop().catch(() => {}); });
  await loop.start();
  await waitFor(() => loop.state().passes >= 1 && timers.pendingCount() === 1, 'initial pass + armed fallback');
  assert.equal(loop.state().passes, 1);
  assert.equal(pushCalls, 1);
  assert.equal(fetchCalls, 1);
  assert.equal(FALLBACK_POLL_MS, 30000);
  assert.deepEqual(timers.pending(), [FALLBACK_POLL_MS], 'safety-net fallback is the only armed timer');
  timers.advance(FALLBACK_POLL_MS - 1);
  await settle(50);
  assert.equal(loop.state().passes, 1, 'idle loop produced extra passes');
  assert.equal(pushCalls, 1, 'idle loop produced extra network attempts');
  await loop.stop();
  assert.equal(timers.pendingCount(), 0, 'stop cancels the fallback wait');
});

test('T3 divergence: both sides append post-common-prefix -> loop surfaces conflict once, both stores unchanged, no retry until next wake', async (t) => {
  const root = tempRoot(t, 'silka-autosync-t3-');
  const { a, b, runId } = convergedPair(root);
  failoverRun(b.runs, runId, { toNodeId: 'node-b', expectedEpoch: 0 });
  b.runs.send({ runId, text: 'B divergent note' });
  a.runs.send({ runId, text: 'A divergent note' });
  const server = await startServer(t, a.runs, { nodeId: 'node-a' });
  const aBefore = hashFile(a.file);
  const bHashBefore = b.runs.runSnapshot({ runId }).stateHash;

  let pushCalls = 0;
  let fetchCalls = 0;
  const timers = manualTimers();
  const gate = createCoalescingWake();
  const sink = createMemoryTelemetrySink();
  const loop = createRunSyncLoop({
    runs: b.runs, nodeId: 'node-b', runIds: [runId], wake: gate, timers, telemetry: sink,
    remote: {
      baseUrl: server.url, token: TOKEN,
      pushSyncPacket: (opts) => { pushCalls += 1; return pushSyncPacket(opts); },
      fetchSyncPacket: (opts) => { fetchCalls += 1; return fetchSyncPacket(opts); },
    },
    now: FIXED_NOW,
  });
  t.after(async () => { await loop.stop().catch(() => {}); });
  await loop.start();
  await waitFor(() => loop.state().passes >= 1, 'initial conflict pass');
  assert.equal(loop.state().status, 'conflict');
  assert.equal(loop.state().lastOutcome, 'conflict');
  assert.equal(loop.state().conflict?.runId, runId);
  assert.equal(loop.state().conflict?.divergenceIndex, 1);
  assert.equal(pushCalls, 1, 'exactly one push attempt on divergence');
  assert.equal(fetchCalls, 0, 'no fetch/import attempt after the divergent push refused');
  assert.equal(hashFile(a.file), aBefore, 'A store unchanged by the refused push');
  assert.equal(b.runs.runSnapshot({ runId }).stateHash, bHashBefore, 'B store unchanged (no divergent import)');
  assert.ok(sink.events.some((e) => e.name === 'sync.autosync_pass' && e.outcome === 'conflict'));
  assert.ok(sink.events.some((e) => e.name === 'sync.autosync_failed' && e.errorCode === 'E_CONFLICT'));
  await settle(80);
  assert.equal(pushCalls, 1, 'no retry storm while idle after conflict');
  gate.notify();
  await waitFor(() => pushCalls === 2, 'one new attempt on the next wake');
  assert.equal(loop.state().status, 'conflict');
  await loop.stop();
});

test('T4 auth: wrong token surfaces unauthorized with zero imports/writes; correct token (env rotation) recovers on next wake', async (t) => {
  const root = tempRoot(t, 'silka-autosync-t4-');
  const { a, b, runId } = convergedPair(root);
  failoverRun(b.runs, runId, { toNodeId: 'node-b', expectedEpoch: 0 });
  b.runs.send({ runId, text: 'B ahead note' });
  const server = await startServer(t, a.runs, { nodeId: 'node-a' });
  const aBefore = hashFile(a.file);
  const bHashBefore = b.runs.runSnapshot({ runId }).stateHash;

  const previousToken = process.env.SILKA_SYNC_TOKEN;
  process.env['SILKA_SYNC_TOKEN'] = WRONG_TOKEN;
  const timers = manualTimers();
  const gate = createCoalescingWake();
  const sink = createMemoryTelemetrySink();
  const loop = createRunSyncLoop({
    runs: b.runs, nodeId: 'node-b', runIds: [runId], wake: gate, timers, telemetry: sink,
    remote: { baseUrl: server.url },
    now: FIXED_NOW,
  });
  t.after(async () => {
    await loop.stop().catch(() => {});
    if (previousToken === undefined) delete process.env.SILKA_SYNC_TOKEN;
    else process.env['SILKA_SYNC_TOKEN'] = previousToken;
  });
  try {
    await loop.start();
    await waitFor(() => loop.state().passes >= 1, 'initial unauthorized pass');
    assert.equal(loop.state().status, 'error');
    assert.equal(loop.state().lastErrorCode, 'E_UNAUTHORIZED');
    assert.ok(!String(loop.state().lastMessage ?? '').includes(WRONG_TOKEN), 'error surface must not echo the token');
    assert.ok(sink.events.every((e) => !JSON.stringify(e).includes(WRONG_TOKEN) && !JSON.stringify(e).includes(TOKEN)),
      'telemetry must not echo tokens');
    assert.ok(sink.events.some((e) => e.name === 'sync.autosync_failed' && e.errorCode === 'E_UNAUTHORIZED'));
    assert.equal(hashFile(a.file), aBefore, 'A unchanged on unauthorized push');
    assert.equal(b.runs.runSnapshot({ runId }).stateHash, bHashBefore, 'B unchanged: zero imports on auth failure');

    process.env['SILKA_SYNC_TOKEN'] = TOKEN;
    gate.notify();
    await waitFor(() => loop.state().lastOutcome === 'synced', 'recovery pass after env rotation + wake');
    const packetA = await fetchSyncPacket({ baseUrl: server.url, token: TOKEN, runId });
    assert.equal(packetA.stateHash, bHashBefore, 'A converges to B after correct-token recovery');
  } finally {
    await loop.stop().catch(() => {});
  }
});

test('T5 stop/start: mutation while stopped converges exactly once after restart; stop during in-flight fetch writes nothing after stop', async (t) => {
  const root = tempRoot(t, 'silka-autosync-t5-');
  const { a, b, runId } = convergedPair(root);
  failoverRun(b.runs, runId, { toNodeId: 'node-b', expectedEpoch: 0 });
  const server = await startServer(t, a.runs, { nodeId: 'node-a' });

  const loop1 = createRunSyncLoop({
    runs: b.runs, nodeId: 'node-b', runIds: [runId],
    remote: { baseUrl: server.url, token: TOKEN }, now: FIXED_NOW,
  });
  await loop1.start();
  await loop1.stop();
  assert.equal(loop1.state().running, false);

  b.runs.send({ runId, text: 'pending note while stopped' });
  const bHash = b.runs.runSnapshot({ runId }).stateHash;
  await settle(80);
  const beforeRestart = await fetchSyncPacket({ baseUrl: server.url, token: TOKEN, runId });
  assert.notEqual(beforeRestart.stateHash, bHash, 'stopped loop must not converge the pending note');

  const loop2 = createRunSyncLoop({
    runs: b.runs, nodeId: 'node-b', runIds: [runId],
    remote: { baseUrl: server.url, token: TOKEN }, now: FIXED_NOW,
  });
  t.after(async () => { await loop2.stop().catch(() => {}); });
  await loop2.start();
  await waitFor(() => loop2.state().passes >= 1 && loop2.state().lastOutcome === 'synced', 'restart pass converges');
  const packetA = await fetchSyncPacket({ baseUrl: server.url, token: TOKEN, runId });
  assert.equal(packetA.stateHash, bHash);
  assert.equal(packetA.events.filter((e) => e.view.text === 'pending note while stopped').length, 1,
    'pending packet converges exactly once');
  await loop2.stop();
  await loop2.start();
  await waitFor(() => loop2.state().passes >= 2, 'same-instance restart pass');
  const packetA2 = await fetchSyncPacket({ baseUrl: server.url, token: TOKEN, runId });
  assert.equal(packetA2.stateHash, bHash, 'restart on the same instance stays converged (idempotent)');
  await loop2.stop();
});

test('T5b stop during in-flight fake fetch: stop settles via abort, zero writes after stop returns', async (t) => {
  const root = tempRoot(t, 'silka-autosync-t5b-');
  const { b, runId } = convergedPair(root);
  const bHashBefore = b.runs.runSnapshot({ runId }).stateHash;

  let fetchStarted = false;
  const loop = createRunSyncLoop({
    runs: b.runs, nodeId: 'node-b', runIds: [runId],
    remote: {
      baseUrl: 'http://127.0.0.1:1', token: TOKEN,
      pushSyncPacket: async () => ({
        runId, appendedCount: 0, alreadyImported: true, fresh: false,
        stateHash: bHashBefore, writeEpoch: 0, writerNodeId: 'node-a',
      }),
      fetchSyncPacket: (opts) => {
        fetchStarted = true;
        return new Promise((_resolve, reject) => {
          opts.signal.addEventListener('abort', () => {
            reject(Object.assign(new Error('aborted'), { name: 'AbortError', code: 'E_ABORTED' }));
          }, { once: true });
        });
      },
    },
    now: FIXED_NOW,
  });
  t.after(async () => { await loop.stop().catch(() => {}); });
  const startPromise = loop.start();
  await waitFor(() => fetchStarted, 'in-flight fake fetch');
  const stopped = await Promise.race([
    loop.stop().then(() => 'stopped'),
    settle(3000).then(() => 'timeout'),
  ]);
  assert.equal(stopped, 'stopped', 'stop() must settle the in-flight pass via abort');
  await Promise.race([startPromise, settle(1000)]);
  assert.equal(loop.state().running, false);
  assert.equal(b.runs.runSnapshot({ runId }).stateHash, bHashBefore, 'no import write from the aborted pass');
  const hashAfterStop = hashFile(b.file);
  await settle(80);
  assert.equal(hashFile(b.file), hashAfterStop, 'no writes after stop returned');
});

test('CLI watch: refuses without SILKA_SYNC_TOKEN; with env token converges B->A and stops on abort; --insecure warns loudly', async (t) => {
  const parsed = parseSyncArgs(['watch', '--config', 'p.json', '--url', 'http://127.0.0.1:9', '--run', '00000000-0000-4000-8000-0000000000aa', '--run', '00000000-0000-4000-8000-0000000000bb']);
  assert.equal(parsed.verb, 'watch');
  assert.deepEqual(parsed.runIds, ['00000000-0000-4000-8000-0000000000aa', '00000000-0000-4000-8000-0000000000bb']);
  assert.throws(() => parseSyncArgs(['watch', '--config', 'p.json']), (err) => err.code === 'E_INPUT', 'watch requires --url');
  assert.throws(() => parseSyncArgs(['watch', '--config', 'p.json', '--url', 'http://127.0.0.1:9', '--port', '1']), (err) => err.code === 'E_INPUT');

  const root = tempRoot(t, 'silka-autosync-cli-');
  const profile = path.join(root, 'profile.json');
  fs.writeFileSync(profile, JSON.stringify({ persistentRuns: true }));
  const { a, b, runId } = convergedPair(root);
  failoverRun(b.runs, runId, { toNodeId: 'node-b', expectedEpoch: 0 });
  const server = await startServer(t, a.runs, { nodeId: 'node-a' });
  const printed = [];
  const print = (line) => printed.push(String(line));

  const previousToken = process.env.SILKA_SYNC_TOKEN;
  delete process.env.SILKA_SYNC_TOKEN;
  try {
    await assert.rejects(
      runSyncCommand(['watch', '--config', profile, '--url', server.url, '--run', runId],
        { runs: b.runs, print }),
      (err) => err.code === 'E_POLICY' && /SILKA_SYNC_TOKEN/.test(err.message),
    );
    assert.equal(printed.length, 0, 'tokenless watch prints nothing and starts nothing');
  } finally {
    if (previousToken !== undefined) process.env['SILKA_SYNC_TOKEN'] = previousToken;
  }

  process.env['SILKA_SYNC_TOKEN'] = TOKEN;
  const controller = new AbortController();
  let summary;
  try {
    const watchPromise = runSyncCommand(
      ['watch', '--config', profile, '--url', server.url, '--run', runId],
      { runs: b.runs, print, abortSignal: controller.signal },
    );
    const readyLine = await waitFor(() => printed[0], 'watch startup line');
    const ready = JSON.parse(readyLine);
    assert.equal(ready.verb, 'watch');
    assert.equal(ready.url, server.url);
    assert.deepEqual(ready.runs, [runId]);
    assert.ok(!readyLine.includes(TOKEN));
    b.runs.send({ runId, text: 'cli watch note' });
    const bHash = b.runs.runSnapshot({ runId }).stateHash;
    const deadline = Date.now() + 15000;
    for (;;) {
      const packetA = await fetchSyncPacket({ baseUrl: server.url, token: TOKEN, runId });
      if (packetA.stateHash === bHash) break;
      assert.ok(Date.now() < deadline, 'timed out waiting for CLI watch convergence');
      await settle(25);
    }
    controller.abort();
    summary = await watchPromise;
  } finally {
    if (previousToken === undefined) delete process.env.SILKA_SYNC_TOKEN;
    else process.env['SILKA_SYNC_TOKEN'] = previousToken;
  }
  assert.equal(summary.verb, 'watch');

  // --insecure on loopback: loud stderr warning, client-side only; loop
  // starts, abort stops. Changed expectation under the fail-closed TLS
  // rule: insecure now also requires SILKA_SYNC_TLS_INSECURE=1 (exact
  // value) on top of the loopback target; without it startup refuses.
  const warnings = [];
  const warn = (line) => warnings.push(String(line));
  const previousInsecure = process.env.SILKA_SYNC_TLS_INSECURE;
  process.env.SILKA_SYNC_TLS_INSECURE = '1';
  const controller2 = new AbortController();
  try {
    const insecurePromise = runSyncCommand(
      ['watch', '--config', profile, '--url', 'https://127.0.0.1:9', '--run', runId, '--insecure'],
      { runs: b.runs, print, warn, token: TOKEN, abortSignal: controller2.signal },
    );
    await waitFor(() => warnings.some((w) => /WARNING/.test(w) && /insecure/i.test(w)), 'insecure warning');
    assert.ok(printed.some((line) => line.includes('"verb":"watch"')), 'insecure watch still prints its startup line');
    controller2.abort();
    await insecurePromise;
  } finally {
    if (previousInsecure === undefined) delete process.env.SILKA_SYNC_TLS_INSECURE;
    else process.env.SILKA_SYNC_TLS_INSECURE = previousInsecure;
  }
});

test('pushSyncPacket sanity (loop transport reuse): converged pair stays idempotent over the wire', async (t) => {
  const root = tempRoot(t, 'silka-autosync-sanity-');
  const { a, b, runId } = convergedPair(root);
  const server = await startServer(t, a.runs, { nodeId: 'node-a' });
  const packetB = exportRun(b.runs, runId, { nodeId: 'node-b' });
  const pushed = await pushSyncPacket({ baseUrl: server.url, token: TOKEN, packet: packetB });
  assert.equal(pushed.alreadyImported, true);
  assert.equal(pushed.stateHash, packetB.stateHash);
});
