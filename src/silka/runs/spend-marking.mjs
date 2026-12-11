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

export function budgetRecordsOf(db, run) {
  return run.events.map((id) => recordOf(db.events, id)).filter(Boolean);
}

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
  auditSafetyDecision(evaluateSafetyPolicy(action), action, /** @type {any} */ ({ emit, blocked: () => {} }));
}
