import { gitRun } from '../tasks/git.mjs';
import { openJournalSteps } from './journal.mjs';
import { refSha } from './git-merge.mjs';
import { assertFencing } from './owner.mjs';
import { clearMergeRuntime, readMergeRuntime } from './state.mjs';

/**
 * Resume or clean partial steps from the journal (FR-MQ-07).
 * @param {string} repoRoot
 * @param {number | undefined} fencingToken
 * @returns {void}
 */
export function recoverIncompleteMerge(repoRoot, fencingToken) {
  assertFencing(repoRoot, fencingToken);
  const open = openJournalSteps(repoRoot);
  for (const row of open) {
    if (row.step === 'rebase' && row.worktreePath) {
      gitRun(row.worktreePath, ['rebase', '--abort'], { repoRoot });
    }
    if (row.step === 'fast_forward' && row.targetRef && row.expectedOld && row.expectedNew) {
      try {
        const now = refSha(repoRoot, row.targetRef);
        if (now === row.expectedNew) {
          /* ya aplicado */
        }
      } catch {
        /* will be retried in the cycle */
      }
    }
  }
  const rt = readMergeRuntime(repoRoot);
  if (rt && !open.some((o) => o.taskId === rt.taskId)) {
    clearMergeRuntime(repoRoot);
  }
}
