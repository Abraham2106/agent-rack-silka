import fs from 'node:fs';
import path from 'node:path';
import { worktreesBase } from '../paths.mjs';
import { gitRun } from './git.mjs';
import { DEFAULT_SECRET_DENYLIST, deniedFiles } from './denylist.mjs';
import { prepareWorktreeRemoval } from './worktree-cleanup.mjs';

/** Worktree of a task, out of the repo (see worktreesBase and BUG-06).
 * @param {string} repoRoot
 * @param {string} taskId
 * @returns {string}
 */
export function worktreePath(repoRoot, taskId) {
  return path.join(worktreesBase(repoRoot), taskId);
}

/** @param {string} taskId @returns {string} */
export function branchName(taskId) {
  return `silka/${taskId}`;
}

/**
 * Is it still a git worktree? A "lost" worktree (folder without `.git`, or with a
 * `.git` that points to a deleted gitdir) should not be used: there an agent or a check
 * they would operate on what git finds above.
 */
/** @param {string | null | undefined} wt @returns {boolean} */
export function isValidWorktree(wt) {
  if (!wt) return false;
  try {
    const dotGit = path.join(wt, '.git');
    const stat = fs.statSync(dotGit);
    if (stat.isDirectory()) return true;
    const match = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(dotGit, 'utf8'));
    if (!match || match[1] === undefined) return false;
    const gitdir = path.resolve(wt, match[1].trim());
    return fs.existsSync(gitdir);
  } catch {
    return false;
  }
}

/**
 * The agent's shim writes `.silka/` (his turn record) in the worktree. In a repo that does not
 * He ignores it, that counted as "change" on the card (BUG-09: a task without delivery was diff)
 * and `git add -A` at merge would have committed it. It is added to `info/exclude` from the repo (local,
 * non-versioned, shared by its worktrees); the user's `.gitignore` is not touched.
 */
/** @param {string} repoRoot @returns {boolean} */
export function excludeSilkaDir(repoRoot) {
  const r = gitRun(repoRoot, ['rev-parse', '--git-common-dir'], { repoRoot });
  if (!r.ok) return false;
  const common = path.resolve(repoRoot, r.stdout.trim());
  const file = path.join(common, 'info', 'exclude');
  try {
    const current = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    if (/^\/?\.silka\/?\s*$/m.test(current)) return true;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const sep = current && !current.endsWith('\n') ? '\n' : '';
    fs.appendFileSync(file, `${sep}# Silka: internal task data, never part of a deliverable\n.silka/\n`);
    return true;
  } catch {
    return false;
  }
}

/** @type {Set<string>} commits without a file to hide */
const clean = new Set();

/**
 * SEC-17: removes from the worktree the versioned files matching the denial list. Git
 * flags them `skip-worktree`, so they do not show as deleted in the task diff or get
 * committed at merge. Untracked ones (e.g. `.env` ignored) do not reach the worktree.
 * Return the hidden paths.
 */
/** @param {string} wt @param {readonly string[]} [patterns] @param {() => void} [none] called when Git listed the files and none has to hide @returns {string[]} */
export function hideDeniedFiles(wt, patterns = DEFAULT_SECRET_DENYLIST, none = () => {}) {
  const listed = gitRun(wt, ['ls-files', '-z'], { repoRoot: wt });
  if (!listed.ok) return [];
  const hidden = deniedFiles(listed.stdout.split('\0').filter(Boolean), patterns);
  if (!hidden.length) none();
  for (const file of hidden) {
    gitRun(wt, ['update-index', '--skip-worktree', '--', file], { repoRoot: wt });
    try { fs.rmSync(path.join(wt, file), { force: true }); } catch { /* It's gone. */ }
  }
  return hidden;
}

/**
 * @param {string} repoRoot @param {string} taskId @param {string} baseCommit
 * @param {{ denylist?: readonly string[], excludeState?: boolean }} [options]
 * @returns {{ worktreePath: string, branch: string, baseCommit: string, hiddenSecrets: string[] }}
 */
export function createTaskWorktree(repoRoot, taskId, baseCommit, { denylist = DEFAULT_SECRET_DENYLIST, excludeState = true } = {}) {
  const wt = worktreePath(repoRoot, taskId);
  const branch = branchName(taskId);
  fs.mkdirSync(path.dirname(wt), { recursive: true });
  if (fs.existsSync(wt)) throw new Error(`El worktree ya existe: ${wt}`);
  const r = gitRun(repoRoot, addWorktree(branch, wt, baseCommit), { repoRoot });
  if (!r.ok) throw new Error(r.stderr || r.stdout || 'git worktree add failed');
  if (excludeState) excludeSilkaDir(repoRoot);
  return { worktreePath: wt, branch, baseCommit, hiddenSecrets: hideNew(repoRoot, wt, baseCommit, denylist) };
}

/** @param {string} branch @param {string} wt @param {string} baseCommit */
const addWorktree = (branch, wt, baseCommit) => ['-c', 'checkout.workers=0', 'worktree', 'add', '-b', branch, wt, baseCommit];

/** Hides the secrets of a copy that nobody used yet. @param {string} repoRoot @param {string} wt @param {string} baseCommit @param {readonly string[]} [denylist] */
function hideNew(repoRoot, wt, baseCommit, denylist = DEFAULT_SECRET_DENYLIST) {
  // A new copy has exactly the files of its commit, so one look at each commit is enough.
  const key = JSON.stringify([repoRoot, baseCommit, denylist]);
  return clean.has(key) ? [] : hideDeniedFiles(wt, denylist, () => clean.add(key));
}

/**
 * Remove the worktree from a task. `wt` is the path saved in the task (old tasks
 * have worktrees inside the repo); if missing, the current path is used.
 */
/** @param {string} repoRoot @param {string} taskId @param {string} [wt] @returns {void} */
export function removeTaskWorktree(repoRoot, taskId, wt = worktreePath(repoRoot, taskId)) {
  if (fs.existsSync(wt)) {
    prepareWorktreeRemoval(repoRoot, wt);
    const r = gitRun(repoRoot, ['worktree', 'remove', '--force', wt], { repoRoot });
    if (!r.ok) {
      prepareWorktreeRemoval(repoRoot, wt);
      gitRun(repoRoot, ['worktree', 'prune'], { repoRoot });
      try { fs.rmSync(wt, { recursive: true, force: true }); } catch { /* It's gone. */ }
    }
  }
  const branch = branchName(taskId);
  gitRun(repoRoot, ['branch', '-D', branch], { repoRoot });
}
