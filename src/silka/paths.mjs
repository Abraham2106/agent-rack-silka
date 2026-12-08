import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';

/**
 * Equal routes to compare roots saved against resolved roots
 * by another customer: normalizes bars and final separators, and the case alone
 * in win32 (in POSIX the case distinguishes). Do not use against git output
 * (findGitRoot): there the case is that of the FS and it must be compared literal.
 */
/**
 * Canonical key to a route to derive identities (e.g. key)
 * shared delegation): in win32 normalizes bars, separators
 * end and case; in POSIX only remove final separators (the case and the
 * barras invertidas literales distinguen).
 */
export function pathKey(value) {
  let out = String(value ?? '');
  if (process.platform === 'win32') {
    out = out.replaceAll('\\', '/');
    while (out.length > 1 && out.endsWith('/')) out = out.slice(0, -1);
    return out.toLowerCase();
  }
  while (out.length > 1 && out.endsWith('/')) out = out.slice(0, -1);
  return out;
}

export function pathsEqual(a, b) {
  return pathKey(a) === pathKey(b);
}

/** Silka Config. Tests can be directed to a temporary directory with SILKA_CONFIG_DIR. */
export function silkaConfigDir() {
  return process.env.SILKA_CONFIG_DIR || path.join(os.homedir(), '.config', 'silka');
}

/**
 * Silka data that are not config (worktrees).
 * % LOCALAPPDATA%\ silka in Windows, $XDG_DATA_HOME/silka (or ~ / .local/share/silka) in the rest.
 * The tests point it to a time with SILKA_DATA_DIR.
 */
export function silkaDataDir() {
  if (process.env.SILKA_DATA_DIR) return process.env.SILKA_DATA_DIR;
  if (process.platform === 'win32') {
    return path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'silka');
  }
  return path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'), 'silka');
}

/**
 * worktrees Pipette of a Repo, SPOUT of the Repo Tree (BUG-06): if a worktree is
 * lose with an agent inside, git can no longer upload folder and fall into the main repo.
 * Short route on purpose (limit of 260 characters in Windows with deep _ modules).
 */
export function worktreesBase(repoRoot) {
  const abs = path.resolve(repoRoot);
  const slug = path.basename(abs).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 20) || 'repo';
  const hash = crypto.createHash('sha1').update(abs.replaceAll('\\', '/').toLowerCase()).digest('hex').slice(0, 8);
  return path.join(silkaDataDir(), 'wt', `${slug}-${hash}`);
}
