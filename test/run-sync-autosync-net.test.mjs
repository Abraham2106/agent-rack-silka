// RUN-SYNC-AUTOSYNC-NET slice: the auto-sync loop as a long-lived networked
// operator process. Per pass it pushes every tracked run (deterministic
// runId order) then fetches/imports, isolating per-run failures so one
// run's divergence never blocks another run's sync, backing off on
// consecutive failures via the wake gate (capped), and staying silent
// (zero network calls) while idle. Headline T1 is two REAL processes over
// in-test openssl HTTPS loopback through the LOOP. All binds are
// 127.0.0.1 ephemeral; T6 only validates (never binds) a LAN address.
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
import { runSyncCommand } from '../src/silka/run-sync-command.mjs';
import {
  createSyncServer, fetchSyncPacket, pushSyncPacket,
} from '../src/silka/run-sync-server.mjs';
import { createRunSyncLoop } from '../src/silka/run-sync-loop.mjs';
import * as syncLoopModule from '../src/silka/run-sync-loop.mjs';
import {
  FALLBACK_POLL_MS, RECONNECT_DELAY_MS, createCoalescingWake,
} from '../src/silka/watch-wake.mjs';
import { createMemoryTelemetrySink } from '../src/silka/telemetry.mjs';
import { journalBytes } from './journal-files.mjs';

// TRIAGE-A2-FLAGS per-suite opt-in: autosync loop + sync CLI handler.
process.env.SILKA_RUN_SYNC = '1';
process.env.SILKA_RUN_AUTOSYNC = '1';

const projectSessionId = '00000000-0000-4000-8000-000000000001';
const target = { projectSessionId, repo: 'fixture/repo', pr: 11 };
// Values start with `test-` so the repo-hygiene credential scan treats them
// as obvious placeholders (see test/repo-hygiene.test.mjs).
const TOKEN = 'test-autosync-net-token-7f3a9c51e2';
const WRONG_TOKEN = 'test-autosync-net-wrong-token-0000';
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

function lanIpv4() {
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list ?? []) {
      if (a.family === 'IPv4' && !a.internal) return a.address;
    }
  }
  // TEST-NET-2 documentation address: only ever fed to URL validation,
  // which refuses before any network traffic; never bound or dialed.
  return '198.51.100.23';
}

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

// One converged pair with a single run (A writer epoch0, B imported it).
function convergedPair(root) {
  const a = makeRuns(root, 'node-a', 'node-a');
  const { runId } = a.runs.open({ projectSessionId });
  a.runs.send({ runId, text: 'common prefix note' });
  const b = makeRuns(root, 'node-b', 'node-b');
  importRun(b.runs, exportRun(a.runs, runId, { nodeId: 'node-a' }), { nodeId: 'node-b' });
  return { a, b, runId };
}

// Two converged runs on A/B. Returns runIds in sorted (deterministic) order;
// callers pass them REVERSED to prove the loop sorts, not input order.
function convergedTwo(root) {
  const a = makeRuns(root, 'node-a', 'node-a');
  const b = makeRuns(root, 'node-b', 'node-b');
  const ids = [];
  for (const text of ['first common note', 'second common note']) {
    const { runId } = a.runs.open({ projectSessionId });
    a.runs.send({ runId, text });
    importRun(b.runs, exportRun(a.runs, runId, { nodeId: 'node-a' }), { nodeId: 'node-b' });
    ids.push(runId);
  }
  return { a, b, runIds: [...ids].sort() };
}

test('T1 two-process converge through the LOOP over HTTPS loopback: child A advances cp0, parent loop bootstraps B, B failovers + advances cp1, loop pushes back; exactly-once corpus-wide', { skip: CERT_SKIP }, async (t) => {
  const root = tempRoot(t, 'silka-autosync-net-t1-');
  const dirA = path.join(root, 'node-a');
  const dirB = path.join(root, 'node-b');
  const deliveryA = path.join(root, 'delivery-a');
  const deliveryB = path.join(root, 'delivery-b');
  const ledgerPath = path.join(root, 'ledger.txt');
  fs.mkdirSync(deliveryA, { recursive: true });
  fs.mkdirSync(deliveryB, { recursive: true });
  const certDir = path.join(root, 'certs');
  fs.mkdirSync(certDir, { recursive: true });
  const serverMat = selfSigned(certDir, 'IP:127.0.0.1,DNS:localhost');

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
  const scriptFile = path.join(root, 'autosync-net-tls-child.mjs');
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

  const { runs: bRuns } = makeRuns(root, 'node-b', 'node-b');
  const sink = createMemoryTelemetrySink();
  const loop = createRunSyncLoop({
    runs: bRuns, nodeId: 'node-b', runIds: [runId],
    remote: { baseUrl: ready.url, token: TOKEN, tls },
    deliveryDirectory: deliveryB, telemetry: sink, now: FIXED_NOW,
  });
  t.after(async () => { await loop.stop().catch(() => {}); });

  const ledgerB = (kind, value) => fs.appendFileSync(ledgerPath, kind + ' ' + value + '\n');
  const sessions = new Map();
  const sessionByKey = new Map();
  const artifacts = new Map();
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
  const comments = new Map();
  const publisher = {
    checkTarget: async () => {},
    find: async (body) => comments.get(body),
    publish: async (body) => {
      assert.ok(!comments.has(body), 'duplicate publish on B: ' + body);
      const id = 100 + comments.size + 1;
      comments.set(body, id);
      ledgerB('publish-b', sha(body));
      return id;
    },
  };
  const checkpoints = Array.from({ length: 2 }, (_, i) => ({
    workspace: 'sample-api', role: 'implement', access: 'workspace-write',
    task: 'Mission checkpoint ' + (i + 1) + ' task.', acceptance: 'Checkpoint ' + (i + 1) + ' acceptance.',
  }));
  const supB = createMissionSupervisor({
    projectSessionId, runId, checkpoints, target, directory: deliveryB, runs: bSupRuns,
    delegate: async (fields, beforeLaunch) => {
      if (beforeLaunch) await beforeLaunch();
      const sessionId = 'session-b-' + (sessionByKey.size + 1);
      sessionByKey.set(fields.idempotencyKey, sessionId);
      sessions.set(sessionId, { status: 'running', turn: 1 });
      ledgerB('delegate-b', fields.idempotencyKey);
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
  const passEvents = sink.events.filter((e) => e.name === 'sync.autosync_pass');
  assert.ok(passEvents.length >= 1, 'autosync pass telemetry emitted');
  assert.equal(passEvents[0].attributes?.runs, 1);
  assert.ok(
    (passEvents[0].attributes?.syncedRuns ?? 0) + (passEvents[0].attributes?.nochangeRuns ?? 0) >= 1,
    'autosync_pass carries remote outcome counts, got: ' + JSON.stringify(passEvents[0].attributes ?? null),
  );
  assert.equal(loop.state().lastOutcomes?.length, 1, 'state() exposes per-run outcomes');
  assert.equal(loop.state().lastOutcomes?.[0]?.runId, runId);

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
  assert.equal(loop.state().lastOutcomes?.[0]?.stateHash, bHash, 'loop state reports the converged hash');

  const ledgerLines = fs.readFileSync(ledgerPath, 'utf8').trim().split('\n').filter(Boolean);
  assert.equal(ledgerLines.filter((l) => l === 'delegate mission:' + runId + ':cp:0').length, 1, 'cp0 delegated exactly once (child ledger)');
  assert.equal(ledgerLines.filter((l) => l.startsWith('publish ')).length, 1, 'cp0 published exactly once (child ledger)');
  assert.equal(ledgerLines.filter((l) => l === 'delegate-b mission:' + runId + ':cp:1').length, 1, 'cp1 delegated exactly once (B ledger)');
  assert.equal(ledgerLines.filter((l) => l === 'delegate-b mission:' + runId + ':cp:0').length, 0, 'cp0 never re-delegated on B');
  assert.equal(ledgerLines.filter((l) => l.startsWith('publish-b ')).length, 1, 'cp1 published exactly once (B ledger)');
  assert.ok(
    fs.existsSync(path.join(deliveryA, expectedFollowupId(projectSessionId, 'mission:' + runId + ':cp:1') + '.json')),
    'cp1 delivery claim materialized on A through the loop push',
  );
});

test('T2 idle silence over the network: zero fetch/push while idle, only the fallback timer armed; deterministic sorted order + fetchImpl injectable honored', async (t) => {
  const root = tempRoot(t, 'silka-autosync-net-t2-');
  const { a, b, runIds } = convergedTwo(root);
  const server = await startServer(t, a.runs, { nodeId: 'node-a' });

  const sorted = [...runIds].sort();
  const reversed = [...sorted].reverse();
  const pushOrder = [];
  const fetchOrder = [];
  let rawFetches = 0;
  const timers = manualTimers();
  const gate = createCoalescingWake();
  const loop = createRunSyncLoop({
    runs: b.runs, nodeId: 'node-b', runIds: reversed, wake: gate, timers,
    remote: {
      baseUrl: server.url, token: TOKEN,
      fetchImpl: (url, init) => { rawFetches += 1; return fetch(url, init); },
      pushSyncPacket: (opts) => { pushOrder.push(opts.packet.runId); return pushSyncPacket(opts); },
      fetchSyncPacket: (opts) => { fetchOrder.push(opts.runId); return fetchSyncPacket(opts); },
    },
    now: FIXED_NOW,
  });
  t.after(async () => { await loop.stop().catch(() => {}); });
  await loop.start();
  await waitFor(() => loop.state().passes >= 1 && timers.pendingCount() === 1, 'initial pass + armed fallback');
  assert.deepEqual(pushOrder, sorted, 'pushes run in deterministic sorted runId order, not input order');
  assert.deepEqual(fetchOrder, sorted, 'fetches run in deterministic sorted runId order');
  assert.equal(rawFetches, 4, 'remote.fetchImpl is the transport for both push and fetch (2 runs x 2 hops)');
  assert.deepEqual(
    loop.state().lastOutcomes?.map((o) => [o.runId, o.outcome]),
    sorted.map((runId) => [runId, 'nochange']),
    'state() exposes one nochange outcome per run, sorted',
  );
  assert.deepEqual(timers.pending(), [FALLBACK_POLL_MS], 'safety-net fallback is the only armed timer');
  timers.advance(FALLBACK_POLL_MS - 1);
  await settle(50);
  assert.equal(loop.state().passes, 1, 'idle loop produced extra passes');
  assert.equal(pushOrder.length, 2, 'idle loop produced extra pushes');
  assert.equal(fetchOrder.length, 2, 'idle loop produced extra fetches');
  assert.equal(rawFetches, 4, 'idle loop produced zero network calls in the armed window');
  await loop.stop();
  assert.equal(timers.pendingCount(), 0, 'stop cancels the fallback wait');
});

test('T3 divergence over the network: divergent run refused (typed, index) while the other tracked run still syncs in the same pass; refusing side unchanged for that run', async (t) => {
  const root = tempRoot(t, 'silka-autosync-net-t3-');
  const { a, b, runIds } = convergedTwo(root);
  const [divergentId, cleanId] = [...runIds].sort();
  for (const runId of runIds) failoverRun(b.runs, runId, { toNodeId: 'node-b', expectedEpoch: 0 });
  b.runs.send({ runId: divergentId, text: 'B divergent note' });
  a.runs.send({ runId: divergentId, text: 'A divergent note' });
  b.runs.send({ runId: cleanId, text: 'B clean ahead note' });
  const server = await startServer(t, a.runs, { nodeId: 'node-a' });
  const aDivergentBefore = a.runs.runSnapshot({ runId: divergentId }).stateHash;
  const bDivergentBefore = b.runs.runSnapshot({ runId: divergentId }).stateHash;
  const bCleanHash = b.runs.runSnapshot({ runId: cleanId }).stateHash;

  const sorted = [...runIds].sort();
  const pushOrder = [];
  const fetchOrder = [];
  const sink = createMemoryTelemetrySink();
  const loop = createRunSyncLoop({
    runs: b.runs, nodeId: 'node-b', runIds: [...sorted].reverse(), telemetry: sink,
    remote: {
      baseUrl: server.url, token: TOKEN,
      pushSyncPacket: (opts) => { pushOrder.push(opts.packet.runId); return pushSyncPacket(opts); },
      fetchSyncPacket: (opts) => { fetchOrder.push(opts.runId); return fetchSyncPacket(opts); },
    },
    now: FIXED_NOW,
  });
  t.after(async () => { await loop.stop().catch(() => {}); });

  const result = await loop.syncOnce();
  assert.deepEqual(pushOrder, sorted, 'all pushes attempted first, in deterministic sorted order, despite the first diverging');
  assert.deepEqual(fetchOrder, [cleanId], 'fetch skipped only for the refused (divergent) run');
  assert.equal(result.outcome, 'conflict');
  const byId = new Map((result.results ?? []).map((e) => [e.runId, e]));
  assert.equal(byId.get(divergentId)?.outcome, 'conflict');
  assert.equal(byId.get(divergentId)?.code, 'E_CONFLICT');
  assert.equal(byId.get(divergentId)?.divergenceIndex, 1);
  assert.equal(byId.get(cleanId)?.outcome, 'synced', 'other tracked run still syncs in the same pass');
  assert.ok((byId.get(cleanId)?.pushedAppended ?? 0) >= 1);

  assert.equal(loop.state().status, 'conflict');
  assert.equal(loop.state().lastErrorCode, 'E_CONFLICT');
  assert.equal(loop.state().conflict?.runId, divergentId);
  assert.deepEqual(
    loop.state().lastOutcomes?.map((o) => o.runId),
    sorted,
    'state() reports per-run outcomes for every tracked run',
  );
  assert.equal(
    loop.state().lastOutcomes?.find((o) => o.runId === cleanId)?.outcome,
    'synced',
  );

  assert.equal(a.runs.runSnapshot({ runId: divergentId }).stateHash, aDivergentBefore, 'A journal for the divergent run unchanged');
  assert.equal(b.runs.runSnapshot({ runId: divergentId }).stateHash, bDivergentBefore, 'B journal for the divergent run unchanged (no divergent import)');
  const packetCleanA = await fetchSyncPacket({ baseUrl: server.url, token: TOKEN, runId: cleanId });
  assert.equal(packetCleanA.stateHash, bCleanHash, 'clean run converged on A in the same pass');

  const passEvent = sink.events.find((e) => e.name === 'sync.autosync_pass' && e.outcome === 'conflict');
  assert.ok(passEvent, 'autosync_pass conflict telemetry emitted');
  assert.equal(passEvent.attributes?.conflictRuns, 1);
  assert.equal(passEvent.attributes?.syncedRuns, 1);
  const failedEvent = sink.events.find((e) => e.name === 'sync.autosync_failed');
  assert.equal(failedEvent?.errorCode, 'E_CONFLICT');
  assert.equal(failedEvent?.attributes?.conflictRuns, 1);
});

test('T4 auth over the network: wrong env token -> per-run error outcome + E_UNAUTHORIZED, zero imports; rotation + next wake recovers and failure counter resets', async (t) => {
  const root = tempRoot(t, 'silka-autosync-net-t4-');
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
    else process.env.SILKA_SYNC_TOKEN = previousToken;
  });
  try {
    await loop.start();
    await waitFor(() => loop.state().passes >= 1 && timers.pendingCount() === 1, 'initial unauthorized pass + armed retry');
    assert.equal(loop.state().status, 'error');
    assert.equal(loop.state().lastErrorCode, 'E_UNAUTHORIZED');
    assert.deepEqual(
      loop.state().lastOutcomes?.map((o) => [o.runId, o.outcome, o.code]),
      [[runId, 'error', 'E_UNAUTHORIZED']],
      'per-run outcome surfaces the auth code',
    );
    assert.equal(loop.state().consecutiveFailures, 1, 'consecutive-failure counter increments');
    assert.deepEqual(timers.pending(), [RECONNECT_DELAY_MS], 'first failure arms the capped backoff base, not the 30s fallback');
    assert.ok(!String(loop.state().lastMessage ?? '').includes(WRONG_TOKEN), 'error surface must not echo the token');
    assert.ok(sink.events.every((e) => !JSON.stringify(e).includes(WRONG_TOKEN) && !JSON.stringify(e).includes(TOKEN)),
      'telemetry must not echo tokens');
    assert.ok(sink.events.some((e) => e.name === 'sync.autosync_failed' && e.errorCode === 'E_UNAUTHORIZED'));
    assert.equal(hashFile(a.file), aBefore, 'A unchanged on unauthorized push');
    assert.equal(b.runs.runSnapshot({ runId }).stateHash, bHashBefore, 'B unchanged: zero imports on auth failure');

    process.env.SILKA_SYNC_TOKEN = TOKEN;
    gate.notify();
    await waitFor(() => loop.state().lastOutcome === 'synced', 'recovery pass after env rotation + wake');
    assert.equal(loop.state().consecutiveFailures, 0, 'successful pass resets the failure counter');
    const packetA = await fetchSyncPacket({ baseUrl: server.url, token: TOKEN, runId });
    assert.equal(packetA.stateHash, bHashBefore, 'A converges to B after correct-token recovery');
  } finally {
    await loop.stop().catch(() => {});
  }
});

test('T4b backoff: consecutive failures arm capped exponential delays via the gate wait (10, 20, 25cap, 25cap); no pass before the delay elapses', async (t) => {
  const root = tempRoot(t, 'silka-autosync-net-t4b-');
  const { b, runId } = convergedPair(root);
  const timers = manualTimers();
  const gate = createCoalescingWake();
  let pushCalls = 0;
  const loop = createRunSyncLoop({
    runs: b.runs, nodeId: 'node-b', runIds: [runId], wake: gate, timers,
    backoffBaseMs: 10, backoffCapMs: 25,
    remote: {
      baseUrl: 'http://127.0.0.1:9', token: TOKEN,
      pushSyncPacket: async () => {
        pushCalls += 1;
        throw Object.assign(new Error('peer down'), { code: 'E_NETWORK' });
      },
      fetchSyncPacket: async () => { throw new Error('must not fetch after a failed push'); },
    },
    now: FIXED_NOW,
  });
  t.after(async () => { await loop.stop().catch(() => {}); });
  await loop.start();
  await waitFor(() => loop.state().passes >= 1 && timers.pendingCount() === 1, 'pass 1 + armed backoff');
  assert.equal(pushCalls, 1);
  assert.equal(loop.state().consecutiveFailures, 1);
  assert.equal(loop.state().nextRetryDelayMs, 10);
  assert.deepEqual(timers.pending(), [10]);

  timers.advance(9);
  await settle(50);
  assert.equal(pushCalls, 1, 'no retry before the backoff delay elapses');

  timers.advance(1);
  await waitFor(() => loop.state().passes >= 2 && timers.pending()[0] === 20, 'pass 2 + doubled delay');
  assert.equal(loop.state().consecutiveFailures, 2);
  assert.equal(loop.state().nextRetryDelayMs, 20);
  assert.deepEqual(timers.pending(), [20]);

  timers.advance(20);
  await waitFor(() => loop.state().passes >= 3 && timers.pending()[0] === 25, 'pass 3 + capped delay');
  assert.deepEqual(timers.pending(), [25], '40ms exponential step is capped at backoffCapMs');

  timers.advance(25);
  await waitFor(() => loop.state().passes >= 4 && timers.pending()[0] === 25, 'pass 4 + still capped');
  assert.equal(loop.state().consecutiveFailures, 4);
  assert.equal(loop.state().nextRetryDelayMs, 25);
  await loop.stop();
  assert.equal(timers.pendingCount(), 0, 'stop cancels the armed backoff wait');
});

test('T5 stop/start over the network: pending packet converges exactly once after restart on a new instance; stop during in-flight fetch writes nothing after stop', async (t) => {
  const root = tempRoot(t, 'silka-autosync-net-t5-');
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
  assert.equal(loop2.state().lastOutcomes?.[0]?.outcome, 'synced');
  const packetA = await fetchSyncPacket({ baseUrl: server.url, token: TOKEN, runId });
  assert.equal(packetA.stateHash, bHash);
  assert.equal(packetA.events.filter((e) => e.view.text === 'pending note while stopped').length, 1,
    'pending packet converges exactly once');
  await loop2.stop();

  // Stop during an in-flight fetch: the pass aborts via the linked signal
  // and no import lands after stop() returns.
  const bHashBefore = b.runs.runSnapshot({ runId }).stateHash;
  let fetchStarted = false;
  const loop3 = createRunSyncLoop({
    runs: b.runs, nodeId: 'node-b', runIds: [runId],
    remote: {
      baseUrl: 'http://127.0.0.1:1', token: TOKEN,
      pushSyncPacket: async () => ({
        runId, appendedCount: 0, alreadyImported: true, fresh: false,
        stateHash: bHashBefore, writeEpoch: 1, writerNodeId: 'node-b',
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
  t.after(async () => { await loop3.stop().catch(() => {}); });
  const startPromise = loop3.start();
  await waitFor(() => fetchStarted, 'in-flight fake fetch');
  const stopped = await Promise.race([
    loop3.stop().then(() => 'stopped'),
    settle(3000).then(() => 'timeout'),
  ]);
  assert.equal(stopped, 'stopped', 'stop() must settle the in-flight pass via abort');
  await Promise.race([startPromise, settle(1000)]);
  assert.equal(loop3.state().running, false);
  assert.deepEqual(loop3.state().lastOutcomes, [], 'aborted pass records no completed per-run outcomes');
  assert.equal(b.runs.runSnapshot({ runId }).stateHash, bHashBefore, 'no import write from the aborted pass');
  const hashAfterStop = hashFile(b.file);
  await settle(80);
  assert.equal(hashFile(b.file), hashAfterStop, 'no writes after stop returned');
});

test('CLI watch over HTTPS with --tls-ca file: converges B->A, startup line carries no token, abort stops cleanly', { skip: CERT_SKIP }, async (t) => {
  const root = tempRoot(t, 'silka-autosync-net-cli-tls-');
  const profile = path.join(root, 'profile.json');
  fs.writeFileSync(profile, JSON.stringify({ persistentRuns: true }));
  const certDir = path.join(root, 'certs');
  fs.mkdirSync(certDir, { recursive: true });
  const serverMat = selfSigned(certDir, 'IP:127.0.0.1,DNS:localhost');
  const { a, b, runId } = convergedPair(root);
  failoverRun(b.runs, runId, { toNodeId: 'node-b', expectedEpoch: 0 });
  const server = await startServer(t, a.runs, {
    nodeId: 'node-a', tls: { key: serverMat.key, cert: serverMat.cert },
  });
  const tls = { ca: serverMat.cert };
  const printed = [];
  const controller = new AbortController();
  const watchPromise = runSyncCommand(
    ['watch', '--config', profile, '--url', server.url, '--run', runId, '--tls-ca', serverMat.certPath],
    { runs: b.runs, token: TOKEN, print: (line) => printed.push(String(line)), abortSignal: controller.signal },
  );
  const readyLine = await waitFor(() => printed[0], 'watch startup line');
  const ready = JSON.parse(readyLine);
  assert.equal(ready.verb, 'watch');
  assert.equal(new URL(ready.url).protocol, 'https:');
  assert.equal(ready.scheme, 'https');
  assert.ok(!readyLine.includes(TOKEN), 'startup line must not carry the token');
  b.runs.send({ runId, text: 'cli watch tls note' });
  const bHash = b.runs.runSnapshot({ runId }).stateHash;
  const deadline = Date.now() + 15000;
  for (;;) {
    const packetA = await fetchSyncPacket({ baseUrl: server.url, token: TOKEN, runId, tls });
    if (packetA.stateHash === bHash) break;
    assert.ok(Date.now() < deadline, 'timed out waiting for CLI watch TLS convergence');
    await settle(25);
  }
  controller.abort();
  const summary = await watchPromise;
  assert.equal(summary.verb, 'watch');
  assert.equal(summary.state?.lastOutcomes?.[0]?.runId, runId, 'CLI summary state exposes per-run outcomes');
});

test('T6 non-loopback http refused at loop construction and CLI watch before any network/print; https non-loopback requires tls options; loopback paths construct', async (t) => {
  const root = tempRoot(t, 'silka-autosync-net-t6-');
  const { b, runId } = convergedPair(root);
  const lan = lanIpv4();
  assert.equal(syncLoopModule.AUTOSYNC_BACKOFF_BASE_MS, RECONNECT_DELAY_MS, 'backoff base reuses the watcher reconnect delay');
  assert.equal(syncLoopModule.AUTOSYNC_BACKOFF_CAP_MS, FALLBACK_POLL_MS, 'backoff cap is the labeled fallback interval');

  let injectableCalls = 0;
  const spyOpts = {
    baseUrl: 'http://' + lan + ':8443', token: TOKEN,
    fetchImpl: async () => { injectableCalls += 1; throw new Error('must not fetch'); },
    pushSyncPacket: async () => { injectableCalls += 1; throw new Error('must not push'); },
    fetchSyncPacket: async () => { injectableCalls += 1; throw new Error('must not fetch'); },
  };
  assert.throws(
    () => createRunSyncLoop({ runs: b.runs, nodeId: 'node-b', runIds: [runId], remote: spyOpts }),
    (err) => err.code === 'E_POLICY',
    'non-loopback plaintext http refuses at construction',
  );
  assert.equal(injectableCalls, 0, 'refusal happens before any network call');
  assert.throws(
    () => createRunSyncLoop({
      runs: b.runs, nodeId: 'node-b', runIds: [runId],
      remote: { baseUrl: 'https://' + lan + ':8443', token: TOKEN },
    }),
    (err) => err.code === 'E_POLICY' && /TLS/i.test(err.message),
    'non-loopback https without tls options refuses',
  );
  // With tls options (even empty = default-CA verification) it constructs;
  // never started here, so nothing binds or dials the LAN address.
  const lanLoop = createRunSyncLoop({
    runs: b.runs, nodeId: 'node-b', runIds: [runId],
    remote: { baseUrl: 'https://' + lan + ':8443', token: TOKEN, tls: {} },
  });
  assert.equal(lanLoop.state().running, false);
  const loopbackLoop = createRunSyncLoop({
    runs: b.runs, nodeId: 'node-b', runIds: [runId],
    remote: { baseUrl: 'http://127.0.0.1:8443', token: TOKEN },
  });
  assert.equal(loopbackLoop.state().running, false);

  // CLI watch: same refusal before the startup line or any connection.
  const profile = path.join(root, 'profile.json');
  fs.writeFileSync(profile, JSON.stringify({ persistentRuns: true }));
  const printed = [];
  await assert.rejects(
    runSyncCommand(
      ['watch', '--config', profile, '--url', 'http://' + lan + ':8443', '--run', runId],
      { runs: b.runs, token: TOKEN, print: (line) => printed.push(String(line)) },
    ),
    (err) => err.code === 'E_POLICY',
  );
  assert.equal(printed.length, 0, 'refused watch prints nothing and starts nothing');
  await assert.rejects(
    runSyncCommand(
      ['watch', '--config', profile, '--url', 'https://' + lan + ':8443', '--run', runId],
      { runs: b.runs, token: TOKEN, print: (line) => printed.push(String(line)) },
    ),
    (err) => err.code === 'E_POLICY',
  );
  assert.equal(printed.length, 0);
});
