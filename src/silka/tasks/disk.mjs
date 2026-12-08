import fs from 'node:fs';
import { STATES } from './states.mjs';
import { readTaskStore } from './store.mjs';

// The tasks that are expected to be reviewed or merged keep your worktree by purpose: they do not count as excess.
const WAITING_WITH_WORKTREE = new Set([STATES.READY_FOR_REVIEW, STATES.APPROVED, STATES.QUEUED_FOR_MERGE]);
const lastWarned = new Map();

/**
 * NFR-DISK-01: tell if there is more worktrees alive than the soft top.
 * the supervisor calls him in each cycle and before he repeated the same line every 400 ms.
 */
export function warnLiveWorktreeBudget(repoRoot, { log = console.warn } = {}) {
  const store = readTaskStore(repoRoot);
  const limit = (store.maxConcurrentTasks ?? 5)
    + store.tasks.filter((t) => WAITING_WITH_WORKTREE.has(t.state)).length;
  const alive = store.tasks.filter((t) => t.worktreePath && fs.existsSync(t.worktreePath)).length;
  const key = `${alive}/${limit}`;
  if (alive > limit) {
    if (lastWarned.get(repoRoot) !== key) {
      log(`[silka] worktrees vivos (${alive}) superan el tope suave (${limit}): check disk in ${repoRoot}`);
    }
    lastWarned.set(repoRoot, key);
  } else {
    lastWarned.delete(repoRoot);
  }
  return { alive, limit };
}