// @ts-check
// Sandbox-safety approval pure helpers (extracted from the run store module,
// TRIAGE-A3-SPLIT-WAVE2). View/expiry/key helpers only; the approval methods and
// their tx stay in the run store. Bodies verbatim; only dedent and exports differ.
import { fail, input, hash } from './run-primitives.mjs';

// --- Sandbox-safety approvals (see APPROVAL_KINDS note). Expiry is lazy
// from the injected now(): pending/approved-unconsumed rows flip to
// 'expired' inside whichever tx touches them first. Consumed approvals
// are history and never flip. Blocked consume/decide outcomes return a
// marker value out of the tx (persisting any expiry flip) and the caller
// throws the typed error after commit — throwing inside tx would lose
// the flip because tx only writes on a returned changed:true.
export function approvalView(row) {
  return {
    approvalId: row.id, projectSessionId: row.projectSessionId, runId: row.runId ?? null,
    actionKind: row.actionKind, targetKeyHash: row.targetKeyHash,
    requestedBy: row.requestedBy, requestedAt: row.requestedAt, state: row.state,
    decidedBy: row.decidedBy ?? null, decidedAt: row.decidedAt ?? null,
    ttlMs: row.ttlMs, expiresAt: row.expiresAt, consumedAt: row.consumedAt ?? null,
  };
}
export function expireApprovalRow(row, atMs) {
  if (row.consumedAt || !['pending', 'approved'].includes(row.state)) return false;
  if (!Number.isFinite(atMs) || atMs <= Date.parse(row.expiresAt ?? '')) return false;
  row.state = 'expired';
  return true;
}
export function approvalTargetHash(targetKey) {
  if (typeof targetKey !== 'string' || !targetKey.trim() || targetKey.length > 256
      || /[\u0000-\u001f\u007f]/.test(targetKey)) throw input();
  return hash(['approval-target', targetKey]);
}
export function approvalRequestKey(projectSessionId, actionKind, targetKeyHash, requester) {
  return hash(['approval', projectSessionId, actionKind, targetKeyHash, requester]);
}
export const approvalBlocked = (reason) => ({ blocked: reason });
export function throwApprovalBlocked(reason) {
  const code = reason === 'denied' ? 'E_APPROVAL_DENIED'
    : reason === 'expired' ? 'E_APPROVAL_EXPIRED' : 'E_APPROVAL_REQUIRED';
  const err = /** @type {Error & { code: string, safetyReasons: string[] }} */ (fail(code, reason === 'denied' ? 'The approval was denied; the action cannot proceed.'
    : reason === 'expired' ? 'The approval expired; the action cannot proceed.'
      : 'A one-time approval is required (or was already consumed); the action cannot proceed.'));
  err.safetyReasons = [`approval-${reason}`];
  throw err;
}
