import crypto from 'node:crypto';
import { mutateTaskStore, readTaskStore } from '../tasks/store.mjs';

/**
 * One evidence item produced by setup/verify/accept checks. All producers
 * carry `ok`; the remaining fields depend on the kind of check.
 * @typedef {{ kind?: string, type?: string, ok: boolean, cmd?: string, exitCode?: number | string | null, durationMs?: number, ref?: string | null, detail?: string, logSnippet?: string, pattern?: string, path?: string, files?: number, [key: string]: unknown }} IntegrationEvidenceItem
 */
/**
 * @typedef {{ kind: string, planId: string, wave: number, at: string, title: string, risk: string, gates: string, evidence: IntegrationEvidenceItem[], declared: string[], agentSays: string, agentSaysFrom: string, verify: { ok: boolean }, files?: string[], outOfScope?: string[], diff?: { added?: number, removed?: number, summary?: string } }} WaveCard
 */
/**
 * @typedef {{ verify: string[], verifySource: string, accept: import('../tasks/model.mjs').AcceptCriterion[], setup: unknown, maxRepairs: number }} IntegrationConfig
 */
/**
 * @typedef {{ taskId: string, commit: string, at: string }} WaveMergeCommit
 */
/**
 * @typedef {{ index: number, status: string, mergeCommits: WaveMergeCommit[], evidence: IntegrationEvidenceItem[] | null, culpritTaskId: string | null, waveCard: WaveCard | null, blockedReason: string | null, passedAtCommit?: string | null }} WaveState
 */
/**
 * A persisted integration plan (an entry of `TaskStore.plans`).
 * @typedef {{ id: string, integration?: IntegrationConfig | null, waves?: string[][], wavesState?: WaveState[], destBaseline?: string | null, createdAt?: string, [key: string]: unknown }} PlanRecord
 */

/**
 * @returns {string}
 */
export function newPlanId() {
  return `pl-${crypto.randomBytes(4).toString('hex')}`;
}

/**
 * @param {string} repoRoot
 * @returns {PlanRecord[]}
 */
export function listPlans(repoRoot) {
  return /** @type {PlanRecord[]} */ (readTaskStore(repoRoot).plans || []);
}

/**
 * @param {string} repoRoot
 * @param {string} planId
 * @returns {PlanRecord | null}
 */
export function getPlan(repoRoot, planId) {
  return listPlans(repoRoot).find((p) => p.id === planId) || null;
}

/**
 * @param {string} repoRoot
 * @param {(plans: PlanRecord[]) => PlanRecord[] | void} mutator
 * @returns {import('../tasks/store.mjs').TaskStore}
 */
export function mutatePlanStore(repoRoot, mutator) {
  return mutateTaskStore(repoRoot, (store) => {
    /** @type {PlanRecord[]} */
    const plans = /** @type {PlanRecord[]} */ (store.plans || []);
    store.plans = plans;
    const next = mutator(plans) ?? plans;
    store.plans = next;
    return store;
  });
}

/**
 * @param {string} repoRoot
 * @param {PlanRecord} plan
 * @returns {import('../tasks/store.mjs').TaskStore}
 */
export function upsertPlan(repoRoot, plan) {
  return mutatePlanStore(repoRoot, (plans) => {
    const idx = plans.findIndex((p) => p.id === plan.id);
    if (idx >= 0) plans[idx] = plan;
    else plans.push(plan);
    return plans;
  });
}

/**
 * @param {PlanRecord} plan
 * @param {number} waveIndex
 * @returns {WaveState}
 */
export function waveState(plan, waveIndex) {
  plan.wavesState = plan.wavesState || [];
  while (plan.wavesState.length <= waveIndex) {
    plan.wavesState.push({
      index: plan.wavesState.length,
      status: 'pending',
      mergeCommits: [],
      evidence: null,
      culpritTaskId: null,
      waveCard: null,
      blockedReason: null,
    });
  }
  return /** @type {WaveState} */ (plan.wavesState[waveIndex]);
}
