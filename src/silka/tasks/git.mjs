import { execFile, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { silkaConfigDir } from '../paths.mjs';
import { headCommit } from './git-files.mjs';

/** Vacuum directory outside the rep for chore.hooksPath (SEC-06).
 * @returns {string}
 */
export function emptyHooksDir() {
  const dir = path.join(silkaConfigDir(), 'git-empty-hooks');
  fs.mkdirSync(dir, { recursive: true });
  for (const name of fs.readdirSync(dir)) {
    try { fs.rmSync(path.join(dir, name), { recursive: true, force: true }); } catch { /* sigue */ }
  }
  return dir;
}

/**
 * Run git in `cwd` always with off-site hooks (SEC-06).
 * @param {string} cwd @param {readonly string[]} args @param {{ timeoutMs?: number, repoRoot?: string, env?: Record<string, string> }} [options]
 * @returns {{ ok: boolean, status: number, stdout: string, stderr: string, signal: string | null }}
 */
export function gitRun(cwd, args, { timeoutMs, repoRoot: _repoRoot, env } = {}) {
  const hooks = emptyHooksDir();
  const gitArgs = ['-c', `core.hooksPath=${hooks}`, ...args];
  const r = spawnSync('git', gitArgs, {
    cwd,
    encoding: 'utf8',
    timeout: timeoutMs ?? 120_000,
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024,
    ...(env ? { env: { ...process.env, ...env } } : {}),
  });
  const stdout = String(r.stdout || '');
  const stderr = String(r.stderr || '');
  return {
    ok: r.status === 0,
    status: r.status ?? 1,
    stdout,
    stderr,
    signal: r.signal,
  };
}

/**
 * The same without waiting for it. Starting it still stops this thread for 40 to 80 ms on Windows.
 * @param {string} cwd @param {readonly string[]} args @returns {Promise<ReturnType<typeof gitRun>>}
 */
export function gitSoon(cwd, args) {
  return new Promise(resolve => {
    execFile('git', ['-c', `core.hooksPath=${emptyHooksDir()}`, ...args], { cwd, encoding: 'utf8', timeout: 120_000, windowsHide: true, maxBuffer: 16 * 1024 * 1024 },
      (error, stdout, stderr) => resolve({ ok: !error, status: error ? Number(error.code) || 1 : 0, stdout, stderr: stderr || (error?.message ?? ''), signal: error?.signal ?? null }));
  });
}

/** @param {string} start @returns {string | null} */
export function findGitRoot(start) {
  let dir = path.resolve(start);
  for (let i = 0; i < 40; i += 1) {
    if (fs.existsSync(path.join(dir, '.git'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

/** @param {string} repoRoot @returns {string} */
export function currentCommit(repoRoot) {
  const known = headCommit(repoRoot);
  if (known) return known;
  const r = gitRun(repoRoot, ['rev-parse', 'HEAD'], { repoRoot });
  if (!r.ok) throw new Error(r.stderr || 'git rev-parse failed');
  return r.stdout.trim();
}

/**
 * @param {string} cwd @param {string} baseCommit
 * @param {{ repoRoot?: string, ignoreUntracked?: (file: string) => boolean }} [options]
 * @returns {{ files: string[], added: number, removed: number, statText: string }}
 */
export function diffSummary(cwd, baseCommit, { repoRoot, ignoreUntracked = () => false } = {}) {
  const root = repoRoot || findGitRoot(cwd) || cwd;
  const stat = gitRun(cwd, ['diff', '--stat', baseCommit], { repoRoot: root });
  const numstat = gitRun(cwd, ['diff', '--numstat', baseCommit], { repoRoot: root });
  const nameOnly = gitRun(cwd, ['diff', '--name-only', baseCommit], { repoRoot: root });
  const untracked = gitRun(cwd, ['ls-files', '--others', '--exclude-standard'], { repoRoot: root });
  const files = [...new Set([
    ...nameOnly.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean),
    ...untracked.stdout.split(/\r?\n/).map((l) => l.trim()).filter((file) => file && !ignoreUntracked(file)),
  ])];
  let added = 0;
  let removed = 0;
  for (const line of numstat.stdout.split(/\r?\n/)) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 2) continue;
    const a = Number(parts[0]);
    const d = Number(parts[1]);
    if (Number.isFinite(a)) added += a;
    if (Number.isFinite(d)) removed += d;
  }
  return { files, added, removed, statText: stat.stdout.trim() };
}
