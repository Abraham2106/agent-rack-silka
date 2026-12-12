import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DashboardRemoteClient } from 'agent-rack/dist/cli/dashboard/remoteClient.js';
import { DEFAULT_SSE_PORT } from 'agent-rack/dist/config/schema.js';
import { tokenFilePath } from 'agent-rack/dist/security/auth.js';
import { startQueueDispatcher } from './dispatch.mjs';
import { startMergeSupervisor } from './merge/supervisor.mjs';
import { startTaskSupervisor } from './tasks/supervisor.mjs';
import { readProcessStartMs, withFileLock, writeAtomic } from './lock.mjs';
import { signalProcessTree } from './proc.mjs';
import { createHubLink, describeNetError } from './hub-link.mjs';
import { claimHubOwnership, releaseHubOwnership, shouldSpawnHub } from './hub-owner.mjs';
import { silkaConfigDir, silkaDataDir } from './paths.mjs';

/**
 * @typedef {{ model?: string, [key: string]: unknown }} AgentRackAgentConfig
 * @typedef {{ port?: number, agents?: Record<string, AgentRackAgentConfig | undefined>, allowedWorkspaces?: string[], security?: { executionPolicy?: string, requireSseAuth?: boolean, sanitizeEnv?: boolean, [key: string]: unknown }, [key: string]: unknown }} AgentRackConfig
 * @typedef {{ root: string, configPath: string, config: AgentRackConfig, port: number, agents: string[] }} SilkaConfig
 * @typedef {{ port: number, token: string, pid: number, createdAt?: string }} HubRuntime
 * @typedef {{ prompt: string, model: string, steeredFrom: string }} SessionMeta
 * @typedef {Record<string, SessionMeta>} SessionMetaMap
 * @typedef {{ root: string, configPath: string, config: AgentRackConfig, port: number, agents: string[], runtime: HubRuntime | null, alive: boolean, url: string }} HubStatus
 */

/** Hub log in file: your console is minimized and no one reads it. */
export function hubLogPath() {
  return path.join(silkaConfigDir(), 'hub.log');
}

/**
 * @param {string} message
 * @returns {void}
 */
function hubLog(message) {
  const line = `${new Date().toISOString()} ${message}`;
  console.error(line);
  try {
    const file = hubLogPath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    // Simple Tope: If it goes beyond 1 MB it starts again.
    if (fs.existsSync(file) && fs.statSync(file).size > 1_000_000) fs.writeFileSync(file, '');
    fs.appendFileSync(file, `${line}
`);
  } catch { /* logging must not stop the hub */ }
}

export const HUB_HINT = 'Run: silka hub';

export class HubError extends Error {
  /**
   * @param {string} [detail]
   */
  constructor(detail) {
    super(detail ? `No hub is running. ${HUB_HINT} (${detail})` : `No hub is running. ${HUB_HINT}`);
    this.name = 'HubError';
  }
}

export function repoRoot() {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
}

/**
 * @returns {SilkaConfig}
 */
export function loadSilkaConfig() {
  const root = repoRoot();
  const configPath = process.env.SILKA_CONFIG
    ? path.resolve(process.env.SILKA_CONFIG)
    : path.join(root, 'agent-rack.config.json');
  if (!fs.existsSync(configPath)) {
    throw new Error('Missing agent-rack.config.json. Run: npm run setup');
  }
  /** @type {AgentRackConfig} */
  let config;
  try {
    config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`${configPath} could not be read: ${detail}`);
  }
  const port = Number.isInteger(config.port) ? /** @type {number} */ (config.port) : DEFAULT_SSE_PORT;
  const agents = Object.keys(config.agents ?? {});
  return { root, configPath, config, port, agents };
}

/**
 * @param {number} pid
 * @returns {boolean}
 */
export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const e = /** @type {{ code?: unknown } | null | undefined} */ (err);
    return e?.code === 'EPERM';
  }
}

/**
 * @param {number} port
 * @returns {HubRuntime | null}
 */
export function readRuntime(port) {
  try {
    const parsed = JSON.parse(fs.readFileSync(tokenFilePath(port), 'utf8'));
    const pid = Number(parsed?.pid);
    if (typeof parsed?.token !== 'string' || !parsed.token || !Number.isInteger(pid)) return null;
    return { port: Number(parsed.port) || port, token: parsed.token, pid, createdAt: parsed.createdAt };
  } catch {
    return null;
  }
}

/**
 * @param {number} port
 * @returns {string}
 */
function promptsFile(port) {
  return path.join(path.dirname(tokenFilePath(port)), 'silka-prompts.json');
}

/**
 * @param {number} port
 * @returns {Record<string, unknown>}
 */
function readPromptFile(port) {
  try {
    const parsed = JSON.parse(fs.readFileSync(promptsFile(port), 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * @param {unknown} value
 * @returns {SessionMeta}
 */
function normalizeMeta(value) {
  if (typeof value === 'string') return { prompt: value, model: '', steeredFrom: '' };
  if (value && typeof value === 'object') {
    const obj = /** @type {{ prompt?: unknown, model?: unknown, steeredFrom?: unknown }} */ (value);
    return {
      prompt: String(obj.prompt ?? ''),
      model: String(obj.model ?? ''),
      steeredFrom: String(obj.steeredFrom ?? ''),
    };
  }
  return { prompt: '', model: '', steeredFrom: '' };
}

/**
 * @param {number} port
 * @returns {SessionMetaMap}
 */
export function readMeta(port) {
  const raw = readPromptFile(port);
  /** @type {SessionMetaMap} */
  const meta = {};
  for (const [id, value] of Object.entries(raw)) meta[id] = normalizeMeta(value);
  return meta;
}

/**
 * @param {number} port
 * @returns {Record<string, string>}
 */
export function readPrompts(port) {
  const meta = readMeta(port);
  return Object.fromEntries(Object.entries(meta).map(([id, item]) => [id, item.prompt]));
}

/**
 * @param {number} port
 * @param {string} sessionId
 * @param {Partial<SessionMeta>} fields
 * @returns {void}
 */
export function rememberSession(port, sessionId, fields) {
  if (!sessionId) return;
  const file = promptsFile(port);
  withFileLock(`${file}.lock`, () => {
    const all = readPromptFile(port);
    const prev = normalizeMeta(all[sessionId]);
    all[sessionId] = {
      prompt: fields.prompt !== undefined ? String(fields.prompt) : prev.prompt,
      model: fields.model !== undefined ? String(fields.model) : prev.model,
      steeredFrom: fields.steeredFrom !== undefined ? String(fields.steeredFrom) : prev.steeredFrom,
    };
    writeAtomic(file, `${JSON.stringify(all)}\n`);
  });
}

/**
 * @param {number} port
 * @param {string} sessionId
 * @param {string} prompt
 * @returns {void}
 */
export function rememberPrompt(port, sessionId, prompt) {
  rememberSession(port, sessionId, { prompt });
}

const runtimeChecks = new Map();

/**
 * Is the agent-rack runtime a living process? It is not enough that the pid exists: after reboot
 * the computer remains the file of the previous agent-rack and your pid can now be from another process
 * (see: `explorer.exe`). Then `silka hub` believed that the hub was on and off to the
 * instant, while agent-rack direct did start (the port was free).
 * have started shortly before writing the runtime (`createdAt`).
 */
/**
 * @param {HubRuntime | null | undefined} runtime
 * @param {{ startOf?: (pid: number) => number | null | undefined }} [opts]
 * @returns {boolean}
 */
export function runtimeAlive(runtime, { startOf = readProcessStartMs } = {}) {
  if (!runtime || !pidAlive(runtime.pid)) return false;
  const created = Date.parse(runtime.createdAt ?? '');
  if (!Number.isFinite(created)) return true;
  const key = `${runtime.pid}|${runtime.createdAt}`;
  if (!runtimeChecks.has(key)) {
    const started = startOf(runtime.pid);
    runtimeChecks.set(key, started === null || started === undefined || !Number.isFinite(started) || (started <= created + 5_000 && created - started <= 10 * 60_000));
  }
  return runtimeChecks.get(key) ?? false;
}

/**
 * @returns {HubStatus}
 */
export function hubStatus() {
  const cfg = loadSilkaConfig();
  const runtime = readRuntime(cfg.port);
  const alive = runtimeAlive(runtime);
  return {
    ...cfg,
    runtime,
    alive,
    url: `http://127.0.0.1:${cfg.port}/sse`,
  };
}

/**
 * @param {number} ms
 * @returns {Promise<void>}
 */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Start `silka hub` (agent-rack + dispatcher) if there is no live one, and wait for the token. */
/**
 * No-variable environment of the Harness that launched Silka (TH-11): if the hub is born within
 * Claude Code, would inherit CLAUDE_CODE_* (messaging, email, account ids) and CI,
 * And I'd pass them to every subagent.
 */
/**
 * @param {Record<string, string | undefined>} [env]
 * @returns {Record<string, string | undefined>}
 */
export function harnessFreeEnv(env = process.env) {
  /** @type {Record<string, string | undefined>} */
  const out = {};
  // `silka ui` puts NODE_ENV = production only for your React; it should not reach the agents.
  const uiNodeEnv = env.SILKA_UI_NODE_ENV === '1';
  for (const [key, value] of Object.entries(env)) {
    if (/^CLAUDE_CODE_|^CLAUDECODE$|^CLAUDE_AGENT_SDK_|^CLAUDE_PROJECT_DIR$|^CLAUDE_PID$|^CI$/i.test(key)) continue;
    if (key === 'SILKA_UI_NODE_ENV' || (uiNodeEnv && key === 'NODE_ENV')) continue;
    out[key] = value;
  }
  return out;
}

/**
 * @returns {Promise<HubStatus>}
 */
export async function ensureHub() {
  const current = hubStatus();
  if (current.alive && current.runtime?.token) return current;
  // BUG-04: under lock, a single client launches the hub; the others wait for it to appear.
  const spawnIt = shouldSpawnHub(current.port, /** @type {Parameters<typeof shouldSpawnHub>[0]} */ ({ isAlive: () => hubStatus().alive }));
  if (spawnIt) {
    const cli = fileURLToPath(new URL('./cli.mjs', import.meta.url));
    const env = harnessFreeEnv(process.env);
    // In Windows the hub needs its own console: without it, the agent terminals
    // (Cursor) fail with "Can't find Bash." It opens minimized with `start /min`.
    const child = process.platform === 'win32'
      ? spawn('cmd.exe', ['/d', '/c', 'start', '"silka hub"', '/min', `"${process.execPath}"`, `"${cli}"`, 'hub'], {
        cwd: current.root, detached: true, stdio: 'ignore', windowsHide: true, windowsVerbatimArguments: true, env,
      })
      : spawn(process.execPath, [cli, 'hub'], { cwd: current.root, detached: true, stdio: 'ignore', env });
    child.unref();
  }
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    const status = hubStatus();
    if (status.alive && status.runtime?.token) return status;
    await sleep(250);
  }
  throw new HubError('the hub did not respond in time');
}

/**
 * @param {string} p
 * @returns {string}
 */
const normPath = (p) => path.resolve(String(p)).replaceAll('\\', '/').replace(/\/$/, '').toLowerCase();

/** Folder where Silka creates the worktrees tasks (outside any repo, BUG-06). */
export function silkaWorktreesRoot() {
  return path.join(silkaDataDir(), 'wt');
}

/**
 * Config that receives agent-rack: the user's no-change, plus the worktrees folder from
 * Silka in allowedWorkspaces. Without this agent-rack refuses to create the agent session in the
 * worktree ("is not within allowedWorkspaces") and no isolated task can start.
 * Only that folder is added; nothing else is opened. If it was already allowed, nothing changes.
 * @param {AgentRackConfig} config
 * @returns {AgentRackConfig}
 */
export function effectiveAgentRackConfig(config) {
  const allowed = Array.isArray(config?.allowedWorkspaces) ? config.allowedWorkspaces : [];
  const wt = silkaWorktreesRoot();
  const covered = allowed.some((w) => normPath(wt) === normPath(w) || normPath(wt).startsWith(`${normPath(w)}/`));
  return covered ? config : { ...config, allowedWorkspaces: [...allowed, wt] };
}

/**
 * Write the effective config (the user file is not touched) and return its path.
 * @param {AgentRackConfig} config
 * @param {number} port
 * @returns {string}
 */
export function writeEffectiveAgentRackConfig(config, port) {
  fs.mkdirSync(silkaWorktreesRoot(), { recursive: true });
  const file = path.join(silkaConfigDir(), `agent-rack.effective-${port}.json`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeAtomic(file, `${JSON.stringify(effectiveAgentRackConfig(config), null, 2)}\n`);
  return file;
}

/**
 * `pid`'s parent process command line if it is still alive (and was born before the child, against
 * reuse of pid); "if the father died. It serves to know if a living agent-rack is from a hub (from
 * previous code, without owner registration) or became orphan.
 * @param {unknown} pid
 * @returns {string}
 */
export function liveParentCommandLine(pid) {
  const id = Number(pid);
  if (!Number.isInteger(id) || id <= 0) return '';
  if (process.platform === 'win32') {
    const script = `$p = Get-CimInstance Win32_Process -Filter "ProcessId=${id}"; if ($p) { $q = Get-CimInstance Win32_Process -Filter "ProcessId=$($p.ParentProcessId)"; if ($q -and $q.CreationDate -le $p.CreationDate) { $q.CommandLine } }`;
    const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', windowsHide: true, timeout: 10_000 });
    return String(r.stdout || '').trim();
  }
  const ppid = Number(String(spawnSync('ps', ['-o', 'ppid=', '-p', String(id)], { encoding: 'utf8' }).stdout || '').trim());
  if (!Number.isInteger(ppid) || ppid <= 1) return '';
  return String(spawnSync('ps', ['-o', 'args=', '-p', String(ppid)], { encoding: 'utf8' }).stdout || '').trim();
}

/**
 * @param {unknown} cmd
 * @returns {boolean}
 */
const isHubCommandLine = (cmd) => /cli.mjs"?s+hub/i.test(String(cmd || ''));

/**
 * @returns {Promise<void>}
 */
export async function startHub() {
  const status = hubStatus();
  // BUG-04: one hub per port. Claim the port before starting supervisors: a hub
  // que ve a otro vivo no arranca nada.
  const claim = claimHubOwnership(status.port);
  if (!claim.ok) {
    const { pid, since } = claim.owner;
    console.log(`There is already a Silka hub in ${status.port} port (pid ${pid}, from ${since}); this does not start.`);
    console.log(`One hub per port. Your log: ${hubLogPath()}`);
    return;
  }
  process.once('exit', () => releaseHubOwnership(status.port));
  let adopt = false;
  if (status.alive) {
    const parent = liveParentCommandLine(status.runtime?.pid);
    if (isHubCommandLine(parent)) {
      // A previous code hub (no owner) is still alive with its agent-rack: it is not competing.
      releaseHubOwnership(status.port);
      console.log(`Hub is already in operation in http://127.0.0.1:${status.port} (agent-rack pid ${status.runtime?.pid}); this does not start.`);
      return;
    }
    // Plan item 4: agent-rack was orphaned (its hub had died and it had not noticed). `silka hub` kept
    // saying "already running" and exiting: nobody was running the supervisors. Now the hub adopts it.
    adopt = true;
  }
  /**
   * @param {{ token?: string }} runtime
   * @returns {Promise<import('./tasks/hub-call.mjs').HubClient>}
   */
  const connectHub = async (runtime) => {
    const client = new DashboardRemoteClient(status.url, runtime.token);
    await client.connect();
    return /** @type {DashboardRemoteClient & import('./tasks/hub-call.mjs').HubClient} */ (client);
  };
  const dispatchOptions = {
    port: status.port,
    intervalMs: 300,
    readRuntime: () => readRuntime(status.port),
    connect: connectHub,
  };
  const stopDispatch = startQueueDispatcher(/** @type {Parameters<typeof startQueueDispatcher>[0]} */ (dispatchOptions));
  hubLog(adopt
    ? `hub starting at the port ${status.port}: adopts the orphan agent-rack (pid ${status.runtime?.pid})`
    : `hub arrancando en el puerto ${status.port}`);
  const stopTasks = startTaskSupervisor({
    readRuntime: () => readRuntime(status.port),
    connect: connectHub,
    log: hubLog,
  });
  const stopMerge = startMergeSupervisor({
    readRuntime: () => readRuntime(status.port),
    connect: connectHub,
    log: hubLog,
  });
  /**
   * @param {() => void} stop
   * @returns {void}
   */
  const onSignal = (stop) => {
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    if (process.platform === 'win32') process.once('SIGBREAK', stop);
  };
  if (adopt) {
    console.log(`Hub in http://127.0.0.1:${status.port}/sse: agent-rack was already running without hub (pid ${status.runtime?.pid}); it is adopted.`);
    const pid = /** @type {number} */ (status.runtime?.pid);
    await /** @type {Promise<void>} */ (new Promise((resolve) => {
      // No child process handle: the pid is monitored; the interval (with ref) keeps the hub alive.
      const timer = setInterval(() => {
        if (!pidAlive(pid)) { clearInterval(timer); resolve(); }
      }, 2000);
      onSignal(() => {
        signalProcessTree(pid);
        setTimeout(() => signalProcessTree(pid, { force: true }), 2000).unref();
      });
    }));
    hubLog(`the adopted agent-rack (pid ${pid}) is finished; the hub is closed`);
  } else {
    const bin = path.join(status.root, 'node_modules', 'agent-rack', 'bin', 'agent-rack.js');
    console.log(`Starting hub at http://127.0.0.1:${status.port}/sse`);
    const agentRackConfig = writeEffectiveAgentRackConfig(status.config, status.port);
    hubLog(`agent-rack with worktrees allowed in ${silkaWorktreesRoot()}`);
    const rackArgs = process.env.SILKA_DURABLE_LAUNCH === '1'
      ? [fileURLToPath(new URL('./rack-host.mjs', import.meta.url)), agentRackConfig]
      : ['--import', new URL('./rack-receipt-preload.mjs', import.meta.url).href, bin, 'start', '-t', 'sse', '-c', agentRackConfig];
    const child = spawn(process.execPath, rackArgs, {
      cwd: status.root,
      stdio: 'inherit',
      env: process.env,
    });
    await /** @type {Promise<void>} */ (new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', (code, signal) => {
        if (code) process.exitCode = code;
        hubLog(`agent-rack exited (code ${code ?? '-'}${signal ? `${signal} signal` : ''}); shutting down the hub`);
        resolve();
      });
      onSignal(() => {
        signalProcessTree(child.pid);
        const force = setTimeout(() => signalProcessTree(child.pid, { force: true }), 2000);
        child.once('exit', () => clearTimeout(force));
      });
    }));
  }
  await stopDispatch();
  await stopTasks();
  await stopMerge();
  releaseHubOwnership(status.port);
}

/**
 * Open a hub client reading the current token (changes if the hub was reinitiated).
 * @returns {Promise<DashboardRemoteClient>}
 */
export async function openHubClient() {
  const status = hubStatus();
  if (!status.alive || !status.runtime?.token) throw new HubError();
  const client = new DashboardRemoteClient(status.url, status.runtime?.token);
  try {
    await client.connect();
  } catch (err) {
    await client.close().catch(() => {});
    throw new HubError(describeNetError(err));
  }
  return client;
}

/**
 * @template T
 * @param {(client: DashboardRemoteClient, status: HubStatus) => Promise<T>} fn
 * @param {{ onState?: (state: { ok: boolean, error?: string }) => void }} [opts]
 * @returns {Promise<T>}
 */
export async function withClient(fn, { onState } = {}) {
  const status = hubStatus();
  if (!status.alive || !status.runtime?.token) throw new HubError();
  // Reconnecting link: if the hub is reinitiated or the SSE connection is dropped, the following
  // Call opens again instead of failing forever with "fetch failed."
  const client = /** @type {DashboardRemoteClient} */ (createHubLink(openHubClient, { onState }));
  await client.connect();
  try {
    return await fn(client, status);
  } finally {
    await client.close().catch(() => {});
  }
}
