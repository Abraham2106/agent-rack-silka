import fs from 'node:fs';
import path from 'node:path';
import { worktreesBase } from '../paths.mjs';
import { gitRun } from '../tasks/git.mjs';
import { prepareWorktreeRemoval } from '../tasks/worktree-cleanup.mjs';

// Outside the repo, just like the worktrees task (BUG-06).
/**
 * @param {string} repoRoot
 * @param {string} tag
 * @returns {string}
 */
function intWorktreePath(repoRoot, tag) {
  return path.join(worktreesBase(repoRoot), `_int-${tag}`);
}

/**
 * @template T
 * @param {string} repoRoot
 * @param {string} commitSha
 * @param {(wt: string) => T} fn
 * @param {{ tag?: string }} [options]
 * @returns {T}
 */
export function withDetachedWorktree(repoRoot, commitSha, fn, { tag = 'run' } = {}) {
  const wt = intWorktreePath(repoRoot, `${tag}-${Date.now()}`);
  fs.mkdirSync(path.dirname(wt), { recursive: true });
  const add = gitRun(repoRoot, ['worktree', 'add', '--detach', wt, commitSha], { repoRoot });
  if (!add.ok) throw new Error(add.stderr || 'worktree add failed');
  try {
    return fn(wt);
  } finally {
    prepareWorktreeRemoval(repoRoot, wt);
    gitRun(repoRoot, ['worktree', 'remove', '--force', wt], { repoRoot });
    gitRun(repoRoot, ['worktree', 'prune'], { repoRoot });
    prepareWorktreeRemoval(repoRoot, wt);
    try { fs.rmSync(wt, { recursive: true, force: true }); } catch { /* It's gone. */ }
  }
}
