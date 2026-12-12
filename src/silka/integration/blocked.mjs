// Leaf: whether a task's wave is blocked by plan integration state. It lives
// apart from runner.mjs so tasks/manager.mjs can use it without importing the
// runner (which imports the manager).
import { getPlan } from './store.mjs';

/**
 * @param {string} repoRoot
 * @param {import('../tasks/store.mjs').TaskRecord | null | undefined} task
 * @returns {string | null}
 */
export function integrationBlockedReason(repoRoot, task) {
  if (!task?.planId) return null;
  const plan = getPlan(repoRoot, task.planId);
  if (!plan) return null;
  const wave = Number(task.wave) || 0;
  if (wave > 0) {
    const prev = plan.wavesState?.[wave - 1];
    if (prev?.status !== 'passed') {
      return prev?.blockedReason || `wave ${wave - 1} has not passed integration`;
    }
  }
  const cur = plan.wavesState?.[wave];
  if (cur?.status === 'failed' && cur?.waveCard) {
    return 'Wave integration failed; human review required';
  }
  if (cur?.status === 'running') {
    return 'wave integration in progress';
  }
  return null;
}
