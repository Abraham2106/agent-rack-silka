import crypto from 'node:crypto';
import { mergeDestBranch, refSha } from '../merge/git-merge.mjs';
import { buildRepairMessage } from '../tasks/repair.mjs';
import { createTaskManager } from '../tasks/manager.mjs';
import { getTask, mutateTaskStore } from '../tasks/store.mjs';
import { STATES } from '../tasks/states.mjs';
import { appendIntegrationJournal, lastOpenIntegrationRun } from './journal.mjs';
import { getPlan, upsertPlan, waveState } from './store.mjs';
import { withDetachedWorktree } from './worktree.mjs';
import { runIntegrationChecks } from './verify.mjs';

/**
 * @typedef {import('./store.mjs').PlanRecord} PlanRecord
 * @typedef {import('./store.mjs').IntegrationEvidenceItem} IntegrationEvidenceItem
 * @typedef {(name: string, args?: import('../tasks/hub-call.mjs').HubCallArgs) => Promise<{ content: Array<{ type: string, text: string }> } | undefined>} CallHubFn
 * @typedef {{ callHub?: CallHubFn, timeoutMs?: number, taskId?: string }} RunWaveIntegrationOptions
 * @typedef {{ callHub?: CallHubFn, timeoutMs?: number, verifyTimeoutMs?: number, taskId?: string }} AfterTaskMergedOptions
 * @typedef {{ skipped?: boolean, reason?: string, ok?: boolean, commit?: string, culpritTaskId?: string | null, repairId?: string | null, waveCard?: boolean, waiting?: boolean, wave?: number }} WaveIntegrationResult
 * @typedef {{ culpritTaskId: string | null, reason?: string, afterCommit?: string, failCommit?: string }} CulpritResult
 * @typedef {import('../tasks/store.mjs').TaskRecord & { mergeCommit?: string | null }} TaskWithMergeCommit
 */

/**
 * @param {string} point
 * @returns {void}
 */
function injectCrash(point) {
  if (process.env.SILKA_INTEGRATION_INJECT === point) {
    /** @type {Error & { code?: string }} */
    const err = new Error(`INJECT:${point}`);
    err.code = 'INJECT';
    throw err;
  }
}

/**
 * @param {string} repoRoot
 * @param {PlanRecord} plan
 * @param {number} waveIndex
 * @returns {boolean}
 */
function waveTasksMerged(repoRoot, plan, waveIndex) {
  const ids = /** @type {string[][]} */ (plan.waves)[waveIndex] || [];
  return ids.every((id) => {
    const t = getTask(repoRoot, id);
    return t && t.state === STATES.MERGED;
  });
}

/**
 * @param {PlanRecord} plan
 * @param {number} waveIndex
 * @returns {string | null | undefined}
 */
function baselineForWave(plan, waveIndex) {
  if (waveIndex === 0) return plan.destBaseline;
  const prev = plan.wavesState?.[waveIndex - 1];
  return prev?.passedAtCommit || plan.destBaseline;
}

/**
 * @param {string} repoRoot
 * @param {PlanRecord} plan
 * @param {string} commitSha
 * @param {{ timeoutMs?: number, taskId?: string }} [opts]
 * @returns {{ ok: boolean, evidence: IntegrationEvidenceItem[] }}
 */
function runAtCommit(repoRoot, plan, commitSha, opts = {}) {
  return withDetachedWorktree(repoRoot, commitSha, (cwd) => {
    return runIntegrationChecks(repoRoot, cwd, plan.integration, opts);
  }, { tag: plan.id });
}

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

/**
 * @param {string} repoRoot
 * @param {PlanRecord} plan
 * @param {number} fromWave
 * @param {string} reason
 * @returns {void}
 */
function blockTasksInLaterWaves(repoRoot, plan, fromWave, reason) {
  mutateTaskStore(repoRoot, (store) => {
    for (const t of store.tasks) {
      if (t.planId !== plan.id) continue;
      if (Number(t.wave) <= fromWave) continue;
      if (t.state === STATES.MERGED || t.state === STATES.DISCARDED) continue;
      if (t.state === STATES.BLOCKED && t.blockedReason === reason) continue;
      /** @type {string | null} */
      const from = /** @type {string | null} */ (t.state);
      t.blockedReason = reason;
      if (t.state !== STATES.BLOCKED) {
        t.state = STATES.BLOCKED;
        t.version = (Number(t.version) || 0) + 1;
        t.transitions = t.transitions || [];
        t.transitions.push({
          at: new Date().toISOString(),
          from,
          to: STATES.BLOCKED,
          cause: 'oleada_integración',
        });
      }
    }
    return store;
  });
}

/**
 * @param {string} repoRoot
 * @param {PlanRecord} plan
 * @param {number} waveIndex
 * @returns {void}
 */
function unblockWaveAfterPass(repoRoot, plan, waveIndex) {
  mutateTaskStore(repoRoot, (store) => {
    for (const t of store.tasks) {
      if (t.planId !== plan.id) continue;
      if (Number(t.wave) !== waveIndex + 1) continue;
      if (t.state !== STATES.BLOCKED) continue;
      // The transition cause is stable; blockedReason is display text.
      const blockedByWave = t.transitions?.at(-1)?.cause === 'oleada_integración';
      if (blockedByWave || t.blockedReason?.includes('oleada')) {
        t.blockedReason = null;
        if (t.dependsOn?.length) {
          t.state = STATES.WAITING_FOR_DEPENDENCIES;
        } else {
          t.state = STATES.PLANNED;
        }
        t.version = (Number(t.version) || 0) + 1;
      }
    }
    return store;
  });
  const mgr = createTaskManager(repoRoot, { preferManual: true });
  mgr.schedule({ manual: true });
}

/**
 * @param {string} repoRoot
 * @param {PlanRecord} plan
 * @param {number} waveIndex
 * @returns {CulpritResult}
 */
function findCulprit(repoRoot, plan, waveIndex) {
  const ws = waveState(plan, waveIndex);
  const merges = ws.mergeCommits || [];
  const baseline = baselineForWave(plan, waveIndex);
  const runId = `cul-${crypto.randomBytes(3).toString('hex')}`;
  const prior = lastOpenIntegrationRun(repoRoot, plan.id, waveIndex);
  if (prior.phase === 'culprit' && prior.runId) {
    appendIntegrationJournal(repoRoot, { kind: 'culprit_done', planId: plan.id, waveIndex, runId: prior.runId, resume: true });
  }
  appendIntegrationJournal(repoRoot, { kind: 'culprit_start', planId: plan.id, waveIndex, runId });

  if (baseline && !runAtCommit(repoRoot, plan, baseline).ok) {
    appendIntegrationJournal(repoRoot, { kind: 'culprit_done', planId: plan.id, waveIndex, runId, culprit: null });
    return { culpritTaskId: null, reason: 'baseline' };
  }

  for (let i = merges.length - 1; i >= 0; i -= 1) {
    injectCrash('during_culprit');
    const entry = merges[i];
    if (!entry) continue;
    const prevEntry = merges[i - 1];
    const sha = i === 0 ? baseline : prevEntry?.commit;
    if (!sha) continue;
    const ok = runAtCommit(repoRoot, plan, sha).ok;
    if (ok) {
      appendIntegrationJournal(repoRoot, {
        kind: 'culprit_done',
        planId: plan.id,
        waveIndex,
        runId,
        culprit: entry.taskId,
      });
      return { culpritTaskId: entry.taskId, afterCommit: sha, failCommit: entry.commit };
    }
  }
  appendIntegrationJournal(repoRoot, { kind: 'culprit_done', planId: plan.id, waveIndex, runId, culprit: null });
  return { culpritTaskId: null, reason: 'combinación' };
}

/**
 * @param {PlanRecord} plan
 * @param {number} waveIndex
 * @param {IntegrationEvidenceItem[] | null | undefined} evidence
 * @returns {import('./store.mjs').WaveCard}
 */
function buildWaveCard(plan, waveIndex, evidence) {
  return {
    kind: 'wave_integration_failed',
    planId: plan.id,
    wave: waveIndex,
    at: new Date().toISOString(),
    title: `${waveIndex} Wave: integration failure (no single culprit)`,
    risk: 'alto',
    gates: 'fail',
    evidence: evidence || [],
    declared: [],
    agentSays: '',
    agentSaysFrom: 'silka',
    verify: { ok: false },
  };
}

/**
 * @param {string} repoRoot
 * @param {PlanRecord} plan
 * @param {string} culpritTaskId
 * @param {{ evidence?: IntegrationEvidenceItem[] | null }} options
 * @returns {string | null}
 */
function createIntegrationRepair(repoRoot, plan, culpritTaskId, { evidence }) {
  const culprit = getTask(repoRoot, culpritTaskId);
  if (!culprit) return null;
  const repairId = `${culpritTaskId}-int-repair`;
  if (getTask(repoRoot, repairId)) return repairId;
  const enriched = (evidence || []).filter((e) => !e.ok);
  const message = buildRepairMessage({ evidence: /** @type {import('../tasks/repair.mjs').RepairEvidence[]} */ (enriched), verifyRef: null });
  const spec = {
    id: repairId,
    title: `Integration repair: ${culprit.title}`,
    scope: culprit.scope,
    deliver: `Correct ${culprit.wave} wave integration failure after merge.`,
    verify: culprit.verify,
    accept: culprit.accept,
    allowNoVerify: culprit.allowNoVerify,
    maxRepairs: plan.integration?.maxRepairs ?? 2,
    dependsOn: [],
    planId: plan.id,
    wave: culprit.wave,
    integrationRepairFor: culpritTaskId,
  };
  const mgr = createTaskManager(repoRoot, { preferManual: true });
  mgr.registerPlan([spec], { cause: 'integración_culpable' });
  mutateTaskStore(repoRoot, (store) => {
    const row = store.tasks.find((t) => t.id === repairId);
    if (row) {
      row.pendingRepair = { id: `${repairId}-msg`, message };
      if (culprit.sessionId) row.sessionId = culprit.sessionId;
    }
    return store;
  });
  return repairId;
}

/**
 * @param {string} repoRoot
 * @param {string} planId
 * @param {number} waveIndex
 * @param {RunWaveIntegrationOptions} [options]
 * @returns {WaveIntegrationResult}
 */
export function runWaveIntegration(repoRoot, planId, waveIndex, { callHub: _callHub, timeoutMs } = {}) {
  const plan = getPlan(repoRoot, planId);
  if (!plan?.integration) return { skipped: true };
  const ws = waveState(plan, waveIndex);
  if (ws.status === 'passed') return { skipped: true, reason: 'already_passed' };

  const prior = lastOpenIntegrationRun(repoRoot, planId, waveIndex);
  const runId = prior.phase === 'running' && prior.runId
    ? prior.runId
    : `int-${crypto.randomBytes(3).toString('hex')}`;
  ws.status = 'running';
  ws.blockedReason = 'integration in progress';
  /** @type {import('./store.mjs').WaveState[]} */ (plan.wavesState)[waveIndex] = ws;
  upsertPlan(repoRoot, plan);
  if (!(prior.phase === 'running' && prior.runId)) {
    appendIntegrationJournal(repoRoot, { kind: 'run_start', planId, waveIndex, runId });
  }

  const dest = mergeDestBranch(repoRoot);
  const tip = refSha(repoRoot, dest);
  injectCrash('before_verify');

  /** @type {{ ok: boolean, evidence: IntegrationEvidenceItem[] }} */
  let result;
  try {
    result = runAtCommit(repoRoot, plan, tip, { timeoutMs, taskId: `${planId}-w${waveIndex}` });
  } catch (err) {
    ws.status = 'running';
    /** @type {import('./store.mjs').WaveState[]} */ (plan.wavesState)[waveIndex] = ws;
    upsertPlan(repoRoot, plan);
    throw err;
  }

  injectCrash('after_verify');

  if (result.ok) {
    ws.status = 'passed';
    ws.passedAtCommit = tip;
    ws.evidence = result.evidence;
    ws.blockedReason = null;
    /** @type {import('./store.mjs').WaveState[]} */ (plan.wavesState)[waveIndex] = ws;
    upsertPlan(repoRoot, plan);
    appendIntegrationJournal(repoRoot, { kind: 'run_done', planId, waveIndex, runId, ok: true, commit: tip });
    unblockWaveAfterPass(repoRoot, /** @type {PlanRecord} */ (getPlan(repoRoot, planId)), waveIndex);
    return { ok: true, commit: tip };
  }

  ws.evidence = result.evidence;
  const culprit = findCulprit(repoRoot, plan, waveIndex);
  if (culprit.culpritTaskId) {
    ws.status = 'failed';
    ws.culpritTaskId = culprit.culpritTaskId;
    ws.blockedReason = `culprit: ${culprit.culpritTaskId}`;
    /** @type {import('./store.mjs').WaveState[]} */ (plan.wavesState)[waveIndex] = ws;
    upsertPlan(repoRoot, plan);
    const repairId = createIntegrationRepair(repoRoot, plan, culprit.culpritTaskId, { evidence: result.evidence });
    blockTasksInLaterWaves(repoRoot, plan, waveIndex, `wave ${waveIndex} is being repaired (${culprit.culpritTaskId})`);
    appendIntegrationJournal(repoRoot, {
      kind: 'run_done',
      planId,
      waveIndex,
      runId,
      ok: false,
      culprit: culprit.culpritTaskId,
      repairId,
    });
    return { ok: false, culpritTaskId: culprit.culpritTaskId, repairId };
  }

  ws.status = 'failed';
  ws.waveCard = buildWaveCard(plan, waveIndex, result.evidence);
  ws.blockedReason = 'integration failed; no single culprit identified';
  /** @type {import('./store.mjs').WaveState[]} */ (plan.wavesState)[waveIndex] = ws;
  upsertPlan(repoRoot, plan);
  blockTasksInLaterWaves(repoRoot, plan, waveIndex, 'Wave integration failed; human review required');
  appendIntegrationJournal(repoRoot, { kind: 'run_done', planId, waveIndex, runId, ok: false, waveCard: true });
  return { ok: false, waveCard: true };
}

/**
 * @param {string} repoRoot
 * @param {string} taskId
 * @returns {void}
 */
export function recordWaveMergeCommit(repoRoot, taskId) {
  const task = getTask(repoRoot, taskId);
  if (!task?.planId) return;
  const plan = getPlan(repoRoot, task.planId);
  if (!plan) return;
  const wave = Number(task.wave) || 0;
  const dest = mergeDestBranch(repoRoot);
  const commit = refSha(repoRoot, dest);
  mutateTaskStore(repoRoot, (store) => {
    /** @type {TaskWithMergeCommit | undefined} */
    const row = store.tasks.find((t) => t.id === taskId);
    if (row) row.mergeCommit = commit;
    return store;
  });
  const ws = waveState(plan, wave);
  if (!ws.mergeCommits.some((m) => m.taskId === taskId)) {
    ws.mergeCommits.push({ taskId, commit, at: new Date().toISOString() });
  }
  /** @type {import('./store.mjs').WaveState[]} */ (plan.wavesState)[wave] = ws;
  upsertPlan(repoRoot, plan);
}

/**
 * @param {string} repoRoot
 * @param {string} taskId
 * @param {AfterTaskMergedOptions} [opts]
 * @returns {Promise<WaveIntegrationResult>}
 */
export async function afterTaskMerged(repoRoot, taskId, opts = {}) {
  const task = getTask(repoRoot, taskId);
  if (!task?.planId) return { skipped: true };
  const plan = getPlan(repoRoot, task.planId);
  if (!plan) return { skipped: true };
  recordWaveMergeCommit(repoRoot, taskId);
  const wave = Number(task.wave) || 0;

  if (task.integrationRepairFor) {
    const freshPlan = /** @type {PlanRecord} */ (getPlan(repoRoot, plan.id));
    const ws = waveState(freshPlan, wave);
    if (ws.status === 'failed') {
      ws.status = 'pending';
      ws.culpritTaskId = null;
      ws.blockedReason = null;
      /** @type {import('./store.mjs').WaveState[]} */ (freshPlan.wavesState)[wave] = ws;
      upsertPlan(repoRoot, freshPlan);
      recordWaveMergeCommit(repoRoot, taskId);
      return runWaveIntegration(repoRoot, plan.id, wave, opts);
    }
  }

  const fresh = /** @type {PlanRecord} */ (getPlan(repoRoot, plan.id));
  if (!waveTasksMerged(repoRoot, fresh, wave)) {
    return { waiting: true, wave };
  }
  return runWaveIntegration(repoRoot, plan.id, wave, opts);
}

/**
 * @param {string} repoRoot
 * @param {string} planId
 * @param {number} waveIndex
 * @returns {WaveIntegrationResult}
 */
export function recoverIntegrationRun(repoRoot, planId, waveIndex) {
  const plan = getPlan(repoRoot, planId);
  if (!plan) return { skipped: true };
  const prior = lastOpenIntegrationRun(repoRoot, planId, waveIndex);
  if (!prior.runId) return { skipped: true };
  if (prior.phase === 'running') {
    return runWaveIntegration(repoRoot, planId, waveIndex, {});
  }
  if (prior.phase === 'culprit') {
    const ws = waveState(plan, waveIndex);
    ws.status = 'running';
    upsertPlan(repoRoot, plan);
    return runWaveIntegration(repoRoot, planId, waveIndex, {});
  }
  return { skipped: true };
}

/**
 * @param {string} repoRoot
 * @param {PlanRecord} plan
 * @param {string | null | undefined} destBaseline
 * @returns {PlanRecord}
 */
export function registerPlanInStore(repoRoot, plan, destBaseline) {
  /** @type {PlanRecord} */
  const row = {
    ...plan,
    destBaseline: destBaseline || plan.destBaseline,
    createdAt: plan.createdAt || new Date().toISOString(),
  };
  upsertPlan(repoRoot, row);
  return row;
}
