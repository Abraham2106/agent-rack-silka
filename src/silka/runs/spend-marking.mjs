// @ts-check
// Spend-marking views (extracted from the run store module, TRIAGE-A3-SPLIT-WAVE2).
// Explicit parameters replace the former closures: the injected clock (now), the
// journal append callback (append) and the telemetry emitter (emit, also handed to
// the safety audit exactly as before). No store imports; bodies verbatim modulo
// dedent, export prefixes and those parameters. Callers pass the store's own
// now/append/emit, so behavior, event text and audit calls are unchanged.
import { normalizeBudget, deriveSpend, evaluateBudget } from '../budget.mjs';
import { evaluateSafetyPolicy, auditSafetyDecision } from '../safety-policy.mjs';
import { recordOf } from './run-primitives.mjs';

/**
 * @typedef {{ turns: number, wallMs: number|null, tokensReported: number|null }} SpendTotals
 * @typedef {{ turns: number, wallMs: number|null, tokensReported: number|null, tokensState: string, receipts: number, reportedReceipts: number }} DerivedSpend
 * @typedef {{ reason: string, at: string, spend: SpendTotals }} BudgetPause
 * @typedef {{ id: string, projectId: string, events: string[], createdAt?: string|null, budget?: Record<string, number>, budgetPause?: BudgetPause|null }} SpendRun
 * @typedef {{ at?: string, view: { source: string }, receipt?: unknown }} SpendEventRecord
 * @typedef {{ events: Record<string, SpendEventRecord> }} SpendDb
 * @typedef {{ budget: Record<string, number>, hasBudget: boolean, spend: DerivedSpend, dimensions: Record<string, { limit: number|null, spent: number|null, state: string }>, exhausted: boolean, exhaustReason: string|null, runId: string, projectSessionId: string, paused: boolean, pause: BudgetPause|null }} BudgetState
 * @typedef {{ reason: string, at: string, spend: SpendTotals, projectSessionId: string, runId: string }} BudgetMarking
 * @typedef {((name: string, fields: { runId?: string, projectSessionId?: string, outcome?: string, attributes?: Record<string, unknown> }, startedAt?: number) => boolean) & { enabled: boolean }} TelemetryEmit
 * @typedef {{ emit: TelemetryEmit, blocked: (info: { taskId?: string, action: string, rule: string, message: string, now?: Date }) => { at: string, taskId: string, action: string, rule: string, message: string } }} SafetyAuditOptions
 */

/**
 * @param {SpendDb} db
 * @param {SpendRun} run
 * @returns {SpendEventRecord[]}
 */
export function budgetRecordsOf(db, run) {
  return run.events.map((id) => recordOf(db.events, id)).filter(
    /** @param {SpendEventRecord | undefined} record @returns {record is SpendEventRecord} */
    (record) => record !== undefined,
  );
}

/**
 * @param {SpendDb} db
 * @param {SpendRun} run
 * @param {() => string} now
 * @returns {BudgetState}
 */
export function budgetStateOf(db, run, now) {
  const records = budgetRecordsOf(db, run);
  let startedAtMs = Date.parse(run.createdAt ?? '');
  if (!Number.isFinite(startedAtMs)) startedAtMs = Date.parse(records[0]?.at ?? '');
  if (!Number.isFinite(startedAtMs)) startedAtMs = NaN;
  const spend = deriveSpend(records, { nowMs: Date.parse(now()), startedAtMs });
  const evaluated = evaluateBudget(normalizeBudget(run.budget ?? {}), spend);
  return {
    ...evaluated, runId: run.id, projectSessionId: run.projectId,
    paused: Boolean(run.budgetPause),
    pause: run.budgetPause
      ? { reason: run.budgetPause.reason, at: run.budgetPause.at,
          spend: { ...run.budgetPause.spend } }
      : null,
  };
}
/**
 * @param {SpendDb} db
 * @param {SpendRun} run
 * @param {BudgetState} view
 * @param {() => string} now
 * @param {(db: SpendDb, run: SpendRun, view: { source: string, to: string, text: string }) => string} append
 * @returns {BudgetMarking|null}
 */
export function markBudgetPausedInTx(db, run, view, now, append) {
  if (run.budgetPause || !view.exhaustReason) return null;
  const at = now();
  const spend = { turns: view.spend.turns, wallMs: view.spend.wallMs,
    tokensReported: view.spend.tokensReported };
  run.budgetPause = { reason: view.exhaustReason, at, spend };
  append(db, run, { source: 'participant', to: 'coordinator',
    text: `budget:paused:${view.exhaustReason}` });
  return { reason: view.exhaustReason, at, spend, projectSessionId: run.projectId, runId: run.id };
}
/**
 * @param {BudgetMarking|null} marking
 * @param {number} startedAt
 * @param {TelemetryEmit} emit
 * @returns {void}
 */
export function emitBudgetMarking(marking, startedAt, emit) {
  if (!emit.enabled || !marking) return;
  const attributes = {
    dimension: marking.reason,
    ...(marking.spend.turns != null ? { spentTurns: marking.spend.turns } : {}),
    ...(marking.spend.wallMs != null ? { spentWallMs: marking.spend.wallMs } : {}),
    ...(marking.spend.tokensReported != null ? { spentTokensReported: marking.spend.tokensReported } : {}),
  };
  emit('budget.exhausted', { runId: marking.runId ?? undefined, projectSessionId: marking.projectSessionId,
    outcome: 'exhausted', attributes }, startedAt);
  emit('budget.paused', { runId: marking.runId ?? undefined, projectSessionId: marking.projectSessionId,
    outcome: 'paused', attributes }, startedAt);
  // Spending past the run budget is the high-risk 'spend' kind: the pause
  // IS the approve-required outcome, and resume needs the coordinator+
  // budget raise (no approval row is minted or consumed by pausing).
  const action = { kind: 'spend', runId: marking.runId ?? undefined,
    projectSessionId: marking.projectSessionId };
  /** @type {SafetyAuditOptions} */
  const auditOptions = {
    emit,
    blocked: ({ taskId = '', action: blockedAction, rule, message, now = new Date() }) => ({
      at: now.toISOString(), taskId: taskId || '', action: String(blockedAction || ''),
      rule: String(rule || ''), message: String(message || ''),
    }),
  };
  auditSafetyDecision(evaluateSafetyPolicy(action), action, auditOptions);
}
