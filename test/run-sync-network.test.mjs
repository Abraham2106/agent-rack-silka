// SYNC-NETWORK slice (§7.13 network transport): the existing packet format
// and import/failover claims move over authenticated loopback HTTP between
// two REAL processes. No external network: every server binds 127.0.0.1 on
// an ephemeral port and every store lives in a temp dir.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createPersistentRuns } from '../src/silka/persistent-runs.mjs';
import { createMissionSupervisor } from '../src/silka/mission-supervisor.mjs';
import { replayRun } from '../src/silka/run-snapshots.mjs';
import { exportRun, importRun, failoverRun } from '../src/silka/run-sync.mjs';
import { runSyncCommand } from '../src/silka/run-sync-command.mjs';
import {
  createSyncServer, fetchSyncPacket, pushSyncPacket, remoteFailover,
  DEFAULT_MAX_BODY_BYTES,
} from '../src/silka/run-sync-server.mjs';
import { journalBytes } from './journal-files.mjs';

// TRIAGE-A2-FLAGS per-suite opt-in: this file exercises the sync feature
// surface (CLI verbs + MCP extras), so it enables SILKA_RUN_SYNC for its
// own test process only. The default-env off state stays proven in
// test/feature-flags.test.mjs; test/setup-env.mjs is not flag-enabled.
process.env.SILKA_RUN_SYNC = '1';

const projectSessionId = '00000000-0000-4000-8000-000000000001';
const target = { projectSessionId, repo: 'fixture/repo', pr: 11 };
const TOKEN = 'sync-network-test-token-7f3a9c51e2';
const WRONG_TOKEN = 'sync-network-wrong-token-0000000000';
const sha = (value) => createHash('sha256').update(value).digest('hex');

function tempRoot(t, prefix) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function hashFile(file) {
  const bytes = journalBytes(file);
  return bytes.length ? sha(bytes) : null;
}

function makeRuns(root, sub, nodeId, { actor = 'alice', observeImpl } = {}) {
  const directory = path.join(root, sub);
  const runs = createPersistentRuns({
    directory, nodeId, actor,
    now: () => '2026-01-01T00:00:00.000Z',
    completionTarget: target,
    authorize(id) {
      if (id !== projectSessionId) throw Object.assign(new Error('unavailable'), { code: 'E_NOT_FOUND' });
    },
    findRackSession: () => null,
    observe: observeImpl ?? (async (_id, sid) => ({
      sessionId: sid, turn: 1, status: 'completed', evidence: { observed: { exitCode: 0 } },
    })),
  });
  return { runs, directory, file: directory };
}

async function startServer(t, runs, { token = TOKEN, nodeId, maxBodyBytes, host } = {}) {
  const server = createSyncServer({
    runs, token, ...(nodeId ? { nodeId } : {}),
    ...(maxBodyBytes ? { maxBodyBytes } : {}), ...(host ? { host } : {}),
  });
  await server.listen();
  t.after(async () => { await server.close(); });
  return server;
}

async function raw(baseUrl, route, { method = 'GET', token, body, rawBody } = {}) {
  const res = await fetch(baseUrl + route, {
    method,
    headers: {
      ...(token !== undefined ? { authorization: 'Bearer ' + token } : {}),
      ...(body !== undefined || rawBody !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(rawBody !== undefined ? { body: rawBody }
      : body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* keep text */ }
  return { status: res.status, text, json };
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

test('T1 two-process roundtrip: child-process server on store A, node B over HTTP advances both checkpoints exactly once, packet returns to A', async (t) => {
  const root = tempRoot(t, 'silka-syncnet-t1-');
  const dirA = path.join(root, 'node-a');
  const dirB = path.join(root, 'node-b');
  const deliveryB = path.join(root, 'delivery-b');
  fs.mkdirSync(deliveryB, { recursive: true });

  // Tiny server script in a temp file: imports the REAL modules by absolute
  // file URL, opens a run on store A (node-a), serves it on loopback.
  const srcUrl = (rel) => new URL('../src/silka/' + rel, import.meta.url).href;
  const script = [
    "import { createPersistentRuns } from '__RUNS_URL__';",
    "import { createSyncServer } from '__SERVER_URL__';",
    'const directory = process.argv[2];',
    'const projectSessionId = process.argv[3];',
    "const target = { projectSessionId, repo: 'fixture/repo', pr: 11 };",
    'const runs = createPersistentRuns({',
    "  directory, nodeId: 'node-a', actor: 'alice', completionTarget: target,",
    "  authorize(id) { if (id !== projectSessionId) throw Object.assign(new Error('unavailable'), { code: 'E_NOT_FOUND' }); },",
    '  findRackSession: () => null,',
    "  async observe(_id, sid) { return { sessionId: sid, turn: 1, status: 'completed', evidence: { observed: { exitCode: 0 } } }; },",
    '});',
    'const opened = runs.open({ projectSessionId });',
    "runs.send({ runId: opened.runId, text: 'A note from child process' });",
    'const server = createSyncServer({ runs, token: process.env.SILKA_SYNC_TOKEN, nodeId: \'node-a\' });',
    'await server.listen();',
    "console.log('SILKA_SYNC_READY ' + JSON.stringify({ url: server.url, port: server.port, address: server.address(), runId: opened.runId }));",
    "const stop = () => { server.close().finally(() => process.exit(0)); };",
    "process.once('SIGINT', stop);",
    "process.once('SIGTERM', stop);",
    '',
  ].join('\n')
    .replaceAll('__RUNS_URL__', srcUrl('persistent-runs.mjs'))
    .replaceAll('__SERVER_URL__', srcUrl('run-sync-server.mjs'));
  const scriptFile = path.join(root, 'sync-server-child.mjs');
  fs.writeFileSync(scriptFile, script);

  const child = spawn(process.execPath, [scriptFile, dirA, projectSessionId], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, SILKA_SYNC_TOKEN: TOKEN },
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  t.after(async () => {
    if (child.exitCode === null) {
      try { child.kill('SIGINT'); } catch { /* already gone */ }
      let timer;
      const exited = await Promise.race([
        new Promise((resolve) => child.once('exit', () => resolve(true))),
        new Promise((resolve) => { timer = setTimeout(() => resolve(false), 3000); }),
      ]);
      clearTimeout(timer);
      if (!exited && child.exitCode === null) child.kill();
    }
  });

  const readyLine = await waitFor(
    () => stdout.split('\n').find((line) => line.startsWith('SILKA_SYNC_READY ')),
    'child server ready line',
  );
  const ready = JSON.parse(readyLine.slice('SILKA_SYNC_READY '.length));
  assert.equal(ready.address.address, '127.0.0.1', 'server must bind loopback only');
  assert.ok(ready.port > 0);
  assert.equal(new URL(ready.url).hostname, '127.0.0.1');
  assert.ok(!stdout.includes(TOKEN) && !stderr.includes(TOKEN), 'token must not appear in child output');
  const { runId } = ready;

  // Node B in this (parent) process: separate store, fake shared hub, REAL
  // supervisor advancing both checkpoints exactly once.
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

  const packetA = await fetchSyncPacket({ baseUrl: ready.url, token: TOKEN, runId });
  assert.equal(packetA.kind, 'silka-run-sync');
  assert.equal(packetA.sync.writerNodeId, 'node-a');
  assert.equal(packetA.events.length, 1);
  const imported = importRun(bRuns, packetA, { nodeId: 'node-b' });
  assert.equal(imported.fresh, true);
  assert.equal(imported.writerNodeId, 'node-a');
  assert.equal(failoverRun(bRuns, runId, { toNodeId: 'node-b', expectedEpoch: 0 }).writeEpoch, 1);

  assert.equal((await supB.pass()).state, 'waiting-worker'); // delegate cp0 on B
  completeCheckpoint(0);
  assert.equal((await supB.pass()).state, 'published');
  let receipts = bRuns.inbox({ runId, limit: 100 }).items.filter((i) => i.source === 'runtime');
  assert.equal(decisionFor(receipts[0].eventId, 0).alreadyAccepted, false);
  assert.equal((await supB.pass()).state, 'advanced'); // delegate cp1 on B
  completeCheckpoint(1);
  assert.equal((await supB.pass()).state, 'published');
  receipts = bRuns.inbox({ runId, limit: 100 }).items.filter((i) => i.source === 'runtime');
  assert.equal(decisionFor(receipts[1].eventId, 1).alreadyAccepted, false);
  const again = await supB.pass();
  assert.notEqual(again.state, 'advanced');
  assert.equal(creates.filter((c) => c.key === 'mission:' + runId + ':cp:0').length, 1, 'cp0 delegated exactly once across both nodes');
  assert.equal(creates.filter((c) => c.key === 'mission:' + runId + ':cp:1').length, 1, 'cp1 delegated exactly once across both nodes');
  assert.equal(publishCalls, 2, 'exactly one publish per checkpoint');
  const bFollowups = bRuns.followups().targets.filter((r) => r.runId === runId);
  assert.equal(bFollowups.length, 2, 'one followup row per checkpoint on B');

  const packetB = exportRun(bRuns, runId, { nodeId: 'node-b', deliveryDirectory: deliveryB });
  const pushed = await pushSyncPacket({ baseUrl: ready.url, token: TOKEN, packet: packetB });
  assert.equal(pushed.writerNodeId, 'node-b');
  assert.equal(pushed.writeEpoch, 1);
  assert.ok(pushed.appendedCount >= 5, 'failover event + receipts + decisions adopt on A, got ' + pushed.appendedCount);
  assert.equal(pushed.stateHash, packetB.stateHash);

  const packetA2 = await fetchSyncPacket({ baseUrl: ready.url, token: TOKEN, runId });
  assert.equal(packetA2.stateHash, packetB.stateHash, 'same stateHash lineage back on A');
  assert.deepEqual(packetA2.includedEventIds, bRuns.runSnapshot({ runId }).includedEventIds);
  assert.equal(packetA2.events[0].view.text, 'A note from child process');
  assert.equal(packetA2.events.filter((e) => e.view.source === 'runtime').length, 2);

  // Idempotent re-push over the wire; import into a fresh store C replays the
  // decision claim exactly once (no duplicate delegation/publish claims).
  const repushed = await pushSyncPacket({ baseUrl: ready.url, token: TOKEN, packet: packetB });
  assert.equal(repushed.alreadyImported, true);
  assert.equal(repushed.appendedCount, 0);
  const c = makeRuns(root, 'node-c', 'node-c');
  assert.equal(importRun(c.runs, packetA2, { nodeId: 'node-c' }).appendedCount, packetA2.events.length);
  assert.equal((await replayRun(c.runs.runSnapshot({ runId }))).stateHash, packetB.stateHash);
  failoverRun(c.runs, runId, { toNodeId: 'node-c', expectedEpoch: 1 });
  const replayDecision = c.runs.acceptDecision({
    runId, eventId: receipts[0].eventId, commentId: 9000, draftSha256: sha('draft-0'),
    criterion: 'Accept checkpoint 1.',
  });
  assert.equal(replayDecision.alreadyAccepted, true);
});

test('T2 auth: healthz is unauthenticated and leaks nothing; missing/wrong token is 401 with an unchanged store; correct token works and never appears in bodies/logs', async (t) => {
  const root = tempRoot(t, 'silka-syncnet-t2-');
  const a = makeRuns(root, 'node-a', 'node-a');
  const { runId } = a.runs.open({ projectSessionId });
  a.runs.send({ runId, text: 'guarded note' });
  const b = makeRuns(root, 'node-b', 'node-b');
  importRun(b.runs, exportRun(a.runs, runId, { nodeId: 'node-a' }), { nodeId: 'node-b' });
  failoverRun(b.runs, runId, { toNodeId: 'node-b', expectedEpoch: 0 });
  b.runs.send({ runId, text: 'B-only note' });
  const packetB = exportRun(b.runs, runId, { nodeId: 'node-b' });

  const server = await startServer(t, a.runs, { nodeId: 'node-a' });
  assert.equal(server.address().address, '127.0.0.1');
  assert.equal(new URL(server.url).hostname, '127.0.0.1');

  const health = await raw(server.url, '/healthz');
  assert.equal(health.status, 200);
  assert.deepEqual(health.json, { ok: true });
  assert.ok(!health.text.includes(TOKEN) && !health.text.includes(runId) && !/stateHash/.test(health.text));

  const before = hashFile(a.file);
  for (const token of [undefined, WRONG_TOKEN, '']) {
    const res = await raw(server.url, '/runs/import', { method: 'POST', token, body: { packet: packetB } });
    assert.equal(res.status, 401, 'token variant: ' + String(token));
    assert.equal(res.json.error.code, 'E_UNAUTHORIZED');
    assert.ok(!res.text.includes(TOKEN) && !res.text.includes(WRONG_TOKEN), '401 body must not echo tokens');
    assert.equal(hashFile(a.file), before, 'unauthenticated import must not change the store');
  }
  // Client-side typed 401, message carries neither token.
  await assert.rejects(
    pushSyncPacket({ baseUrl: server.url, token: WRONG_TOKEN, packet: packetB }),
    (err) => err.status === 401 && err.code === 'E_UNAUTHORIZED'
      && !String(err.message).includes(WRONG_TOKEN) && !String(err.message).includes(TOKEN),
  );
  assert.equal(hashFile(a.file), before);

  const pushed = await pushSyncPacket({ baseUrl: server.url, token: TOKEN, packet: packetB });
  assert.equal(pushed.writerNodeId, 'node-b');
  assert.ok(!JSON.stringify(pushed).includes(TOKEN));
  const fetched = await fetchSyncPacket({ baseUrl: server.url, token: TOKEN, runId });
  assert.ok(!JSON.stringify(fetched).includes(TOKEN), 'token must never be in a packet body');
});

test('T3 tamper in transit: MITM double flips receipt exitCode; import refuses E_CONFLICT with zero writes on B', async (t) => {
  const root = tempRoot(t, 'silka-syncnet-t3-');
  const sessions = new Map([['tamper-session-1', { status: 'completed', turn: 1 }]]);
  const a = makeRuns(root, 'node-a', 'node-a', {
    observeImpl: async (_id, sid) => {
      const s = sessions.get(sid);
      return { sessionId: sid, turn: s.turn, status: s.status, evidence: { observed: { exitCode: 0 } } };
    },
  });
  const { runId } = a.runs.open({ projectSessionId });
  await a.runs.observe({ runId, projectSessionId, sessionId: 'tamper-session-1', turn: 1 });
  const server = await startServer(t, a.runs, { nodeId: 'node-a' });

  const mitm = async (url, init) => {
    const res = await fetch(url, init);
    const body = await res.json();
    const packet = body.result;
    const record = packet.events.find((e) => e.view.source === 'runtime');
    assert.ok(record, 'receipt present to tamper');
    record.receipt.exitCode = 99;
    return new Response(JSON.stringify({ ok: true, result: packet }), {
      status: 200, headers: { 'content-type': 'application/json' },
    });
  };
  const tampered = await fetchSyncPacket({ baseUrl: server.url, token: TOKEN, runId, fetch: mitm });
  const b = makeRuns(root, 'node-b', 'node-b');
  assert.throws(
    () => importRun(b.runs, tampered, { nodeId: 'node-b' }),
    (err) => err.code === 'E_CONFLICT',
  );
  assert.equal(fs.existsSync(b.file), false, 'tampered import creates no store file on B');
});

test('T4 divergence/split-brain over the wire (409 + divergence index) and stale failover over HTTP (epoch unchanged)', async (t) => {
  const root = tempRoot(t, 'silka-syncnet-t4-');
  const a = makeRuns(root, 'node-a', 'node-a');
  const { runId } = a.runs.open({ projectSessionId });
  a.runs.send({ runId, text: 'common prefix note' });
  const b = makeRuns(root, 'node-b', 'node-b');
  importRun(b.runs, exportRun(a.runs, runId, { nodeId: 'node-a' }), { nodeId: 'node-b' });
  failoverRun(b.runs, runId, { toNodeId: 'node-b', expectedEpoch: 0 });
  b.runs.send({ runId, text: 'B divergent note' });
  a.runs.send({ runId, text: 'A divergent note' });
  const packetB = exportRun(b.runs, runId, { nodeId: 'node-b' });

  const server = await startServer(t, a.runs, { nodeId: 'node-a' });
  const before = hashFile(a.file);
  await assert.rejects(
    pushSyncPacket({ baseUrl: server.url, token: TOKEN, packet: packetB }),
    (err) => err.status === 409 && err.code === 'E_CONFLICT' && err.divergenceIndex === 1,
  );
  assert.equal(hashFile(a.file), before, 'divergent import over the wire writes nothing');

  // Stale epoch failover over HTTP: typed conflict, epoch unchanged.
  await assert.rejects(
    remoteFailover({ baseUrl: server.url, token: TOKEN, runId, toNodeId: 'node-b', expectedEpoch: 99 }),
    (err) => err.status === 409 && err.code === 'E_CONFLICT' && err.actualEpoch === 0,
  );
  assert.equal(a.runs.writerState({ runId }).writeEpoch, 0);

  // Spec-shaped body {expectedEpoch, expectedWriterNodeId} with no toNodeId:
  // the server node (node-a) is already writer, so this is an idempotent no-op.
  const specShaped = await raw(server.url, '/runs/' + runId + '/failover', {
    method: 'POST', token: TOKEN, body: { expectedEpoch: 0, expectedWriterNodeId: 'node-a' },
  });
  assert.equal(specShaped.status, 200);
  assert.equal(specShaped.json.result.alreadyWriter, true);
  assert.equal(specShaped.json.result.writeEpoch, 0);

  // Explicit remote failover transfers the writer exactly once.
  const transferred = await remoteFailover({
    baseUrl: server.url, token: TOKEN, runId, toNodeId: 'node-b',
    expectedEpoch: 0, expectedWriterNodeId: 'node-a',
  });
  assert.equal(transferred.writeEpoch, 1);
  assert.equal(transferred.writerNodeId, 'node-b');
  assert.equal(a.runs.writerState({ runId }).writeEpoch, 1);
});

test('T5 policy/robustness: non-loopback bind and client URL refused, oversized 413, malformed JSON 400, unknown route 404 — zero writes', async (t) => {
  const root = tempRoot(t, 'silka-syncnet-t5-');
  const a = makeRuns(root, 'node-a', 'node-a');
  const { runId } = a.runs.open({ projectSessionId });
  a.runs.send({ runId, text: 'robustness note' });

  assert.equal(DEFAULT_MAX_BODY_BYTES, 8 * 1024 * 1024);
  for (const host of ['0.0.0.0', '192.168.1.10', 'example.com']) {
    assert.throws(
      () => createSyncServer({ runs: a.runs, token: TOKEN, host }),
      (err) => err.code === 'E_POLICY' && /loopback only/.test(err.message),
      'host ' + host,
    );
  }
  // SYNC-TLS slice: a COMPLETE tls option now allows the non-loopback
  // bind over HTTPS (see run-sync-tls.test.mjs), but an incomplete one
  // still refuses at construction — on any host.
  assert.throws(
    () => createSyncServer({ runs: a.runs, token: TOKEN, host: '0.0.0.0', tls: {} }),
    (err) => err.code === 'E_POLICY' && /incomplete|TLS/.test(err.message),
    'an incomplete tls option must not half-implement a bind',
  );
  assert.throws(
    () => createSyncServer({ runs: a.runs, token: TOKEN, host: '127.0.0.1', tls: { key: 'x' } }),
    (err) => err.code === 'E_POLICY' && /incomplete|key and cert/.test(err.message),
    'key-without-cert tls refuses on loopback too',
  );
  assert.throws(
    () => createSyncServer({ runs: a.runs, token: '' }),
    (err) => err.code === 'E_POLICY',
  );
  // Client refuses non-loopback before any fetch happens.
  let clientFetches = 0;
  await assert.rejects(
    fetchSyncPacket({
      baseUrl: 'http://example.com:1234', token: TOKEN, runId,
      fetch: async () => { clientFetches += 1; throw new Error('must not fetch'); },
    }),
    (err) => err.code === 'E_POLICY',
  );
  assert.equal(clientFetches, 0);

  const server = await startServer(t, a.runs, { nodeId: 'node-a', maxBodyBytes: 1024 });
  const before = hashFile(a.file);

  const oversized = await raw(server.url, '/runs/import', {
    method: 'POST', token: TOKEN, rawBody: JSON.stringify({ packet: { pad: 'x'.repeat(4096) } }),
  });
  assert.equal(oversized.status, 413);
  assert.equal(oversized.json.error.code, 'E_TOO_LARGE');

  const malformed = await raw(server.url, '/runs/import', {
    method: 'POST', token: TOKEN, rawBody: '{not json',
  });
  assert.equal(malformed.status, 400);
  assert.equal(malformed.json.error.code, 'E_INPUT');

  const closedShape = await raw(server.url, '/runs/import', {
    method: 'POST', token: TOKEN, body: { packet: {}, evil: true },
  });
  assert.equal(closedShape.status, 400);
  assert.equal(closedShape.json.error.code, 'E_INPUT');

  const unknown = await raw(server.url, '/nope', { token: TOKEN });
  assert.equal(unknown.status, 404);
  assert.equal(unknown.json.error.code, 'E_NOT_FOUND');
  const unknownPost = await raw(server.url, '/runs', { method: 'POST', token: TOKEN, body: {} });
  assert.equal(unknownPost.status, 404);
  const wrongMethod = await raw(server.url, '/healthz', { method: 'POST', token: TOKEN, body: {} });
  assert.equal(wrongMethod.status, 404);

  const notFoundRun = await raw(server.url, '/runs/00000000-0000-4000-8000-000000000099/packet', {
    method: 'POST', token: TOKEN, body: {},
  });
  assert.equal(notFoundRun.status, 404);
  assert.equal(notFoundRun.json.error.code, 'E_NOT_FOUND');

  assert.equal(hashFile(a.file), before, 'all refused requests above write nothing');
});

test('client timeout: a fetch that only aborts on signal rejects typed E_TIMEOUT inside the bound', async () => {
  const neverResolves = (_url, init) => new Promise((_resolve, reject) => {
    init.signal.addEventListener('abort', () => {
      reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
    });
  });
  await assert.rejects(
    fetchSyncPacket({
      baseUrl: 'http://127.0.0.1:1', token: TOKEN,
      runId: '00000000-0000-4000-8000-000000000001', fetch: neverResolves, timeoutMs: 20,
    }),
    (err) => err.code === 'E_TIMEOUT',
  );
});

test('CLI serve/pull: serve refuses without SILKA_SYNC_TOKEN, serves until aborted; pull imports locally with and without --failover (direct and bridge paths)', async (t) => {
  const root = tempRoot(t, 'silka-syncnet-cli-');
  const profile = path.join(root, 'profile.json');
  fs.writeFileSync(profile, JSON.stringify({ persistentRuns: true }));
  const a = makeRuns(root, 'node-a', 'node-a');
  const { runId } = a.runs.open({ projectSessionId });
  a.runs.send({ runId, text: 'cli network note' });
  const printed = [];
  const print = (line) => printed.push(String(line));

  const previousToken = process.env.SILKA_SYNC_TOKEN;
  delete process.env.SILKA_SYNC_TOKEN;
  try {
    await assert.rejects(
      runSyncCommand(['serve', '--config', profile, '--port', '0'], { runs: a.runs, print }),
      (err) => err.code === 'E_POLICY' && /SILKA_SYNC_TOKEN/.test(err.message),
    );
    assert.equal(printed.length, 0, 'refused serve prints nothing and binds nothing');
  } finally {
    if (previousToken !== undefined) process.env.SILKA_SYNC_TOKEN = previousToken;
  }

  // Serve via the CLI handler with a direct runs store (deps injection).
  const controller = new AbortController();
  const servePromise = runSyncCommand(['serve', '--config', profile, '--port', '0'], {
    runs: a.runs, token: TOKEN, print, abortSignal: controller.signal,
  });
  const readyLine = await waitFor(() => printed[0], 'serve ready line');
  const ready = JSON.parse(readyLine);
  let serveSummary;
  try {
    assert.equal(ready.verb, 'serve');
    assert.equal(new URL(ready.url).hostname, '127.0.0.1');
    assert.ok(ready.port > 0);
    assert.ok(!readyLine.includes(TOKEN));
    const servedPacket = await fetchSyncPacket({ baseUrl: ready.url, token: TOKEN, runId });
    assert.equal(servedPacket.events[0].view.text, 'cli network note');
    serveSummary = null;
  } finally {
    controller.abort();
    serveSummary = await servePromise;
  }
  assert.equal(serveSummary.port, ready.port);
  await assert.rejects(fetch(ready.url + '/healthz'), 'server is closed after abort');

  // Pull (direct runs path) into a fresh store, no failover: writer stays node-a.
  const server = await startServer(t, a.runs, { nodeId: 'node-a' });
  const b = makeRuns(root, 'node-b', 'node-b');
  const pulled = await runSyncCommand(
    ['pull', '--url', server.url, '--run', runId, '--config', profile],
    { runs: b.runs, token: TOKEN, print },
  );
  assert.equal(pulled.verb, 'pull');
  assert.equal(pulled.imported.appendedCount, 1);
  assert.equal(b.runs.writerState({ runId }).writerNodeId, 'node-a');
  assert.equal(b.runs.writerState({ runId }).writeEpoch, 0);

  // Pull with --failover (direct path): epoch read from local writerState.
  const c = makeRuns(root, 'node-c', 'node-c');
  const pulledFailover = await runSyncCommand(
    ['pull', '--url', server.url, '--run', runId, '--config', profile, '--failover'],
    { runs: c.runs, token: TOKEN, print },
  );
  assert.equal(pulledFailover.failover.writeEpoch, 1);
  assert.equal(pulledFailover.failover.writerNodeId, 'node-c');
  assert.equal(c.runs.writerState({ runId }).writeEpoch, 1);

  // Pull without a token refuses before any local write.
  const d = makeRuns(root, 'node-d', 'node-d');
  delete process.env.SILKA_SYNC_TOKEN;
  try {
    await assert.rejects(
      runSyncCommand(
        ['pull', '--url', server.url, '--run', runId, '--config', profile],
        { runs: d.runs, print },
      ),
      (err) => err.code === 'E_POLICY' && /SILKA_SYNC_TOKEN/.test(err.message),
    );
  } finally {
    if (previousToken !== undefined) process.env.SILKA_SYNC_TOKEN = previousToken;
  }
  assert.equal(hashFile(d.file), null);

  // Pull through the bridge-shaped connect fake: writer_state drives failover.
  const e = makeRuns(root, 'node-e', 'node-e');
  const connectBridge = async () => ({
    async call(name, args) {
      if (name === 'silka_run_sync_import') {
        return importRun(e.runs, args.packet, { nodeId: args.nodeId, now: () => '2026-01-01T00:00:00.000Z' });
      }
      if (name === 'silka_run_writer_state') return e.runs.writerState(args);
      if (name === 'silka_run_sync_failover') {
        return failoverRun(e.runs, args.runId, {
          toNodeId: args.toNodeId, expectedEpoch: args.expectedEpoch,
          expectedWriterNodeId: args.expectedWriterNodeId,
        });
      }
      throw Object.assign(new Error('unexpected bridge call ' + name), { code: 'E_INPUT' });
    },
    async close() {},
  });
  const pulledBridge = await runSyncCommand(
    ['pull', '--url', server.url, '--run', runId, '--config', profile, '--failover'],
    { connect: connectBridge, token: TOKEN, print },
  );
  assert.equal(pulledBridge.imported.appendedCount, 1);
  assert.equal(pulledBridge.failover.writeEpoch, 1);
  assert.equal(pulledBridge.failover.writerNodeId, 'node-e');
});

test('MCP extras: silka_run_writer_state and silka_run_sync_fetch (token only from bridge env, loopback-only URL, closed schemas)', async (t) => {
  const root = tempRoot(t, 'silka-syncnet-mcp-');
  const a = makeRuns(root, 'node-a', 'node-a');
  const { runId } = a.runs.open({ projectSessionId });
  a.runs.send({ runId, text: 'mcp fetch note' });
  const server = await startServer(t, a.runs, { nodeId: 'node-a' });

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
  const writerTool = runTools.tools.find((x) => x.name === 'silka_run_writer_state');
  assert.ok(fetchTool && writerTool, 'both extras listed');
  assert.equal(fetchTool.inputSchema.additionalProperties, false);
  assert.deepEqual(Object.keys(fetchTool.inputSchema.properties).sort(), ['runId', 'url'],
    'token is never a tool argument');
  assert.equal(writerTool.inputSchema.additionalProperties, false);
  assert.deepEqual(Object.keys(writerTool.inputSchema.properties).sort(), ['runId']);
  assert.ok(runTools.actions.has('silka_run_sync_fetch'));
  assert.ok(runTools.actions.has('silka_run_writer_state'));

  const previousToken = process.env.SILKA_SYNC_TOKEN;
  process.env.SILKA_SYNC_TOKEN = TOKEN;
  try {
    const fetched = await runTools.actions.get('silka_run_sync_fetch')({ url: server.url, runId });
    assert.equal(fetched.appendedCount, 1);
    assert.equal(fetched.writerNodeId, 'node-a');
    const inbox = runTools.actions.get('silka_run_inbox')({ runId, limit: 100 });
    assert.deepEqual(inbox.items.map((i) => i.text), ['mcp fetch note']);
    const writer = runTools.actions.get('silka_run_writer_state')({ runId });
    assert.equal(writer.writerNodeId, 'node-a');
    assert.equal(writer.writeEpoch, 0);
    assert.equal(writer.nodeId, 'node-b');

    // Non-loopback URL: refused server-side in the bridge, zero writes.
    await assert.rejects(
      runTools.actions.get('silka_run_sync_fetch')({ url: 'http://198.51.185.10:9999', runId }),
      (err) => err.code === 'E_POLICY',
    );
    assert.equal(runTools.actions.get('silka_run_inbox')({ runId, limit: 100 }).items.length, 1);

    // Token unset in the bridge env: refused, zero writes.
    delete process.env.SILKA_SYNC_TOKEN;
    await assert.rejects(
      runTools.actions.get('silka_run_sync_fetch')({ url: server.url, runId }),
      (err) => err.code === 'E_POLICY' && /SILKA_SYNC_TOKEN/.test(err.message),
    );
    assert.equal(runTools.actions.get('silka_run_inbox')({ runId, limit: 100 }).items.length, 1);
  } finally {
    if (previousToken === undefined) delete process.env.SILKA_SYNC_TOKEN;
    else process.env.SILKA_SYNC_TOKEN = previousToken;
  }
});

// Referenced so a missing module fails this file at load (RED evidence);
// also anchors the child-script path derivation above.
void fileURLToPath(import.meta.url);
