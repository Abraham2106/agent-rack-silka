// `silka doctor` checks. Each one receives a context (see makeContext) and returns one or
// Several points. They only read: none write, kill processes or change settings (DR-04).
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { readProcessStartMs } from '../lock.mjs';
import { silkaConfigDir, worktreesBase } from '../paths.mjs';
import { listTaskRepos } from '../tasks/repo-registry.mjs';
import { readTaskStore } from '../tasks/store.mjs';
import { detectAgents, entriesFromConfig, findInPath } from '../agents/detect.mjs';
import { point, STATUS } from './result.mjs';

export { findInPath };

/**
 * @typedef {{ pid: number, name: string, commandLine: string }} DoctorProcess
 * @typedef {'hub' | 'bridge' | 'delegation-mcp'} DoctorRole
 * @typedef {{ env: Record<string, string | undefined>, home: string, nodeVersion: string, root: string, loadConfig: () => import('../hub.mjs').SilkaConfig, defaultPort: number, runtimeFor: (port: number) => import('../hub.mjs').HubRuntime | null, worktreesRoot: () => string, listProcesses: () => DoctorProcess[], startOf: (pid: number) => number | null, probePort: (port: number, timeoutMs?: number) => Promise<boolean>, lastChangeMs: () => number | null, repos: () => string[], worktreeTools: { listTaskRepos: () => string[], worktreesBase: (repoRoot: string) => string }, taskWorktrees: (repo: string) => string[], configDir: string, hubLogFile: string }} DoctorContext
 * @typedef {(ctx: DoctorContext) => import('./result.mjs').DoctorPoint | import('./result.mjs').DoctorPoint[] | Promise<import('./result.mjs').DoctorPoint | import('./result.mjs').DoctorPoint[]>} DoctorCheck
 */

const HUB_RE = /cli\.mjs"?\s+hub\s*$/i;
const BRIDGE_RE = /cli\.mjs"?\s+bridge\s*$/i;
const DELEGATION_MCP_RE = /cli\.mjs"?\s+delegation-mcp\s+\S[^\r\n]*$/i;
const LARGE_NOTES_BYTES = 5 * 1024 * 1024;
const LARGE_LOGS_BYTES = 200 * 1024 * 1024;
const LARGE_REGISTRY_ENTRIES = 50;

/**
 * @param {unknown} p
 * @returns {string}
 */
const norm = (p) => path.resolve(String(p)).replaceAll('\\', '/').replace(/\/$/, '').toLowerCase();

/**
 * Does the `target` folder fall into any of the allowed ones (same rule as agent-rack)?
 * @param {unknown} allowed
 * @param {unknown} target
 * @returns {boolean}
 */
export function coversPath(allowed, target) {
  const t = norm(target);
  return (Array.isArray(allowed) ? allowed : []).some((w) => {
    const base = norm(w);
    return t === base || t.startsWith(`${base}/`);
  });
}

/**
 * Live processes with your command line. In Windows, PowerShell; in the rest, ps.
 * @returns {DoctorProcess[]}
 */
export function listProcesses() {
  if (process.platform === 'win32') {
    try {
      const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
        'Get-CimInstance Win32_Process | Select-Object ProcessId,Name,CommandLine | ConvertTo-Json -Compress'],
      { encoding: 'utf8', windowsHide: true, timeout: 15_000, stdio: ['ignore', 'pipe', 'ignore'] });
      const parsed = JSON.parse(out || '[]');
      return (Array.isArray(parsed) ? parsed : [parsed]).map((p) => ({
        pid: Number(p.ProcessId), name: String(p.Name ?? ''), commandLine: String(p.CommandLine ?? ''),
      }));
    } catch {
      return [];
    }
  }
  try {
    const out = execFileSync('ps', ['-eo', 'pid=,args='], { encoding: 'utf8', timeout: 15_000 });
    return out.split(/\r?\n/).flatMap((line) => {
      const m = /^\s*(\d+)\s+(.*)$/.exec(line);
      if (!m) return [];
      const args = /** @type {string} */ (m[2]);
      return [{ pid: Number(m[1]), name: path.basename(/** @type {string} */ (args.split(' ')[0])), commandLine: args }];
    });
  } catch {
    return [];
  }
}

/**
 * Procesos node que corren `cli.mjs <rol>` (hub o bridge).
 * @param {DoctorProcess[]} procs
 * @param {DoctorRole} role
 * @returns {DoctorProcess[]}
 */
export function findRoleProcesses(procs, role) {
  const re = { hub: HUB_RE, bridge: BRIDGE_RE, 'delegation-mcp': DELEGATION_MCP_RE }[role];
  if (!re) return [];
  return procs.filter((p) => /^node(\.exe)?$/i.test(p.name) && re.test(p.commandLine || ''));
}

/**
 * Time (ms) of last change of src/silka in git; null if no repo or git fails.
 * @param {string} root
 * @returns {number | null}
 */
export function lastSilkaChangeMs(root) {
  try {
    const out = execFileSync('git', ['log', '-1', '--format=%ct', '--', 'src/silka'], {
      cwd: root, encoding: 'utf8', timeout: 8_000, stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    const seconds = Number(out);
    return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : null;
  } catch {
    return null;
  }
}

/**
 * Is there anything listening in the port? Just connect and close; it sends nothing.
 * @param {number} port
 * @param {number} [timeoutMs]
 * @returns {Promise<boolean>}
 */
export function probePort(port, timeoutMs = 1500) {
  return new Promise((resolve) => {
    const sock = net.connect({ host: '127.0.0.1', port });
    /**
     * @param {boolean} ok
     * @returns {void}
     */
    const done = (ok) => { sock.destroy(); resolve(ok); };
    sock.setTimeout(timeoutMs, () => done(false));
    sock.once('connect', () => done(true));
    sock.once('error', () => done(false));
  });
}

/**
 * Size of a file tree (without following links). Deep cover not to override.
 * @param {string} dir
 * @param {number} [depth]
 * @returns {number}
 */
export function dirBytes(dir, depth = 6) {
  let total = 0;
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    try {
      if (e.isDirectory() && depth > 0) total += dirBytes(full, depth - 1);
      else if (e.isFile()) total += fs.statSync(full).size;
    } catch { /* file that disappears */ }
  }
  return total;
}

/**
 * @param {string} file
 * @returns {number}
 */
function fileBytes(file) {
  try {
    return fs.statSync(file).size;
  } catch {
    return 0;
  }
}

/**
 * @param {number} bytes
 * @returns {string}
 */
const mb = (bytes) => `${(bytes / 1024 / 1024).toFixed(1)} MB`;

/**
 * Default context. The tests replace parts (processes, port, config, repos) for not
 * depending on the equipment; the CLI uses these real values.
 * @param {Partial<DoctorContext>} [overrides]
 * @returns {Promise<DoctorContext>}
 */
export async function makeContext(overrides = {}) {
  const hub = await import('../hub.mjs');
  const { DEFAULT_SSE_PORT } = await import('agent-rack/dist/config/schema.js');
  /** @type {DoctorContext} */
  const base = {
    env: process.env,
    home: os.homedir(),
    nodeVersion: process.version,
    root: hub.repoRoot(),
    loadConfig: () => hub.loadSilkaConfig(),
    defaultPort: DEFAULT_SSE_PORT,
    runtimeFor: (port) => hub.readRuntime(port),
    worktreesRoot: () => hub.silkaWorktreesRoot(),
    listProcesses,
    startOf: readProcessStartMs,
    probePort,
    lastChangeMs: () => lastSilkaChangeMs(hub.repoRoot()),
    repos: () => listRegistry(),
    worktreeTools: { listTaskRepos, worktreesBase },
    taskWorktrees: (repo) => readTaskStore(repo).tasks.map((t) => t.worktreePath).filter(
      /** @param {string | null | undefined} w @returns {w is string} */
      (w) => Boolean(w),
    ),
    configDir: silkaConfigDir(),
    hubLogFile: hub.hubLogPath(),
  };
  return /** @type {DoctorContext} */ ({ ...base, ...overrides });
}

/**
 * Record of unfiltered repos (to count entries that no longer exist).
 * @returns {string[]}
 */
function listRegistry() {
  try {
    const parsed = /** @type {{ repos?: unknown }} */ (JSON.parse(fs.readFileSync(path.join(silkaConfigDir(), 'task-repos.json'), 'utf8')));
    return Array.isArray(parsed?.repos) ? parsed.repos.filter(
      /** @param {unknown} r @returns {r is string} */
      (r) => typeof r === 'string',
    ) : [];
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------------------------
// Puntos

/**
 * @param {DoctorContext} ctx
 * @returns {import('./result.mjs').DoctorPoint}
 */
export function checkNode(ctx) {
  const major = Number(String(ctx.nodeVersion).replace(/^v/, '').split('.')[0]);
  if (major >= 20) return point({ id: 'node', name: `Node ${ctx.nodeVersion}`, status: STATUS.OK });
  return point({
    id: 'node', name: `Node ${ctx.nodeVersion}`, status: STATUS.FAIL,
    cause: 'Silka requires Node 20 or later',
    fix: 'Install Node 20 or later and reopen your terminal',
  });
}

/**
 * agent-rack installed and agent-rack.config.json of the present and legible repo.
 * @param {DoctorContext} ctx
 * @returns {import('./result.mjs').DoctorPoint | import('./result.mjs').DoctorPoint[]}
 */
export function checkAgentRack(ctx) {
  /** @type {import('./result.mjs').DoctorPoint[]} */
  const out = [];
  /** @type {string | null} */
  let version = null;
  try {
    const req = createRequire(path.join(ctx.root, 'package.json'));
    version = JSON.parse(fs.readFileSync(req.resolve('agent-rack/package.json'), 'utf8')).version;
  } catch {
    return point({
      id: 'agent-rack', name: 'Agent Rack installation', status: STATUS.FAIL,
      cause: 'Agent Rack is missing from node_modules',
      fix: 'Run npm install or npm run setup',
    });
  }
  out.push(point({ id: 'agent-rack', name: `Agent Rack ${version} installed`, status: STATUS.OK }));
  try {
    ctx.loadConfig();
    out.push(point({ id: 'config', name: 'agent-rack.config.json is readable', status: STATUS.OK }));
  } catch (err) {
    out.push(point({
      id: 'config', name: 'agent-rack.config.json', status: STATUS.FAIL,
      cause: err instanceof Error ? err.message : String(err),
      fix: 'Run npm run setup to generate the configuration',
    }));
  }
  return out;
}

/**
 * worktrees's Silka folder should be in allowedWorkspaces of the agent-rack running
 * (BUG-08). See the effective config that the last hub wrote for this port.
 */
/**
 * @param {DoctorContext} ctx
 * @returns {import('./result.mjs').DoctorPoint}
 */
export function checkWorktreesAllowed(ctx) {
  const id = 'worktrees-allowed';
  const name = 'Allowed worktree root';
  /** @type {number} */
  let port;
  try {
    port = ctx.loadConfig().port;
  } catch {
    port = ctx.defaultPort;
  }
  const wt = ctx.worktreesRoot();
  const effective = path.join(ctx.configDir, `agent-rack.effective-${port}.json`);
  if (!fs.existsSync(effective)) {
    return point({
      id, name, status: STATUS.WARN,
      cause: `No effective configuration for port ${port}; the hub has not started`,
      fix: 'Start the hub with silka hub',
    });
  }
  /** @type {string[]} */
  let allowed = [];
  try {
    allowed = JSON.parse(fs.readFileSync(effective, 'utf8')).allowedWorkspaces ?? [];
  } catch {
    allowed = [];
  }
  if (coversPath(allowed, wt)) return point({ id, name, status: STATUS.OK });
  return point({
    id, name, status: STATUS.FAIL,
    cause: `Agent Rack does not allow ${wt}; isolated tasks cannot start ("is not within allowedWorkspaces")`,
    fix: 'Restart the hub with silka hub to regenerate its effective configuration',
  });
}

/**
 * Hubs vivos: uno solo, y respondiendo.
 * @param {DoctorContext} ctx
 * @returns {Promise<import('./result.mjs').DoctorPoint>}
 */
export async function checkHubs(ctx) {
  const procs = ctx.listProcesses();
  const hubs = findRoleProcesses(procs, 'hub');
  if (hubs.length === 0) {
    return point({
      id: 'hub', name: 'hub', status: STATUS.WARN,
      cause: 'No hub is running',
      fix: 'Start the hub with silka hub',
    });
  }
  if (hubs.length > 1) {
    return point({
      id: 'hub', name: 'hub', status: STATUS.FAIL,
      cause: `${hubs.length} hubs are running (PIDs ${hubs.map((h) => h.pid).join(', ')}) and may interfere with each other`,
      fix: 'Stop the extra hubs and keep the one listed in hub-<port>.owner.json',
    });
  }
  let port = ctx.defaultPort;
  try { port = ctx.loadConfig().port; } catch { /* use the default port if no configuration is available */ }
  const responds = await ctx.probePort(port);
  if (responds) return point({ id: 'hub', name: `One hub responding on port ${port} (PID ${/** @type {DoctorProcess} */ (hubs[0]).pid})`, status: STATUS.OK });
  return point({
    id: 'hub', name: `hub (pid ${/** @type {DoctorProcess} */ (hubs[0]).pid})`, status: STATUS.FAIL,
    cause: `The hub is running but does not respond on port ${port}`,
    fix: 'Stop the hub and start it again with silka hub',
  });
}

/**
 * Live hubs and brigs that were started before the last change of src/silka (old code).
 * @param {DoctorContext} ctx
 * @returns {Promise<import('./result.mjs').DoctorPoint[]>}
 */
export async function checkRunningCodeAge(ctx) {
  /** @type {import('./result.mjs').DoctorPoint[]} */
  const out = [];
  const lastChange = ctx.lastChangeMs();
  const procs = ctx.listProcesses();
  /** @type {Array<{ role: DoctorRole, id: string, label: string, fix: string }>} */
  const roles = [
    { role: 'bridge', id: 'bridge', label: 'MCP bridge', fix: 'Reconnect the MCP bridge or open a new session' },
    { role: 'delegation-mcp', id: 'delegation-mcp-code', label: 'delegation MCP',
      fix: 'Reconnect the project MCP or restart its run watcher separately' },
    { role: 'hub', id: 'hub-code', label: 'hub', fix: 'Restart the hub with silka hub' },
  ];
  for (const r of roles) {
    const alive = findRoleProcesses(procs, r.role);
    if (alive.length === 0) continue;
    if (!lastChange) {
      out.push(point({ id: r.id, name: `${r.label} with current code`, status: STATUS.WARN, cause: 'Could not read the date of the last Git change', fix: 'Check that the repository has a Git history' }));
      continue;
    }
    /** @type {number[]} */
    const stale = [];
    for (const p of alive) {
      const started = await ctx.startOf(p.pid);
      if (started !== null && Number.isFinite(started) && started + 5000 < lastChange) stale.push(p.pid);
    }
    if (stale.length) {
      out.push(point({
        id: r.id, name: `${r.label} with current code`, status: STATUS.WARN,
        cause: `Started before the latest Silka source change; may be stale (PIDs ${stale.join(', ')})`,
        fix: r.fix,
      }));
    } else {
      out.push(point({ id: r.id, name: `${r.label} with current code (${alive.length})`, status: STATUS.OK }));
    }
  }
  if (out.length === 0) out.push(point({ id: 'bridge', name: 'No bridges or hub running', status: STATUS.OK }));
  return out;
}

/**
 * Each configured agent CLI: installed and session started (if you can check).
 * @param {DoctorContext} ctx
 * @returns {import('./result.mjs').DoctorPoint | import('./result.mjs').DoctorPoint[]}
 */
export function checkAgentClis(ctx) {
  /** @type {import('../hub.mjs').AgentRackConfig} */
  let config;
  try {
    config = ctx.loadConfig().config;
  } catch {
    return point({ id: 'agent-clis', name: 'Agent CLIs', status: STATUS.WARN, cause: 'Cannot check the CLIs without configuration', fix: 'Fix agent-rack.config.json (see the configuration check)' });
  }
  /** @type {import('./result.mjs').DoctorPoint[]} */
  const out = [];
  const detected = detectAgents(entriesFromConfig(config.agents), { env: ctx.env, home: ctx.home });
  for (const { agent, bin, installed, authFile, session } of detected) {
    const id = `cli-${agent}`;
    if (!installed) {
      out.push(point({ id, name: `${agent} CLI`, status: STATUS.FAIL, cause: `Cannot find "${bin ?? '(no command)'}" on PATH`, fix: `Install the ${agent} CLI and open a new terminal` }));
    } else if (session === null) {
      out.push(point({ id, name: `${agent} CLI installed`, status: STATUS.WARN, cause: 'Silka cannot check sign-in for this CLI', fix: `Check whether you are signed into ${agent}` }));
    } else if (session) {
      out.push(point({ id, name: `${agent} CLI installed and signed in`, status: STATUS.OK }));
    } else {
      out.push(point({ id, name: `${agent} CLI not signed in`, status: STATUS.FAIL, cause: `No credentials found for ${agent} (${authFile})`, fix: `Sign into ${agent} from your terminal` }));
    }
  }
  return out.length ? out : point({ id: 'agent-clis', name: 'Agent CLIs', status: STATUS.WARN, cause: 'No agents are configured', fix: 'Add an agent in agent-rack.config.json' });
}

/**
 * Registration reviews: entries that no longer exist or have no tasks.
 * @param {DoctorContext} ctx
 * @returns {import('./result.mjs').DoctorPoint}
 */
export function checkRepoRegistry(ctx) {
  const entries = ctx.repos();
  const stale = entries.filter((repo) => !fs.existsSync(path.join(repo, '.silka', 'tasks-v1')));
  if (stale.length === 0 && entries.length <= LARGE_REGISTRY_ENTRIES) {
    return point({ id: 'registry', name: `Repository registry (${entries.length})`, status: STATUS.OK });
  }
  const cause = stale.length
    ? `${stale.length} of ${entries.length} registered repositories are missing or have no tasks`
    : `The registry lists ${entries.length} repositories`;
  return point({
    id: 'registry', name: `Repository registry (${entries.length})`, status: STATUS.WARN,
    cause, fix: 'The hub ignores those entries. Remove obsolete entries from task-repos.json in the Silka config directory',
  });
}

/**
 * Orphan worktrees and broken-mode node links, in the registered repos.
 * @param {DoctorContext} ctx
 * @returns {import('./result.mjs').DoctorPoint[]}
 */
export function checkWorktrees(ctx) {
  let orphans = 0;
  /** @type {string[]} */
  const brokenLinks = [];
  for (const repo of ctx.worktreeTools.listTaskRepos()) {
    const base = ctx.worktreeTools.worktreesBase(repo);
    if (!fs.existsSync(base)) continue;
    const referenced = new Set(ctx.taskWorktrees(repo).map((w) => norm(w)));
    for (const dirent of fs.readdirSync(base, { withFileTypes: true })) {
      if (!dirent.isDirectory()) continue;
      const dir = path.join(base, dirent.name);
      if (!referenced.has(norm(dir))) orphans += 1;
      if (isBrokenLink(path.join(dir, 'node_modules'))) brokenLinks.push(dir);
    }
  }
  return [
    orphans
      ? point({ id: 'worktrees', name: `Orphaned worktrees (${orphans})`, status: STATUS.WARN, cause: `${orphans} worktree directories are not linked to any task`, fix: 'Check with silka task ls. Before running git worktree remove, detach the node_modules junction with rmdir (never use /s)' })
      : point({ id: 'worktrees', name: 'Orphaned worktrees (none)', status: STATUS.OK }),
    brokenLinks.length
      ? point({ id: 'node-modules-links', name: `node_modules links (${brokenLinks.length} broken)`, status: STATUS.WARN, cause: `Broken node_modules links in ${brokenLinks.length} worktrees`, fix: 'Remove the broken junction with rmdir without /s; do not delete its target' })
      : point({ id: 'node-modules-links', name: 'node_modules links (all valid)', status: STATUS.OK }),
  ];
}

/**
 * Link (junction or symlink) whose destination no longer exists.
 * @param {string} nm
 * @returns {boolean}
 */
export function isBrokenLink(nm) {
  /** @type {fs.Stats} */
  let st;
  try { st = fs.lstatSync(nm); } catch { return false; }
  if (fs.existsSync(nm)) return false;
  if (st.isSymbolicLink()) return true;
  try { return Boolean(fs.readlinkSync(nm)); } catch { return false; }
}

/**
 * Size of notes, hub logs and task logs.
 * @param {DoctorContext} ctx
 * @returns {import('./result.mjs').DoctorPoint[]}
 */
export function checkSizes(ctx) {
  /** @type {import('./result.mjs').DoctorPoint[]} */
  const out = [];
  const notes = fileBytes(path.join(ctx.configDir, 'notes.jsonl'));
  out.push(notes > LARGE_NOTES_BYTES
    ? point({ id: 'notes', name: `Notes (${mb(notes)})`, status: STATUS.WARN, cause: 'The notes file exceeds 5 MB', fix: 'Archive or remove old entries from notes.jsonl' })
    : point({ id: 'notes', name: `Notes (${mb(notes)})`, status: STATUS.OK }));
  let logs = dirBytes(path.join(ctx.configDir, 'logs'));
  for (const repo of ctx.repos()) logs += dirBytes(path.join(repo, '.silka', 'tasks-v1', 'logs'));
  out.push(logs > LARGE_LOGS_BYTES
    ? point({ id: 'logs', name: `logs (${mb(logs)})`, status: STATUS.WARN, cause: 'Logs exceed 200 MB', fix: 'Remove old task logs from the repository and Silka config log directories' })
    : point({ id: 'logs', name: `logs (${mb(logs)})`, status: STATUS.OK }));
  return out;
}

/**
 * All the checks, in the order in which they are shown.
 * @returns {DoctorCheck[]}
 */
export function defaultChecks() {
  return [
    checkNode,
    checkAgentRack,
    checkWorktreesAllowed,
    checkHubs,
    checkRunningCodeAge,
    checkAgentClis,
    checkWorktrees,
    checkRepoRegistry,
    checkSizes,
  ];
}

