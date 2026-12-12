import { getTask } from '../tasks/store.mjs';
import { getPlan, listPlans } from './store.mjs';
import { integrationBlockedReason } from './blocked.mjs';

/**
 * @typedef {import('../tasks/store.mjs').TaskRecord & { mergeCommit?: string | null }} TaskWithMergeCommit
 * @typedef {{ id: string, state: string, wave: number, mergeCommit: string | null, blockedReason: string | null }} PlanStatusTask
 * @typedef {{ index: number, status: string, taskIds: string[], tasks: PlanStatusTask[], evidence: import('./store.mjs').IntegrationEvidenceItem[] | null, culpritTaskId: string | null, waveCard: import('./store.mjs').WaveCard | null, blockedReason: string | null, mergeCommits: import('./store.mjs').WaveMergeCommit[], passedAtCommit: string | null }} PlanWaveStatus
 * @typedef {{ id: string, integration: import('./store.mjs').IntegrationConfig | null | undefined, destBaseline: string | null | undefined, waves: PlanWaveStatus[] }} PlanStatus
 * @typedef {{ planStatus: (planId: string) => PlanStatus, listPlans: () => string[] }} IntegrationService
 */

/**
 * @param {string} repoRoot
 * @param {string} planId
 * @returns {PlanStatus | null}
 */
export function buildPlanStatus(repoRoot, planId) {
  const plan = getPlan(repoRoot, planId);
  if (!plan) return null;
  const waves = (plan.waves || []).map((taskIds, index) => {
    const ws = /** @type {import('./store.mjs').WaveState} */ (plan.wavesState?.[index] || { status: 'pending' });
    const tasks = taskIds.map((id) => {
      /** @type {TaskWithMergeCommit | null} */
      const t = /** @type {TaskWithMergeCommit | null} */ (getTask(repoRoot, id));
      return {
        id,
        state: t?.state || 'desconocida',
        wave: index,
        mergeCommit: t?.mergeCommit || null,
        blockedReason: integrationBlockedReason(repoRoot, t) || t?.blockedReason || null,
      };
    });
    return {
      index,
      status: ws.status,
      taskIds,
      tasks,
      evidence: ws.evidence || null,
      culpritTaskId: ws.culpritTaskId || null,
      waveCard: ws.waveCard || null,
      blockedReason: ws.blockedReason || null,
      mergeCommits: ws.mergeCommits || [],
      passedAtCommit: ws.passedAtCommit || null,
    };
  });
  return {
    id: plan.id,
    integration: plan.integration,
    destBaseline: plan.destBaseline,
    waves,
  };
}

/**
 * @param {string} workspace
 * @returns {IntegrationService}
 */
export function createIntegrationService(workspace) {
  return {
    planStatus(planId) {
      const status = buildPlanStatus(workspace, planId);
      if (!status) throw new Error(`Plan no encontrado: ${planId}`);
      return status;
    },
    listPlans() {
      return listPlans(workspace).map((p) => p.id);
    },
  };
}
