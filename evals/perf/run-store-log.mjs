#!/usr/bin/env node
// Paired micro-benchmark: run-store commit latency, file backend (whole-file
// rewrite) vs log backend (append-only framed log), at a corpus near 500
// journal events (the 500-event shape from evals/perf/sync-transport.mjs).
//
// Usage: node evals/perf/run-store-log.mjs [--runs=<n>] [--pairs=<n>]
//        [--warmup=<n>] [--output-dir=<dir>] [--help]
// Defaults: --runs=2 (two full runs, fresh corpora), --pairs=25 measured
// commits per backend per run, --warmup=5 discarded commits per backend.
//
// Method: per run/arm a fresh temp store is generated UNTIMED through the
// public API (open, then 250x send+observe-terminal = 500 events), 5 warmup
// sends are discarded, then `pairs` sends are timed per backend (order
// rotated per pair). Event counts are asserted equal between arms at timing
// start and end. Bytes written per commit are counted from file sizes:
// file arm = runs.json size after the commit (whole rewrite), log arm =
// runs.log growth during the commit (append). Medians with spread
// (max-min) are headline; latency includes each transaction's full load
// (parse for file, replay for log) under the store lock.
// Artifacts: run-store-log.{json,md} in --output-dir (default evals/perf).
// Isolation: SILKA_CONFIG_DIR/SILKA_DATA_DIR point at a temp root before any
// src module is imported; stores live under os.tmpdir() and are removed.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..', '..');

function parseArgs(argv) {
  const o = { runs: 2, pairs: 25, warmup: 5, outputDir: here, help: false };
  const take = (i, flag) => {
    const arg = argv[i];
    if (arg.includes('=')) return arg.slice(arg.indexOf('=') + 1);
    if (argv[i + 1] === undefined || argv[i + 1].startsWith('--')) throw new Error(`${flag} requires a value`);
    return argv[i + 1];
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const base = arg.includes('=') ? arg.slice(0, arg.indexOf('=') + 1) : arg;
    if (base === '--runs') { o.runs = Number(take(i, '--runs')); if (!arg.includes('=')) i += 1; }
    else if (base === '--pairs') { o.pairs = Number(take(i, '--pairs')); if (!arg.includes('=')) i += 1; }
    else if (base === '--warmup') { o.warmup = Number(take(i, '--warmup')); if (!arg.includes('=')) i += 1; }
    else if (base === '--output-dir') {
      const raw = take(i, '--output-dir'); if (!arg.includes('=')) i += 1;
      o.outputDir = path.isAbsolute(raw) ? raw : path.resolve(root, raw);
    }
    else if (base === '--help' || base === '-h') o.help = true;
    else throw new Error(`unknown option: ${arg}`);
  }
  if (!Number.isInteger(o.runs) || o.runs < 1) throw new Error('--runs must be a positive integer');
  if (!Number.isInteger(o.pairs) || o.pairs < 1) throw new Error('--pairs must be a positive integer');
  if (!Number.isInteger(o.warmup) || o.warmup < 0) throw new Error('--warmup must be a non-negative integer');
  return o;
}

let opts;
try {
  opts = parseArgs(process.argv.slice(2));
} catch (error) {
  process.stderr.write(`${error.message}\nUsage: node evals/perf/run-store-log.mjs [--runs=<n>] [--pairs=<n>] [--warmup=<n>] [--output-dir=<dir>]\n`);
  process.exit(2);
}
if (opts.help) {
  process.stdout.write('Usage: node evals/perf/run-store-log.mjs [--runs=<n>] [--pairs=<n>] [--warmup=<n>] [--output-dir=<dir>]\n');
  process.exit(0);
}

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-perf-run-store-log-'));
process.env.SILKA_CONFIG_DIR = path.join(tempRoot, 'config');
process.env.SILKA_DATA_DIR = path.join(tempRoot, 'data');
fs.mkdirSync(process.env.SILKA_CONFIG_DIR, { recursive: true });
fs.mkdirSync(process.env.SILKA_DATA_DIR, { recursive: true });

const { createPersistentRuns } = await import(pathToFileURL(path.join(root, 'src/silka/persistent-runs.mjs')).href);

const PROJECT = '00000000-0000-4000-8000-000000000001';
const SESSION = '00000000-0000-4000-8000-000000000002';
const TARGET_EVENTS = 500;

function stats(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const median = sorted.length % 2
    ? sorted[Math.floor(sorted.length / 2)]
    : (sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2;
  const p95 = sorted[Math.min(sorted.length - 1, Math.ceil(0.95 * sorted.length) - 1)];
  return {
    n: values.length,
    median: round(median),
    spread: round(sorted[sorted.length - 1] - sorted[0]),
    p95: round(p95),
    min: round(sorted[0]),
    max: round(sorted[sorted.length - 1]),
  };
}
const round = (v) => Math.round(v * 100) / 100;
const fileSize = (p) => (fs.existsSync(p) ? fs.statSync(p).size : 0);

function makeStore(directory, backend, turnRef) {
  return createPersistentRuns({
    directory,
    actor: 'perf-actor',
    runStore: backend,
    authorize(id) {
      if (id !== PROJECT) throw Object.assign(new Error('unavailable'), { code: 'E_NOT_FOUND' });
    },
    async observe(_projectId, sessionId) {
      return { sessionId, turn: turnRef.turn, status: 'completed',
        evidence: { observed: { exitCode: 0 } } };
    },
  });
}

async function buildCorpus(directory, backend) {
  const turnRef = { turn: 1 };
  const runs = makeStore(directory, backend, turnRef);
  const { runId } = runs.open({ projectSessionId: PROJECT });
  const pad = 'checkpoint work detail '.repeat(4);
  for (let i = 1; i <= TARGET_EVENTS / 2; i += 1) {
    runs.send({ runId, text: `work item ${i} ${pad}` });
    turnRef.turn = i;
    const observed = await runs.observe(
      { runId, projectSessionId: PROJECT, sessionId: SESSION, turn: i });
    if (observed.status !== 'completed') throw new Error(`corpus observe failed at ${i}: ${observed.status}`);
  }
  const count = runs.runSnapshot({ runId }).includedEventIds.length;
  if (count !== TARGET_EVENTS) throw new Error(`corpus event count ${count} != ${TARGET_EVENTS}`);
  return { runs, runId, turnRef };
}

function timedSend(runs, runId, text, sizeFile) {
  const before = fileSize(sizeFile);
  const started = performance.now();
  runs.send({ runId, text });
  const ms = performance.now() - started;
  const after = fileSize(sizeFile);
  return { ms, bytes: after - before >= 0 ? (sizeFile.endsWith('runs.log') ? after - before : after) : after - before };
}

const runsOut = [];
try {
  for (let run = 1; run <= opts.runs; run += 1) {
    const armData = {};
    for (const backend of ['file', 'log']) {
      const directory = path.join(tempRoot, `run${run}-${backend}`);
      const genStarted = performance.now();
      const corpus = await buildCorpus(directory, backend);
      const generationMs = performance.now() - genStarted;
      const sizeFile = path.join(directory, backend === 'file' ? 'runs.json' : 'runs.log');
      for (let w = 0; w < opts.warmup; w += 1) {
        corpus.runs.send({ runId: corpus.runId, text: `warmup ${backend} ${run} ${w}` });
      }
      const eventsAtStart = corpus.runs.runSnapshot({ runId: corpus.runId }).includedEventIds.length;
      armData[backend] = { ...corpus, directory, sizeFile, generationMs: round(generationMs),
        eventsAtStart, latencies: [], bytes: [] };
    }
    if (armData.file.eventsAtStart !== armData.log.eventsAtStart) {
      throw new Error(`event count mismatch at timing start: file ${armData.file.eventsAtStart} vs log ${armData.log.eventsAtStart}`);
    }
    const firstArms = [];
    for (let pair = 0; pair < opts.pairs; pair += 1) {
      const order = pair % 2 === 0 ? ['file', 'log'] : ['log', 'file'];
      firstArms.push(order[0]);
      for (const backend of order) {
        const arm = armData[backend];
        const { ms, bytes } = timedSend(arm.runs, arm.runId, `timed ${backend} run ${run} pair ${pair}`, arm.sizeFile);
        arm.latencies.push(ms);
        arm.bytes.push(bytes);
      }
    }
    void firstArms;
    const finalCounts = {};
    for (const backend of ['file', 'log']) {
      finalCounts[backend] = armData[backend].runs
        .runSnapshot({ runId: armData[backend].runId }).includedEventIds.length;
    }
    if (finalCounts.file !== finalCounts.log) {
      throw new Error(`event count mismatch at end: file ${finalCounts.file} vs log ${finalCounts.log}`);
    }
    runsOut.push({
      run,
      eventsAtTimingStart: armData.file.eventsAtStart,
      eventsAtEnd: finalCounts.file,
      generationMs: { file: armData.file.generationMs, log: armData.log.generationMs },
      file: {
        latencyMs: stats(armData.file.latencies),
        bytesPerCommit: stats(armData.file.bytes),
        finalFileBytes: fileSize(armData.file.sizeFile),
      },
      log: {
        latencyMs: stats(armData.log.latencies),
        bytesPerCommit: stats(armData.log.bytes),
        finalFileBytes: fileSize(armData.log.sizeFile),
        snapshotBytes: fileSize(path.join(armData.log.directory, 'runs.snapshot.json')),
      },
    });
    process.stdout.write(`run ${run}: file median ${runsOut[run - 1].file.latencyMs.median} ms, ` +
      `log median ${runsOut[run - 1].log.latencyMs.median} ms\n`);
  }
} finally {
  fs.rmSync(tempRoot, { recursive: true, force: true });
}

const artifact = {
  script: 'evals/perf/run-store-log.mjs',
  method: 'fresh 500-event corpus per arm/run via public API (250 send + 250 observe-terminal), '
    + `${opts.warmup} warmup sends discarded, ${opts.pairs} timed sends per backend per run, order rotated per pair; `
    + 'bytes from file sizes (file=runs.json size per commit, log=runs.log growth per commit)',
  platform: process.platform,
  node: process.version,
  runs: runsOut,
};

fs.mkdirSync(opts.outputDir, { recursive: true });
const jsonPath = path.join(opts.outputDir, 'run-store-log.json');
const mdPath = path.join(opts.outputDir, 'run-store-log.md');
fs.writeFileSync(jsonPath, JSON.stringify(artifact, null, 2) + '\n');

const fmt = (s) => `${s.median} (spread ${s.spread}, p95 ${s.p95}, min ${s.min}, max ${s.max}, n=${s.n})`;
const lines = [
  '# Run-store commit latency: file backend vs log backend',
  '',
  `Method: ${artifact.method}. Platform ${artifact.platform}, Node ${artifact.node}.`,
  `Corpus: 500 events at generation (250 participant sends + 250 terminal observes), `
    + `${opts.warmup} warmup sends per arm before timing.`,
  '',
  '| Run | Events at timing start → end | File latency ms median (spread, p95) | Log latency ms median (spread, p95) | File bytes/commit median | Log bytes/commit median | Generation ms file/log |',
  '|---|---|---|---|---|---|---|',
];
for (const r of runsOut) {
  lines.push(`| ${r.run} | ${r.eventsAtTimingStart} → ${r.eventsAtEnd} | ${fmt(r.file.latencyMs)} | ${fmt(r.log.latencyMs)} | ${r.file.bytesPerCommit.median} | ${r.log.bytesPerCommit.median} | ${r.generationMs.file}/${r.generationMs.log} |`);
}
lines.push('');
for (const r of runsOut) {
  const ratio = r.file.bytesPerCommit.median > 0
    ? (r.log.bytesPerCommit.median / r.file.bytesPerCommit.median).toFixed(3) : 'N/D';
  lines.push(`Run ${r.run}: log appends ${r.log.bytesPerCommit.median} B/commit vs file rewriting `
    + `${r.file.bytesPerCommit.median} B/commit (ratio ${ratio}); final file sizes runs.json `
    + `${r.file.finalFileBytes} B, runs.log ${r.log.finalFileBytes} B, runs.snapshot.json ${r.log.snapshotBytes} B.`);
}
lines.push('');
lines.push('Latency includes the full load-under-lock per transaction (JSON parse for file, log replay for log). '
  + 'The log arm therefore does not get faster reads for free at this corpus size; what it removes is the '
  + 'whole-state rewrite (and its torn-write window) per commit, replaced by one append + fsync with a '
  + 'truncatable torn tail. Bytes/commit for the log arm would be the full state size if snapshot records '
  + 'were chosen for every commit; small commits against a large state ship delta records instead.');
lines.push('');
fs.writeFileSync(mdPath, lines.join('\n'));

process.stdout.write(`wrote ${jsonPath} and ${mdPath}\n`);
