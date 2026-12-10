#!/usr/bin/env node
// Reproducible performance baseline for Silka (MISSION-PERSISTENT-AGENTS.md §2.1).
//
// Usage: node evals/perf/baseline.mjs [options]
//   --hub-reps=<n>            measured hub starts (default 5, plus 1 warmup discarded)
//   --bridge-reps=<n>         measured bridge starts (default 5, plus 1 warmup discarded)
//   --supervisor-n=<n>        measured ticks per condition (default 250, plus 25 warmup each)
//   --terminal-pairs=<n>      observeRuntime vs status pairs (default 100, plus 10 warmup)
//   --replay-pairs=<n>        fast vs locked replay pairs (default 200, plus 10 warmup)
//   --resource-idle-sec=<n>   idle resource window seconds (default 15)
//   --resource-load-sec=<n>   load resource window seconds (default 10)
//   --skip-evals-smoke        skip the evals smoke subprocess (reported N/D)
//   --skip-resources          skip the hub RAM/CPU windows (reported N/D)
//   --sections=<a,b,...>      run only these sections (default: all). Valid names:
//                             hubStartup,bridgeStartup,resources,supervisor,terminal,
//                             replay,installSize,evalsSmoke. Skipped sections are
//                             reported as N/D with a "skipped via --sections" blocker.
//                             Default (no flag) behavior is unchanged.
//
// Every number in the emitted report is measured by running this script on
// the current machine. Anything that cannot be measured on the current
// machine is reported as N/D with the exact blocker; nothing is estimated.
// All hubs/bridges are spawned by this script on ephemeral ports with temp
// HOME/SILKA_* dirs, and only those processes are killed. All temp dirs are
// created under os.tmpdir() with prefix silka-perf-baseline- and removed.

import { spawn, execFile, execFileSync } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { promisify } from 'node:util';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import {
  exitedFromRuntimeFileSync,
  isRetryableHubProbeError,
  probeAuthenticatedMcp,
  waitForHubReady,
} from '../../scripts/hub-ready.mjs';

const execFileP = promisify(execFile);
const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..', '..');
const cli = path.join(root, 'src', 'silka', 'cli.mjs');
const scriptStartedAt = performance.now();
const secrets = [];

// ---- arguments -------------------------------------------------------------
const SECTION_NAMES = ['hubStartup', 'bridgeStartup', 'resources', 'supervisor', 'terminal', 'replay', 'installSize', 'evalsSmoke'];

function parseArgs(argv) {
  const o = {
    hubReps: 5, bridgeReps: 5, supervisorN: 250, terminalPairs: 100, replayPairs: 200,
    resourceIdleSec: 15, resourceLoadSec: 10, skipEvalsSmoke: false, skipResources: false,
    sections: null,
  };
  const num = (name) => {
    const v = o[name];
    if (!Number.isInteger(v) || v < 0) throw new Error(`${name} must be a non-negative integer`);
    return v;
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const take = (flag) => {
      if (arg.includes('=')) return arg.split('=').slice(1).join('=');
      i += 1;
      if (argv[i] === undefined) throw new Error(`${flag} requires a value`);
      return argv[i];
    };
    if (arg.startsWith('--hub-reps')) o.hubReps = Number(take('--hub-reps'));
    else if (arg.startsWith('--bridge-reps')) o.bridgeReps = Number(take('--bridge-reps'));
    else if (arg.startsWith('--supervisor-n')) o.supervisorN = Number(take('--supervisor-n'));
    else if (arg.startsWith('--terminal-pairs')) o.terminalPairs = Number(take('--terminal-pairs'));
    else if (arg.startsWith('--replay-pairs')) o.replayPairs = Number(take('--replay-pairs'));
    else if (arg.startsWith('--resource-idle-sec')) o.resourceIdleSec = Number(take('--resource-idle-sec'));
    else if (arg.startsWith('--resource-load-sec')) o.resourceLoadSec = Number(take('--resource-load-sec'));
    else if (arg === '--skip-evals-smoke') o.skipEvalsSmoke = true;
    else if (arg === '--skip-resources') o.skipResources = true;
    else if (arg.startsWith('--sections')) {
      const raw = take('--sections');
      const names = String(raw).split(',').map((s) => s.trim()).filter(Boolean);
      for (const name of names) {
        if (!SECTION_NAMES.includes(name)) {
          throw new Error(`unknown section: ${name} (valid: ${SECTION_NAMES.join(',')})`);
        }
      }
      if (!names.length) throw new Error('--sections requires at least one section name');
      o.sections = new Set(names);
    }
    else if (arg === '--help' || arg === '-h') o.help = true;
    else throw new Error(`unknown option: ${arg}`);
  }
  num('hubReps'); num('bridgeReps'); num('supervisorN'); num('terminalPairs'); num('replayPairs');
  return o;
}
const opts = parseArgs(process.argv.slice(2));
if (opts.help) {
  console.log('Usage: node evals/perf/baseline.mjs [--hub-reps=<n>] [--bridge-reps=<n>] '
    + '[--supervisor-n=<n>] [--terminal-pairs=<n>] [--replay-pairs=<n>] '
    + '[--resource-idle-sec=<n>] [--resource-load-sec=<n>] [--skip-evals-smoke] [--skip-resources] '
    + `[--sections=<a,b,...>] (valid: ${SECTION_NAMES.join(',')})`);
  process.exit(0);
}

// ---- isolated temp environment (set before importing src modules) ----------
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-perf-baseline-'));
process.env.SILKA_CONFIG_DIR = path.join(tempRoot, 'inprocess-config');
process.env.SILKA_DATA_DIR = path.join(tempRoot, 'inprocess-data');
fs.mkdirSync(process.env.SILKA_CONFIG_DIR, { recursive: true });
fs.mkdirSync(process.env.SILKA_DATA_DIR, { recursive: true });

const { signalProcessTree } = await import('../../src/silka/proc.mjs');

// ---- helpers ---------------------------------------------------------------
function scrub(text) {
  let out = text == null ? '' : String(text);
  for (const secret of [...secrets].sort((a, b) => b.length - a.length)) {
    if (secret) out = out.split(secret).join('[REDACTED]');
  }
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
  // Nearest-rank p95: the smallest value covering 95% of the samples.
  const p95 = sorted[Math.max(0, Math.ceil(0.95 * sorted.length) - 1)];
  return {
    n: sorted.length, min: sorted[0], median, p95, max: sorted.at(-1),
    mean: samples.reduce((a, b) => a + b, 0) / samples.length, samples,
  };
}

const round2 = (v) => (v == null ? null : Math.round(v * 100) / 100);
function summarize(samples) {
  const s = stats(samples);
  return {
    n: s.n, min: round2(s.min), median: round2(s.median), p95: round2(s.p95),
    max: round2(s.max), mean: round2(s.mean), samplesMs: samples.map(round2),
  };
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

function portOpen(port, timeoutMs = 700) {
  return new Promise((resolve) => {
    const sock = net.connect({ host: '127.0.0.1', port });
    const done = (v) => { sock.destroy(); resolve(v); };
    sock.setTimeout(timeoutMs, () => done(false));
    sock.once('connect', () => done(true));
    sock.once('error', () => done(false));
  });
}

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

function gitSync(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }).trim();
}

function makeGitRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  gitSync(dir, 'init', '-q');
  fs.writeFileSync(path.join(dir, 'base.txt'), 'pinned-base\n');
  gitSync(dir, 'add', 'base.txt');
  gitSync(dir, '-c', 'user.name=Perf Fixture', '-c', 'user.email=perf-fixture@example.invalid', 'commit', '-qm', 'initial');
  return gitSync(dir, 'rev-parse', 'HEAD');
}

function cleanEnv(extra) {
  const env = { ...process.env, ...extra };
  for (const key of ['SILKA_DEPTH', 'SILKA_AGENT', 'SILKA_TASK_ID', 'SILKA_HUB_OWNER_TOKEN']) delete env[key];
  for (const key of Object.keys(env)) {
    if (/^(?:GH|GITHUB)_(?:ENTERPRISE_)?TOKEN$/i.test(key)) delete env[key];
  }
  return env;
}

// ---- hub lifecycle (pattern: scripts/e2e-delegation.mjs) -------------------
const hubState = { starts: 0, portsVerifiedClosed: 0, portsChecked: 0 };

async function startHub(workspace) {
  hubState.starts += 1;
  const label = `hub-${hubState.starts}`;
  const dir = path.join(tempRoot, 'hubs', label);
  const home = path.join(dir, 'home');
  const configDir = path.join(dir, 'config');
  const dataDir = path.join(dir, 'data');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(configDir, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  const port = await freePort();
  const agentConfig = path.join(dir, 'agent-rack.json');
  fs.writeFileSync(agentConfig, JSON.stringify({
    transport: 'sse',
    port,
    allowedWorkspaces: [workspace],
    agents: {
      codex: {
        name: 'Perf Synthetic Codex', command: 'node',
        args: [path.join(root, 'shims', 'agent-shim.mjs'), 'codex', 'exec', '--json'],
        transport: 'codex_exec_json',
      },
    },
    security: { executionPolicy: 'workspace-write', sanitizeEnv: true, requireSseAuth: true },
  }));
  const env = cleanEnv({
    SILKA_CONFIG: agentConfig,
    SILKA_CONFIG_DIR: configDir,
    SILKA_DATA_DIR: dataDir,
    HOME: home,
    USERPROFILE: home,
  });
  const hubRuntimeFile = path.join(home, '.config', 'agent-rack', 'runtime', `sse-${port}.json`);
  let stderr = '';
  let latestToken = null;
  const probeHubReady = async ({ remainingMs } = {}) => {
    let raw;
    try {
      raw = await fsp.readFile(hubRuntimeFile, 'utf8');
    } catch (err) {
      const notReady = new Error(`runtime token not published yet (${err?.code ?? 'read failed'})`);
      notReady.code = 'E_HUB_TOKEN_NOT_READY';
      throw notReady;
    }
    let token = null;
    try { token = JSON.parse(raw)?.token; } catch { token = null; }
    if (typeof token !== 'string' || !token) {
      const notReady = new Error('runtime token not published yet (unreadable token file)');
      notReady.code = 'E_HUB_TOKEN_NOT_READY';
      throw notReady;
    }
    latestToken = token;
    if (!secrets.includes(token)) secrets.push(token);
    if (remainingMs !== undefined && remainingMs <= 0) {
      const exhausted = new Error('hub readiness deadline exhausted before MCP probe');
      exhausted.code = 'E_HUB_READY_DEADLINE';
      throw exhausted;
    }
    return probeAuthenticatedMcp({
      url: `http://127.0.0.1:${port}/sse`, token, remainingMs, clientName: 'silka-perf-baseline',
    });
  };
  const startedAt = performance.now();
  const hub = spawn(process.execPath, [cli, 'hub'], {
    cwd: root, env, stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true,
    detached: process.platform !== 'win32',
  });
  hub.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-1800); });
  const handle = {
    label, port, hub, env, agentConfig, hubRuntimeFile, workspace,
    url: `http://127.0.0.1:${port}/sse`,
    get token() { return latestToken; },
    get stderr() { return stderr; },
    readyMs: null, attempts: null,
  };
  try {
    const ready = await waitForHubReady({
      probe: probeHubReady,
      isExited: () => {
        if (hub.exitCode !== null || hub.signalCode !== null) return { code: hub.exitCode, signal: hub.signalCode };
        return exitedFromRuntimeFileSync(hubRuntimeFile);
      },
      timeoutMs: 30_000,
      intervalMs: 50,
      isRetryable: isRetryableHubProbeError,
      secrets: () => (latestToken ? [latestToken] : []),
      getStderr: () => stderr,
    });
    handle.readyMs = performance.now() - startedAt;
    handle.attempts = ready.attempts;
  } catch (err) {
    handle.readyMs = performance.now() - startedAt;
    await stopHub(handle, { verifyPort: false });
    throw Object.assign(new Error(scrub(err?.message ?? String(err))), { causeCode: err?.code ?? null });
  }
  return handle;
}

async function stopHub(handle, { verifyPort = true } = {}) {
  if (!handle?.hub) return true;
  const { hub, port } = handle;
  if (hub.pid && hub.exitCode === null && hub.signalCode === null) {
    try { signalProcessTree(hub.pid, { force: true }); } catch { /* already gone */ }
  }
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    if (hub.exitCode !== null || hub.signalCode !== null) break;
    // eslint-disable-next-line no-await-in-loop
    await delay(100);
  }
  if (hub.pid && hub.exitCode === null && hub.signalCode === null) {
    try { signalProcessTree(hub.pid, { force: true }); } catch { /* already gone */ }
    await delay(300);
  }
  await delay(300);
  if (!verifyPort) return hub.exitCode !== null || hub.signalCode !== null;
  hubState.portsChecked += 1;
  const open = await portOpen(port);
  if (!open) hubState.portsVerifiedClosed += 1;
  return !open;
}

// ---- a) hub startup ----------------------------------------------------------
async function measureHubStartup(workspace) {
  let warmupMs = null;
  const samples = [];
  const attempts = [];
  // One warmup start, discarded, so the first measured start is not the
  // first Node/module load on this machine.
  {
    const h = await startHub(workspace);
    warmupMs = round2(h.readyMs);
    attempts.push(h.attempts);
    await stopHub(h);
  }
  for (let i = 0; i < opts.hubReps; i += 1) {
    const h = await startHub(workspace);
    samples.push(h.readyMs);
    attempts.push(h.attempts);
    await stopHub(h);
  }
  return { ...summarize(samples), warmupDiscardedMs: warmupMs, attempts };
}

// ---- b) bridge startup -------------------------------------------------------
async function bridgeOnce(connectorFile, env) {
  const client = new Client({ name: 'silka-perf-baseline-bridge', version: '0.0.0' });
  const startedAt = performance.now();
  try {
    await client.connect(new StdioClientTransport({
      command: process.execPath,
      args: [cli, 'delegation-mcp', connectorFile],
      env, cwd: root, stderr: 'pipe',
    }));
    const listed = await client.listTools();
    if (!Array.isArray(listed?.tools) || !listed.tools.length) throw new Error('bridge listTools returned no tools');
    return { ms: performance.now() - startedAt, tools: listed.tools.length };
  } finally {
    await Promise.race([client.close().catch(() => {}), delay(5_000)]);
  }
}

async function measureBridgeStartup(hubHandle, connectorFile) {
  const samples = [];
  let toolCount = null;
  const warm = await bridgeOnce(connectorFile, hubHandle.env);
  await delay(300);
  for (let i = 0; i < opts.bridgeReps; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    const r = await bridgeOnce(connectorFile, hubHandle.env);
    samples.push(r.ms);
    toolCount = r.tools;
    // eslint-disable-next-line no-await-in-loop
    await delay(300);
  }
  return { ...summarize(samples), warmupDiscardedMs: round2(warm.ms), toolsListed: toolCount };
}

// ---- f) hub resources ---------------------------------------------------------
async function sampleProcesses(pids) {
  if (process.platform !== 'win32') throw new Error(`Get-Process sampler is win32-only; platform=${process.platform}`);
  const ids = pids.filter((p) => Number.isInteger(p) && p > 0).join(',');
  const script = `Get-Process -Id ${ids} -ErrorAction SilentlyContinue | Select-Object Id,WorkingSet64,CPU | ConvertTo-Json -Compress`;
  const { stdout } = await execFileP('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    windowsHide: true, timeout: 15_000,
  });
  const parsed = JSON.parse(stdout);
  const rows = Array.isArray(parsed) ? parsed : [parsed];
  return rows.map((r) => ({
    pid: Number(r.Id),
    workingSetBytes: Number(r.WorkingSet64) || 0,
    cpuSeconds: r.CPU == null ? null : Number(r.CPU),
  }));
}

async function resourceWindow(pids, durationSec, load) {
  if (process.platform !== 'win32') {
    return {
      status: 'ND', durationSec, samples: 0,
      blocker: `Get-Process resource sampler is win32-only; platform=${process.platform}`,
    };
  }
  const samples = [];
  let probes = 0;
  let loadError = null;
  const end = Date.now() + durationSec * 1000;
  const probeLoop = (async () => {
    if (!load) return;
    while (Date.now() < end) {
      try {
        // eslint-disable-next-line no-await-in-loop
        await probeAuthenticatedMcp({ url: load.url, token: load.token, budgetMs: 5_000, clientName: 'silka-perf-load' });
        probes += 1;
      } catch (err) {
        loadError = scrub(err?.message ?? String(err));
        return;
      }
    }
  })();
  // One PowerShell process samples Get-Process every 500 ms for the whole
  // window (one spawn, not one spawn per sample) and emits one JSON line
  // per sample: {t: unixMs, rows: [{Id, WorkingSet64, CPU}]}.
  // sampleProcesses() above is kept as the single-shot equivalent.
  void sampleProcesses;
  const durationMs = Math.max(1, Math.round(durationSec * 1000));
  const ids = pids.filter((p) => Number.isInteger(p) && p > 0).join(',');
  const script = `$ids=@(${ids}); $end=(Get-Date).AddMilliseconds(${durationMs}); `
    + `while((Get-Date) -lt $end){ $rows=@(Get-Process -Id $ids -ErrorAction SilentlyContinue | Select-Object Id,WorkingSet64,CPU); `
    + `$obj=[pscustomobject]@{t=[DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds(); rows=$rows}; `
    + `$obj | ConvertTo-Json -Compress -Depth 3; Start-Sleep -Milliseconds 500 }`;
  let stdout = '';
  let sampleError = null;
  try {
    const r = await new Promise((resolve, reject) => {
      execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
        windowsHide: true, timeout: durationMs + 30_000, maxBuffer: 4 * 1024 * 1024,
      }, (err, out, errOut) => (err ? reject(Object.assign(err, { stdout: out, stderr: errOut })) : resolve({ stdout: out })));
    });
    stdout = r.stdout;
  } catch (err) {
    sampleError = scrub(err?.message ?? String(err));
    stdout = err?.stdout ?? '';
  }
  await probeLoop;
  for (const line of String(stdout).split(/\r?\n/).filter(Boolean)) {
    try {
      const parsed = JSON.parse(line);
      const rows = Array.isArray(parsed.rows) ? parsed.rows : (parsed.rows ? [parsed.rows] : []);
      if (!rows.length) continue;
      samples.push({
        tMs: Number(parsed.t),
        workingSetBytes: rows.reduce((a, r) => a + (Number(r.WorkingSet64) || 0), 0),
        cpuSeconds: rows.every((r) => r.CPU != null)
          ? rows.reduce((a, r) => a + Number(r.CPU), 0) : null,
        processes: rows.length,
      });
    } catch { /* skip malformed sample line */ }
  }
  if (!samples.length) {
    return {
      status: 'ND', durationSec, samples: 0,
      blocker: `no Get-Process samples collected${sampleError ? `: ${sampleError}` : ''}`,
      probes: load ? probes : 0, loadError,
    };
  }
  const first = samples[0];
  const last = samples.at(-1);
  const ws = stats(samples.map((s) => s.workingSetBytes));
  let cpuPercentOneCore = null;
  if (first !== last && first.cpuSeconds != null && last.cpuSeconds != null
    && last.tMs > first.tMs && last.cpuSeconds >= first.cpuSeconds) {
    cpuPercentOneCore = round2(((last.cpuSeconds - first.cpuSeconds) / ((last.tMs - first.tMs) / 1000)) * 100);
  }
  return {
    durationSec, samples: samples.length,
    workingSetBytes: { min: ws.min, median: ws.median, p95: ws.p95, max: ws.max },
    cpuSecondsDelta: (first.cpuSeconds != null && last.cpuSeconds != null)
      ? round2(last.cpuSeconds - first.cpuSeconds) : null,
    cpuPercentOfOneLogicalCore: cpuPercentOneCore,
    probes: load ? probes : 0,
    loadError,
    sampleError,
    rawWorkingSetBytes: samples.map((s) => s.workingSetBytes),
  };
}

async function measureResources(hubHandle) {
  // agent-rack grandchild pid from the runtime token file.
  let rackPid = null;
  try {
    const parsed = JSON.parse(fs.readFileSync(hubHandle.hubRuntimeFile, 'utf8'));
    rackPid = Number(parsed?.pid) || null;
  } catch { /* sampler falls back to the wrapper pid only */ }
  const pids = [hubHandle.hub.pid, rackPid].filter(Boolean);
  const idle = await resourceWindow(pids, opts.resourceIdleSec, null);
  const load = await resourceWindow(pids, opts.resourceLoadSec, { url: hubHandle.url, token: hubHandle.token });
  return {
    method: 'One PowerShell process per window runs Get-Process (WorkingSet64, CPU) every 500 ms and emits JSON lines (single spawn per window); '
      + 'summed over the silka hub wrapper pid and the agent-rack grandchild pid from the runtime token file. '
      + 'CPU% is total processor seconds delta / wall seconds x100 (% of one logical core). '
      + 'Load window adds sequential authenticated MCP probes (SSE connect + listTools + close) '
      + 'against the same hub; the hub supervisor also ticks at its normal interval in both windows.',
    pidsSampled: pids.length,
    wrapperPidKnown: Boolean(hubHandle.hub.pid),
    grandchildPidKnown: Boolean(rackPid),
    idle, load,
  };
}

// ---- c) supervisor tick -------------------------------------------------------
async function measureSupervisor() {
  const { gitRun } = await import('../../src/silka/tasks/git.mjs');
  const { superviseTasksOnce } = await import('../../src/silka/tasks/supervisor.mjs');
  const { STATES } = await import('../../src/silka/tasks/states.mjs');
  const { writeTaskStore } = await import('../../src/silka/tasks/store.mjs');
  const base = path.join(tempRoot, 'supervisor');
  const idleRepo = path.join(base, 'idle');
  const busyRepo = path.join(base, 'busy');
  for (const repo of [idleRepo, busyRepo]) {
    fs.mkdirSync(repo, { recursive: true });
    const init = gitRun(repo, ['init', '-b', 'main']);
    if (!init.ok) throw new Error(`git init failed for supervisor fixture: ${scrub(init.stderr)}`);
  }
  // Idle: one discarded row only (mirrors test/supervisor-stable-tick.test.mjs).
  writeTaskStore(idleRepo, {
    version: 1, maxConcurrentTasks: 5,
    tasks: [{ id: 'discarded', state: STATES.DISCARDED }],
  });
  // Busy: one WORKING task whose hub session is reported running by the fake
  // rack, plus the same discarded row, exactly as the stable-tick test does.
  const worktreePath = path.join(busyRepo, 'worker');
  fs.mkdirSync(worktreePath, { recursive: true });
  writeTaskStore(busyRepo, {
    version: 1, maxConcurrentTasks: 5,
    tasks: [
      { id: 'worker', state: STATES.WORKING, worktreePath, sessionId: 's1', sessionAlive: true },
      { id: 'discarded', state: STATES.DISCARDED },
    ],
  });
  let unexpectedHubCalls = 0;
  const fakeRack = (sessions) => ({
    async listSessions() { return sessions; },
    async callTool() { unexpectedHubCalls += 1; throw new Error('unexpected hub call in supervisor fixture'); },
    async createSession() { unexpectedHubCalls += 1; throw new Error('unexpected hub call in supervisor fixture'); },
    async getSessionStatus() { unexpectedHubCalls += 1; throw new Error('unexpected hub call in supervisor fixture'); },
    async getSessionLogTail() { unexpectedHubCalls += 1; return { events: [] }; },
    async close() {},
  });
  const idleClient = fakeRack([]);
  const busyClient = fakeRack([{ sessionId: 's1', status: 'running' }]);
  const tick = async (client, repo) => {
    const startedAt = performance.now();
    const n = await superviseTasksOnce(client, { repoRoots: [repo] });
    return { ms: performance.now() - startedAt, n };
  };
  // Warmup discarded (25 per condition).
  for (let i = 0; i < 25; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    await tick(idleClient, idleRepo);
    // eslint-disable-next-line no-await-in-loop
    await tick(busyClient, busyRepo);
  }
  const idle = [];
  const busy = [];
  let nonZeroTicks = 0;
  for (let i = 0; i < opts.supervisorN; i += 1) {
    const order = i % 2 === 0 ? ['idle', 'busy'] : ['busy', 'idle'];
    for (const which of order) {
      // eslint-disable-next-line no-await-in-loop
      const r = which === 'idle' ? await tick(idleClient, idleRepo) : await tick(busyClient, busyRepo);
      if (r.n !== 0) nonZeroTicks += 1;
      (which === 'idle' ? idle : busy).push(r.ms);
    }
  }
  return {
    idle: summarize(idle), busy: summarize(busy),
    warmupPerConditionDiscarded: 25, nonZeroTicks, unexpectedHubCalls,
    fixture: 'temp git repos; idle=1 DISCARDED row, busy=1 WORKING (fake running session s1)+1 DISCARDED; '
      + 'fake rack listSessions only; superviseTasksOnce(repoRoots=[fixture]) in-process',
  };
}

// ---- d) terminal observation --------------------------------------------------
async function measureTerminal() {
  const { createDelegation } = await import('../../src/silka/delegation.mjs');
  const { diffSummary } = await import('../../src/silka/tasks/git.mjs');
  const base = path.join(tempRoot, 'terminal');
  const ws = path.join(base, 'ws');
  const baseCommit = makeGitRepo(ws);
  const claimed = path.join(base, 'claimed');
  gitSync(ws, 'worktree', 'add', '-q', claimed, '-b', 'perf-claimed', baseCommit);
  fs.writeFileSync(path.join(claimed, 'base.txt'), 'changed in claimed worktree\n');
  const sessionId = 'session-123456';
  let statusCalls = 0;
  const options = {
    file: path.join(base, 'ledger.json'),
    launchPollMs: 10,
    launchWaitMs: 250,
    resolveWorkspace(alias) {
      if (alias !== 'sample-api') throw Object.assign(new Error('invalid alias'), { code: 'E_SCOPE' });
      return ws;
    },
    selectAgent(workspace, role, access) {
      if (workspace !== ws || role !== 'revisar' || access !== 'read-only') {
        throw new Error(`unexpected selectAgent args (${workspace}, ${role}, ${access})`);
      }
      return { agent: 'codex' };
    },
    stamp: (prompt) => prompt,
    prepareTask: () => ({ worktreePath: claimed, baseCommit, branch: 'perf-claimed' }),
    validateTask: () => true,
    taskChanges: (entry) => {
      const d = diffSummary(entry.worktreePath, entry.baseCommit, { repoRoot: ws });
      return { available: true, files: d.files.slice(0, 30), fileCount: d.files.length, added: d.added, removed: d.removed };
    },
    readVerification: () => null,
    artifactIdentity: () => null,
    async callHub(name) {
      if (name === 'agent_session_create') return { status: 'running', sessionId, agentId: 'codex' };
      if (name === 'agent_session_status') {
        statusCalls += 1;
        return {
          status: 'completed', sessionId, supportsFollowUp: true, turnCount: 1, workspace: ws, exitCode: 0,
          summary: JSON.stringify({ summary: 'OK', files: ['base.txt'], tests: ['1 passed'], blockers: [] }),
        };
      }
      throw new Error(`unexpected hub tool ${name}`);
    },
  };
  const api = createDelegation(options);
  const spec = {
    workspace: 'sample-api', role: 'review', task: 'Review the synthetic catalog.',
    access: 'read-only', acceptance: 'Cite the check.', idempotencyKey: 'perf-terminal-1',
  };
  await api.delegate(spec);
  const observed = [];
  const full = [];
  const observeOnce = async () => {
    const o0 = performance.now();
    const ro = await api.observeRuntime({ sessionId });
    observed.push(performance.now() - o0);
    if (ro.status !== 'completed') throw new Error(`observeRuntime returned ${ro.status}`);
  };
  const statusOnce = async () => {
    const s0 = performance.now();
    const rs = await api.status({ sessionId });
    full.push(performance.now() - s0);
    if (rs.status !== 'completed' || !rs.changes?.files?.includes('base.txt')) {
      throw new Error('full status did not include the claimed-worktree change');
    }
  };
  const pair = async () => { await observeOnce(); await statusOnce(); };
  for (let i = 0; i < 10; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    await pair();
  }
  observed.length = 0;
  full.length = 0;
  statusCalls = 0;
  for (let i = 0; i < opts.terminalPairs; i += 1) {
    if (i % 2 === 0) {
      // eslint-disable-next-line no-await-in-loop
      await pair();
    } else {
      // Alternate order inside the pair: status first, then observe.
      // eslint-disable-next-line no-await-in-loop
      await statusOnce();
      // eslint-disable-next-line no-await-in-loop
      await observeOnce();
    }
  }
  return {
    observeRuntime: summarize(observed), status: summarize(full),
    warmupPairsDiscarded: 10, fakeHubStatusCalls: statusCalls,
    fixture: 'createDelegation with fake completed hub reply (mirrors test/delegation.test.mjs); '
      + 'full status runs taskChanges=diffSummary git subprocesses on a claimed temp worktree, '
      + 'observeRuntime skips taskChanges/verification/result parsing (ADR-0027, formerly ADR-17)',
  };
}

// ---- e) confirmed replay -------------------------------------------------------
async function measureReplay() {
  const { parseCompletionArgs, watchCompletion } = await import('../../src/silka/project-completion.mjs');
  const base = path.join(tempRoot, 'replay');
  fs.mkdirSync(base, { recursive: true });
  const fastFile = path.join(base, 'fast-state.json');
  const lockedFile = path.join(base, 'locked-state.json');
  const makeOpts = (stateFile) => parseCompletionArgs([
    '00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000002',
    '--config', 'profile.json', '--repo', 'owner/repo', '--pr', '7', '--state', stateFile,
  ]);
  const sent = await watchCompletion(makeOpts(fastFile), {
    status: async () => ({ sessionId: '00000000-0000-4000-8000-000000000002', turn: 1, status: 'completed' }),
    publisher: { publish: async () => 42 },
  });
  if (sent.phase !== 'sent') throw new Error('replay fixture did not reach sent phase');
  // Locked-path fixture: same bound record but commentId 0, so unlocked
  // readSent validation rejects it and watchCompletion must take the locked
  // mutate path (same trick as test/project-completion.test.mjs replay test).
  fs.writeFileSync(lockedFile, JSON.stringify({ ...sent, commentId: 0 }) + '\n');
  const forbidden = () => { throw new Error('replay must not contact runtime or publisher'); };
  const offline = { checkTarget: forbidden, publish: forbidden, find: forbidden };
  const fastOpts = makeOpts(fastFile);
  const lockedOpts = makeOpts(lockedFile);
  const fast = [];
  const locked = [];
  let fastErrors = 0;
  let lockedExpectedErrors = 0;
  let lockedUnexpected = 0;
  const runFast = async () => {
    const t0 = performance.now();
    try {
      const r = await watchCompletion(fastOpts, { status: forbidden, publisher: offline });
      if (r.phase !== 'sent') fastErrors += 1;
    } catch { fastErrors += 1; }
    fast.push(performance.now() - t0);
  };
  const runLocked = async () => {
    const t0 = performance.now();
    try {
      await watchCompletion(lockedOpts, { status: forbidden, publisher: offline });
      lockedUnexpected += 1;
    } catch (err) {
      if (/E_STATE/.test(err?.message ?? '')) lockedExpectedErrors += 1;
      else lockedUnexpected += 1;
    }
    locked.push(performance.now() - t0);
  };
  for (let i = 0; i < 10; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    await runFast();
    // eslint-disable-next-line no-await-in-loop
    await runLocked();
  }
  fast.length = 0;
  locked.length = 0;
  fastErrors = 0;
  lockedExpectedErrors = 0;
  lockedUnexpected = 0;
  for (let i = 0; i < opts.replayPairs; i += 1) {
    if (i % 2 === 0) {
      // eslint-disable-next-line no-await-in-loop
      await runFast();
      // eslint-disable-next-line no-await-in-loop
      await runLocked();
    } else {
      // eslint-disable-next-line no-await-in-loop
      await runLocked();
      // eslint-disable-next-line no-await-in-loop
      await runFast();
    }
  }
  return {
    fast: summarize(fast), locked: summarize(locked),
    warmupPairsDiscarded: 10, fastErrors, lockedExpectedStateErrors: lockedExpectedErrors, lockedUnexpected,
    fixture: 'watchCompletion on temp state files (ADR-0031, formerly ADR-21): valid sent record = unlocked readSent; '
      + 'sent record with commentId 0 = validation fall-through to locked mutate/withFileLock; '
      + 'publisher/status forbidden so no network in either path',
  };
}

// ---- g) install size ------------------------------------------------------------
function directorySize(dir) {
  let bytes = 0;
  let files = 0;
  let symlinks = 0;
  const stack = [dir];
  while (stack.length) {
    const current = stack.pop();
    let entries;
    try { entries = fs.readdirSync(current, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      const p = path.join(current, entry.name);
      if (entry.isSymbolicLink()) {
        symlinks += 1;
        try { bytes += fs.lstatSync(p).size; } catch { /* dangling */ }
      } else if (entry.isDirectory()) {
        stack.push(p);
      } else if (entry.isFile()) {
        files += 1;
        try { bytes += fs.statSync(p).size; } catch { /* vanished during walk */ }
      }
    }
  }
  return { bytes, files, symlinks };
}

function measureSizes() {
  const nmDir = path.join(root, 'node_modules');
  const nodeModules = fs.existsSync(nmDir)
    ? directorySize(nmDir)
    : { bytes: null, files: 0, symlinks: 0, blocker: 'node_modules missing in this worktree' };
  const trackedList = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8' })
    .split('\0').filter(Boolean);
  let trackedBytes = 0;
  let trackedFiles = 0;
  let trackedMissing = 0;
  for (const rel of trackedList) {
    try {
      trackedBytes += fs.statSync(path.join(root, rel)).size;
      trackedFiles += 1;
    } catch { trackedMissing += 1; }
  }
  return {
    nodeModules,
    tracked: { bytes: trackedBytes, files: trackedFiles, missing: trackedMissing, listed: trackedList.length },
    method: 'node_modules: recursive walk summing regular-file sizes (symlinks not followed, counted separately); '
      + 'tracked: git ls-files -z entries, summed as checked-out working-tree file sizes',
  };
}

// ---- h) evals smoke / tokens ------------------------------------------------------
async function measureEvalsSmoke() {
  if (opts.skipEvalsSmoke) {
    return { status: 'ND', blocker: 'skipped via --skip-evals-smoke', tokensPerCase: null };
  }
  const outDir = path.join(tempRoot, 'evals-reports');
  const startedAt = performance.now();
  let stdout = '';
  let exitCode = 0;
  try {
    const r = await execFileP(process.execPath,
      [path.join(root, 'evals', 'run.mjs'), '--smoke', '--json', '--output', outDir],
      { cwd: root, windowsHide: true, timeout: 120_000, maxBuffer: 16 * 1024 * 1024 });
    stdout = r.stdout;
  } catch (err) {
    exitCode = err.code ?? 1;
    stdout = err.stdout ?? '';
    if (!stdout) {
      return {
        status: 'ND', exitCode: Number(exitCode) || null,
        durationMs: round2(performance.now() - startedAt),
        blocker: scrub(err?.message ?? String(err)), tokensPerCase: null,
      };
    }
  }
  let report;
  try {
    report = JSON.parse(stdout);
  } catch {
    return {
      status: 'ND', exitCode: Number(exitCode) || null,
      durationMs: round2(performance.now() - startedAt),
      blocker: 'evals smoke --json output was not parseable JSON', tokensPerCase: null,
    };
  }
  const suites = {};
  let totalCases = 0;
  for (const [name, s] of Object.entries(report.suites ?? {})) {
    suites[name] = { total: s.total, ok: s.ok, precision: s.precision };
    totalCases += s.total ?? 0;
  }
  const coste = report.coste ?? {};
  const numeric = typeof coste.tokens_entrada === 'number' && typeof coste.tokens_salida === 'number';
  const totalTokens = numeric ? coste.tokens_entrada + coste.tokens_salida : null;
  return {
    status: numeric ? 'measured' : 'ND',
    exitCode: Number(exitCode) || 0,
    durationMs: round2(performance.now() - startedAt),
    command: 'node evals/run.mjs --smoke --json (equivalent to npm run evals:smoke: node evals/run.mjs --smoke; '
      + '--output redirected to a temp dir so no report is left in the repo)',
    model: report.modelo ?? null,
    judge: report.juez ?? null,
    smoke: report.smoke ?? null,
    result: report.resultado ?? null,
    suites, totalCases,
    tokensEntrada: numeric ? coste.tokens_entrada : null,
    tokensSalida: numeric ? coste.tokens_salida : null,
    totalTokens,
    tokensPerCase: numeric && totalCases ? round2(totalTokens / totalCases) : null,
    blocker: numeric ? null
      : `provider reported no usage for the fake smoke model (coste.tokens_entrada=${String(coste.tokens_entrada)}); never estimated`,
  };
}

// ---- machine / commit --------------------------------------------------------------
function machineInfo() {
  const cpus = os.cpus();
  let commit = null;
  let commitShort = null;
  let dirtyEntries = [];
  try { commit = gitSync(root, 'rev-parse', 'HEAD'); } catch { /* leave null */ }
  try { commitShort = gitSync(root, 'rev-parse', '--short', 'HEAD'); } catch { /* leave null */ }
  try {
    dirtyEntries = execFileSync('git', ['status', '--porcelain'], { cwd: root, encoding: 'utf8', windowsHide: true })
      .split(/\r?\n/).filter((line) => line.trim())
      .map((line) => line.slice(0, 120))
      .filter((line) => !line.includes('evals/perf/'));
  } catch { /* leave empty */ }
  return {
    platform: `${os.platform()} ${os.release()} (${process.arch})`,
    cpuModel: cpus[0]?.model?.trim() ?? null,
    logicalProcessors: cpus.length,
    totalMemoryBytes: os.totalmem(),
    node: process.version,
    commit, commitShort,
    workingTreeDirtyAtStart: dirtyEntries,
  };
}

// ---- main ----------------------------------------------------------------------------
const results = { blockers: [] };
const sectionMs = {};
const machine = machineInfo();

async function section(name, fn) {
  const t0 = performance.now();
  try {
    const value = await fn();
    sectionMs[name] = round2(performance.now() - t0);
    return value;
  } catch (err) {
    sectionMs[name] = round2(performance.now() - t0);
    const blocker = scrub(err?.message ?? String(err));
    results.blockers.push(`${name}: ${blocker}`);
    return { status: 'ND', blocker };
  }
}

// Shared temp workspace for hub/bridge (git repo with one commit).
const hubWorkspace = path.join(tempRoot, 'hub-workspace');
makeGitRepo(hubWorkspace);
const connectorFile = path.join(tempRoot, 'connector.json');
fs.writeFileSync(connectorFile, JSON.stringify({ workspaces: { api: hubWorkspace } }));

// --sections filter (default: all sections, unchanged behavior). A skipped
// section is reported N/D with an explicit blocker so consumers (compare.mjs)
// can distinguish "not measured by request" from a measurement failure.
const wants = (name) => !opts.sections || opts.sections.has(name);
const skippedSection = (name) => ({
  status: 'ND',
  blocker: `skipped via --sections (requested: ${[...opts.sections].join(',')})`,
});

// a) hub startup
results.hubStartup = wants('hubStartup')
  ? await section('hubStartup', () => measureHubStartup(hubWorkspace))
  : skippedSection('hubStartup');

// b) + f) one dedicated hub reused for bridge reps and resource windows.
// The dedicated hub is only started when at least one of its sections is wanted.
let bridgeHub = null;
if (wants('bridgeStartup') || wants('resources')) {
  try {
    bridgeHub = await startHub(hubWorkspace);
  } catch (err) {
    results.blockers.push(`bridgeHub: ${scrub(err?.message ?? String(err))}`);
  }
}
if (bridgeHub) {
  results.bridgeStartup = wants('bridgeStartup')
    ? await section('bridgeStartup', () => measureBridgeStartup(bridgeHub, connectorFile))
    : skippedSection('bridgeStartup');
  if (!wants('resources')) {
    results.resources = skippedSection('resources');
  } else if (opts.skipResources) {
    results.resources = {
      status: 'ND', blocker: 'skipped via --skip-resources (RAM/CPU windows not sampled)',
    };
  } else {
    results.resources = await section('resources', () => measureResources(bridgeHub));
  }
  await stopHub(bridgeHub);
  bridgeHub = null;
} else if (wants('bridgeStartup') || wants('resources')) {
  results.bridgeStartup = wants('bridgeStartup')
    ? { status: 'ND', blocker: 'no hub available: dedicated bridge hub failed to start (see blockers)' }
    : skippedSection('bridgeStartup');
  results.resources = wants('resources')
    ? { status: 'ND', blocker: 'no hub available: dedicated bridge hub failed to start (see blockers)' }
    : skippedSection('resources');
} else {
  results.bridgeStartup = skippedSection('bridgeStartup');
  results.resources = skippedSection('resources');
}

// c) supervisor, d) terminal, e) replay (in-process fixtures)
results.supervisor = wants('supervisor') ? await section('supervisor', measureSupervisor) : skippedSection('supervisor');
results.terminal = wants('terminal') ? await section('terminal', measureTerminal) : skippedSection('terminal');
results.replay = wants('replay') ? await section('replay', measureReplay) : skippedSection('replay');

// g) sizes, h) evals smoke
results.installSize = wants('installSize') ? await section('installSize', measureSizes) : skippedSection('installSize');
results.evalsSmoke = wants('evalsSmoke') ? await section('evalsSmoke', measureEvalsSmoke) : skippedSection('evalsSmoke');
if (wants('evalsSmoke') && results.evalsSmoke?.tokensPerCase == null && results.evalsSmoke?.blocker) {
  results.blockers.push(`tokensPerTask: ${results.evalsSmoke.blocker}`);
}

// ---- cleanup ---------------------------------------------------------------------
let tempRemoved = false;
try {
  fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  tempRemoved = !fs.existsSync(tempRoot);
} catch (err) {
  results.blockers.push(`cleanup: ${scrub(err?.message ?? String(err))}`);
}

const totalMs = round2(performance.now() - scriptStartedAt);
const report = {
  schema: 1,
  generatedAt: new Date().toISOString(),
  commit: machine.commitShort,
  commitFull: machine.commit,
  machine,
  method: {
    sections: opts.sections ? [...opts.sections] : 'all (default)',
    warmupDiscarded: 'hub 1 start, bridge 1 start, supervisor 25 ticks/condition, terminal 10 pairs, replay 10 pairs',
    pairedComparisonsAlternated: 'supervisor idle/busy, terminal observeRuntime/status, replay fast/locked alternate order per pair',
    hubReadyPollMs: 50,
    p95: 'nearest-rank',
    note: 'Numbers exist only if measured by this run; N/D entries carry the exact blocker.',
  },
  sectionMs,
  scriptRuntimeMs: totalMs,
  cleanup: { tempRootRemoved: tempRemoved, hubPortsChecked: hubState.portsChecked, hubPortsVerifiedClosed: hubState.portsVerifiedClosed },
  results,
  blockers: results.blockers,
};

// ---- markdown ----------------------------------------------------------------------
const fmtMs = (v) => (v == null ? 'N/D' : `${v.toFixed(2)} ms`);
const fmtBytes = (v) => (v == null ? 'N/D' : `${v.toLocaleString('en-US')} B (${(v / 1048576).toFixed(2)} MiB)`);
const mc = `${machine.commitShort ?? machine.commit ?? 'unknown'}`;
function row(metric, method, m, n) {
  // A skipped/failed parent section reaches here as an {status:'ND'} wrapper
  // (or undefined), never as a stats object — report N/D, not undefined.
  if (!m || typeof m !== 'object' || m.status === 'ND' || m.median == null) {
    return `| ${metric} | ${method} | N/D | N/D | ${n ?? 0} | ${mc} |`;
  }
  return `| ${metric} | ${method} | ${fmtMs(m.median)} | ${fmtMs(m.p95)} | ${m.n} | ${mc} |`;
}
const res = results.resources;
const lines = [];
lines.push(`# Performance baseline ${mc}`);
lines.push('');
lines.push(`- Generated: ${report.generatedAt}`);
lines.push(`- Commit: ${machine.commit ?? 'N/D'} (short ${mc})`);
lines.push(`- Machine: ${machine.platform}; CPU ${machine.cpuModel ?? 'N/D'} (${machine.logicalProcessors} logical); `
  + `RAM ${fmtBytes(machine.totalMemoryBytes)}; Node ${machine.node}`);
if (machine.workingTreeDirtyAtStart.length) {
  lines.push(`- Working tree at script start had unrelated dirty entries (this baseline still measures commit ${mc}): `
    + machine.workingTreeDirtyAtStart.map((e) => `\`${e}\``).join(', '));
}
lines.push(`- Reproduce: \`node evals/perf/baseline.mjs\` (script runtime this run: ${totalMs} ms; `
  + `sections ${Object.entries(sectionMs).map(([k, v]) => `${k}=${v}ms`).join(', ')})`);
lines.push('- Warmup discarded: hub 1 start, bridge 1 start, supervisor 25 ticks/condition, terminal 10 pairs, replay 10 pairs.');
lines.push('- Paired comparisons alternate order per pair. p95 is nearest-rank. Median is the table headline.');
lines.push('');
lines.push('| Metric | Method (script section / pattern) | Median | p95 | n | Machine/commit |');
lines.push('|---|---|---|---|---|---|');
lines.push(row('Hub startup to ready',
  'hubStartup: spawn `silka hub` (temp env, ephemeral port), authenticated MCP probe ready via scripts/hub-ready.mjs (e2e-delegation.mjs pattern), poll 50 ms',
  results.hubStartup, opts.hubReps));
lines.push(row('Bridge startup (initialize + listTools)',
  'bridgeStartup: spawn `silka delegation-mcp` stdio, Client connect (initialize) + listTools, on a reused hub',
  results.bridgeStartup, opts.bridgeReps));
lines.push(row('Supervisor tick idle',
  'supervisor: superviseTasksOnce in-process, temp git repo, 1 DISCARDED row, fake rack listSessions=[] (test/supervisor-stable-tick.test.mjs style)',
  results.supervisor?.idle));
lines.push(row('Supervisor tick busy',
  'supervisor: same, 1 WORKING row with fake running session + 1 DISCARDED row',
  results.supervisor?.busy));
lines.push(row('Terminal observation observeRuntime',
  'terminal: createDelegation.observeRuntime, fake completed hub reply, claimed temp worktree (ADR-0027)',
  results.terminal?.observeRuntime));
lines.push(row('Terminal observation full status',
  'terminal: createDelegation.status incl. taskChanges diffSummary git subprocesses + evidence (ADR-0027 contrast)',
  results.terminal?.status));
lines.push(row('Confirmed replay fast (readSent)',
  'replay: watchCompletion on valid sent state file, unlocked readSent, publisher/status forbidden (ADR-0031)',
  results.replay?.fast));
lines.push(row('Confirmed replay locked path',
  'replay: watchCompletion on commentId=0 state file, validation fall-through to locked mutate/withFileLock (ADR-0031)',
  results.replay?.locked));
function resRow(label, w) {
  if (!w || w.status === 'ND') return `| ${label} | resources: ${scrub(w?.blocker ?? res?.blocker ?? 'not measured')} | N/D | N/D | 0 | ${mc} |`;
  const wsM = w.workingSetBytes?.median;
  return `| ${label} | resources: PowerShell Get-Process WorkingSet64 summed wrapper+agent-rack, every 500 ms | `
    + `${wsM == null ? 'N/D' : fmtBytes(wsM)} | ${w.workingSetBytes?.p95 == null ? 'N/D' : fmtBytes(w.workingSetBytes.p95)} | ${w.samples} | ${mc} |`;
}
lines.push(resRow('Hub working set idle (15 s)', res?.idle));
lines.push(resRow('Hub working set under load', res?.load));
if (res && res.idle && res.load && res.idle.status !== 'ND' && res.load.status !== 'ND') {
  const cpuFmt = (v) => (v == null ? 'N/D' : `${v}%`);
  lines.push(`| Hub CPU idle (% of one logical core) | resources: Get-Process CPU delta / wall over ${res.idle.durationSec}s idle window | ${cpuFmt(res.idle.cpuPercentOfOneLogicalCore)} | N/D | ${res.idle.samples} samples | ${mc} |`);
  lines.push(`| Hub CPU under load (% of one logical core) | resources: ${res.load.probes} sequential authenticated listTools probes in ${res.load.durationSec}s; Get-Process CPU delta / wall | ${cpuFmt(res.load.cpuPercentOfOneLogicalCore)} | N/D | ${res.load.samples} samples | ${mc} |`);
} else {
  lines.push(`| Hub CPU idle + under load | resources: ${scrub(res?.idle?.blocker ?? res?.load?.blocker ?? res?.blocker ?? 'not measured')} | N/D | N/D | 0 | ${mc} |`);
}
const sz = results.installSize;
if (sz && sz.nodeModules && sz.nodeModules.bytes != null) {
  lines.push(`| Install size node_modules | installSize: recursive regular-file walk, symlinks not followed (${sz.nodeModules.symlinks} symlinks) | ${fmtBytes(sz.nodeModules.bytes)} | N/D | ${sz.nodeModules.files} files | ${mc} |`);
} else {
  lines.push(`| Install size node_modules | installSize: ${scrub(sz?.nodeModules?.blocker ?? 'not measured')} | N/D | N/D | 0 | ${mc} |`);
}
if (sz && sz.tracked) {
  lines.push(`| Tracked repo size (checked out) | installSize: git ls-files sizes summed from working tree | ${fmtBytes(sz.tracked.bytes)} | N/D | ${sz.tracked.files} files (${sz.tracked.missing} missing) | ${mc} |`);
} else {
  lines.push(`| Tracked repo size (checked out) | installSize: not measured | N/D | N/D | 0 | ${mc} |`);
}
const ev = results.evalsSmoke;
if (ev && ev.tokensPerCase != null) {
  lines.push(`| Tokens per eval smoke case | evalsSmoke: total tokens / smoke cases | ${ev.tokensPerCase} tok/case (${ev.totalTokens} tok / ${ev.totalCases} cases) | N/D | ${ev.totalCases} | ${mc} |`);
} else {
  lines.push(`| Tokens per eval smoke case | evalsSmoke: ${scrub(ev?.blocker ?? 'not measured')} | N/D | N/D | ${ev?.totalCases ?? 0} | ${mc} |`);
}
lines.push('');
lines.push('## Blockers / N-D');
if (report.blockers.length) {
  for (const b of report.blockers) lines.push(`- ${b}`);
} else {
  lines.push('- None. Every metric above was measured by this run.');
}
lines.push('');
lines.push('## Notes');
lines.push('- Hub startup is spawn of `silka hub` node process through authenticated SSE listTools success (wrapper + agent-rack child), poll 50 ms.');
lines.push('- Bridge startup ends at listTools; it does not call a delegation tool or force a hub connection (hub link is lazy).');
lines.push('- Supervisor fixtures use a fake rack `listSessions` only; no pending starts, repairs or auto-reviews are pending in either fixture.');
lines.push('- Replay locked path is the malformed-sent fall-through (test/project-completion.test.mjs pattern); both paths use the public watchCompletion entry with network forbidden.');
lines.push('- Resource load is sequential authenticated MCP probe load (connect + listTools + close) against the isolated hub, not an in-process supervisor tick generator; the hub supervisor ticks at its normal interval in both windows.');
lines.push(`- Cleanup: temp dir removed=${tempRemoved}; hub ports verified closed ${hubState.portsVerifiedClosed}/${hubState.portsChecked}. Only processes spawned by this script were killed.`);
lines.push('');

const outMd = path.join(here, `baseline-${mc}.md`);
const outJson = path.join(here, `baseline-${mc}.json`);
// The output directory is recreated here (not assumed present) so the
// report is written even if it was removed while measurements ran.
fs.mkdirSync(here, { recursive: true });
fs.writeFileSync(outJson, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
fs.writeFileSync(outMd, `${lines.join('\n')}\n`, 'utf8');
console.log(`Wrote ${path.relative(root, outMd)} and ${path.relative(root, outJson)} in ${totalMs} ms`);
console.log(lines.filter((l) => l.startsWith('|')).join('\n'));
