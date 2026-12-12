import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createPersistentRuns } from '../src/silka/persistent-runs.mjs';
import { recoverLogState } from '../src/silka/runs/run-store.mjs';
import { createStoreWatchWake } from '../src/silka/watch-wake.mjs';

// TRIAGE-A4A-RUN-STORE: file backend (default, byte-identical behavior) vs
// log backend (append-only framed log, SILKA_RUN_STORE=log or the explicit
// factory option). All stores live in temp dirs.
const PROJECT = '00000000-0000-4000-8000-000000000001';
const SESSION_A = '00000000-0000-4000-8000-000000000002';
const SESSION_B = '00000000-0000-4000-8000-000000000003';
const FIXED_NOW = '2026-01-01T00:00:00.000Z';
const FIXED_DRAFT = createHash('sha256').update('fixed-draft').digest('hex');
const UUID_RE = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function tempDir(t, prefix) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

// Harness: one store directory + fake runtime sessions. `runStore` is the
// explicit factory option (string or options object); undefined = env/default.
function harness(directory, { runStore, nodeId } = {}) {
  const sessions = new Map();
  const makeRuns = () => createPersistentRuns({
    directory,
    actor: 'fixture-actor',
    now: () => FIXED_NOW,
    ...(runStore !== undefined ? { runStore } : {}),
    ...(nodeId !== undefined ? { nodeId } : {}),
    authorize(id) {
      if (id !== PROJECT) throw Object.assign(new Error('unavailable'), { code: 'E_NOT_FOUND' });
    },
    async observe(_projectId, sessionId) {
      const found = sessions.get(sessionId);
      if (!found) return { sessionId, turn: 1, status: 'running' };
      return { sessionId, ...found };
    },
  });
  return {
    makeRuns,
    setSession(sessionId, value) { sessions.set(sessionId, value); },
  };
}

// Public-visible state capture (ids preserved; capturedAt excluded because
// it is a read timestamp, not state).
function capturePublic(runs, runIds, receiptEventIds = []) {
  return {
    perRun: runIds.map((runId) => {
      const snapshot = runs.runSnapshot({ runId });
      const { capturedAt: _at, ...snapshotRest } = snapshot;
      return {
        runId,
        inbox: runs.inbox({ runId, limit: 1000 }),
        snapshot: snapshotRest,
        budget: runs.budgetState({ runId }),
        halt: runs.haltState({ runId }),
      };
    }),
    evidence: receiptEventIds.map((eventId) => runs.evidence({ eventId })),
    presence: runs.listPresence({ projectSessionId: PROJECT }),
    // listSchedulerRuns sorts by runId, which is random per twin store;
    // sort by the caller-known runIds order instead for stable compares.
    schedulerRuns: (() => {
      const listed = runs.listSchedulerRuns({ projectSessionId: PROJECT });
      const order = new Map(runIds.map((id, i) => [id, i]));
      return { ...listed, runs: [...listed.runs].sort(
        (x, y) => (order.get(x.runId) ?? 0) - (order.get(y.runId) ?? 0)) };
    })(),
  };
}

// Replace uuids by order of first appearance (operation-sequence order), so
// twin stores with independently generated ids compare deep-equal.
function normalizeIds(value) {
  const seen = new Map();
  let next = 0;
  const mapId = (v) => {
    if (!seen.has(v)) seen.set(v, `id-${++next}`);
    return seen.get(v);
  };
  const walk = (v, key) => {
    if (typeof v === 'string') {
      if (key === 'nextCursor') {
        // base64url("<runId>:<seq>"): map the embedded run id, keep the seq.
        try {
          const decoded = Buffer.from(v, 'base64url').toString('utf8');
          const sep = decoded.lastIndexOf(':');
          const head = sep > 0 ? decoded.slice(0, sep) : '';
          if (UUID_RE.test(head)) return Buffer.from(`${mapId(head)}${decoded.slice(sep)}`, 'utf8').toString('base64url');
        } catch { /* fall through to plain string */ }
      }
      return UUID_RE.test(v) ? mapId(v) : v;
    }
    if (Array.isArray(v)) return v.map((item) => walk(item, null));
    if (v && typeof v === 'object') {
      return Object.fromEntries(Object.entries(v).map(([k, val]) => [k, walk(val, k)]));
    }
    return v;
  };
  return walk(value);
}

async function scriptedSequence(h) {
  const runs = h.makeRuns();
  const out = [];
  const a = runs.open({ projectSessionId: PROJECT }, 'open-a');
  out.push(['open-a', a]);
  const b = runs.open({ projectSessionId: PROJECT });
  out.push(['open-b', b]);
  out.push(['send-a1', runs.send({ runId: a.runId, text: 'Alpha one', to: 'worker' }, 'send-a1')]);
  out.push(['send-a2', runs.send({ runId: a.runId, text: 'Alpha two' })]);
  out.push(['send-b1', runs.send({ runId: b.runId, text: 'Beta one' })]);
  out.push(['send-a1-replay', runs.send({ runId: a.runId, text: 'Alpha one', to: 'worker' }, 'send-a1')]);
  h.setSession(SESSION_A, { turn: 1, status: 'running' });
  out.push(['observe-pending', await runs.observe(
    { runId: a.runId, projectSessionId: PROJECT, sessionId: SESSION_A, turn: 1 })]);
  h.setSession(SESSION_A, { turn: 1, status: 'completed', evidence: { observed: { exitCode: 0 } } });
  const observed = await runs.observe(
    { runId: a.runId, projectSessionId: PROJECT, sessionId: SESSION_A, turn: 1 });
  out.push(['observe-terminal', observed]);
  out.push(['observe-replay', await runs.observe(
    { runId: a.runId, projectSessionId: PROJECT, sessionId: SESSION_A, turn: 1 })]);
  const decision = {
    runId: a.runId, eventId: observed.eventId, commentId: 77,
    draftSha256: FIXED_DRAFT, criterion: 'Fixed criterion',
  };
  out.push(['accept', runs.acceptDecision(decision)]);
  out.push(['accept-replay', runs.acceptDecision(decision)]);
  out.push(['heartbeat', runs.heartbeatPresence(
    { projectSessionId: PROJECT, runId: a.runId, participantId: 'worker-1', role: 'editor' })]);
  out.push(['set-budget', runs.setBudget({ runId: a.runId, budget: { maxTurns: 5 } })]);
  out.push(['halt', runs.setHalted({ runId: a.runId, halted: true, reason: 'pause' })]);
  out.push(['resume', runs.setHalted({ runId: a.runId, halted: false })]);
  out.push(['set-scheduler', runs.setSchedulerConfig({ runId: b.runId, priority: 3 })]);
  out.push(['inbox-a', runs.inbox({ runId: a.runId, limit: 100 })]);
  out.push(['inbox-b', runs.inbox({ runId: b.runId, limit: 100 })]);
  out.push(['snapshot-a', runs.runSnapshot({ runId: a.runId })]);
  out.push(['snapshot-b', runs.runSnapshot({ runId: b.runId })]);
  out.push(['evidence', runs.evidence({ eventId: observed.eventId })]);
  out.push(['budget-state', runs.budgetState({ runId: a.runId })]);
  out.push(['presence', runs.listPresence({ projectSessionId: PROJECT })]);
  return { out, runIds: [a.runId, b.runId], receiptEventId: observed.eventId };
}

// Independent frame parser for the documented on-disk format
// (uint32BE length || 32-byte sha256 || JSON payload).
function parseFrames(buf) {
  const frames = [];
  let offset = 0;
  while (offset < buf.length) {
    const len = buf.readUInt32BE(offset);
    const payload = JSON.parse(buf.subarray(offset + 36, offset + 36 + len).toString('utf8'));
    frames.push({ offset, total: 36 + len, payload });
    offset += 36 + len;
  }
  return frames;
}

test('T1 file backend: public operations round trip through reopen identical to base behavior', async (t) => {
  const directory = tempDir(t, 'silka-runstore-t1-');
  const h = harness(directory, { runStore: 'file' });
  const { runIds, receiptEventId } = await scriptedSequence(h);
  const before = capturePublic(h.makeRuns(), runIds, [receiptEventId]);
  const rawBefore = fs.readFileSync(path.join(directory, 'runs.json'), 'utf8');

  // Listener semantics (preserved): fires once per committed change only.
  let heard = 0;
  const listening = createPersistentRuns({
    directory, actor: 'fixture-actor', now: () => FIXED_NOW,
    onChange: () => { heard += 1; },
    authorize(id) { if (id !== PROJECT) throw Object.assign(new Error('x'), { code: 'E_NOT_FOUND' }); },
    async observe() { return { sessionId: SESSION_B, turn: 1, status: 'running' }; },
  });
  listening.inbox({ runId: runIds[0] });
  assert.equal(heard, 0, 'read-only tx never notifies');
  listening.send({ runId: runIds[0], text: 'listener probe' });
  assert.equal(heard, 1, 'one committed change notifies once');
  assert.throws(() => listening.send({ runId: runIds[0], text: 'Alpha changed', to: 'worker' }, 'send-a1'),
    { code: 'E_CONFLICT' });
  assert.equal(heard, 1, 'failed tx never notifies');

  const afterProbe = capturePublic(h.makeRuns(), runIds, [receiptEventId]);
  assert.ok(afterProbe.perRun[0].inbox.items.some((item) => item.text === 'listener probe'));
  assert.notDeepEqual(afterProbe.perRun[0].snapshot.stateHash, before.perRun[0].snapshot.stateHash,
    'the probe send is a real commit (hash moved)');

  // Reopen: exact same ids, so public state must deep-equal, and the
  // read-only reopen captures must not have rewritten the raw file.
  const rawAfterProbe = fs.readFileSync(path.join(directory, 'runs.json'), 'utf8');
  const reopened = capturePublic(h.makeRuns(), runIds, [receiptEventId]);
  assert.deepEqual(reopened, afterProbe);
  assert.equal(reopened.perRun[0].snapshot.stateHash, afterProbe.perRun[0].snapshot.stateHash);
  assert.equal(reopened.perRun[1].snapshot.stateHash, afterProbe.perRun[1].snapshot.stateHash);
  assert.equal(fs.readFileSync(path.join(directory, 'runs.json'), 'utf8'), rawAfterProbe);
  assert.ok(!fs.existsSync(path.join(directory, 'runs.log')), 'file backend writes no log');
  assert.equal(h.makeRuns().runStoreSeq(), null, 'file backend has no sequence');
  assert.ok(rawBefore.length > 0);
});

test('T2 log backend: same operation sequence deep-equals the file twin (normalized ids) plus stateHash', async (t) => {
  const fileDir = tempDir(t, 'silka-runstore-t2-file-');
  const logDir = tempDir(t, 'silka-runstore-t2-log-');
  const fh = harness(fileDir, { runStore: 'file' });
  const lh = harness(logDir, { runStore: 'log' });
  const f = await scriptedSequence(fh);
  const l = await scriptedSequence(lh);
  assert.deepEqual(normalizeIds(l.out), normalizeIds(f.out));
  assert.equal(lh.makeRuns().runSnapshot({ runId: l.runIds[0] }).stateHash,
    fh.makeRuns().runSnapshot({ runId: f.runIds[0] }).stateHash);
  assert.equal(lh.makeRuns().runSnapshot({ runId: l.runIds[1] }).stateHash,
    fh.makeRuns().runSnapshot({ runId: f.runIds[1] }).stateHash);
  assert.ok(lh.makeRuns().runStoreSeq() > 0, 'log backend reports a durable seq');

  const fAfter = capturePublic(fh.makeRuns(), f.runIds, [f.receiptEventId]);
  const lAfter = capturePublic(lh.makeRuns(), l.runIds, [l.receiptEventId]);
  assert.deepEqual(normalizeIds(lAfter), normalizeIds(fAfter));

  // Env selector: SILKA_RUN_STORE=log selects log with no explicit option;
  // an explicit option wins over the env.
  const prevEnv = process.env.SILKA_RUN_STORE;
  try {
    process.env.SILKA_RUN_STORE = 'log';
    const envDir = tempDir(t, 'silka-runstore-t2-env-');
    const envRuns = harness(envDir).makeRuns();
    const opened = envRuns.open({ projectSessionId: PROJECT });
    assert.ok(envRuns.runStoreSeq() >= 1);
    assert.ok(fs.existsSync(path.join(envDir, 'runs.log')));
    assert.ok(opened.runId);
    const explicitFile = harness(envDir, { runStore: 'file' }).makeRuns();
    assert.equal(explicitFile.runStoreSeq(), null, 'explicit file option overrides env log');
  } finally {
    if (prevEnv === undefined) delete process.env.SILKA_RUN_STORE;
    else process.env.SILKA_RUN_STORE = prevEnv;
  }
});

test('T3 property: seeded random sequences replay-from-log equals live state at every reopen (200 seeds)', async (t) => {
  const expected = new Set(['E_NOT_FOUND', 'E_CONFLICT', 'E_INPUT', 'E_POLICY', 'E_STATE', 'E_SCOPE', 'E_HELD', 'E_STATUS', 'E_BUDGET_EXHAUSTED']);
  const SEEDS = 200;
  for (let iter = 0; iter < SEEDS; iter += 1) {
    const seed = 0xA4A00 + iter * 131;
    const rng = mulberry32(seed);
    const directory = tempDir(t, 'silka-runstore-t3-');
    const h = harness(directory, { runStore: 'log', nodeId: 'node-a' });
    const runsOf = [{ runId: null, nextTurn: 1, halted: false, epoch: 0, retired: false, receipts: [] }];
    let opened = 0;
    const doOpen = () => {
      const { runId } = h.makeRuns().open({ projectSessionId: PROJECT });
      runsOf.push({ runId, nextTurn: 1, halted: false, epoch: 0, retired: false, receipts: [] });
      opened += 1;
    };
    const active = () => runsOf.filter((r) => r.runId && !r.retired);
    const pick = (arr) => arr[Math.floor(rng() * arr.length)];
    // Lite live-state capture: one public snapshot read per run (hash +
    // full journal records). Every makeRuns() is a fresh instance loading
    // purely from the log, so each op already exercises replay; the
    // explicit reopen points below compare two fresh instances.
    const capture = () => {
      const runs = h.makeRuns();
      return runsOf.filter((r) => r.runId).map((r) => {
        const snapshot = runs.runSnapshot({ runId: r.runId });
        return { runId: r.runId, stateHash: snapshot.stateHash,
          includedEventIds: snapshot.includedEventIds, events: snapshot.events };
      });
    };
    const steps = 12 + Math.floor(rng() * 4);
    for (let step = 0; step < steps; step += 1) {
      const roll = rng();
      try {
        if (roll < 0.18 || active().length === 0) {
          if (opened < 4) doOpen();
        } else if (roll < 0.45) {
          const run = pick(active());
          h.makeRuns().send({ runId: run.runId, text: `seed-${seed}-msg-${step}` });
        } else if (roll < 0.65) {
          const run = pick(active());
          const sessionId = `session-${seed}-${runsOf.indexOf(run)}-${run.nextTurn}`;
          const terminal = rng() < 0.75;
          h.setSession(sessionId, terminal
            ? { turn: run.nextTurn, status: rng() < 0.7 ? 'completed' : 'failed',
              evidence: { observed: { exitCode: rng() < 0.7 ? 0 : 3 } } }
            : { turn: run.nextTurn, status: 'running' });
          const result = await h.makeRuns().observe(
            { runId: run.runId, projectSessionId: PROJECT, sessionId, turn: run.nextTurn });
          if (result.state === 'terminal') {
            run.receipts.push(result.eventId);
            run.nextTurn += 1;
          }
        } else if (roll < 0.78) {
          const withReceipts = active().filter((r) => r.receipts.length);
          if (withReceipts.length) {
            const run = pick(withReceipts);
            const eventId = pick(run.receipts);
            h.makeRuns().acceptDecision({
              runId: run.runId, eventId, commentId: 100 + step,
              draftSha256: createHash('sha256').update(`draft-${eventId}-${step}`).digest('hex'),
              criterion: `Accept ${eventId.slice(0, 8)}`,
            });
          }
        } else if (roll < 0.86) {
          const run = pick(active());
          h.makeRuns().heartbeatPresence({ projectSessionId: PROJECT, runId: run.runId,
            participantId: `worker-${Math.floor(rng() * 3)}`, role: 'editor' });
        } else if (roll < 0.93) {
          const run = pick(active());
          if (rng() < 0.5) {
            h.makeRuns().setHalted({ runId: run.runId, halted: !run.halted });
            run.halted = !run.halted;
          } else {
            h.makeRuns().setBudget({ runId: run.runId, budget: { maxTurns: 2 + Math.floor(rng() * 8) } });
            h.makeRuns().markBudgetPaused({ runId: run.runId });
          }
        } else {
          const run = pick(active());
          h.makeRuns().failoverSync({ runId: run.runId, toNodeId: 'node-b', expectedEpoch: run.epoch });
          run.epoch += 1;
          run.retired = true;
        }
      } catch (err) {
        if (!expected.has(err?.code)) throw err;
      }
      if ((step + 1) % 6 === 0) {
        const before = capture();
        const after = capture();
        assert.deepEqual(after, before, `seed ${seed} reopen at step ${step}`);
      }
    }
    const before = capture();
    const recovered = recoverLogState(directory);
    const runsKnown = runsOf.filter((r) => r.runId);
    assert.equal(Object.keys(recovered.state.runs).length, runsKnown.length, `seed ${seed} run count`);
    // Replay-from-log raw state must match the live public snapshots exactly.
    for (const snap of before) {
      assert.deepEqual(recovered.state.runs[snap.runId].events, snap.includedEventIds,
        `seed ${seed} replayed journal order`);
      for (const record of snap.events) {
        assert.deepEqual(recovered.state.events[record.view.eventId], record,
          `seed ${seed} replayed event record`);
      }
    }
    const after = capture();
    assert.deepEqual(after, before, `seed ${seed} final reopen`);
    assert.ok(recovered.seq >= runsKnown.length, `seed ${seed} seq advanced`);
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('T4 kill fault injection: SIGKILLed log writer loses nothing acknowledged (12 trials)', async (t) => {
  const childDir = tempDir(t, 'silka-runstore-t4-child-');
  const childScript = path.join(childDir, 'writer.mjs');
  const storeModule = new URL('../src/silka/persistent-runs.mjs', import.meta.url).href;
  fs.writeFileSync(childScript, `
import fs from 'node:fs';
const [directory, ackFile, moduleUrl, project, sessionId] = process.argv.slice(2);
const { createPersistentRuns } = await import(moduleUrl);
const runs = createPersistentRuns({
  directory, actor: 'kill-actor', runStore: 'log',
  authorize(id) { if (id !== project) throw Object.assign(new Error('x'), { code: 'E_NOT_FOUND' }); },
  async observe() { return { sessionId, turn: 1, status: 'running' }; },
});
const { runId } = runs.open({ projectSessionId: project }, 'kill-open');
// One record per committed transaction by design (genesis rides along with
// the first commit at seq 0+1), so the ack seq is open=1, send n = n+1.
// The parent independently verifies this mapping against recovered.seq.
fs.appendFileSync(ackFile, JSON.stringify({ seq: runs.runStoreSeq(), runId, n: 0 }) + '\\n');
let n = 0;
while (true) {
  n += 1;
  runs.send({ runId, text: 'kill-msg-' + n });
  fs.appendFileSync(ackFile, JSON.stringify({ seq: n + 1, runId, n }) + '\\n');
  await new Promise((resolve) => setTimeout(resolve, 50));
}
`);
  const rng = mulberry32(0xC111);
  const TRIALS = 12;
  for (let trial = 0; trial < TRIALS; trial += 1) {
    const root = tempDir(t, 'silka-runstore-t4-');
    const storeDir = path.join(root, 'store');
    const ackFile = path.join(root, 'acks.jsonl');
    const child = spawn(process.execPath,
      [childScript, storeDir, ackFile, storeModule, PROJECT, SESSION_A],
      { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    const exited = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
    // Wait for the child's first durable ack (process startup + store import
    // can exceed the kill delay), then kill after a seeded additional delay.
    const startedAt = Date.now();
    while (!fs.existsSync(ackFile) || fs.statSync(ackFile).size === 0) {
      if (Date.now() - startedAt > 10000) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    const delay = 30 + Math.floor(rng() * 650);
    await new Promise((resolve) => setTimeout(resolve, delay));
    child.kill('SIGKILL');
    await exited;

    const acks = fs.existsSync(ackFile)
      ? fs.readFileSync(ackFile, 'utf8').split('\n').filter(Boolean)
        .flatMap((line) => { try { return [JSON.parse(line)]; } catch { return []; } })
      : [];
    assert.ok(acks.length >= 1, `trial ${trial}: at least the open ack (${stderr})`);
    const lastAck = acks[acks.length - 1];

    const recovered = recoverLogState(storeDir);
    assert.ok(recovered.seq >= lastAck.seq,
      `trial ${trial}: reopened seq ${recovered.seq} >= acked seq ${lastAck.seq}`);
    const runs = createPersistentRuns({
      directory: storeDir, actor: 'kill-actor', runStore: 'log',
      authorize(id) { if (id !== PROJECT) throw Object.assign(new Error('x'), { code: 'E_NOT_FOUND' }); },
      async observe() { return { sessionId: SESSION_A, turn: 1, status: 'running' }; },
    });
    const texts = runs.inbox({ runId: lastAck.runId, limit: 10000 }).items
      .filter((item) => item.source === 'participant').map((item) => item.text);
    const expectedTexts = Array.from({ length: recovered.seq - 1 }, (_, i) => `kill-msg-${i + 1}`);
    assert.deepEqual(texts, expectedTexts,
      `trial ${trial}: reopened state is exactly the durable prefix (acks=${lastAck.n}, texts=${texts.length})`);
    assert.ok(texts.length === lastAck.n || texts.length === lastAck.n + 1,
      `trial ${trial}: at most one durable-but-unacked commit past the ack file`);
  }
});

test('T5 torn tail: truncating mid last record drops only that record', async (t) => {
  const directory = tempDir(t, 'silka-runstore-t5-');
  const h = harness(directory, { runStore: 'log' });
  const runs = h.makeRuns();
  const { runId } = runs.open({ projectSessionId: PROJECT });
  runs.send({ runId, text: 'one' });
  runs.send({ runId, text: 'two' });
  const beforeLast = recoverLogState(directory);
  runs.send({ runId, text: 'three-is-torn' });
  const logFile = path.join(directory, 'runs.log');
  const frames = parseFrames(fs.readFileSync(logFile));
  const last = frames[frames.length - 1];
  const cut = last.offset + Math.floor(last.total / 2);
  fs.truncateSync(logFile, cut);

  const recovered = recoverLogState(directory);
  assert.equal(recovered.seq, beforeLast.seq, 'torn record seq dropped');
  assert.deepEqual(recovered.state, beforeLast.state);
  assert.equal(fs.statSync(logFile).size, last.offset, 'log truncated to last good offset');
});

test('T6 compaction: tiny threshold snapshots, shrinks log, crash after snapshot rename recovers', async (t) => {
  const text = (i) => `compact-${i}-` + 'x'.repeat(90);
  const _doSends = (runs, runId, count) => {
    for (let i = 0; i < count; i += 1) runs.send({ runId, text: text(i) });
  };

  // --- shrink + twin equality + reopen equality
  const compactDir = tempDir(t, 'silka-runstore-t6-');
  const ch = harness(compactDir, { runStore: { backend: 'log', compactionThresholdBytes: 1024 } });
  const twinDir = tempDir(t, 'silka-runstore-t6-twin-');
  const th = harness(twinDir, { runStore: { backend: 'log', compactionThresholdBytes: 64 * 1024 * 1024 } });
  const cRunId = ch.makeRuns().open({ projectSessionId: PROJECT }).runId;
  const tRunId = th.makeRuns().open({ projectSessionId: PROJECT }).runId;
  const logFile = path.join(compactDir, 'runs.log');
  const snapshotFile = path.join(compactDir, 'runs.snapshot.json');
  let shrank = false;
  for (let i = 0; i < 14 && !shrank; i += 1) {
    const sizeBefore = fs.existsSync(logFile) ? fs.statSync(logFile).size : 0;
    ch.makeRuns().send({ runId: cRunId, text: text(i) });
    th.makeRuns().send({ runId: tRunId, text: text(i) });
    if (fs.existsSync(snapshotFile)) {
      const sizeAfter = fs.statSync(logFile).size;
      if (sizeAfter < sizeBefore) shrank = true;
    }
  }
  for (let i = 0; i < 4; i += 1) {
    ch.makeRuns().send({ runId: cRunId, text: `post-compact-${i}` });
    th.makeRuns().send({ runId: tRunId, text: `post-compact-${i}` });
  }
  assert.ok(fs.existsSync(snapshotFile), 'snapshot exists after threshold');
  assert.ok(shrank, 'log shrank at compaction versus pre-compaction size');
  const cBefore = capturePublic(ch.makeRuns(), [cRunId]);
  assert.deepEqual(normalizeIds(capturePublic(th.makeRuns(), [tRunId])), normalizeIds(cBefore));
  assert.deepEqual(capturePublic(ch.makeRuns(), [cRunId]), cBefore, 'reopen equals pre-reopen state');
  assert.equal(ch.makeRuns().runSnapshot({ runId: cRunId }).stateHash,
    th.makeRuns().runSnapshot({ runId: tRunId }).stateHash);

  // --- crash after snapshot rename, before log replacement (failpoint hook)
  const crashDir = tempDir(t, 'silka-runstore-t6-crash-');
  const crashTwinDir = tempDir(t, 'silka-runstore-t6-crash-twin-');
  let crashArmed = false;
  const hook = (step) => {
    if (crashArmed && step === 'afterSnapshotRename') {
      throw Object.assign(new Error('simulated crash after snapshot rename'), { code: 'E_CRASH_SIM' });
    }
  };
  const kh = harness(crashDir, { runStore: { backend: 'log', compactionThresholdBytes: 512, onCompactionStep: hook } });
  const kth = harness(crashTwinDir, { runStore: 'log' });
  const kRunId = kh.makeRuns().open({ projectSessionId: PROJECT }).runId;
  const ktRunId = kth.makeRuns().open({ projectSessionId: PROJECT }).runId;
  let attempted = 0;
  let crashed = false;
  for (let i = 0; i < 14; i += 1) {
    attempted += 1;
    if (i === 3) crashArmed = true;
    try {
      kh.makeRuns().send({ runId: kRunId, text: text(i) });
    } catch (err) {
      assert.equal(err?.code, 'E_CRASH_SIM');
      crashed = true;
      break;
    }
  }
  assert.ok(crashed, 'failpoint fired during compaction');
  for (let i = 0; i < attempted; i += 1) kth.makeRuns().send({ runId: ktRunId, text: text(i) });
  assert.ok(fs.existsSync(path.join(crashDir, 'runs.snapshot.json')), 'snapshot rename landed');
  assert.ok(fs.statSync(path.join(crashDir, 'runs.log')).size > 0,
    'log replacement had not happened at the crash point');

  const recoveredHarness = harness(crashDir, { runStore: 'log' });
  const recovered = capturePublic(recoveredHarness.makeRuns(), [kRunId]);
  assert.deepEqual(normalizeIds(recovered), normalizeIds(capturePublic(kth.makeRuns(), [ktRunId])),
    'post-crash recovery converges to the twin state');
  recoveredHarness.makeRuns().send({ runId: kRunId, text: 'after-crash' });
  kth.makeRuns().send({ runId: ktRunId, text: 'after-crash' });
  assert.deepEqual(normalizeIds(capturePublic(recoveredHarness.makeRuns(), [kRunId])),
    normalizeIds(capturePublic(kth.makeRuns(), [ktRunId])),
    'recovered store keeps committing identically');
});

test('T7 genesis migration: preexisting runs.json opens under log with state preserved and json untouched', async (t) => {
  const directory = tempDir(t, 'silka-runstore-t7-');
  const fh = harness(directory, { runStore: 'file' });
  const { runIds, receiptEventId } = await scriptedSequence(fh);
  const jsonBefore = fs.readFileSync(path.join(directory, 'runs.json'));
  const publicBefore = capturePublic(fh.makeRuns(), runIds, [receiptEventId]);

  const lh = harness(directory, { runStore: 'log' });
  const publicAfter = capturePublic(lh.makeRuns(), runIds, [receiptEventId]);
  assert.deepEqual(publicAfter, publicBefore, 'genesis import preserves public state exactly');
  lh.makeRuns().send({ runId: runIds[0], text: 'after genesis' });
  assert.ok(fs.readFileSync(path.join(directory, 'runs.json')).equals(jsonBefore),
    'runs.json bytes untouched by the log backend');

  const frames = parseFrames(fs.readFileSync(path.join(directory, 'runs.log')));
  assert.equal(frames[0].payload.kind, 'genesis');
  assert.equal(frames[0].payload.seq, 0);
  assert.deepEqual(frames[0].payload.state, JSON.parse(jsonBefore.toString('utf8')));
  assert.equal(lh.makeRuns().runStoreSeq(), 1, 'first log commit after genesis is seq 1');
});

test('T8 mid-log corruption: flipped byte in a non-last record fails closed typed, file untouched', async (t) => {
  const directory = tempDir(t, 'silka-runstore-t8-');
  const h = harness(directory, { runStore: 'log' });
  const runs = h.makeRuns();
  const { runId } = runs.open({ projectSessionId: PROJECT });
  runs.send({ runId, text: 'first' });
  runs.send({ runId, text: 'second-record-corrupted' });
  runs.send({ runId, text: 'third' });
  runs.send({ runId, text: 'fourth-last' });
  const logFile = path.join(directory, 'runs.log');
  const buf = fs.readFileSync(logFile);
  const frames = parseFrames(buf);
  assert.ok(frames.length >= 4, 'genesis plus at least three records');
  const victim = frames[2];
  buf[victim.offset + 36 + 4] ^= 0xff;
  fs.writeFileSync(logFile, buf);
  const corruptedBytes = fs.readFileSync(logFile);

  let caught;
  try {
    h.makeRuns().listSchedulerRuns({ projectSessionId: PROJECT });
  } catch (err) { caught = err; }
  assert.ok(caught, 'open fails');
  assert.equal(caught.code, 'E_STATE');
  assert.equal(caught.offset, victim.offset, 'typed error names the corrupt offset');
  assert.match(caught.message, new RegExp(`offset ${victim.offset}`));
  assert.ok(fs.readFileSync(logFile).equals(corruptedBytes),
    'failed recovery leaves the log untouched (no silent truncation of acknowledged history)');
  assert.throws(() => recoverLogState(directory), { code: 'E_STATE' });
});

// --- TRIAGE-A4B: validated cache, incremental replay, log-backend wake ---
// T9-T12 exercise the per-instance validated cache (run-store.mjs):
// cache hits must never serve stale state after another instance or
// process appends, and cache-on must be indistinguishable from
// cache-off (forced full replay) on the same seeded sequences.

const participantTexts = (runs, runId) => runs.inbox({ runId, limit: 1000 }).items
  .filter((item) => item.source === 'participant').map((item) => item.text);

test('T9 cache validation: a second instance append is picked up by the cached instance, never stale', async (t) => {
  const directory = tempDir(t, 'silka-runstore-t9-');
  const h = harness(directory, { runStore: 'log' });
  const a = h.makeRuns();
  const b = h.makeRuns();
  const { runId } = a.open({ projectSessionId: PROJECT });
  a.send({ runId, text: 'a-one' });
  assert.ok(participantTexts(a, runId).includes('a-one'), 'A cache warmed by its own commit and read');

  b.send({ runId, text: 'b-one' });
  assert.deepEqual(participantTexts(a, runId), ['a-one', 'b-one'],
    'A incremental-replays B append instead of serving its cache stale');

  a.send({ runId, text: 'a-two' });
  assert.deepEqual(participantTexts(b, runId), ['a-one', 'b-one', 'a-two'],
    'B incremental-replays A append built on top of B single commit');

  b.send({ runId, text: 'b-two' });
  assert.deepEqual(participantTexts(a, runId), ['a-one', 'b-one', 'a-two', 'b-two']);
  assert.deepEqual(capturePublic(a, [runId]), capturePublic(b, [runId]),
    'both instances converge to identical public state');
  assert.deepEqual(capturePublic(h.makeRuns(), [runId]), capturePublic(a, [runId]),
    'a fresh full-replay instance equals the cached-instance view');
});

test('T10 alternating two-process commits converge (cooperative child, validated cache both sides)', async (t) => {
  const root = tempDir(t, 'silka-runstore-t10-');
  const storeDir = path.join(root, 'store');
  const h = harness(storeDir, { runStore: 'log' });
  const parent = h.makeRuns();
  const { runId } = parent.open({ projectSessionId: PROJECT });
  parent.send({ runId, text: 'parent-0' });

  const childScript = path.join(root, 'child.mjs');
  fs.writeFileSync(childScript, [
    `import fs from 'node:fs';`,
    `import path from 'node:path';`,
    `const [storeDir, turnDir, runId, moduleUrl, project, countRaw] = process.argv.slice(2);`,
    `const count = Number(countRaw);`,
    `const { createPersistentRuns } = await import(moduleUrl);`,
    `const runs = createPersistentRuns({`,
    `  directory: storeDir, actor: 't10-child', runStore: 'log',`,
    `  authorize(id) { if (id !== project) throw Object.assign(new Error('x'), { code: 'E_NOT_FOUND' }); },`,
    `  async observe() { return { sessionId: 't10-child-session', turn: 1, status: 'running' }; },`,
    `});`,
    `const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));`,
    `for (let n = 1; n <= count; n += 1) {`,
    `  while (!fs.existsSync(path.join(turnDir, 'turn-' + n + '.txt'))) await sleep(20);`,
    `  runs.send({ runId, text: 'child-' + n });`,
    `  fs.writeFileSync(path.join(turnDir, 'done-' + n + '.txt'), String(runs.runStoreSeq()));`,
    `}`,
  ].join('\n'));

  const ROUNDS = 6;
  const child = spawn(process.execPath,
    [childScript, storeDir, root, runId, new URL('../src/silka/persistent-runs.mjs', import.meta.url).href, PROJECT, String(ROUNDS)],
    { stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const exited = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
  const waitForFile = async (file, label) => {
    const startedAt = Date.now();
    while (!fs.existsSync(file)) {
      if (Date.now() - startedAt > 20000) assert.fail(`timeout waiting for ${label}: ${stderr}`);
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  };

  const expected = ['parent-0'];
  for (let n = 1; n <= ROUNDS; n += 1) {
    parent.send({ runId, text: `parent-${n}` });
    expected.push(`parent-${n}`);
    fs.writeFileSync(path.join(root, `turn-${n}.txt`), 'go');
    await waitForFile(path.join(root, `done-${n}.txt`), `child turn ${n}`);
    const childSeq = Number(fs.readFileSync(path.join(root, `done-${n}.txt`), 'utf8'));
    assert.ok(Number.isSafeInteger(childSeq) && childSeq > 0, `child acked a durable seq at round ${n}`);
    expected.push(`child-${n}`);
    assert.deepEqual(participantTexts(parent, runId), [...expected],
      `round ${n}: parent cached instance converges with the child process append`);
  }
  const exit = await Promise.race([
    exited,
    new Promise((resolve) => setTimeout(() => resolve('timeout'), 20000)),
  ]);
  assert.equal(exit.code, 0, `child writer failed: ${stderr} (${JSON.stringify(exit)})`);
  assert.deepEqual(participantTexts(parent, runId), expected);
  assert.deepEqual(capturePublic(h.makeRuns(), [runId]), capturePublic(parent, [runId]),
    'fresh full replay equals the alternating-process state');
});

test('T11 cache on vs cache off twins: seeded sequences converge to identical state (24 seeds)', async (t) => {
  const expected = new Set(['E_NOT_FOUND', 'E_CONFLICT', 'E_INPUT', 'E_POLICY', 'E_STATE', 'E_SCOPE', 'E_HELD', 'E_STATUS', 'E_BUDGET_EXHAUSTED']);
  async function runSeeded(seed, { cacheEnabled, directory }) {
    const sessions = new Map();
    const make = () => createPersistentRuns({
      directory, actor: 'fixture-actor', now: () => FIXED_NOW,
      runStore: { backend: 'log', cache: cacheEnabled }, nodeId: 'node-a',
      authorize(id) { if (id !== PROJECT) throw Object.assign(new Error('unavailable'), { code: 'E_NOT_FOUND' }); },
      async observe(_projectId, sessionId) {
        const found = sessions.get(sessionId);
        if (!found) return { sessionId, turn: 1, status: 'running' };
        return { sessionId, ...found };
      },
    });
    // Cache-on twin: one long-lived instance (hits + incremental across
    // its own commits). Cache-off twin: fresh instance AND cache:false
    // (full replay on every transaction).
    const shared = cacheEnabled ? make() : null;
    const get = () => shared ?? make();
    const rng = mulberry32(seed);
    const runsOf = [{ runId: null, nextTurn: 1, halted: false, epoch: 0, retired: false, receipts: [] }];
    let opened = 0;
    const pick = (arr) => arr[Math.floor(rng() * arr.length)];
    const active = () => runsOf.filter((r) => r.runId && !r.retired);
    const captures = [];
    const capture = () => {
      const snap = runsOf.filter((r) => r.runId).map((r) => {
        const snapshot = get().runSnapshot({ runId: r.runId });
        return { runId: r.runId, stateHash: snapshot.stateHash,
          includedEventIds: snapshot.includedEventIds, events: snapshot.events };
      });
      captures.push(snap);
      return snap;
    };
    const steps = 12 + Math.floor(rng() * 4);
    for (let step = 0; step < steps; step += 1) {
      const roll = rng();
      try {
        if (roll < 0.18 || active().length === 0) {
          if (opened < 4) {
            const { runId } = get().open({ projectSessionId: PROJECT });
            runsOf.push({ runId, nextTurn: 1, halted: false, epoch: 0, retired: false, receipts: [] });
            opened += 1;
          }
        } else if (roll < 0.45) {
          const run = pick(active());
          get().send({ runId: run.runId, text: `seed-${seed}-msg-${step}` });
        } else if (roll < 0.65) {
          const run = pick(active());
          const sessionId = `session-${seed}-${runsOf.indexOf(run)}-${run.nextTurn}`;
          const terminal = rng() < 0.75;
          sessions.set(sessionId, terminal
            ? { turn: run.nextTurn, status: rng() < 0.7 ? 'completed' : 'failed',
              evidence: { observed: { exitCode: rng() < 0.7 ? 0 : 3 } } }
            : { turn: run.nextTurn, status: 'running' });
          const result = await get().observe(
            { runId: run.runId, projectSessionId: PROJECT, sessionId, turn: run.nextTurn });
          if (result.state === 'terminal') {
            run.receipts.push(result.eventId);
            run.nextTurn += 1;
          }
        } else if (roll < 0.78) {
          const withReceipts = active().filter((r) => r.receipts.length);
          if (withReceipts.length) {
            const run = pick(withReceipts);
            const eventId = pick(run.receipts);
            get().acceptDecision({
              runId: run.runId, eventId, commentId: 100 + step,
              // Draft/criterion must not embed the per-twin random eventId,
              // or the twins legitimately hold different decision records.
              draftSha256: createHash('sha256').update(`draft-${seed}-${runsOf.indexOf(run)}-${step}`).digest('hex'),
              criterion: `Accept seed ${seed} step ${step}`,
            });
          }
        } else if (roll < 0.86) {
          const run = pick(active());
          get().heartbeatPresence({ projectSessionId: PROJECT, runId: run.runId,
            participantId: `worker-${Math.floor(rng() * 3)}`, role: 'editor' });
        } else if (roll < 0.93) {
          const run = pick(active());
          if (rng() < 0.5) {
            get().setHalted({ runId: run.runId, halted: !run.halted });
            run.halted = !run.halted;
          } else {
            get().setBudget({ runId: run.runId, budget: { maxTurns: 2 + Math.floor(rng() * 8) } });
            get().markBudgetPaused({ runId: run.runId });
          }
        } else {
          const run = pick(active());
          get().failoverSync({ runId: run.runId, toNodeId: 'node-b', expectedEpoch: run.epoch });
          run.epoch += 1;
          run.retired = true;
        }
      } catch (err) {
        if (!expected.has(err?.code)) throw err;
      }
      if ((step + 1) % 6 === 0) capture();
    }
    capture();
    return captures;
  }

  const SEEDS = 24;
  for (let iter = 0; iter < SEEDS; iter += 1) {
    const seed = 0xB1100 + iter * 131;
    const onDir = tempDir(t, 'silka-runstore-t11-on-');
    const offDir = tempDir(t, 'silka-runstore-t11-off-');
    const on = await runSeeded(seed, { cacheEnabled: true, directory: onDir });
    const off = await runSeeded(seed, { cacheEnabled: false, directory: offDir });
    assert.deepEqual(normalizeIds(on), normalizeIds(off),
      `seed ${seed}: cache-on captures diverge from cache-off (full replay) captures`);
    const onHashes = on[on.length - 1].map((r) => r.stateHash);
    const offHashes = off[off.length - 1].map((r) => r.stateHash);
    assert.deepEqual(onHashes, offHashes, `seed ${seed}: final stateHash per run`);
    fs.rmSync(onDir, { recursive: true, force: true });
    fs.rmSync(offDir, { recursive: true, force: true });
  }
});

test('T12 wake under log backend: store watch fires on a cross-process log append', async (t) => {
  const directory = tempDir(t, 'silka-runstore-t12-');
  const h = harness(directory, { runStore: 'log' });
  const parent = h.makeRuns();
  const { runId } = parent.open({ projectSessionId: PROJECT });
  parent.send({ runId, text: 'before-wake' });
  assert.ok(fs.existsSync(path.join(directory, 'runs.log')), 'log backend layout in place');

  const watch = createStoreWatchWake({ directory });
  t.after(() => watch.close());
  assert.equal(watch.error, null, 'store watch established');

  const childScript = path.join(directory, 'child-writer.mjs');
  fs.writeFileSync(childScript, [
    `import { createPersistentRuns } from ${JSON.stringify(new URL('../src/silka/persistent-runs.mjs', import.meta.url).href)};`,
    `const [dir, rid] = process.argv.slice(2);`,
    `const runs = createPersistentRuns({ directory: dir, actor: 't12-child', runStore: 'log',`,
    `  authorize: () => {},`,
    `  async observe() { return { sessionId: 't12-session', turn: 1, status: 'running' }; } });`,
    `runs.send({ runId: rid, text: 'wake-child-msg' });`,
  ].join('\n'));

  await new Promise((resolve) => setTimeout(resolve, 100)); // let fs.watch settle
  const wakePromise = watch.wake.wait({ timeoutMs: 15000 });
  const child = spawn(process.execPath, [childScript, directory, runId], { stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const exit = await Promise.race([
    new Promise((resolve) => child.once('exit', (code) => resolve(code))),
    new Promise((resolve) => setTimeout(() => resolve('timeout'), 20000)),
  ]);
  assert.equal(exit, 0, `child writer failed: ${stderr}`);
  const kind = await wakePromise;
  assert.equal(kind, 'event', 'fs.watch on runs.log woke the gate (not the fallback)');
  assert.ok(participantTexts(parent, runId).includes('wake-child-msg'),
    'parent cached instance incremental-replays the child append after wake');
  watch.close();
});
