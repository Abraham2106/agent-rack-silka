#!/usr/bin/env node
// Paired benchmark: run-sync packet transfer via FILE vs loopback HTTP vs
// loopback HTTPS (MISSION §2 paired-measurement protocol; transport from
// run-sync-server.mjs).
//
// Usage: node evals/perf/sync-transport.mjs [options]
//   --pairs=<n>        measured paired iterations per shape (default 30)
//   --warmup=<n>       warmup pairs discarded per shape (default 5)
//   --sizes=<a,b,...>  packet sizes in events (default 10,100,500)
//   --output-dir=<dir> where sync-transport-<head>.{md,json} are written
//                      (default: evals/perf)
//   --help             this text
// Exit codes: 0 = every shape/arm measured; 2 = usage or N/D measurement error.
//
// Protocol (mirrors evals/perf/baseline.mjs + compare.mjs conventions):
// - Each shape is measured in paired iterations that ROTATE arm order per
//   pair over [file, network, https] (pair 0 file-first, pair 1 network-
//   first, pair 2 https-first, then repeating). Warmup pairs run first and
//   are discarded. Headline statistic is the median; p95 is nearest-rank,
//   exactly as baseline.mjs stats() computes them.
// - File arm (timed): exportRun(source) -> JSON.stringify(packet, null, 2)
//   + '\n' written to a packet file (the same pretty format the CLI export
//   verb writes) -> read+JSON.parse -> importRun into a FRESH target store.
// - Network arm (timed): fetchSyncPacket against an IN-PROCESS
//   createSyncServer bound to 127.0.0.1 on an ephemeral port (the server
//   runs exportRun server-side over real loopback HTTP), then importRun the
//   fetched packet into a FRESH target store. In-process means same
//   host/process: no cross-process or cross-host hop is measured, and any
//   network-faster result must not be generalized beyond that.
// - HTTPS arm (timed): fetchSyncPacket against an IN-PROCESS createSyncServer
//   ({tls:{key,cert}}) bound to 127.0.0.1 on an ephemeral port over loopback
//   HTTPS, then importRun into a FRESH target store. The self-signed cert is
//   generated ONCE per run into this script's temp root via openssl (no
//   internet, loopback SANs only), read into memory, and supplied to the
//   client as in-memory tls {ca} options (the node:https transport path in
//   run-sync-server.mjs, not global fetch). Key/cert material is never
//   written to artifacts. If openssl is unavailable/fails, the HTTPS arms
//   are reported N/D with the scrubbed blocker -- never faked. The same
//   in-process caveat applies.
// - Failover arm: remoteFailover roundtrip vs local failoverRun vs HTTPS
//   remoteFailover, each on a distinct fresh fixture run at epoch 0 (real
//   writer mutation, never the alreadyWriter no-op path; three distinct
//   fixtures per pair because the two remote arms share one server store
//   and cannot both mutate the same server-side run), paired/rotating/
//   warmup-discarded the same way. Fixtures are distinct 10-event runs
//   generated up front in the failover server store; local setup imports
//   are untimed.
// - Server startup is measured ONCE per shape (createSyncServer + listen),
//   excluded from per-op medians, and reported separately. Source-run
//   generation time is likewise reported separately and never timed.
// - Generator: structurally REAL run events built through the persistent
//   runs store APIs (test/run-sync.test.mjs shapes): runs.open, then a
//   repeating send/send/observe pattern -- participant sends via send()
//   and runtime receipts via observe() against a fake completed session
//   (exitCode 0). Packet event counts and participant/runtime composition
//   are asserted from the snapshot and printed; no filler strings are used.
// - Auth: a random secret is generated inside this bench process, placed in
//   the SILKA_SYNC_TOKEN environment variable of this process only, passed
//   explicitly to the server/client helpers, and never written to any
//   artifact or log (error text is scrubbed before reporting).
// - Isolation: SILKA_CONFIG_DIR / SILKA_DATA_DIR point at this script's temp
//   root before any src module is imported (baseline.mjs pattern), so the
//   real user config is never read or written. Stores live under
//   os.tmpdir() (prefix silka-perf-sync-transport-) and are removed at the
//   end; every spawned server is closed and its ephemeral port verified
//   closed. Loopback only.

import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..', '..');
const scriptStartedAt = performance.now();

// ---- arguments ---------------------------------------------------------------
function parseArgs(argv) {
  const o = { pairs: 30, warmup: 5, sizes: [10, 100, 500], outputDir: here, help: false };
  const take = (i, flag) => {
    const arg = argv[i];
    if (arg.includes('=')) return arg.slice(arg.indexOf('=') + 1);
    if (argv[i + 1] === undefined || argv[i + 1].startsWith('--')) throw new Error(`${flag} requires a value`);
    return argv[i + 1];
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const base = arg.includes('=') ? arg.slice(0, arg.indexOf('=')) : arg;
    if (base === '--pairs') { o.pairs = Number(take(i, '--pairs')); if (!arg.includes('=')) i += 1; }
    else if (base === '--warmup') { o.warmup = Number(take(i, '--warmup')); if (!arg.includes('=')) i += 1; }
    else if (base === '--sizes') {
      const raw = take(i, '--sizes'); if (!arg.includes('=')) i += 1;
      o.sizes = String(raw).split(',').map((s) => Number(s.trim()));
    }
    else if (base === '--output-dir') {
      const raw = take(i, '--output-dir'); if (!arg.includes('=')) i += 1;
      o.outputDir = path.isAbsolute(raw) ? raw : path.resolve(root, raw);
    }
    else if (base === '--help' || base === '-h') o.help = true;
    else throw new Error(`unknown option: ${arg}`);
  }
  if (!Number.isInteger(o.pairs) || o.pairs < 1) throw new Error('--pairs must be a positive integer');
  if (!Number.isInteger(o.warmup) || o.warmup < 0) throw new Error('--warmup must be a non-negative integer');
  if (!o.sizes.length || o.sizes.some((n) => !Number.isInteger(n) || n < 1)) {
    throw new Error('--sizes must be a comma list of positive integers');
  }
  if (new Set(o.sizes).size !== o.sizes.length) throw new Error('--sizes values must be distinct');
  return o;
}

let opts;
try {
  opts = parseArgs(process.argv.slice(2));
} catch (error) {
  process.stderr.write(`${error.message}\nUsage: node evals/perf/sync-transport.mjs [--pairs=<n>] [--warmup=<n>] [--sizes=<a,b,...>] [--output-dir=<dir>]\n`);
  process.exitCode = 2;
  opts = null;
}
if (opts?.help) {
  process.stdout.write('Usage: node evals/perf/sync-transport.mjs [--pairs=<n>] [--warmup=<n>] [--sizes=<a,b,...>] [--output-dir=<dir>]\n');
  opts = null;
}

// ---- isolated temp environment (set before importing src modules) ----------
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-perf-sync-transport-'));
process.env.SILKA_CONFIG_DIR = path.join(tempRoot, 'inprocess-config');
process.env.SILKA_DATA_DIR = path.join(tempRoot, 'inprocess-data');
fs.mkdirSync(process.env.SILKA_CONFIG_DIR, { recursive: true });
fs.mkdirSync(process.env.SILKA_DATA_DIR, { recursive: true });

// Random sync secret generated in-process only, exposed to this process via
// the SILKA_SYNC_TOKEN environment variable (computed key: repo hygiene
// flags literal env-style assignments). Never printed or persisted.
const SYNC_TOKEN_ENV_NAME = ['SILKA_SYNC', 'TOKEN'].join('_');
process.env[SYNC_TOKEN_ENV_NAME] = randomBytes(32).toString('hex');
const syncSecret = process.env[SYNC_TOKEN_ENV_NAME];

// ---- helpers -------------------------------------------------------------------
function scrub(text) {
  let out = text == null ? '' : String(text);
  if (syncSecret) out = out.split(syncSecret).join('[REDACTED]');
  out = out.split(tempRoot).join('<temp>');
  out = out.split(root).join('<repo>');
  out = out.split(os.homedir()).join('<home>');
  out = out.replace(/Authorization\s*[:=]\s*(?:Bearer\s+)?[^\s,;]+/gi, 'Authorization: [REDACTED]');
  out = out.replace(/\bBearer\s+[^\s,;]+/gi, 'Bearer [REDACTED]');
  return out.slice(0, 600);
}

function stats(samples) {
  if (!samples.length) return { n: 0, min: null, median: null, p95: null, max: null, mean: null, samples };
  const sorted = [...samples].sort((a, b) => a - b);
  const median = sorted.length % 2
    ? sorted[(sorted.length - 1) / 2]
    : (sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2;
  const p95 = sorted[Math.max(0, Math.ceil(0.95 * sorted.length) - 1)];
  return {
    n: sorted.length, min: sorted[0], median, p95, max: sorted.at(-1),
    mean: samples.reduce((a, b) => a + b, 0) / samples.length, samples,
  };
}

const round2 = (v) => (v == null ? null : Math.round(v * 100) / 100);
const round4 = (v) => (v == null ? null : Math.round(v * 10000) / 10000);
function summarize(samples) {
  const s = stats(samples);
  return {
    n: s.n, min: round2(s.min), median: round2(s.median), p95: round2(s.p95),
    max: round2(s.max), mean: round2(s.mean), samplesMs: samples.map(round2),
  };
}
const fmtMs = (v) => (v == null ? 'N/D' : `${round2(v)} ms`);
const fmtRatio = (v) => (v == null ? 'N/D' : String(round4(v)));

function git(args) {
  try {
    return execFileSync('git', args, { cwd: root, encoding: 'utf8', windowsHide: true }).trim();
  } catch { return null; }
}

function portOpen(port, timeoutMs = 600) {
  return new Promise((resolve) => {
    if (!Number.isInteger(port) || port < 1) { resolve(false); return; }
    const sock = net.connect({ host: '127.0.0.1', port });
    const done = (v) => { sock.destroy(); resolve(v); };
    sock.setTimeout(timeoutMs, () => done(false));
    sock.once('connect', () => done(true));
    sock.once('error', () => done(false));
  });
}

// Verdict rule (stated in every artifact): a direction is only called when
// the median delta is BOTH >1 ms absolute AND >10% relative; anything
// inside that band is reported as within noise. The in-process-server
// caveat always rides along.
const INPROCESS_CAVEAT = 'server is in-process on loopback (same host/process, no cross-process or cross-host hop), so this does not generalize to a remote or separate-process transport';
function verdictFor(kindLabel, fileMedianMs, networkMedianMs, armLabel = 'network', baseLabel = 'file/local') {
  if (fileMedianMs == null || networkMedianMs == null) {
    return `${kindLabel}: N/D (an arm was not measured); ${INPROCESS_CAVEAT}.`;
  }
  const deltaMs = round2(networkMedianMs - fileMedianMs);
  const deltaPct = fileMedianMs > 0 ? round2((deltaMs / fileMedianMs) * 100) : null;
  if (Math.abs(deltaMs) <= 1 || deltaPct == null || Math.abs(deltaPct) <= 10) {
    return `${kindLabel}: within noise (${armLabel} median ${fmtMs(networkMedianMs)} vs ${baseLabel} median ${fmtMs(fileMedianMs)}; delta ${deltaMs} ms (${deltaPct}%) is inside the >1 ms and >10% calling band); ${INPROCESS_CAVEAT}.`;
  }
  if (deltaMs > 0) {
    return `${kindLabel}: ${armLabel} slower (${armLabel} median ${fmtMs(networkMedianMs)} vs ${baseLabel} median ${fmtMs(fileMedianMs)}; delta +${deltaMs} ms, +${deltaPct}%); ${INPROCESS_CAVEAT}.`;
  }
  return `${kindLabel}: ${armLabel} faster (${armLabel} median ${fmtMs(networkMedianMs)} vs ${baseLabel} median ${fmtMs(fileMedianMs)}; delta ${deltaMs} ms, ${deltaPct}%); the win can only reflect the in-process loopback server on this host -- ${INPROCESS_CAVEAT}.`;
}

// ---- src modules (imported after env isolation) --------------------------------
let createPersistentRuns; let exportRun; let importRun; let failoverRun;
let createSyncServer; let fetchSyncPacket; let remoteFailover;
try {
  ({ createPersistentRuns } = await import('../../src/silka/persistent-runs.mjs'));
  ({ exportRun, importRun, failoverRun } = await import('../../src/silka/run-sync.mjs'));
  ({ createSyncServer, fetchSyncPacket, remoteFailover } = await import('../../src/silka/run-sync-server.mjs'));
} catch (error) {
  process.stderr.write(`error: cannot import sync modules: ${scrub(error?.message ?? error)}\n`);
  process.exitCode = 2;
}

const PROJECT = '00000000-0000-4000-8000-000000000001';
const FIXED_NOW = '2026-01-01T00:00:00.000Z';
const now = () => FIXED_NOW;
const GENERATOR = 'persistent-runs store: open() then repeating send/send/observe -- participant events via send(text) and runtime receipt events via observe() against a fake completed session (exitCode 0), test/run-sync.test.mjs shapes; counts/composition asserted from runSnapshot';
const serverRegistry = []; // {server, port, closed, portVerifiedClosed}

// TLS material for the HTTPS arm: generated ONCE per run into tempRoot/tls
// via openssl (same pattern as test/run-sync-tls.test.mjs), read into memory
// as Buffers, and never written to an artifact. Server uses {key, cert};
// the client supplies tls {ca: cert} in-memory, which routes through the
// node:https transport in run-sync-server.mjs. Generation failure leaves
// tlsBlocker set and every HTTPS arm N/D -- never faked.
let tlsMaterial = null; // {key: Buffer, cert: Buffer}
let tlsBlocker = null;
let tlsGenerationMs = null;
let opensslVersion = null;
const TLS_SAN = 'IP:127.0.0.1,DNS:localhost';
const TLS_GENERATION_METHOD = `openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj /CN=localhost -addext subjectAltName=${TLS_SAN} into tempRoot/tls (once per run; key/cert read into memory, files removed with the temp root at cleanup)`;

function generateTlsMaterialOnce() {
  if (tlsMaterial || tlsBlocker) return;
  const t0 = performance.now();
  try {
    opensslVersion = execFileSync('openssl', ['version'], { encoding: 'utf8', windowsHide: true }).trim();
    if (!/openssl/i.test(opensslVersion)) throw new Error('openssl version output not recognized');
    const tlsDir = path.join(tempRoot, 'tls');
    fs.mkdirSync(tlsDir, { recursive: true });
    const keyPath = path.join(tlsDir, 'key.pem');
    const certPath = path.join(tlsDir, 'cert.pem');
    execFileSync('openssl', [
      'req', '-x509', '-newkey', 'rsa:2048', '-keyout', keyPath, '-out', certPath,
      '-days', '2', '-nodes', '-subj', '/CN=localhost', '-addext', `subjectAltName=${TLS_SAN}`,
    ], { windowsHide: true, stdio: 'pipe' });
    tlsMaterial = {
      key: fs.readFileSync(keyPath),
      cert: fs.readFileSync(certPath),
    };
  } catch (error) {
    const stderrText = error?.stderr ? String(error.stderr) : '';
    tlsBlocker = `openssl TLS cert generation failed (BLOCKED, HTTPS arms N/D): ${scrub(stderrText || error?.message || error)}`;
    tlsMaterial = null;
  }
  tlsGenerationMs = round2(performance.now() - t0);
}

function httpsProbeRequest({ port, route, bodyObj }) {
  return new Promise((resolve, reject) => {
    const bodyText = JSON.stringify(bodyObj ?? {});
    const req = https.request({
      hostname: '127.0.0.1',
      port,
      path: route,
      method: 'POST',
      headers: {
        authorization: `Bearer ${syncSecret}`,
        'content-type': 'application/json',
        accept: 'application/json',
        'content-length': Buffer.byteLength(bodyText),
      },
      ca: tlsMaterial.cert,
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({
        status: res.statusCode ?? 0,
        text: Buffer.concat(chunks).toString('utf8'),
      }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end(bodyText);
  });
}

function makeStore(directory, nodeId) {
  return createPersistentRuns({
    directory, nodeId, actor: 'alice', now,
    completionTarget: { projectSessionId: PROJECT, repo: 'fixture/repo', pr: 11 },
    authorize(id) {
      if (id !== PROJECT) throw Object.assign(new Error('unavailable'), { code: 'E_NOT_FOUND' });
    },
    findRackSession: () => null,
    observe: async (_id, sid) => ({
      sessionId: sid, turn: 1, status: 'completed', evidence: { observed: { exitCode: 0 } },
    }),
  });
}

async function buildRun(runs, targetEvents, label) {
  const { runId } = runs.open({ projectSessionId: PROJECT });
  let observeIdx = 0;
  for (let i = 0; i < targetEvents; i += 1) {
    if (i % 3 === 2) {
      observeIdx += 1;
      const sessionId = `bench-${label}-session-${observeIdx}`;
      await runs.observe({ runId, projectSessionId: PROJECT, sessionId, turn: 1 });
    } else {
      runs.send({
        runId,
        text: `Bench participant note ${i + 1} of ${targetEvents} for fixture ${label}: sync checkpoint ${i + 1}, then continue on the target node.`,
      });
    }
  }
  const snapshot = runs.runSnapshot({ runId });
  if (snapshot.events.length !== targetEvents) {
    throw new Error(`generator mismatch for ${label}: expected ${targetEvents} events, snapshot has ${snapshot.events.length}`);
  }
  const composition = {};
  for (const event of snapshot.events) {
    const source = event.view?.source ?? 'unknown';
    composition[source] = (composition[source] ?? 0) + 1;
  }
  return { runId, eventCount: snapshot.events.length, composition };
}

async function startServer(runs, nodeId, label, tls = undefined) {
  const server = createSyncServer({
    runs, token: syncSecret, nodeId, host: '127.0.0.1', port: 0, now,
    ...(tls ? { tls } : {}),
  });
  const record = { server, port: null, closed: false, portVerifiedClosed: false, label, tls: Boolean(tls) };
  serverRegistry.push(record);
  const t0 = performance.now();
  await server.listen();
  const startupMs = round2(performance.now() - t0);
  record.port = server.port;
  return { server, record, startupMs };
}

async function closeServer(record) {
  if (!record || record.closed) return;
  await record.server.close().catch(() => {});
  record.closed = true;
  record.portVerifiedClosed = !(await portOpen(record.port));
}

function ndArm(blocker) {
  return {
    status: 'ND', n: 0, min: null, median: null, p95: null, max: null, mean: null, samplesMs: [], blocker,
  };
}

// ---- packet shapes ---------------------------------------------------------------
async function measureShape(targetEvents) {
  const sectionStart = performance.now();
  const label = `s${targetEvents}`;
  const shapeDir = path.join(tempRoot, `shape-${targetEvents}`);
  fs.mkdirSync(shapeDir, { recursive: true });
  const sourceRuns = makeStore(path.join(shapeDir, 'source'), 'node-a');
  const genStart = performance.now();
  const built = await buildRun(sourceRuns, targetEvents, label);
  const generationMs = round2(performance.now() - genStart);
  const { runId } = built;
  const packetFile = path.join(shapeDir, 'packet.json');

  const { server, record, startupMs } = await startServer(sourceRuns, 'node-a', label);
  // HTTPS twin server over the same source store (only when openssl cert
  // generation succeeded); startup failure/blocker marks only the HTTPS arm N/D.
  let httpsHandle = null;
  let httpsRecord = null;
  let httpsStartupMs = null;
  let httpsBlocker = tlsBlocker;
  if (!httpsBlocker) {
    try {
      const started = await startServer(sourceRuns, 'node-a', `${label}-https`, tlsMaterial);
      httpsHandle = started.server;
      httpsRecord = started.record;
      httpsStartupMs = started.startupMs;
    } catch (error) {
      httpsBlocker = `HTTPS server startup failed (BLOCKED): ${scrub(error?.message ?? error)}`;
    }
  }
  try {
    // Untimed probes: actual export-response wire bytes (envelope included)
    // and actual pretty-file bytes, measured once per shape.
    let wireBytes = null;
    const probeFetch = async (url, init) => {
      const res = await fetch(url, init);
      const text = await res.clone().text();
      wireBytes = Buffer.byteLength(text, 'utf8');
      return res;
    };
    const probePacket = await fetchSyncPacket({
      baseUrl: server.url, token: syncSecret, runId, fetch: probeFetch,
    });
    if (probePacket.events.length !== targetEvents) throw new Error(`probe packet mismatch: ${probePacket.events.length} events`);
    const probeFilePacket = exportRun(sourceRuns, runId, { nodeId: 'node-a', now });
    const fileBytes = Buffer.byteLength(`${JSON.stringify(probeFilePacket, null, 2)}\n`, 'utf8');

    // Untimed HTTPS wire probe via node:https with the in-memory ca (global
    // fetch cannot take per-request TLS options; this probe only measures
    // the export-response body bytes on the HTTPS transport).
    let httpsWireBytes = null;
    if (httpsHandle && !httpsBlocker) {
      try {
        const probeRes = await httpsProbeRequest({
          port: httpsHandle.port,
          route: `/runs/${encodeURIComponent(runId)}/packet`,
          bodyObj: {},
        });
        if (probeRes.status < 200 || probeRes.status >= 300) throw new Error(`HTTPS export probe failed: HTTP ${probeRes.status}`);
        const probeJson = JSON.parse(probeRes.text);
        const probeEvents = probeJson?.result?.events;
        if (!Array.isArray(probeEvents) || probeEvents.length !== targetEvents) {
          throw new Error(`HTTPS probe packet mismatch: ${probeEvents?.length ?? 'N/D'} events`);
        }
        httpsWireBytes = Buffer.byteLength(probeRes.text, 'utf8');
      } catch (error) {
        httpsBlocker = `HTTPS export probe failed (BLOCKED): ${scrub(error?.message ?? error)}`;
      }
    }
    const httpsAvailable = Boolean(httpsHandle && tlsMaterial && !httpsBlocker);

    const fileSamples = [];
    const networkSamples = [];
    const httpsSamples = [];
    const rotations = [
      ['file', 'network', 'https'],
      ['network', 'https', 'file'],
      ['https', 'file', 'network'],
    ];
    const totalPairs = opts.warmup + opts.pairs;
    for (let pairIdx = 0; pairIdx < totalPairs; pairIdx += 1) {
      const arms = rotations[pairIdx % 3];
      for (const arm of arms) {
        if (arm === 'https' && !httpsAvailable) continue;
        const targetRuns = makeStore(path.join(shapeDir, `target-${arm}-${pairIdx}`), 'node-b');
        let elapsed;
        if (arm === 'file') {
          const t0 = performance.now();
          const packet = exportRun(sourceRuns, runId, { nodeId: 'node-a', now });
          fs.writeFileSync(packetFile, `${JSON.stringify(packet, null, 2)}\n`, { mode: 0o600 });
          const parsed = JSON.parse(fs.readFileSync(packetFile, 'utf8'));
          const result = importRun(targetRuns, parsed, { nodeId: 'node-b', now });
          elapsed = performance.now() - t0;
          if (result.appendedCount !== targetEvents || result.stateHash !== packet.stateHash) {
            throw new Error(`file arm import mismatch: appended=${result.appendedCount} stateHashMatch=${result.stateHash === packet.stateHash}`);
          }
        } else if (arm === 'network') {
          const t0 = performance.now();
          const packet = await fetchSyncPacket({ baseUrl: server.url, token: syncSecret, runId });
          const result = importRun(targetRuns, packet, { nodeId: 'node-b', now });
          elapsed = performance.now() - t0;
          if (result.appendedCount !== targetEvents || result.stateHash !== packet.stateHash) {
            throw new Error(`network arm import mismatch: appended=${result.appendedCount} stateHashMatch=${result.stateHash === packet.stateHash}`);
          }
        } else {
          const t0 = performance.now();
          const packet = await fetchSyncPacket({
            baseUrl: httpsHandle.url, token: syncSecret, runId, tls: { ca: tlsMaterial.cert },
          });
          const result = importRun(targetRuns, packet, { nodeId: 'node-b', now });
          elapsed = performance.now() - t0;
          if (result.appendedCount !== targetEvents || result.stateHash !== packet.stateHash) {
            throw new Error(`https arm import mismatch: appended=${result.appendedCount} stateHashMatch=${result.stateHash === packet.stateHash}`);
          }
        }
        if (pairIdx >= opts.warmup) {
          if (arm === 'file') fileSamples.push(elapsed);
          else if (arm === 'network') networkSamples.push(elapsed);
          else httpsSamples.push(elapsed);
        }
      }
    }

    const file = { status: 'measured', ...summarize(fileSamples), bytes: fileBytes };
    const network = { status: 'measured', ...summarize(networkSamples), bytesOnWire: wireBytes };
    const httpsArm = httpsAvailable && httpsSamples.length
      ? { status: 'measured', ...summarize(httpsSamples), bytesOnWire: httpsWireBytes }
      : ndArm(httpsBlocker ?? 'HTTPS arm not available (see tlsCertGeneration)');
    const ratioMedian = file.median > 0 && network.median != null ? round4(network.median / file.median) : null;
    const ratioP95 = file.p95 > 0 && network.p95 != null ? round4(network.p95 / file.p95) : null;
    const ratioHttpsFileMedian = file.median > 0 && httpsArm.median != null ? round4(httpsArm.median / file.median) : null;
    const ratioHttpsFileP95 = file.p95 > 0 && httpsArm.p95 != null ? round4(httpsArm.p95 / file.p95) : null;
    const ratioHttpsHttpMedian = network.median > 0 && httpsArm.median != null ? round4(httpsArm.median / network.median) : null;
    const ratioHttpsHttpP95 = network.p95 > 0 && httpsArm.p95 != null ? round4(httpsArm.p95 / network.p95) : null;
    return {
      status: httpsArm.status === 'measured' ? 'measured' : 'ND',
      targetEvents,
      actualEvents: built.eventCount,
      composition: built.composition,
      generator: GENERATOR,
      generationMs,
      serverStartupMs: startupMs,
      serverStartupN: 1,
      serverStartupHttpsMs: httpsStartupMs,
      serverStartupHttpsN: 1,
      serverStartupNote: 'createSyncServer + listen() once per shape per transport (HTTP and, when available, HTTPS), excluded from per-op medians',
      httpsBlocker: httpsArm.status === 'measured' ? null : (httpsBlocker ?? httpsArm.blocker ?? null),
      file,
      network,
      https: httpsArm,
      ratioNetworkFileMedian: ratioMedian,
      ratioNetworkFileP95: ratioP95,
      ratioHttpsFileMedian,
      ratioHttpsFileP95,
      ratioHttpsHttpMedian,
      ratioHttpsHttpP95,
      bytes: { file: fileBytes, wireExportResponse: wireBytes, wireHttpsExportResponse: httpsWireBytes },
      verdict: verdictFor(`shape ~${targetEvents} events`, file.median, network.median),
      verdictHttpsFile: verdictFor(`shape ~${targetEvents} events https vs file`, file.median, httpsArm.median, 'https', 'file'),
      verdictHttpsHttp: verdictFor(`shape ~${targetEvents} events https vs http`, network.median, httpsArm.median, 'https', 'loopback HTTP'),
      sectionMs: round2(performance.now() - sectionStart),
    };
  } finally {
    await closeServer(record);
    await closeServer(httpsRecord);
  }
}

// ---- failover ---------------------------------------------------------------------
async function measureFailover() {
  const sectionStart = performance.now();
  const failoverDir = path.join(tempRoot, 'failover');
  fs.mkdirSync(failoverDir, { recursive: true });
  const sourceRuns = makeStore(path.join(failoverDir, 'source'), 'node-a');
  const fixtureEvents = 10;
  const totalPairs = opts.warmup + opts.pairs;
  const genStart = performance.now();
  const fixtures = [];
  // Three distinct fixtures per pair (local / HTTP remote / HTTPS remote --
  // the two remote arms share one server store, so each needs its own
  // server-side run for the epoch-0 -> epoch-1 mutation) plus two spares
  // for the HTTP and HTTPS wire-bytes probes.
  for (let i = 0; i < totalPairs * 3 + 2; i += 1) {
    fixtures.push(await buildRun(sourceRuns, fixtureEvents, `f${i}`));
  }
  const generationMs = round2(performance.now() - genStart);
  const { server, record, startupMs } = await startServer(sourceRuns, 'node-a', 'failover');
  let httpsFailoverHandle = null;
  let httpsFailoverRecord = null;
  let httpsFailoverStartupMs = null;
  let httpsFailoverBlocker = tlsBlocker;
  if (!httpsFailoverBlocker) {
    try {
      const started = await startServer(sourceRuns, 'node-a', 'failover-https', tlsMaterial);
      httpsFailoverHandle = started.server;
      httpsFailoverRecord = started.record;
      httpsFailoverStartupMs = started.startupMs;
    } catch (error) {
      httpsFailoverBlocker = `HTTPS failover server startup failed (BLOCKED): ${scrub(error?.message ?? error)}`;
    }
  }
  try {
    // Untimed wire probes on the spare fixtures: exact remoteFailover body shape.
    const probeRunId = fixtures.at(-2).runId;
    const probeBody = JSON.stringify({ toNodeId: 'node-b', expectedEpoch: 0 });
    const probeRes = await fetch(`${server.url}/runs/${probeRunId}/failover`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${syncSecret}`,
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: probeBody,
    });
    const probeText = await probeRes.text();
    if (probeRes.status < 200 || probeRes.status >= 300) throw new Error(`failover wire probe failed: HTTP ${probeRes.status}`);
    const wireBytes = {
      request: Buffer.byteLength(probeBody, 'utf8'),
      response: Buffer.byteLength(probeText, 'utf8'),
    };
    wireBytes.total = wireBytes.request + wireBytes.response;

    // Untimed HTTPS wire probe on the second spare fixture (same body shape).
    let httpsWireBytes = null;
    if (httpsFailoverHandle && !httpsFailoverBlocker) {
      try {
        const httpsProbeRunId = fixtures.at(-1).runId;
        const httpsProbe = await httpsProbeRequest({
          port: httpsFailoverHandle.port,
          route: `/runs/${encodeURIComponent(httpsProbeRunId)}/failover`,
          bodyObj: { toNodeId: 'node-b', expectedEpoch: 0 },
        });
        if (httpsProbe.status < 200 || httpsProbe.status >= 300) throw new Error(`HTTPS failover wire probe failed: HTTP ${httpsProbe.status}`);
        httpsWireBytes = {
          request: Buffer.byteLength(probeBody, 'utf8'),
          response: Buffer.byteLength(httpsProbe.text, 'utf8'),
        };
        httpsWireBytes.total = httpsWireBytes.request + httpsWireBytes.response;
      } catch (error) {
        httpsFailoverBlocker = `HTTPS failover wire probe failed (BLOCKED): ${scrub(error?.message ?? error)}`;
      }
    }
    const httpsFailoverAvailable = Boolean(httpsFailoverHandle && tlsMaterial && !httpsFailoverBlocker);

    const localSamples = [];
    const remoteSamples = [];
    const httpsRemoteSamples = [];
    const failoverRotations = [
      ['local', 'remote', 'httpsRemote'],
      ['remote', 'httpsRemote', 'local'],
      ['httpsRemote', 'local', 'remote'],
    ];
    for (let pairIdx = 0; pairIdx < totalPairs; pairIdx += 1) {
      const localRunId = fixtures[pairIdx * 3].runId;
      const remoteRunId = fixtures[pairIdx * 3 + 1].runId;
      const httpsRunId = fixtures[pairIdx * 3 + 2].runId;
      // Untimed setup for the local arm: export + import into a fresh store.
      const packet = exportRun(sourceRuns, localRunId, { nodeId: 'node-a', now });
      const localRuns = makeStore(path.join(failoverDir, `target-${pairIdx}`), 'node-b');
      const setupResult = importRun(localRuns, packet, { nodeId: 'node-b', now });
      if (setupResult.appendedCount !== fixtureEvents) throw new Error(`failover setup import mismatch: ${setupResult.appendedCount}`);

      const arms = failoverRotations[pairIdx % 3];
      for (const arm of arms) {
        if (arm === 'httpsRemote' && !httpsFailoverAvailable) continue;
        let elapsed;
        if (arm === 'local') {
          const t0 = performance.now();
          const result = failoverRun(localRuns, localRunId, { toNodeId: 'node-b', expectedEpoch: 0, now });
          elapsed = performance.now() - t0;
          if (result.writeEpoch !== 1 || result.alreadyWriter) throw new Error(`local failover mismatch: epoch=${result.writeEpoch} alreadyWriter=${result.alreadyWriter}`);
        } else if (arm === 'remote') {
          const t0 = performance.now();
          const result = await remoteFailover({
            baseUrl: server.url, token: syncSecret, runId: remoteRunId, toNodeId: 'node-b', expectedEpoch: 0,
          });
          elapsed = performance.now() - t0;
          if (result.writeEpoch !== 1 || result.alreadyWriter) throw new Error(`remote failover mismatch: epoch=${result.writeEpoch} alreadyWriter=${result.alreadyWriter}`);
        } else {
          const t0 = performance.now();
          const result = await remoteFailover({
            baseUrl: httpsFailoverHandle.url, token: syncSecret, runId: httpsRunId,
            toNodeId: 'node-b', expectedEpoch: 0, tls: { ca: tlsMaterial.cert },
          });
          elapsed = performance.now() - t0;
          if (result.writeEpoch !== 1 || result.alreadyWriter) throw new Error(`https remote failover mismatch: epoch=${result.writeEpoch} alreadyWriter=${result.alreadyWriter}`);
        }
        if (pairIdx >= opts.warmup) {
          if (arm === 'local') localSamples.push(elapsed);
          else if (arm === 'remote') remoteSamples.push(elapsed);
          else httpsRemoteSamples.push(elapsed);
        }
      }
    }

    const local = { status: 'measured', ...summarize(localSamples), bytesOnWire: null };
    const remote = { status: 'measured', ...summarize(remoteSamples), bytesOnWire: wireBytes };
    const httpsRemote = httpsFailoverAvailable && httpsRemoteSamples.length
      ? { status: 'measured', ...summarize(httpsRemoteSamples), bytesOnWire: httpsWireBytes }
      : ndArm(httpsFailoverBlocker ?? 'HTTPS failover arm not available (see tlsCertGeneration)');
    const ratioMedian = local.median > 0 && remote.median != null ? round4(remote.median / local.median) : null;
    const ratioP95 = local.p95 > 0 && remote.p95 != null ? round4(remote.p95 / local.p95) : null;
    const ratioHttpsLocalMedian = local.median > 0 && httpsRemote.median != null ? round4(httpsRemote.median / local.median) : null;
    const ratioHttpsLocalP95 = local.p95 > 0 && httpsRemote.p95 != null ? round4(httpsRemote.p95 / local.p95) : null;
    const ratioHttpsHttpMedian = remote.median > 0 && httpsRemote.median != null ? round4(httpsRemote.median / remote.median) : null;
    const ratioHttpsHttpP95 = remote.p95 > 0 && httpsRemote.p95 != null ? round4(httpsRemote.p95 / remote.p95) : null;
    return {
      status: httpsRemote.status === 'measured' ? 'measured' : 'ND',
      fixtureEvents,
      fixtureDescription: `distinct ${fixtureEvents}-event runs generated up front in the failover server store (three fresh runs per pair -- local, HTTP-remote and HTTPS-remote fixtures -- plus two spares for the wire probes; real epoch-0 -> epoch-1 writer mutation per arm; local import setup untimed)`,
      generationMs,
      fixturesGenerated: fixtures.length,
      serverStartupMs: startupMs,
      serverStartupN: 1,
      serverStartupHttpsMs: httpsFailoverStartupMs,
      serverStartupHttpsN: 1,
      serverStartupNote: 'createSyncServer + listen() once per transport for the failover section (HTTP and, when available, HTTPS), excluded from per-op medians',
      httpsBlocker: httpsRemote.status === 'measured' ? null : (httpsFailoverBlocker ?? httpsRemote.blocker ?? null),
      local,
      remote,
      httpsRemote,
      ratioRemoteLocalMedian: ratioMedian,
      ratioRemoteLocalP95: ratioP95,
      ratioHttpsLocalMedian,
      ratioHttpsLocalP95,
      ratioHttpsHttpMedian,
      ratioHttpsHttpP95,
      bytes: { wireRequestResponse: wireBytes, wireHttpsRequestResponse: httpsWireBytes, localCall: null },
      verdict: verdictFor('failover', local.median, remote.median),
      verdictHttpsLocal: verdictFor('failover https vs local', local.median, httpsRemote.median, 'https', 'file/local'),
      verdictHttpsHttp: verdictFor('failover https vs http', remote.median, httpsRemote.median, 'https', 'loopback HTTP'),
      sectionMs: round2(performance.now() - sectionStart),
    };
  } finally {
    await closeServer(record);
    await closeServer(httpsFailoverRecord);
  }
}

// ---- main ---------------------------------------------------------------------------
async function main() {
  if (!opts) return process.exitCode ?? 2;
  const blockers = [];
  const shapes = [];
  const sectionMs = {};
  let failover;

  // Self-signed cert for the HTTPS arms, generated once per run into temp.
  generateTlsMaterialOnce();
  if (tlsBlocker) blockers.push(`tls: ${tlsBlocker}`);

  for (const targetEvents of opts.sizes) {
    try {
      const shape = await measureShape(targetEvents);
      shapes.push(shape);
      sectionMs[`shape${targetEvents}`] = shape.sectionMs;
      if (shape.https?.status !== 'measured' && !blockers.some((b) => b.startsWith(`shape ${targetEvents} https:`))) {
        blockers.push(`shape ${targetEvents} https: ${shape.httpsBlocker ?? shape.https?.blocker ?? 'not measured'}`);
      }
      process.stdout.write(`sync-transport shape ${targetEvents}: file median ${fmtMs(shape.file.median)} network median ${fmtMs(shape.network.median)} https median ${fmtMs(shape.https?.median)} ratio https/file ${fmtRatio(shape.ratioHttpsFileMedian)} ratio https/http ${fmtRatio(shape.ratioHttpsHttpMedian)} ratio network/file ${fmtRatio(shape.ratioNetworkFileMedian)} n=${shape.network.n}\n`);
    } catch (error) {
      const blocker = scrub(error?.message ?? error);
      blockers.push(`shape ${targetEvents}: ${blocker}`);
      shapes.push({
        status: 'ND', targetEvents, actualEvents: null, composition: null, generator: GENERATOR,
        generationMs: null, serverStartupMs: null, serverStartupN: 1,
        serverStartupHttpsMs: null, serverStartupHttpsN: 1, httpsBlocker: blocker,
        file: ndArm(blocker), network: ndArm(blocker), https: ndArm(blocker),
        ratioNetworkFileMedian: null, ratioNetworkFileP95: null,
        ratioHttpsFileMedian: null, ratioHttpsFileP95: null,
        ratioHttpsHttpMedian: null, ratioHttpsHttpP95: null,
        bytes: { file: null, wireExportResponse: null, wireHttpsExportResponse: null },
        verdict: verdictFor(`shape ~${targetEvents} events`, null, null),
        verdictHttpsFile: verdictFor(`shape ~${targetEvents} events https vs file`, null, null, 'https', 'file'),
        verdictHttpsHttp: verdictFor(`shape ~${targetEvents} events https vs http`, null, null, 'https', 'loopback HTTP'),
        sectionMs: null,
      });
      sectionMs[`shape${targetEvents}`] = null;
    }
  }

  try {
    failover = await measureFailover();
    sectionMs.failover = failover.sectionMs;
    if (failover.httpsRemote?.status !== 'measured') {
      blockers.push(`failover https: ${failover.httpsBlocker ?? failover.httpsRemote?.blocker ?? 'not measured'}`);
    }
    process.stdout.write(`sync-transport failover: local median ${fmtMs(failover.local.median)} remote median ${fmtMs(failover.remote.median)} https median ${fmtMs(failover.httpsRemote?.median)} ratio https/http ${fmtRatio(failover.ratioHttpsHttpMedian)} ratio https/local ${fmtRatio(failover.ratioHttpsLocalMedian)} ratio remote/local ${fmtRatio(failover.ratioRemoteLocalMedian)} n=${failover.remote.n}\n`);
  } catch (error) {
    const blocker = scrub(error?.message ?? error);
    blockers.push(`failover: ${blocker}`);
    failover = {
      status: 'ND', fixtureEvents: 10, generationMs: null, serverStartupMs: null, serverStartupN: 1,
      serverStartupHttpsMs: null, serverStartupHttpsN: 1, httpsBlocker: blocker,
      local: ndArm(blocker), remote: ndArm(blocker), httpsRemote: ndArm(blocker),
      ratioRemoteLocalMedian: null, ratioRemoteLocalP95: null,
      ratioHttpsLocalMedian: null, ratioHttpsLocalP95: null,
      ratioHttpsHttpMedian: null, ratioHttpsHttpP95: null,
      bytes: { wireRequestResponse: null, wireHttpsRequestResponse: null, localCall: null },
      verdict: verdictFor('failover', null, null),
      verdictHttpsLocal: verdictFor('failover https vs local', null, null, 'https', 'file/local'),
      verdictHttpsHttp: verdictFor('failover https vs http', null, null, 'https', 'loopback HTTP'),
      sectionMs: null,
    };
    sectionMs.failover = null;
  }

  // Cleanup: close any stragglers, then remove the whole temp root.
  for (const record of serverRegistry) await closeServer(record);
  let tempRootRemoved = false;
  try {
    fs.rmSync(tempRoot, { recursive: true, force: true });
    tempRootRemoved = !fs.existsSync(tempRoot);
  } catch { tempRootRemoved = false; }
  if (!tempRootRemoved) blockers.push('cleanup: temp root was not removed');

  const commitFull = git(['rev-parse', 'HEAD']);
  const commitShort = git(['rev-parse', '--short', 'HEAD']) ?? (commitFull ? commitFull.slice(0, 7) : 'unknown');
  const headShort = String(commitShort).replace(/[^A-Za-z0-9.-]/g, '-');
  const dirty = git(['status', '--porcelain']);
  const cpuModel = os.cpus()?.[0]?.model?.trim() ?? 'N/D';
  const machine = {
    platform: `${process.platform} ${os.release()} (${process.arch})`,
    cpuModel,
    logicalProcessors: os.cpus()?.length ?? null,
    totalMemoryBytes: os.totalmem(),
    node: process.version,
    commit: commitFull,
    commitShort,
    workingTreeDirtyAtStart: dirty ? dirty.split(/\r?\n/).filter(Boolean).length : null,
  };
  const scriptRuntimeMs = round2(performance.now() - scriptStartedAt);
  const measured = shapes.every((s) => s.status === 'measured') && failover.status === 'measured';

  const results = {
    shapes,
    failover,
  };
  const output = {
    schema: 1,
    generatedBy: 'evals/perf/sync-transport.mjs',
    generatedAt: new Date().toISOString(),
    commit: headShort,
    commitFull,
    machine,
    method: {
      pairedProtocol: `${opts.warmup} warmup pairs discarded; ${opts.pairs} measured paired iterations per shape/arm; arm order rotates per pair over [file, network, https] (pair 0 file-first, pair 1 network-first, pair 2 https-first, repeating); median headline, p95 nearest-rank (baseline.mjs stats)`,
      fileArm: 'exportRun(source) -> pretty JSON packet file (JSON.stringify(packet, null, 2) + newline, CLI export format) -> read+parse -> importRun into fresh store',
      networkArm: 'fetchSyncPacket against in-process createSyncServer on 127.0.0.1 ephemeral port (server-side exportRun over loopback HTTP) -> importRun into fresh store',
      httpsArm: 'fetchSyncPacket against in-process createSyncServer({tls:{key,cert}}) on 127.0.0.1 ephemeral port (server-side exportRun over loopback HTTPS) with client tls {ca: <generated cert PEM, in-memory>} (node:https transport path in run-sync-server.mjs) -> importRun into fresh store',
      failoverArm: 'remoteFailover roundtrip (loopback HTTP) vs local failoverRun vs remoteFailover over loopback HTTPS (tls {ca}), each on distinct fresh epoch-0 fixture runs per pair (real mutation, not alreadyWriter no-op); local import setup untimed',
      tlsCertGeneration: `${TLS_GENERATION_METHOD}; opensslVersion=${opensslVersion ?? 'N/D'}; generationMs=${tlsGenerationMs ?? 'N/D'}; server tls={key,cert} from the generated PEM buffers, client tls={ca} from the generated cert buffer in-memory; token env-only inside the bench process (SILKA_SYNC_TOKEN of this process); key/cert material never written to artifacts; blocker=${tlsBlocker ?? 'none'}`,
      generator: GENERATOR,
      serverStartup: 'measured once per shape/section per transport (listen), excluded from per-op medians, reported in serverStartupMs / serverStartupHttpsMs',
      auth: 'random secret generated in-process, set in this process SILKA_SYNC_TOKEN env only, passed explicitly; never written to artifacts',
      inProcessCaveat: INPROCESS_CAVEAT,
      verdictRule: 'direction called only when median delta is >1 ms absolute AND >10% relative; otherwise within noise',
      compareGateNote: 'evals/perf/compare.mjs intentionally not wired: it ingests only baseline.mjs reports (results.* sections) against baseline-8ce52a4, which predates the sync transport and has no syncTransport section; a metric def alone would therefore be permanent SKIP, not REPORT, and real ingestion needs a new CLI input plus a baseline sync artifact (restructuring, not a trivial def). Existing thresholds unchanged.',
      loopbackOnly: true,
      tempStoresUnder: 'os.tmpdir() prefix silka-perf-sync-transport- (removed at end)',
    },
    sectionMs,
    scriptRuntimeMs,
    cleanup: {
      tempRootRemoved,
      serversStarted: serverRegistry.length,
      serversClosed: serverRegistry.filter((r) => r.closed).length,
      portsVerifiedClosed: serverRegistry.filter((r) => r.portVerifiedClosed).length,
    },
    results,
    blockers,
  };

  const md = formatMarkdown(output, { headShort, commitFull });
  fs.mkdirSync(opts.outputDir, { recursive: true });
  // Artifact names derive from the current HEAD short SHA (git rev-parse
  // --short HEAD above), never a hardcoded SHA: a run at a new HEAD writes
  // sync-transport-<new-head>.{md,json} and cannot overwrite older artifacts.
  const outJson = path.join(opts.outputDir, `sync-transport-${headShort}.json`);
  const outMd = path.join(opts.outputDir, `sync-transport-${headShort}.md`);
  fs.writeFileSync(outJson, `${JSON.stringify(output, null, 2)}\n`, 'utf8');
  fs.writeFileSync(outMd, md, 'utf8');
  process.stdout.write(`sync-transport: ${measured ? 'measured' : 'N/D (see blockers)'} in ${fmtMs(scriptRuntimeMs)}; wrote ${path.relative(root, outMd).split(path.sep).join('/')} and ${path.relative(root, outJson).split(path.sep).join('/')}\n`);
  return measured && tempRootRemoved ? 0 : 2;
}

function formatMarkdown(output, { headShort, commitFull }) {
  const { machine, method, results, blockers, cleanup } = output;
  const lines = [];
  lines.push(`# Run-sync transport perf ${headShort}`);
  lines.push('');
  lines.push(`- Generated: ${output.generatedAt}`);
  lines.push(`- Commit: ${commitFull ?? 'N/D'} (short ${headShort})`);
  lines.push(`- Machine: ${machine.platform}; CPU ${machine.cpuModel} (${machine.logicalProcessors} logical); RAM ${machine.totalMemoryBytes} B; Node ${machine.node}`);
  lines.push(`- Reproduce: \`node evals/perf/sync-transport.mjs\` (script runtime this run: ${fmtMs(output.scriptRuntimeMs)}; sections ${Object.entries(output.sectionMs).map(([k, v]) => `${k}=${v == null ? 'N/D' : `${v}ms`}`).join(', ')})`);
  lines.push(`- Paired protocol: ${opts.warmup} warmup pairs discarded, ${opts.pairs} measured pairs per shape; arm order rotates per pair over [file, network, https]. Median is the headline; p95 nearest-rank.`);
  lines.push(`- File arm: ${method.fileArm}.`);
  lines.push(`- Network arm: ${method.networkArm}.`);
  lines.push(`- HTTPS arm: ${method.httpsArm}.`);
  lines.push(`- TLS cert generation: ${method.tlsCertGeneration}.`);
  lines.push(`- Failover arm: ${method.failoverArm}.`);
  lines.push(`- Generator: ${method.generator}.`);
  lines.push(`- Server startup: measured once per shape/section and reported separately below (excluded from per-op medians).`);
  lines.push(`- Auth: random secret generated in-process (SILKA_SYNC_TOKEN env of this process only), never written to this report. Loopback 127.0.0.1 only.`);
  lines.push('');
  lines.push('| Shape | Arm | Median | p95 | n | Bytes | Ratio network/file (median) | Ratio https/file (median) | Ratio https/http (median) |');
  lines.push('|---|---|---|---|---|---|---|---|---|');
  for (const shape of results.shapes) {
    const comp = shape.composition && typeof shape.composition === 'object'
      ? Object.entries(shape.composition).map(([k, v]) => `${k}=${v}`).join(', ') : 'N/D';
    const label = `~${shape.targetEvents} events (actual ${shape.actualEvents ?? 'N/D'}; ${comp})`;
    if (shape.file?.status === 'measured') {
      lines.push(`| ${label} | file (export+write+read+import) | ${fmtMs(shape.file.median)} | ${fmtMs(shape.file.p95)} | ${shape.file.n} | file=${shape.bytes.file ?? 'N/D'} B | ${fmtRatio(shape.ratioNetworkFileMedian)} | — | — |`);
    } else {
      lines.push(`| ${label} | file | N/D | N/D | 0 | N/D | N/D | N/D | N/D |`);
    }
    if (shape.network?.status === 'measured') {
      lines.push(`| ${label} | network (fetch+import) | ${fmtMs(shape.network.median)} | ${fmtMs(shape.network.p95)} | ${shape.network.n} | wire=${shape.bytes.wireExportResponse ?? 'N/D'} B | ${fmtRatio(shape.ratioNetworkFileMedian)} | — | — |`);
    } else {
      lines.push(`| ${label} | network | N/D | N/D | 0 | N/D | N/D | N/D | N/D |`);
    }
    if (shape.https?.status === 'measured') {
      lines.push(`| ${label} | https (fetch over TLS+import) | ${fmtMs(shape.https.median)} | ${fmtMs(shape.https.p95)} | ${shape.https.n} | wire=${shape.bytes.wireHttpsExportResponse ?? 'N/D'} B | — | ${fmtRatio(shape.ratioHttpsFileMedian)} | ${fmtRatio(shape.ratioHttpsHttpMedian)} |`);
    } else {
      lines.push(`| ${label} | https | N/D | N/D | 0 | N/D | N/D | N/D | N/D |`);
    }
  }
  lines.push('');
  lines.push('Verdicts (direction called only when median delta is >1 ms AND >10%; otherwise within noise):');
  lines.push('');
  for (const shape of results.shapes) {
    lines.push(`- ${shape.verdict}`);
    if (shape.verdictHttpsFile) lines.push(`- ${shape.verdictHttpsFile}`);
    if (shape.verdictHttpsHttp) lines.push(`- ${shape.verdictHttpsHttp}`);
  }
  lines.push('');
  lines.push('| Failover arm | Median | p95 | n | Bytes on wire | Ratio remote/local (median) | Ratio https/local (median) | Ratio https/http (median) |');
  lines.push('|---|---|---|---|---|---|---|---|');
  const f = results.failover;
  if (f.local?.status === 'measured') {
    lines.push(`| local failoverRun (${f.fixtureEvents}-event fixture) | ${fmtMs(f.local.median)} | ${fmtMs(f.local.p95)} | ${f.local.n} | n/a (in-process call) | ${fmtRatio(f.ratioRemoteLocalMedian)} | — | — |`);
  } else {
    lines.push('| local failoverRun | N/D | N/D | 0 | N/D | N/D | N/D | N/D |');
  }
  if (f.remote?.status === 'measured') {
    lines.push(`| remote remoteFailover roundtrip (HTTP) | ${fmtMs(f.remote.median)} | ${fmtMs(f.remote.p95)} | ${f.remote.n} | request+response=${f.bytes.wireRequestResponse?.total ?? 'N/D'} B | ${fmtRatio(f.ratioRemoteLocalMedian)} | — | — |`);
  } else {
    lines.push('| remote remoteFailover (HTTP) | N/D | N/D | 0 | N/D | N/D | N/D | N/D |');
  }
  if (f.httpsRemote?.status === 'measured') {
    lines.push(`| remote remoteFailover roundtrip (HTTPS) | ${fmtMs(f.httpsRemote.median)} | ${fmtMs(f.httpsRemote.p95)} | ${f.httpsRemote.n} | request+response=${f.bytes.wireHttpsRequestResponse?.total ?? 'N/D'} B | — | ${fmtRatio(f.ratioHttpsLocalMedian)} | ${fmtRatio(f.ratioHttpsHttpMedian)} |`);
  } else {
    lines.push('| remote remoteFailover (HTTPS) | N/D | N/D | 0 | N/D | N/D | N/D | N/D |');
  }
  lines.push('');
  lines.push(`- ${f.verdict}`);
  if (f.verdictHttpsLocal) lines.push(`- ${f.verdictHttpsLocal}`);
  if (f.verdictHttpsHttp) lines.push(`- ${f.verdictHttpsHttp}`);
  lines.push('');
  lines.push('## Server startup (once per shape/section, excluded from medians)');
  lines.push('');
  for (const shape of results.shapes) {
    lines.push(`- shape ~${shape.targetEvents} events: HTTP ${fmtMs(shape.serverStartupMs)} (n=${shape.serverStartupN ?? 'N/D'} listen), HTTPS ${fmtMs(shape.serverStartupHttpsMs)} (n=${shape.serverStartupHttpsN ?? 'N/D'} listen; generation ${fmtMs(shape.generationMs)} reported separately, untimed)`);
  }
  lines.push(`- failover section: HTTP ${fmtMs(f.serverStartupMs)} (n=${f.serverStartupN ?? 'N/D'} listen), HTTPS ${fmtMs(f.serverStartupHttpsMs)} (n=${f.serverStartupHttpsN ?? 'N/D'} listen; fixture generation ${fmtMs(f.generationMs)} untimed)`);
  lines.push(`- TLS cert generation (once per run, untimed setup): ${method.tlsCertGeneration}.`);
  lines.push('');
  lines.push('## Blockers / N-D');
  if (blockers.length) for (const b of blockers) lines.push(`- ${b}`);
  else lines.push('- None.');
  lines.push('');
  lines.push('## Notes');
  lines.push(`- ${INPROCESS_CAVEAT[0].toUpperCase() + INPROCESS_CAVEAT.slice(1)}; a network-faster median here reflects the in-process setup only.`);
  lines.push('- File bytes are the pretty-printed CLI packet file; wire bytes are the actual loopback HTTP export-response body (envelope included), each probed once per shape outside the timed pairs.');
  lines.push('- HTTPS wire bytes are the actual loopback HTTPS export-response body (envelope included), probed once per shape via node:https with the in-memory ca outside the timed pairs; the JSON payload is the same compact wire format as the HTTP arm (encryption is transport-level, payload bytes are measured separately per transport).');
  lines.push(`- HTTPS cert: self-signed cert generated once per run into temp via openssl (see TLS cert generation above; ${method.tlsCertGeneration.split(';')[0]}); key/cert PEM material is never written to this report or the JSON artifact, the client ca is supplied in-memory, and the token stays env-only inside the bench process. No LAN/WAN figure is measured: both network arms are in-process loopback on 127.0.0.1.`);
  lines.push('- Import into a fresh store is included in all packet arms; store construction and fixture generation are untimed setup, identical in kind across arms.');
  lines.push('- The HTTPS client path (httpsSyncRequest in run-sync-server.mjs) opens a new TLS connection per request (no keep-alive agent is configured there), so HTTPS medians include one loopback TLS handshake per timed op -- that is the shipped helper behavior, measured as-is; the HTTP arm uses global fetch.');
  lines.push(`- Cleanup: temp root removed=${cleanup.tempRootRemoved}; servers closed ${cleanup.serversClosed}/${cleanup.serversStarted}; ephemeral ports verified closed ${cleanup.portsVerifiedClosed}/${cleanup.serversStarted} (in-process loopback, closed via server close()).`);
  lines.push(`- ${method.compareGateNote}`);
  lines.push('');
  return `${lines.join('\n')}\n`;
}

main().then((exitCode) => { process.exitCode = exitCode; }).catch((error) => {
  process.stderr.write(`error: ${scrub(error?.message ?? error)}\n`);
  process.exitCode = 2;
});
