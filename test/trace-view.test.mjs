import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { readTelemetryJsonl } from '../src/silka/telemetry.mjs';
import {
  MAX_VISIBLE_STEPS, assembleTraces, escapeHtml, summarizeTrace, traceToHtml,
} from '../src/silka/trace.mjs';

const sha = (value) => createHash('sha256').update(value).digest('hex');
const stepNames = (trace) => trace.steps.map((s) => s.name);
const SCRIPT = fileURLToPath(new URL('../evals/perf/trace-view.mjs', import.meta.url));

// Interleaved fixture: 2 runs + 1 bare unscoped event stream, input order
// deliberately shuffled against ts order.
function interleavedFixture() {
  const at = (sec, ms = 0) => `2026-01-01T00:00:${String(sec).padStart(2, '0')}.${String(ms).padStart(3, '0')}Z`;
  return [
    // run-b publish.posted: inside BOTH overlapping passes -> parent unknown
    { name: 'publish.posted', ts: at(2), runId: 'run-b', durationMs: 5, outcome: 'posted' },
    // run-a run.sent: inside the single derivable pass -> parented to it
    { name: 'run.sent', ts: at(2), runId: 'run-a', durationMs: 10, outcome: 'created', sessionId: 'sess-a' },
    { name: 'run.sent', ts: at(8), durationMs: 2 },
    { name: 'run.delegation_reserved', ts: at(0, 250), runId: 'run-a', durationMs: 0, outcome: 'created' },
    // run-b pass B1: interval [01.000, 04.000]
    { name: 'supervisor.pass', ts: at(4), runId: 'run-b', durationMs: 3000, outcome: 'published', attributes: { action: 'publish' } },
    { name: 'run.observe_pending', ts: at(0, 500), runId: 'run-a', durationMs: 2, outcome: 'pending' },
    // run-b run.sent after all derivable passes -> root
    { name: 'run.sent', ts: at(6), runId: 'run-b', durationMs: 1 },
    { name: 'watch.fallback_pickup', ts: at(7), durationMs: 1, outcome: 'fallback' },
    // run-b run.sent: outside derivable passes, but the no-duration pass
    // ending at 05.000 might have wrapped it -> parent unknown
    { name: 'run.sent', ts: at(4, 500), runId: 'run-b', durationMs: 2 },
    // run-a pass: interval [01.000, 03.000]
    { name: 'supervisor.pass', ts: at(3), runId: 'run-a', durationMs: 2000, outcome: 'waiting-worker', attributes: { action: 'delegate', state: 'waiting-worker' } },
    { name: 'supervisor.pass', ts: at(5), runId: 'run-b', outcome: 'error', errorCode: 'E_RUNTIME' },
    // run-b pass B2: interval [01.000, 03.000] (overlaps B1)
    { name: 'supervisor.pass', ts: at(3), runId: 'run-b', durationMs: 2000, outcome: 'waiting-worker' },
  ];
}

test('T1: interleaved 2 runs + unscoped assemble into 3 ordered traces with honest parentage', () => {
  const traces = assembleTraces(interleavedFixture());
  assert.equal(traces.length, 3);
  assert.deepEqual(traces.map((t) => t.runId), ['run-a', 'run-b', null]);
  assert.deepEqual(traces.map((t) => t.bucketKey), ['run:run-a', 'run:run-b', 'unscoped']);

  const [a, b, unscoped] = traces;
  // causal (ts) order inside each trace, regardless of input order
  assert.deepEqual(stepNames(a), [
    'run.delegation_reserved', 'run.observe_pending', 'run.sent', 'supervisor.pass',
  ]);
  assert.equal(a.startedAt, '2026-01-01T00:00:00.250Z');
  assert.equal(a.endedAt, '2026-01-01T00:00:03.000Z');
  assert.equal(a.totalMs, 2750);
  // basic parentage: run.sent (index 2) is wrapped by the pass (index 3)
  assert.equal(a.steps[2].parent, 3);
  assert.equal(a.steps[2].depth, 1);
  assert.equal(a.steps[3].parent, null);
  assert.equal(a.steps[0].parent, null);
  assert.equal(a.steps[1].parent, null);

  assert.deepEqual(stepNames(b), [
    'publish.posted', 'supervisor.pass', 'supervisor.pass', 'run.sent', 'supervisor.pass', 'run.sent',
  ]);
  assert.equal(b.errorCount, 1);
  // ambiguous: inside two overlapping derivable passes
  assert.equal(b.steps[0].parent, 'unknown');
  // ambiguous: only the no-duration pass (ends 05.000) could have wrapped it
  assert.equal(b.steps[3].parent, 'unknown');
  // after every pass ended -> root, not unknown
  assert.equal(b.steps[5].parent, null);
  for (const pass of b.steps.filter((s) => s.name === 'supervisor.pass')) {
    assert.equal(pass.parent, null);
  }

  assert.deepEqual(stepNames(unscoped), ['watch.fallback_pickup', 'run.sent']);
  assert.equal(unscoped.runId, null);
});

test('T1b: events without runId group by sessionId into their own bucket', () => {
  const traces = assembleTraces([
    { name: 'run.sent', ts: '2026-01-01T00:00:01.000Z', sessionId: 'sess-9', durationMs: 1 },
    { name: 'run.observe_pending', ts: '2026-01-01T00:00:02.000Z', sessionId: 'sess-9', durationMs: 1 },
    { name: 'run.sent', ts: '2026-01-01T00:00:03.000Z', sessionId: 'sess-10', durationMs: 1 },
  ]);
  assert.deepEqual(traces.map((t) => t.bucketKey), ['session:sess-9', 'session:sess-10']);
  assert.equal(traces[0].runId, null);
  assert.equal(traces[0].sessionId, 'sess-9');
  assert.equal(traces[0].stepCount, 2);
});

test('T2: cost aggregation and counts match hand-computed fixtures', () => {
  const at = (sec) => `2026-01-01T00:00:0${sec}.000Z`;
  const trace = assembleTraces([
    { name: 'run.delegation_reserved', ts: at(1), runId: 'run-cost', durationMs: 0, outcome: 'created' },
    { name: 'run.sent', ts: at(2), runId: 'run-cost', durationMs: 10, outcome: 'created' },
    { name: 'publish.posted', ts: '2026-01-01T00:00:02.500Z', runId: 'run-cost', durationMs: 30, outcome: 'posted' },
    { name: 'supervisor.pass', ts: at(3), runId: 'run-cost', durationMs: 2000, outcome: 'waiting-worker' },
    { name: 'publish.unresolved', ts: at(4), runId: 'run-cost', durationMs: 4, outcome: 'unresolved', errorCode: 'E_RUNTIME' },
    { name: 'watch.fallback_pickup', ts: at(5), runId: 'run-cost', durationMs: 1.5, outcome: 'fallback' },
    { name: 'run.observe_terminal', ts: at(6), runId: 'run-cost', durationMs: 7, outcome: 'terminal', errorCode: 'E_RUNTIME' },
    { name: 'mystery.event', ts: at(7), runId: 'run-cost', durationMs: 3.5 },
  ])[0];

  // run: 0 + 10 + 7 = 17; publish: 30 + 4 = 34; supervisor: 2000; watch: 1.5; other: 3.5
  assert.deepEqual(trace.costMsByCategory, { run: 17, publish: 34, supervisor: 2000, watch: 1.5, other: 3.5 });
  assert.equal(trace.errorCount, 2);
  assert.deepEqual(trace.countsByErrorCode, { E_RUNTIME: 2 });
  assert.deepEqual(trace.countsByOutcome, {
    created: 2, posted: 1, 'waiting-worker': 1, unresolved: 1, fallback: 1, terminal: 1, '(none)': 1,
  });
  assert.equal(trace.steps[1].parent, 3); // run.sent inside the pass interval [01, 03]

  const digest = summarizeTrace(trace);
  assert.deepEqual(digest, {
    runId: 'run-cost',
    span: { startedAt: '2026-01-01T00:00:01.000Z', endedAt: '2026-01-01T00:00:07.000Z', totalMs: 6000 },
    steps: 8,
    errors: 2,
    costMsByCategory: { run: 17, publish: 34, supervisor: 2000, watch: 1.5, other: 3.5 },
    firstError: {
      index: 4, name: 'publish.unresolved', ts: '2026-01-01T00:00:04.000Z', errorCode: 'E_RUNTIME',
    },
  });
  assert.equal(summarizeTrace(null).steps, 0);
  assert.equal(summarizeTrace(null).firstError, null);
});

test('T3: HTML escapes fixture payloads, embeds no externals, and is byte-deterministic', () => {
  const traces = assembleTraces([
    {
      name: 'run.sent', ts: '2026-01-01T00:00:01.000Z', runId: 'run"><script>alert(1)</script>',
      sessionId: '<script>alert(2)</script>', durationMs: 1, outcome: 'created',
    },
    {
      name: 'run.observe_terminal', ts: '2026-01-01T00:00:02.000Z', runId: 'run"><script>alert(1)</script>',
      durationMs: 2500, outcome: 'terminal', errorCode: '<script>alert(3)</script>',
    },
  ]);
  const html = traceToHtml(traces);
  const again = traceToHtml(traces);
  assert.equal(sha(html), sha(again));
  assert.equal(html, again);

  // no raw fixture payload anywhere; escaped forms present instead
  assert.ok(!html.includes('<script>alert'), 'raw script payload leaked');
  assert.ok(!html.includes('<script'), 'document must contain no script tag at all');
  assert.ok(html.includes('&lt;script&gt;alert(1)'));
  assert.ok(html.includes('&lt;script&gt;alert(2)&lt;/script&gt;'));
  assert.ok(html.includes('&lt;script&gt;alert(3)&lt;/script&gt;'));
  assert.equal(escapeHtml('<a href="x">&\''), '&lt;a href=&quot;x&quot;&gt;&amp;&#39;');

  // run id + durations rendered (escaped), no external references
  assert.ok(html.includes('run&quot;&gt;&lt;script&gt;'));
  assert.ok(html.includes('2500 ms'));
  assert.ok(html.includes('1 ms'));
  for (const forbidden of ['http://', 'https://', '//cdn', 'src=', 'href=']) {
    assert.ok(!html.includes(forbidden), `external reference leaked: ${forbidden}`);
  }
  assert.ok(html.startsWith('<!doctype html>'));

  const titled = traceToHtml(traces, { title: 'T <i>x</i>' });
  assert.ok(titled.includes('T &lt;i&gt;x&lt;/i&gt;'));
  assert.ok(!titled.includes('<i>x</i>'));
});

test('T4: traces over 200 steps collapse into <details>; the boundary stays visible', () => {
  const make = (n) => assembleTraces(Array.from({ length: n }, (_, i) => ({
    name: 'run.sent',
    ts: new Date(Date.UTC(2026, 0, 1) + i * 1000).toISOString(),
    runId: 'run-big',
    durationMs: 1,
  })));

  const big = make(500);
  assert.equal(big[0].stepCount, 500);
  const html = traceToHtml(big);
  assert.ok(html.includes('data-collapsed="true"'), 'collapsed marker missing');
  assert.ok(html.includes('<details'), 'details wrapper missing');
  assert.ok(html.includes('500 steps (collapsed)'), 'summary marker missing');
  // rows are inside the collapsed details, not rendered as a visible list
  assert.ok(html.indexOf('<details') < html.indexOf('class="row'));

  const atLimit = traceToHtml(make(MAX_VISIBLE_STEPS));
  assert.ok(!atLimit.includes('data-collapsed'), 'exactly 200 steps must stay visible');
  const overLimit = traceToHtml(make(MAX_VISIBLE_STEPS + 1));
  assert.ok(overLimit.includes('data-collapsed="true"'), '201 steps must collapse');
});

test('T5: empty and garbage input produce valid output; malformed JSONL lines are skipped', async (t) => {
  assert.deepEqual(assembleTraces([]), []);
  assert.deepEqual(assembleTraces(undefined), []);
  const emptyHtml = traceToHtml([]);
  assert.ok(emptyHtml.startsWith('<!doctype html>'));
  assert.ok(emptyHtml.includes('No traces.'));

  const traces = assembleTraces([null, 42, 'junk', {}, { name: 7 }, { name: 'run.sent' }]);
  assert.equal(traces.length, 1);
  assert.equal(traces[0].bucketKey, 'unscoped');
  assert.equal(traces[0].stepCount, 1);

  // readTelemetryJsonl semantics via a temp fixture file (only fs outside
  // the test is the temp dir, removed afterwards).
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-trace-view-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'telemetry.jsonl');
  fs.writeFileSync(file, [
    JSON.stringify({ name: 'run.sent', ts: '2026-01-01T00:00:01.000Z', runId: 'run-jsonl', durationMs: 3 }),
    '',
    '{broken json',
    JSON.stringify({ name: 'run.observe_terminal', ts: '2026-01-01T00:00:02.000Z', runId: 'run-jsonl', durationMs: 4 }),
    '{"name":"run.sent","ts":"2026-01-01T00:00:03.000Z","runId":"run-jsonl"',
  ].join('\n'), 'utf8');
  const events = readTelemetryJsonl(file);
  assert.equal(events.length, 2);
  const assembled = assembleTraces(events);
  assert.equal(assembled.length, 1);
  assert.equal(assembled[0].runId, 'run-jsonl');
  assert.equal(assembled[0].stepCount, 2);
});

test('CLI: trace-view.mjs renders a file and stdin, and rejects usage errors', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-trace-cli-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const input = path.join(directory, 'in.jsonl');
  const output = path.join(directory, 'nested', 'out.html');
  const jsonl = [
    JSON.stringify({ name: 'run.sent', ts: '2026-01-01T00:00:01.000Z', runId: 'run-cli', durationMs: 3, outcome: 'created' }),
    'garbage line',
    JSON.stringify({ name: 'supervisor.pass', ts: '2026-01-01T00:00:02.000Z', runId: 'run-cli', durationMs: 1500, outcome: 'waiting-worker' }),
  ].join('\n') + '\n';

  fs.writeFileSync(input, jsonl, 'utf8');
  const fromFile = spawnSync(process.execPath, [SCRIPT, input, output], { encoding: 'utf8' });
  assert.equal(fromFile.status, 0, fromFile.stderr);
  assert.match(fromFile.stdout, /1 trace\(s\), 2 step\(s\)/);
  const html = fs.readFileSync(output, 'utf8');
  assert.ok(html.includes('run-cli'));
  assert.ok(html.includes('1500 ms'));

  const output2 = path.join(directory, 'stdin.html');
  const fromStdin = spawnSync(process.execPath, [SCRIPT, '-', output2], { input: jsonl, encoding: 'utf8' });
  assert.equal(fromStdin.status, 0, fromStdin.stderr);
  assert.ok(fs.readFileSync(output2, 'utf8').includes('run-cli'));

  const usage = spawnSync(process.execPath, [SCRIPT], { encoding: 'utf8' });
  assert.equal(usage.status, 2);
  assert.match(usage.stderr, /Usage: node evals\/perf\/trace-view\.mjs/);
});
