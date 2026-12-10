// RACK-WEB-DASHBOARD (§7.12 web slice): static HTML generated verbatim from
// rackSnapshot + optional loopback serve. Temp stores + fakes only; any
// server binds 127.0.0.1 ephemeral and is closed by the test.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createPersistentRuns } from '../src/silka/persistent-runs.mjs';
import { callFromRuns } from '../src/silka/mission-supervisor.mjs';
import { parseRackArgs, rackSnapshot, runRackCommand } from '../src/silka/rack-view.mjs';
import { createRackDashboardServer, rackDashboardHtml } from '../src/silka/rack-dashboard.mjs';

const projectA = '00000000-0000-4000-8000-000000000001';
const runWaiting = '00000000-0000-4000-8000-0000000000a1';
const runPaused = '00000000-0000-4000-8000-0000000000b1';
const ev = (n) => `00000000-0000-4000-8000-0000000001${String(n).padStart(2, '0')}`;
const sha = (v) => createHash('sha256').update(v).digest('hex');
const T0 = Date.parse('2026-01-01T00:00:00.000Z');
const iso = (ms) => new Date(ms).toISOString();
const at = (offsetMs) => iso(T0 + offsetMs);

function receiptFull(over = {}) {
  return {
    status: 'completed', execution: 'exited', exitCode: 0,
    binding: { adapter: 'agent-rack', sessionId: 'sess-1', turn: 1 },
    ...over,
  };
}
function runtimeRecord(eventId, atIso, over = {}) {
  const full = receiptFull(over);
  return {
    at: atIso,
    view: {
      eventId, source: 'runtime', text: 'Terminal status in Rack: completed',
      receipt: { execution: full.execution, exitCode: full.exitCode, verification: 'not_verified' },
    },
    receipt: full,
  };
}

async function fixtureSnapshot() {
  const waiting = {
    runId: runWaiting, projectSessionId: projectA, priority: 5,
    schedulerState: { lastAdvancedAt: at(60_000), readySince: at(120_000) },
    checkpointCount: 3, createdAt: at(0),
    budget: { maxTurns: 10, maxTokensReported: 100 },
    events: [runtimeRecord(ev(11), at(60_000))],
    followups: [{ id: 'dot-1', runId: runWaiting, eventId: ev(90) }],
    participants: [{ participantId: 'alice', effectiveParticipantId: 'alice', role: null, lastSeenAt: at(240_000) }],
    grants: [{ participantId: 'alice', role: 'coordinator' }],
    holder: { holderId: null, holderSince: null, live: false },
    halted: false,
  };
  const paused = {
    runId: runPaused, projectSessionId: projectA, priority: 9,
    checkpointCount: 2, createdAt: at(0),
    budget: { maxTurns: 2 },
    events: [runtimeRecord(ev(31), at(45_000), { binding: { adapter: 'agent-rack', sessionId: 'sess-p', turn: 2 } })],
  };
  return rackSnapshot({
    runs: [waiting, paused],
    now: () => T0 + 300_000,
    telemetryEvents: [
      { name: 'supervisor.pass', ts: at(60_000), runId: runWaiting, durationMs: 5, outcome: 'waiting-decision' },
    ],
  });
}

test('T1 render: both missions, state chips, tokens unmeasurable never 0, no external refs', async () => {
  const snapshot = await fixtureSnapshot();
  assert.equal(snapshot.missions.length, 2);
  const html = rackDashboardHtml(snapshot);
  assert.ok(html.includes(runWaiting), 'full waiting runId present');
  assert.ok(html.includes(runPaused), 'full paused runId present');
  assert.ok(html.includes('waiting-decision'));
  assert.ok(html.includes('paused-budget'));
  assert.ok(html.includes(snapshot.generatedAt));
  assert.ok(html.includes('unmeasurable'), 'null tokens rendered unmeasurable');
  assert.doesNotMatch(html, /0 tokens/i);
  assert.ok(html.includes('<td class="tokens">unmeasurable</td>'), 'token cell is unmeasurable');
  assert.doesNotMatch(html, /<td class="tokens">0/);
  assert.ok(html.includes('alice'));
  assert.ok(html.includes(ev(11)), 'last receipt id present');
  // traces section from the same snapshot
  assert.match(html, /traces/i, 'traces section present');
  assert.ok(html.includes('supervisor'), 'cost-by-category present');
  // self-contained: no scripts, no external refs, no src/href attributes
  assert.doesNotMatch(html, /<script/i);
  assert.doesNotMatch(html, /https?:\/\//i);
  assert.doesNotMatch(html, /\bsrc\s*=/i);
  assert.doesNotMatch(html, /\bhref\s*=/i);
  assert.doesNotMatch(html, /<link/i);
  assert.doesNotMatch(html, /undefined/);
});

test('T1b escaping: malicious project/participant/session strings are escaped, never raw', () => {
  const snapshot = {
    generatedAt: at(300_000),
    totals: { missions: 1, activeWorkers: 0, errors: 0, halted: 0 },
    missions: [{
      runId: runWaiting,
      projectSessionId: projectA,
      projectName: '<script>alert(1)</script>',
      state: 'waiting-decision',
      priority: 1, effectivePriority: 1,
      holderId: '<script>alert(2)</script>',
      participants: [{ participantId: '<script>alert(3)</script>', role: '<b>coord</b>', lastSeenAgoMs: 1000 }],
      checkpoints: { settled: 1, total: null },
      receipts: [{ eventId: ev(11), sessionId: '<script>alert(4)</script>', turn: 1, status: 'completed', execution: 'exited', exitCode: 0 }],
      budget: {
        budget: {}, dimensions: {
          turns: { limit: 10, spent: 1, state: 'within' },
          wall: { limit: null, spent: 5000, state: 'unconfigured' },
          tokens: { limit: 100, spent: null, state: 'unmeasurable' },
        },
        exhausted: false, exhaustReason: null, paused: false, pause: null,
      },
      spend: { turns: 1, wallMs: 5000, tokensReported: null, tokensState: 'unmeasurable', receipts: 1, reportedReceipts: 0 },
      pendingFollowups: 2,
      halted: false,
      lastActivityAt: at(60_000),
    }],
    traces: [{
      runId: runWaiting,
      span: { startedAt: at(0), endedAt: at(60_000), totalMs: 60000 },
      steps: 1, errors: 0,
      costMsByCategory: { run: 0, publish: 0, supervisor: 5, watch: 0, other: 0 },
      firstError: null,
    }],
  };
  const html = rackDashboardHtml(snapshot, { title: '<script>alert(5)</script>' });
  assert.doesNotMatch(html, /<script/i, 'no raw script tag from any fixture field');
  assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'), 'projectName escaped');
  assert.ok(html.includes('&lt;script&gt;alert(3)&lt;/script&gt;'), 'participant escaped');
  assert.ok(html.includes('&lt;script&gt;alert(4)&lt;/script&gt;'), 'sessionId escaped');
  assert.doesNotMatch(html, /\bsrc\s*=/i);
  assert.doesNotMatch(html, /https?:\/\//i);
  // checkpoint total null stays an em dash, never invented/null text
  assert.ok(html.includes('1/—'), 'null checkpoint total rendered as dash');
  assert.doesNotMatch(html, /null/);
  assert.doesNotMatch(html, /0 tokens/i);
  assert.ok(html.includes('unmeasurable'));
});

test('T2 determinism: same snapshot byte-identical; generatedAt comes from snapshot', async () => {
  const snapshot = await fixtureSnapshot();
  const a = rackDashboardHtml(snapshot);
  const b = rackDashboardHtml(snapshot);
  assert.equal(sha(a), sha(b));
  const later = { ...snapshot, generatedAt: at(999_000) };
  const c = rackDashboardHtml(later);
  assert.notEqual(sha(a), sha(c));
  assert.ok(c.includes(at(999_000)));
  // refreshMs: meta refresh only, no script; absent by default
  assert.doesNotMatch(a, /http-equiv="refresh"/);
  const refreshing = rackDashboardHtml(snapshot, { refreshMs: 5000 });
  assert.ok(refreshing.includes('<meta http-equiv="refresh" content="5">'));
  assert.doesNotMatch(refreshing, /<script/i);
  assert.throws(() => rackDashboardHtml(snapshot, { refreshMs: 0 }), (e) => e.code === 'E_INPUT');
  assert.throws(() => rackDashboardHtml(snapshot, { refreshMs: -1 }), (e) => e.code === 'E_INPUT');
});

test('T3 serve: fresh snapshot per GET, healthz, snapshot.json, 404/405 typed, close frees port, non-loopback refused', async (t) => {
  let current = await fixtureSnapshot();
  const server = createRackDashboardServer({
    snapshot: async () => current,
    // host/port defaults exercise loopback+ephemeral; no fixed port in tests
  });
  t.after(async () => { await server.close().catch(() => {}); });
  await server.listen();
  assert.ok(server.port > 0);
  const base = `http://127.0.0.1:${server.port}`;

  const home = await fetch(`${base}/`);
  assert.equal(home.status, 200);
  assert.match(home.headers.get('content-type') ?? '', /text\/html/);
  const homeText = await home.text();
  assert.ok(homeText.includes(runWaiting));

  const health = await fetch(`${base}/healthz`);
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { ok: true });

  const snapRes = await fetch(`${base}/snapshot.json`);
  assert.equal(snapRes.status, 200);
  assert.deepEqual(await snapRes.json(), JSON.parse(JSON.stringify(current)));

  // freshness: mutate the source, next GET reflects it (no snapshot caching)
  current = { ...current, generatedAt: at(424_242) };
  const home2 = await (await fetch(`${base}/`)).text();
  assert.ok(home2.includes(at(424_242)), 'regenerated per request');

  const unknown = await fetch(`${base}/nope`);
  assert.equal(unknown.status, 404);
  const unknownBody = await unknown.json();
  assert.equal(unknownBody.error.code, 'E_NOT_FOUND');

  const post = await fetch(`${base}/`, { method: 'POST' });
  assert.equal(post.status, 405);
  const postBody = await post.json();
  assert.equal(typeof postBody.error.code, 'string');

  await server.close();
  // port freed: a fresh connection is refused (bounded wait; Windows may reset)
  await assert.rejects(
    fetch(`${base}/healthz`, { signal: AbortSignal.timeout(3000) }),
  );

  // non-loopback bind refused at construction, typed E_POLICY like sync server
  assert.throws(
    () => createRackDashboardServer({ snapshot: async () => current, host: '0.0.0.0' }),
    (e) => e.code === 'E_POLICY',
  );
  assert.throws(
    () => createRackDashboardServer({ snapshot: async () => current, host: '192.0.2.10' }),
    (e) => e.code === 'E_POLICY',
  );
});

function cliFixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-rack-web-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const target = { projectSessionId: projectA, repo: 'fixture/repo', pr: 11, wakeOnMessages: true };
  const runs = createPersistentRuns({
    directory: path.join(directory, 'runs'), completionTarget: target, actor: 'fixture',
    authorize: (id) => assert.equal(id, projectA),
  });
  const { runId } = runs.open({ projectSessionId: projectA, priority: 3 });
  const profile = path.join(directory, 'profile.json');
  fs.writeFileSync(profile, JSON.stringify({
    persistentRuns: true,
    runCompletion: target,
    missions: [{ runId, checkpoints: [{ task: 'x', acceptance: 'y' }] }],
  }));
  const lines = [];
  const deps = {
    connect: async () => ({ call: callFromRuns(runs), close: async () => {} }),
    print: (line) => lines.push(line),
    log: () => {},
    now: () => T0 + 60_000,
  };
  return { directory, runs, runId, profile, deps, lines };
}

test('T3b CLI --html writes static dashboard; parse rules for serve/html/port', async (t) => {
  const f = cliFixture(t);
  const outFile = path.join(f.directory, 'rack.html');
  const result = await runRackCommand(['--config', f.profile, '--html', outFile], f.deps);
  assert.equal(result.htmlFile, outFile);
  const written = fs.readFileSync(outFile, 'utf8');
  assert.ok(written.includes(f.runId));
  assert.ok(written.includes(iso(T0 + 60_000)), 'generatedAt from snapshot clock');

  const parsedServe = parseRackArgs(['serve', '--config', f.profile, '--port', '0', '--interval', '5000']);
  assert.equal(parsedServe.verb, 'serve');
  assert.equal(parsedServe.port, 0);
  const parsedHtml = parseRackArgs(['--config', f.profile, '--html', outFile]);
  assert.equal(parsedHtml.htmlFile, outFile);

  assert.throws(() => parseRackArgs(['--html']), /Usage: silka rack/);
  assert.throws(() => parseRackArgs(['--json', '--html', outFile]), /Usage: silka rack/);
  assert.throws(() => parseRackArgs(['--watch', '--html', outFile]), /Usage: silka rack/);
  assert.throws(() => parseRackArgs(['--port', '8000']), /Usage: silka rack/, 'port is serve-only');
  assert.throws(() => parseRackArgs(['serve', f.runId]), /Usage: silka rack/, 'serve takes no runId');
  assert.throws(() => parseRackArgs(['serve', '--html', outFile]), /Usage: silka rack/);
  assert.throws(() => parseRackArgs(['kill', f.runId, '--html', outFile]), /Usage: silka rack/);
});

test('T3c CLI serve via runRackCommand serves fresh HTML until abort, then closes', async (t) => {
  const f = cliFixture(t);
  const controller = new AbortController();
  let serveLine;
  const seen = new Promise((resolve) => { serveLine = resolve; });
  const basePrint = f.deps.print;
  f.deps.print = (line) => { basePrint(line); serveLine(line); };
  const serving = runRackCommand(
    ['serve', '--config', f.profile, '--interval', '5000'],
    { ...f.deps, abortSignal: controller.signal },
  );
  const line = await seen;
  const summary = JSON.parse(line);
  assert.equal(summary.verb, 'serve');
  assert.ok(summary.port > 0);
  const res = await fetch(`http://127.0.0.1:${summary.port}/`);
  assert.equal(res.status, 200);
  assert.ok((await res.text()).includes(f.runId));
  controller.abort();
  const result = await serving;
  assert.equal(result.verb, 'serve');
  await assert.rejects(fetch(`http://127.0.0.1:${summary.port}/healthz`, { signal: AbortSignal.timeout(3000) }));
});

test('T5 perf smoke: 50-mission render measured and printed (generous bound only)', () => {
  const missions = [];
  for (let i = 0; i < 50; i += 1) {
    missions.push({
      runId: `00000000-0000-4000-8000-00000000${String(i).padStart(4, '0')}`,
      projectSessionId: projectA,
      state: i % 2 ? 'paused-budget' : 'waiting-decision',
      priority: i, effectivePriority: i,
      participants: [{ participantId: `p${i}`, role: 'editor', lastSeenAgoMs: i * 1000 }],
      checkpoints: { settled: i % 3, total: 3 },
      receipts: [{ eventId: ev(11), sessionId: `sess-${i}`, turn: 1, status: 'completed', execution: 'exited', exitCode: 0 }],
      budget: {
        budget: {}, dimensions: {
          turns: { limit: 10, spent: 1, state: 'within' },
          wall: { limit: null, spent: 1000, state: 'unconfigured' },
          tokens: { limit: null, spent: null, state: 'unmeasurable' },
        },
        exhausted: false, exhaustReason: null, paused: false, pause: null,
      },
      spend: { turns: 1, wallMs: 1000, tokensReported: null, tokensState: 'unmeasurable', receipts: 1, reportedReceipts: 0 },
      pendingFollowups: 0,
      halted: false,
      lastActivityAt: at(i * 1000),
    });
  }
  const snapshot = {
    generatedAt: at(300_000),
    totals: { missions: 50, activeWorkers: 25, errors: 0, halted: 0 },
    missions,
    traces: missions.slice(0, 5).map((m) => ({
      runId: m.runId,
      span: { startedAt: at(0), endedAt: at(1000), totalMs: 1000 },
      steps: 2, errors: 0,
      costMsByCategory: { run: 1, publish: 0, supervisor: 2, watch: 0, other: 0 },
      firstError: null,
    })),
  };
  const times = [];
  for (let k = 0; k < 5; k += 1) {
    const start = performance.now();
    const html = rackDashboardHtml(snapshot);
    times.push(performance.now() - start);
    assert.ok(html.includes(missions[49].runId));
  }
  times.sort((a, b) => a - b);
  const median = times[Math.floor(times.length / 2)];
  console.log(`rack-dashboard 50-mission render median: ${median.toFixed(3)}ms (runs: ${times.map((x) => x.toFixed(3)).join(', ')})`);
  assert.ok(median < 2000, `median render ${median}ms under generous 2000ms sanity bound`);
});
