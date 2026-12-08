import { silkaError } from '../codemode/errors.mjs';

/**
 * § 3 approval policy (SEC-08).
 * @param {{ risk: string, riskDetail?: { requiresHuman?: boolean }, gates?: string, verify?: { ok?: boolean } }} card
 * @param {'human'|'manager'} actor
 * @param {{ requireHumanForMedium?: boolean }} opts
 */
export function assertCanApprove(card, actor, opts = {}) {
  if (!card) throw silkaError('E_NOT_FOUND', 'The task has no record.');
  if (card.gates !== 'pass' || !card.verify?.ok) {
    throw silkaError('E_POLICY', 'It cannot be approved: the verification did not pass.');
  }
  const risk = card.risk || 'bajo';
  const needsHuman = Boolean(card.riskDetail?.requiresHuman) || risk === 'alto';
  if (needsHuman && actor !== 'human') {
    throw silkaError('E_POLICY', 'High risk or sensitive files: only a human can approve.');
  }
  if (risk === 'medio' && opts.requireHumanForMedium && actor !== 'human') {
    throw silkaError('E_POLICY', 'Medium risk: policy requires human approval.');
  }
  if (actor === 'manager' && !card.verify?.ok) {
    throw silkaError('E_POLICY', 'The manager cannot approve without successful verification.');
  }
}