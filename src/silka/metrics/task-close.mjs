import { appendMetric } from './record.mjs';
import { getTask } from '../tasks/store.mjs';
import { STATES } from '../tasks/states.mjs';

/**
 * @typedef {{ id?: string, agent?: string, model?: string | null, createdAt?: string, transitions?: Array<{ cause?: string }>, repairCount?: unknown, card?: { verify?: { ok?: boolean | null } }, interrupts?: unknown, agentUsage?: unknown, lastUsage?: unknown, state?: string, [key: string]: unknown }} MetricTask
 * @typedef {{ mergeBroke?: boolean, verify?: boolean | null }} MergeOutcome
 * @typedef {{ durationMs: number | null, sources?: Record<string, string> }} TaskDuration
 */

/**
 * @param {MetricTask} task
 * @returns {number}
 */
function countAgentTurns(task) {
  return (task.transitions || []).filter((t) => t.cause === 'fin_turno_agente').length;
}

/**
 * @param {MetricTask} task
 * @returns {TaskDuration}
 */
function taskDurationMs(task) {
  if (!task?.createdAt) return { durationMs: null };
  const ms = Date.now() - Date.parse(task.createdAt);
  if (!Number.isFinite(ms) || ms < 0) return { durationMs: null };
  return { durationMs: ms, sources: { durationMs: 'silka:timer' } };
}

/**
 * Metric when the delivery is closed (ready for review or failed verification). FR-ME-01/02.
 * @param {MetricTask} task
 * @returns {import('./record.mjs').MetricInput}
 */
export function buildDeliveryMetricInput(task) {
  const verifyOk = task.card?.verify?.ok ?? null;
  const repairs = Number(task.repairCount) || 0;
  const turns = countAgentTurns(task);
  const { durationMs, sources: durationSources } = taskDurationMs(task);
  /** @type {Record<string, string>} */
  const sources = { ...(durationSources || {}) };

  if (turns > 0) sources.turns = 'silka:transiciones';
  if (verifyOk != null) sources.verify = 'task:card';
  if (verifyOk != null) {
    sources.firstPass = 'silka:reparaciones';
  }

  /** @type {boolean | null} */
  let firstPass = null;
  if (verifyOk === true && repairs === 0) firstPass = true;
  else if (verifyOk === false || repairs > 0) firstPass = false;

  return {
    id: task.id,
    agent: task.agent || 'desconocido',
    model: task.model ?? null,
    verify: verifyOk,
    firstPass,
    mergeBroke: null,
    turns: turns || null,
    durationMs,
    interrupts: task.interrupts ?? null,
    usage: task.agentUsage || task.lastUsage,
    sources,
  };
}

/**
 * @param {string} workspace
 * @param {MetricTask} task
 * @returns {import('./record.mjs').NormalizedMetric | null}
 */
export function recordDeliveryMetric(workspace, task) {
  if (!task?.id) return null;
  return appendMetric(workspace, buildDeliveryMetricInput(task));
}

/**
 * @param {string} workspace
 * @param {string} taskId
 * @returns {import('./record.mjs').NormalizedMetric | null}
 */
export function recordDeliveryMetricIfClosed(workspace, taskId) {
  const task = /** @type {MetricTask | null} */ (getTask(workspace, taskId));
  if (!task) return null;
  if (task.state !== STATES.READY_FOR_REVIEW && task.state !== STATES.VERIFICATION_FAILED) return null;
  return recordDeliveryMetric(workspace, task);
}

/**
 * Metric at the end of a queued merge attempt.
 * @param {string} workspace
 * @param {MetricTask} task
 * @param {MergeOutcome} [outcome]
 * @returns {import('./record.mjs').NormalizedMetric | null}
 */
export function recordMergeMetric(workspace, task, { mergeBroke, verify } = {}) {
  if (!task?.id) return null;
  const repairs = Number(task.repairCount) || 0;
  const cardOk = task.card?.verify?.ok;
  /** @type {Record<string, string>} */
  const sources = { mergeBroke: 'cola_mezcla' };
  if (verify != null) sources.verify = 'cola_mezcla:verify';
  else if (cardOk != null) sources.verify = 'task:card';
  if (cardOk != null || verify != null) sources.firstPass = 'silka:reparaciones';

  /** @type {boolean | null} */
  let firstPass = null;
  const ok = verify ?? cardOk;
  if (ok === true && repairs === 0) firstPass = true;
  else if (ok === false || repairs > 0) firstPass = false;

  return appendMetric(workspace, {
    id: task.id,
    agent: task.agent || 'desconocido',
    model: task.model ?? null,
    mergeBroke: mergeBroke ?? null,
    verify: verify ?? cardOk ?? null,
    firstPass,
    usage: task.agentUsage || task.lastUsage,
    sources,
  });
}

/**
 * @param {string} workspace
 * @param {string} taskId
 * @param {MergeOutcome} outcome
 * @returns {import('./record.mjs').NormalizedMetric | null}
 */
export function recordMergeMetricForTask(workspace, taskId, outcome) {
  const task = /** @type {MetricTask | null} */ (getTask(workspace, taskId));
  if (!task) return null;
  return recordMergeMetric(workspace, task, outcome);
}
