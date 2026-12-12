// TRIAGE-A2-FLAGS startup/RAM measurement: delegation-mcp bridge startup
// (initialize + tools/list over stdio, the baseline.mjs bridgeStartup
// endpoint) in three configurations:
//   minimal          connector without persistentRuns (control; the
//                    committed baseline-8ce52a4 bridge median 729.87 ms
//                    used this shape)
//   persistent-off   connector with persistentRuns:true, all seven
//                    SILKA_RUN_* feature flags unset (default env)
//   persistent-on    same connector, all seven flags set to '1'
// No thresholds are applied here: this script only reports medians and
// spreads. Whether a delta sits inside run-to-run spread is a judgment
// the reader (and the triage report) makes from the printed numbers.
//
// Usage: node evals/perf/flags-startup.mjs [--reps=<n>] [--warmup=<n>]
//              [--out=<file.json>] [--keep]
// Default: 5 measured reps + 1 discarded warmup per configuration.
// RSS is sampled from the bridge child pid while it is alive (win32
// WorkingSet64 via PowerShell, the baseline.mjs resources pattern);
// on other platforms RSS is reported N/D.
import { spawn, execFile } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { signalProcessTree } from '../../src/silka/proc.mjs';

const execFileP = promisify(execFile);
const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(scriptDir, '..', '..');
const cliPath = path.join(root, 'src', 'silka', 'cli.mjs');

const FLAG_NAMES = [
  'SILKA_RUN_SYNC', 'SILKA_RUN_AUTOSYNC', 'SILKA_RUN_A2A', 'SILKA_RUN_MEMORY',
  'SILKA_RUN_SELFEDIT', 'SILKA_RUN_SNAPSHOTS', 'SILKA_RUN_SCHEDULER', 'SILKA_RUN_VARIANTS', 'SILKA_RUN_BUDGETS',
];

function parseArgs(argv) {
  const opts = { reps: 5, warmup: 1, out: null, keep: false };
  for (const arg of argv) {
    if (arg.startsWith('--reps=')) opts.reps = Number(arg.slice('--reps='.length));
    else if (arg.startsWith('--warmup=')) opts.warmup = Number(arg.slice('--warmup='.length));
    else if (arg.startsWith('--out=')) opts.out = arg.slice('--out='.length);
    else if (arg === '--keep') opts.keep = true;
    else throw new Error('unknown argument: ' + arg);
  }
  if (!Number.isSafeInteger(opts.reps) || opts.reps < 1) throw new Error('--reps must be a positive integer');
  if (!Number.isSafeInteger(opts.warmup) || opts.warmup < 0) throw new Error('--warmup must be a non-negative integer');
  return opts;
}

const opts = parseArgs(process.argv.slice(2));
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const round2 = (v) => (v == null ? null : Math.round(v * 100) / 100);

function stats(samples) {
  const clean = samples.filter((v) => typeof v === 'number' && Number.isFinite(v));
  if (!clean.length) return { n: 0, min: null, median: null, mean: null, max: null, spread: null, samples: [] };
  const sorted = [...clean].sort((a, b) => a - b);
  const median = sorted.length % 2 ? sorted[(sorted.length - 1) / 2]
    : (sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2;
  return {
    n: sorted.length, min: round2(sorted[0]), median: round2(median),
    mean: round2(clean.reduce((a, b) => a + b, 0) / clean.length),
    max: round2(sorted.at(-1)), spread: round2(sorted.at(-1) - sorted[0]),
    samples: clean.map(round2),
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

async function sampleRssBytes(pid) {
  if (process.platform !== 'win32' || !Number.isInteger(pid) || pid <= 0) return null;
  try {
    const script = `Get-Process -Id ${pid} -ErrorAction SilentlyContinue | Select-Object WorkingSet64 | ConvertTo-Json -Compress`;
    const { stdout } = await execFileP('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      windowsHide: true, timeout: 15_000,
    });
    const parsed = JSON.parse(stdout);
    return typeof parsed?.WorkingSet64 === 'number' ? parsed.WorkingSet64 : null;
  } catch { return null; }
}

function bridgeOnce(connectorFile, env) {
  return new Promise((resolve, reject) => {
    const startedAt = performance.now();
    const child = spawn(process.execPath, [cliPath, 'delegation-mcp', connectorFile], {
      cwd: root, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
    });
    let buffer = '';
    let stderr = '';
    let settled = false;
    const pending = new Map();
    const fail = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.stdin?.destroy();
      if (child.pid) signalProcessTree(child.pid, { force: true }).catch(() => {});
      reject(Object.assign(err, { stderr: stderr.slice(-1200) }));
    };
    const timer = setTimeout(() => fail(new Error('bridge startup timed out after 30000 ms')), 30_000);
    child.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-2000); });
    child.on('error', fail);
    child.stdout.on('data', (chunk) => {
      buffer += chunk;
      let idx;
      while ((idx = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (!line) continue;
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        if (msg.id !== undefined && pending.has(msg.id)) {
          pending.get(msg.id)(msg);
          pending.delete(msg.id);
        }
      }
    });
    const send = (obj) => child.stdin.write(JSON.stringify(obj) + '\n');
    const request = (id, method, params) => new Promise((res) => {
      pending.set(id, res);
      send({ jsonrpc: '2.0', id, method, params });
    });
    (async () => {
      const init = await request(1, 'initialize', {
        protocolVersion: '2024-11-05', capabilities: {},
        clientInfo: { name: 'silka-perf-flags-startup', version: '0.0.0' },
      });
      if (init.error) throw new Error('initialize failed: ' + JSON.stringify(init.error));
      send({ jsonrpc: '2.0', method: 'notifications/initialized' });
      const listed = await request(2, 'tools/list', {});
      if (listed.error) throw new Error('tools/list failed: ' + JSON.stringify(listed.error));
      const tools = listed.result?.tools;
      if (!Array.isArray(tools) || !tools.length) throw new Error('tools/list returned no tools');
      const ms = performance.now() - startedAt;
      const rssBytes = await sampleRssBytes(child.pid);
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.stdin.end();
      const exited = new Promise((res) => child.once('exit', res));
      await Promise.race([exited, delay(5_000)]);
      if (child.pid && child.exitCode === null && child.signalCode === null) {
        await signalProcessTree(child.pid, { force: true }).catch(() => {});
      }
      resolve({ ms, tools: tools.length, rssBytes });
    })().catch(fail);
  });
}

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-perf-flags-'));
const workspace = path.join(tempRoot, 'workspace');
fs.mkdirSync(workspace, { recursive: true });
const agentConfig = path.join(tempRoot, 'agent-rack.json');
fs.writeFileSync(agentConfig, JSON.stringify({
  transport: 'sse',
  port: await freePort(),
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
const connectorMinimal = path.join(tempRoot, 'connector-minimal.json');
fs.writeFileSync(connectorMinimal, JSON.stringify({ workspaces: { api: workspace } }));
const connectorPersistent = path.join(tempRoot, 'connector-persistent.json');
fs.writeFileSync(connectorPersistent, JSON.stringify({ workspaces: { api: workspace }, persistentRuns: true }));

function configEnv(label, flagsOn) {
  const env = { ...process.env };
  for (const key of ['SILKA_DEPTH', 'SILKA_AGENT', 'SILKA_TASK_ID', 'SILKA_HUB_OWNER_TOKEN', 'SILKA_SYNC_TOKEN', 'SILKA_SYNC_TLS_CA', ...FLAG_NAMES]) {
    delete env[key];
  }
  for (const key of Object.keys(env)) {
    if (/^(?:GH|GITHUB)_(?:ENTERPRISE_)?TOKEN$/i.test(key)) delete env[key];
  }
  env.SILKA_CONFIG = agentConfig;
  env.SILKA_CONFIG_DIR = path.join(tempRoot, 'config-' + label);
  env.SILKA_DATA_DIR = path.join(tempRoot, 'data-' + label);
  fs.mkdirSync(env.SILKA_CONFIG_DIR, { recursive: true });
  fs.mkdirSync(env.SILKA_DATA_DIR, { recursive: true });
  if (flagsOn) for (const name of FLAG_NAMES) env[name] = '1';
  return env;
}

const configurations = [
  { label: 'minimal', connectorFile: connectorMinimal, env: configEnv('minimal', false), note: 'no persistentRuns (baseline bridge shape)' },
  { label: 'persistent-off', connectorFile: connectorPersistent, env: configEnv('persistent-off', false), note: 'persistentRuns:true, all flags unset (default env)' },
  { label: 'persistent-on', connectorFile: connectorPersistent, env: configEnv('persistent-on', true), note: 'persistentRuns:true, all seven flags =1' },
];

const results = { config: {}, errors: [] };
for (const cfg of configurations) {
  const msSamples = [];
  const rssSamples = [];
  let toolCount = null;
  let warmupMs = null;
  const errors = [];
  try {
    for (let i = 0; i < opts.warmup; i += 1) {
      const warm = await bridgeOnce(cfg.connectorFile, cfg.env);
      warmupMs = warm.ms;
      toolCount = warm.tools;
      await delay(300);
    }
    for (let i = 0; i < opts.reps; i += 1) {
      const r = await bridgeOnce(cfg.connectorFile, cfg.env);
      msSamples.push(r.ms);
      if (r.rssBytes != null) rssSamples.push(r.rssBytes);
      toolCount = r.tools;
      await delay(300);
    }
  } catch (err) {
    errors.push(String(err?.message ?? err) + (err?.stderr ? ' stderr: ' + err.stderr : ''));
  }
  results.config[cfg.label] = {
    note: cfg.note,
    reps: opts.reps,
    warmupDiscardedMs: round2(warmupMs),
    startupMs: stats(msSamples),
    rssMiB: rssSamples.length ? stats(rssSamples.map((b) => b / (1024 * 1024))) : null,
    toolsListed: toolCount,
    errors,
  };
  if (errors.length) results.errors.push(`${cfg.label}: ${errors.join(' | ')}`);
}

const artifact = {
  tool: 'evals/perf/flags-startup.mjs',
  generatedAt: new Date().toISOString(),
  host: { platform: process.platform, node: process.version, arch: os.arch() },
  method: 'spawn silka delegation-mcp (temp SILKA_CONFIG_DIR/DATA, temp connector+agent-rack.json, no hub started; stdio initialize + tools/list; RSS = child WorkingSet64 sampled after tools/list on win32, else N/D)',
  committedBaselinesForContext: {
    hubStartupMs_baseline8ce52a4: 2424.83,
    bridgeStartupMs_baseline8ce52a4_minimalShape: 729.87,
  },
  results: results.config,
};

for (const cfg of configurations) {
  const r = results.config[cfg.label];
  const ms = r.startupMs;
  const rss = r.rssMiB ? `${r.rssMiB.median} MiB (n=${r.rssMiB.n}, spread ${r.rssMiB.spread})` : 'N/D';
  console.log(`${cfg.label}: startup median ${ms.median} ms (n=${ms.n}, min ${ms.min}, max ${ms.max}, spread ${ms.spread}, warmup discarded ${r.warmupDiscardedMs} ms) | RSS ${rss} | tools listed ${r.toolsListed}${r.errors.length ? ' | ERRORS: ' + r.errors.join(' | ') : ''}`);
}

if (opts.out) {
  const outPath = path.resolve(opts.out);
  fs.writeFileSync(outPath, JSON.stringify(artifact, null, 2) + '\n');
  const mdPath = outPath.replace(/\.json$/, '.md');
  const lines = [
    '# Feature-flag bridge startup measurement (flags-startup.mjs)',
    '',
    `- Generated: ${artifact.generatedAt} | ${artifact.host.platform}/${artifact.host.arch} | node ${artifact.host.node}`,
    `- Method: ${artifact.method}`,
    `- Committed context: hub startup baseline-8ce52a4 median 2424.83 ms; bridge (minimal shape) 729.87 ms. No thresholds applied.`,
    '',
    '| Configuration | Startup median (ms) | n | Min | Max | Spread | Warmup discarded (ms) | RSS median (MiB) | Tools listed |',
    '|---|---|---|---|---|---|---|---|---|',
  ];
  for (const cfg of configurations) {
    const r = results.config[cfg.label];
    lines.push(`| ${cfg.label} | ${r.startupMs.median} | ${r.startupMs.n} | ${r.startupMs.min} | ${r.startupMs.max} | ${r.startupMs.spread} | ${r.warmupDiscardedMs} | ${r.rssMiB ? r.rssMiB.median : 'N/D'} | ${r.toolsListed} |`);
  }
  lines.push('', `Errors: ${results.errors.length ? results.errors.join(' | ') : 'none'}`, '');
  fs.writeFileSync(mdPath, lines.join('\n'));
  console.log(`wrote ${outPath} and ${mdPath}`);
}

if (!opts.keep) fs.rmSync(tempRoot, { recursive: true, force: true });
if (results.errors.length) process.exit(1);
