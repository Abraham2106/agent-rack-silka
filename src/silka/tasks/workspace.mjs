import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import { harnessFreeEnv } from '../hub-config.mjs';
import { worktreesBase } from '../paths.mjs';
import { withFileLock } from '../lock.mjs';
import { gitRun } from './git.mjs';
import { isDeniedPath, matchesGlob, silkaSecretDenylist } from './denylist.mjs';
import { expandCommand, shellInvocation } from './recipe.mjs';
import { portsAreFree } from './ports.mjs';
import { spawnShellCommand } from './verify.mjs';

/*
 * Workspace cycle (FR-TK-13 to FR-TK- 15): file copy that git does not versione, and `run`, `stop`
 * and `archive` of one task. The status of each `run` lives in the worktree (`.silka/runs/<nombre>.json`,
 * excluded from git by excludeSilkaDir), thus survives the completion of the process that launched it.
 */

const RUNS_DIR = path.join('.silka', 'runs');
const RUN_HOST = fileURLToPath(new URL('./run-host.mjs', import.meta.url));

// ---------------------------------------------------------------------------------------------
// Copia (FR-TK-13)
// ---------------------------------------------------------------------------------------------

/** @param {string} repoRoot @returns {string[]} */
function readWorktreeInclude(repoRoot) {
  const file = path.join(path.resolve(repoRoot), '.worktreeinclude');
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'));
}

/** Files that git does not version (ignored or not added), without entering into ignored directories.
 * @param {string} repoRoot
 * @returns {string[]}
 */
function unversionedFiles(repoRoot) {
  const files = new Set();
  for (const args of [
    ['ls-files', '-o', '-i', '--exclude-standard', '--directory', '-z'],
    ['ls-files', '-o', '--exclude-standard', '--directory', '-z'],
  ]) {
    const r = gitRun(repoRoot, args, { repoRoot });
    if (!r.ok) continue;
    for (const f of r.stdout.split('\0')) {
      if (f && !f.endsWith('/')) files.add(f.replace(/\\/g, '/'));
    }
  }
  return [...files];
}

/**
 * Copy worktree files from `recipe.copy` and `.worktreeinclude` that the repo does not version.
 * A pattern without wildcards is a literal path; with wildcards it matches untracked files
 * (same syntax as the denial list). What the secret list denies is NOT copied, and
 * is returned to `skipped` with the motive. Do not overwrite what already exists in the worktree.
 *
 * An explicit allowlist entry: a literal (no wildcards) path in `copy` or `.worktreeinclude`, e.g.
 * `.env.local`, wins over the `.env*` wide pattern of denial, but never over HARD_DENY other
 * list patterns or paths outside the repo. Wildcards (`.env*`) always go through
 * full denial: secrets are never opened. Without explicit input no `.env*` is copied.
 */
/**
 * What no explicit input can open (user decision): `.env.production`,
 * `.env.*.production`, private keys, `~/.ssh` and everything left out of the repo.
 */
export const HARD_DENY = Object.freeze(['.env.production', '.env.*.production', '*.pem', '*.key', 'id_*', '~/.ssh/**']);

/** The denial applicable to an explicit entry: the list without its wide pattern `.env*` and its `!`.
 * @param {readonly string[] | null | undefined} denylist
 * @returns {string[]}
 */
function denylistForExplicit(denylist) {
  return (denylist || []).filter((p) => p.replace(/^!/, '') !== '.env*');
}

/**
 * @param {string} repoRoot @param {string} wt @param {{ copy?: readonly string[] } | null | undefined} recipe
 * @param {{ denylist?: readonly string[], homeDir?: string }} [options]
 * @returns {{ copied: string[], skipped: Array<{ file: string, reason: string }> }}
 */
export function copyWorkspaceFiles(repoRoot, wt, recipe, { denylist = silkaSecretDenylist(), homeDir } = {}) {
  const patterns = [...(recipe?.copy || []), ...readWorktreeInclude(repoRoot)];
  /** @type {string[]} */
  const copied = [];
  /** @type {Array<{ file: string, reason: string }>} */
  const skipped = [];
  if (!patterns.length) return { copied, skipped };
  const root = path.resolve(repoRoot);
  const target = path.resolve(wt);
  /** @type {string[] | null} */
  let candidatesCache = null;
  const seen = new Set();

  for (const raw of patterns) {
    const pattern = raw.replace(/^\.\//, '').replace(/\\/g, '/');
    const isGlob = /[*?]/.test(pattern);
    let candidates;
    if (isGlob) {
      candidatesCache ??= unversionedFiles(repoRoot);
      candidates = candidatesCache.filter((f) => matchesGlob(pattern, f, { homeDir }));
    } else {
      candidates = [pattern];
    }
    for (const file of candidates) {
      if (seen.has(file)) continue;
      seen.add(file);
      const src = path.resolve(root, file);
      const rel = path.relative(root, src);
      if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
        skipped.push({ file, reason: 'outside the repo' });
        continue;
      }
      const denied = isGlob
        ? isDeniedPath(file, denylist, { homeDir })
        : isDeniedPath(file, [...denylistForExplicit(denylist), ...HARD_DENY], { homeDir });
      if (denied) {
        skipped.push({ file, reason: 'denied by the list of secrets' });
        continue;
      }
      if (!fs.existsSync(src) || !fs.statSync(src).isFile()) {
        skipped.push({ file, reason: 'does not exist or is not a file' });
        continue;
      }
      const dst = path.join(target, file);
      if (fs.existsSync(dst)) {
        skipped.push({ file, reason: 'already exists in the worktree' });
        continue;
      }
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(src, dst);
      copied.push(file);
    }
  }
  return { copied, skipped };
}

// ---------------------------------------------------------------------------------------------
// Procesos de `run` (FR-TK-15)
// ---------------------------------------------------------------------------------------------

/**
 * Persisted state of one `run` process (`.silka/runs/<name>.json`).
 * @typedef {{ name: string, pid: number, command: string, shell: string | null, startedAt: string, log: string }} RunState
 */

/** @param {string} wt @param {string} name @returns {string} */
function runFile(wt, name) {
  return path.join(path.resolve(wt), RUNS_DIR, `${name}.json`);
}

/** @param {string} wt @param {string} name @returns {RunState | null} */
function readRunState(wt, name) {
  try {
    return JSON.parse(fs.readFileSync(runFile(wt, name), 'utf8'));
  } catch {
    return null;
  }
}

/** @param {number} pid @returns {boolean} */
export function isPidAlive(pid) {
  if (!Number(pid)) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return typeof err === 'object' && err !== null && 'code' in err && err.code === 'EPERM';
  }
}

/** @param {number} ms @returns {void} */
function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** `run` processes recorded in a worktree, with its living state.
 * @param {string} wt
 * @returns {Array<RunState & { alive: boolean }>}
 */
export function listWorkspaceRuns(wt) {
  const dir = path.join(path.resolve(wt), RUNS_DIR);
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .map((f) => {
      const state = readRunState(wt, f.slice(0, -5));
      return state ? { ...state, alive: isPidAlive(state.pid) } : null;
    })
    .filter((run) => run !== null);
}

/** Live runs of all the tasks of a repo (for runMode exclusive).
 * @param {string} repoRoot
 * @returns {Array<RunState & { alive: boolean, taskId: string }>}
 */
export function liveRunsInRepo(repoRoot) {
  const base = worktreesBase(repoRoot);
  if (!fs.existsSync(base)) return [];
  const live = [];
  for (const taskId of fs.readdirSync(base)) {
    const wt = path.join(base, taskId);
    for (const run of listWorkspaceRuns(wt)) {
      if (run.alive) live.push({ ...run, taskId });
    }
  }
  return live;
}

// `taskkill /T` looks at the tree once. When the shell of a run was starting its command at that moment, the
// shell died and the command stayed, with nobody left that knew it. So this waits for run-host.mjs to have
// its shell, writes down the whole tree, closes it, and looks again until nothing new appears.
/** @param {number} pid */
const closeTree = pid => `$ErrorActionPreference = 'SilentlyContinue'
$since = (Get-Process -Id ${Number(pid)}).StartTime
if (-not $since) { exit 1 }
$tree = @(${Number(pid)})
function Find-New {
  $all = @(Get-CimInstance Win32_Process -Property ProcessId, ParentProcessId, CreationDate | Where-Object { $_.CreationDate -ge $since })
  do {
    $next = @($all | Where-Object { $script:tree -contains $_.ParentProcessId -and $script:tree -notcontains $_.ProcessId })
    foreach ($process in $next) { $script:tree += $process.ProcessId; $process.ProcessId }
  } while ($next.Count)
}
for ($i = 0; $i -lt 20 -and -not @(Find-New).Count -and (Get-Process -Id ${Number(pid)}); $i++) { Start-Sleep -Milliseconds 50 }
$new = $tree
while ($new.Count) {
  foreach ($id in $new) { Stop-Process -Id $id -Force }
  $new = @(Find-New)
}
exit 0`;

/** Windows: the whole tree, one by one; posix: process group.
 * @param {number} pid
 * @returns {void}
 */
function killTree(pid) {
  if (process.platform === 'win32') {
    const { status } = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', closeTree(pid)], { windowsHide: true, timeout: 15_000, stdio: 'ignore' });
    if (status !== 0) spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 15_000 });
    return;
  }
  try { process.kill(-pid, 'SIGKILL'); } catch {
    try { process.kill(pid, 'SIGKILL'); } catch { /* It's over. */ }
  }
}

/**
 * Launch a `run` command from the recipe in the worktree. With `runMode: exclusive` rejects the boot
 * if there is already a live `run` in any repo task (checked under lock, FR-TK-15 / WR-05).
 */
/**
 * @param {{ repoRoot: string, wt: string, name: string, command: string, shell?: string | null, env?: Record<string, string>, runMode?: string }} options
 * @returns {RunState}
 */
export function startWorkspaceRun({ repoRoot, wt, name, command, shell = null, env = {}, runMode = 'concurrent' }) {
  const lockDir = worktreesBase(repoRoot);
  fs.mkdirSync(lockDir, { recursive: true });
  return withFileLock(path.join(lockDir, '.workspace-runs.lock'), () => {
    if (runMode === 'exclusive') {
      const live = liveRunsInRepo(repoRoot);
      if (live.length) {
        const first = /** @type {RunState & { alive: boolean, taskId: string }} */ (live[0]);
        throw new Error(`runMode exclusive: ${first.name} is already running from the ${first.taskId} task (pid ${first.pid})`);
      }
    }
    const current = readRunState(wt, name);
    if (current && isPidAlive(current.pid)) throw new Error(`"${name}" already runs in this task (pid ${current.pid})`);
    const cmd = expandCommand(command, env);
    const inv = shellInvocation(shell, cmd);
    const dir = path.join(path.resolve(wt), RUNS_DIR);
    fs.mkdirSync(dir, { recursive: true });
    const logPath = path.join(dir, `${name}.log`);
    const fd = fs.openSync(logPath, 'a');
    // The fd is closed when the process is over (if the father is still alive).
    const env2 = { ...harnessFreeEnv(process.env), ...env };
    // Windows: the run is held by run-host.mjs (detached); see there why. Posix: the direct shell.
    const child = process.platform === 'win32'
      ? spawn(process.execPath, [RUN_HOST, JSON.stringify({ file: inv.file, args: inv.args, verbatim: inv.verbatim })], {
        cwd: wt, env: env2, detached: true, stdio: ['ignore', fd, fd], windowsHide: true,
      })
      : spawn(inv.file, inv.args, {
        cwd: wt, env: env2, detached: true, stdio: ['ignore', fd, fd], windowsHide: true,
      });
    child.on('exit', () => { try { fs.closeSync(fd); } catch { /* ya cerrado */ } });
    child.on('error', () => { try { fs.closeSync(fd); } catch { /* ya cerrado */ } });
    child.unref();
    if (!child.pid) throw new Error(`no pude lanzar "${name}"`);
    const state = { name, pid: child.pid, command: cmd, shell: shell || null, startedAt: new Date().toISOString(), log: logPath };
    fs.writeFileSync(runFile(wt, name), `${JSON.stringify(state, null, 2)}\n`);
    return state;
  });
}

/**
 * Stop a `run` and its process tree. Check that the pid no longer lives and, if the run declares
 * ports, which have been released (so there is no orphan server taking the port).
 */
/** @typedef {{ name: string, stopped: boolean, reason?: string, pid?: number, portsFree?: boolean }} StopRunResult */

/** @param {string} wt @param {string} name @param {{ ports?: readonly number[] }} [options] @returns {StopRunResult} */
export function stopWorkspaceRun(wt, name, { ports = [] } = {}) {
  const state = readRunState(wt, name);
  if (!state) return { name, stopped: false, reason: 'no_corre' };
  if (isPidAlive(state.pid)) killTree(state.pid);
  for (let i = 0; i < 50 && isPidAlive(state.pid); i += 1) sleepSync(100);
  if (isPidAlive(state.pid)) return { name, stopped: false, reason: 'sigue_vivo', pid: state.pid };
  fs.rmSync(runFile(wt, name), { force: true });
  const portsFree = portsAreFree(ports);
  return { name, stopped: true, pid: state.pid, portsFree };
}

/** It stops all living `run` of a worktree.
 * @param {string} wt
 * @param {{ ports?: readonly number[] }} [opts]
 * @returns {StopRunResult[]}
 */
export function stopAllWorkspaceRuns(wt, opts = {}) {
  return listWorkspaceRuns(wt).map((run) => stopWorkspaceRun(wt, run.name, opts));
}

/**
 * Run the commands `archive` of the recipe in the worktreewith the shell and the environment of the
 * task. It runs before removing the worktree; a failure is returned, does not stop the closure.
 */
/**
 * @param {string} wt @param {readonly string[]} commands
 * @param {{ shell?: string | null, env?: Record<string, string>, timeoutMs?: number }} [options]
 * @returns {Array<{ cmd: string, ok: boolean, exitCode: number | null }>}
 */
export function runArchiveCommands(wt, commands, { shell = null, env = {}, timeoutMs = 120_000 } = {}) {
  return commands.map((cmd) => {
    const r = spawnShellCommand(wt, cmd, { shell, env, timeoutMs });
    return { cmd, ok: r.status === 0, exitCode: r.status ?? null };
  });
}
