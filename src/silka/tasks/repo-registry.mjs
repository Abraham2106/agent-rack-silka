// Repos where Silka launched tasks. Hub supervisors (tasks and merge queue)
// They watch all these, not just the Silka repo: before, one task launched in another
// project was never verified or received.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { withFileLock, writeAtomic } from '../lock.mjs';
import { silkaConfigDir } from '../paths.mjs';

/**
 * @returns {string}
 */
function registryPath() {
  return path.join(silkaConfigDir(), 'task-repos.json');
}

/**
 * @returns {string[]}
 */
function readRaw() {
  try {
    const parsed = JSON.parse(fs.readFileSync(registryPath(), 'utf8'));
    return Array.isArray(parsed?.repos) ? /** @type {string[]} */ (parsed.repos.filter((/** @type {unknown} */ r) => typeof r === 'string')) : [];
  } catch {
    return [];
  }
}

/**
 * @type {(p: string) => string}
 */
const norm = (p) => path.resolve(p).replaceAll('\\', '/').replace(/\/$/, '').toLowerCase();

/** Repos under the system's time folder: only recorded if the configuration is also temporary (tests).
 * @param {string} repoRoot
 * @returns {boolean}
 */
function isTempRepo(repoRoot) {
  const tmp = norm(os.tmpdir());
  return norm(repoRoot).startsWith(`${tmp}/`) && !norm(silkaConfigDir()).startsWith(`${tmp}/`);
}

/**
 * @param {string} repoRoot
 * @returns {void}
 */
export function registerTaskRepo(repoRoot) {
  if (!repoRoot) return;
  // Second barrier (BUG-01): a test process without isolated config does not dirty the real registry.
  if (isTempRepo(repoRoot)) return;
  const file = registryPath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  withFileLock(`${file}.lock`, () => {
    const repos = readRaw();
    if (repos.some((r) => norm(r) === norm(repoRoot))) return;
    repos.push(path.resolve(repoRoot));
    writeAtomic(file, `${JSON.stringify({ repos }, null, 2)}\n`);
  });
}

/** Registered reviews that continue to exist (erased, e.g. test time, are omitted).
 * @returns {string[]}
 */
export function listTaskRepos() {
  return readRaw().filter((repo) => {
    if (isTempRepo(repo)) return false;
    try {
      return fs.existsSync(path.join(repo, '.silka', 'tasks-v1'));
    } catch {
      return false;
    }
  });
}
