import { silkaError } from '../codemode/errors.mjs';

// Code identifiers are English; these values remain the persisted task-state contract.
export const STATES = {
  PLANNED: 'planificada',
  WAITING_FOR_DEPENDENCIES: 'esperando_dependencias',
  WORKING: 'trabajando',
  VERIFYING: 'verificando',
  READY_FOR_REVIEW: 'lista_para_revision',
  REPAIRING: 'reparando',
  VERIFICATION_FAILED: 'verificacion_fallida',
  APPROVED: 'aprobada',
  QUEUED_FOR_MERGE: 'en_cola_mezcla',
  MERGED: 'mezclada',
  REJECTED: 'rechazada',
  DISCARDED: 'descartada',
  BLOCKED: 'bloqueada',
};

/** Valid transitions: from → Set (towards). Only the hub runs them (I-6).
 * @type {Record<string, Set<string>>} */
export const TRANSITIONS = {
  // VERIFICATION_FAILED from the start: the setup when creating the worktree failed and the agent did not start.
  [STATES.PLANNED]: new Set([STATES.WAITING_FOR_DEPENDENCIES, STATES.WORKING, STATES.BLOCKED, STATES.DISCARDED, STATES.VERIFICATION_FAILED]),
  [STATES.WAITING_FOR_DEPENDENCIES]: new Set([STATES.WORKING, STATES.BLOCKED, STATES.DISCARDED, STATES.VERIFICATION_FAILED]),
  [STATES.WORKING]: new Set([STATES.VERIFYING, STATES.REPAIRING, STATES.DISCARDED, STATES.BLOCKED]),
  // DISCARDED: an interrupted check (e.g., hub off in half) should not leave the task out.
  [STATES.VERIFYING]: new Set([STATES.READY_FOR_REVIEW, STATES.REPAIRING, STATES.VERIFICATION_FAILED, STATES.DISCARDED]),
  [STATES.REPAIRING]: new Set([STATES.WORKING, STATES.VERIFYING, STATES.DISCARDED, STATES.VERIFICATION_FAILED, STATES.BLOCKED]),
  [STATES.VERIFICATION_FAILED]: new Set([STATES.DISCARDED, STATES.WORKING]),
  [STATES.READY_FOR_REVIEW]: new Set([STATES.APPROVED, STATES.REJECTED, STATES.DISCARDED]),
  [STATES.APPROVED]: new Set([STATES.QUEUED_FOR_MERGE]),
  [STATES.QUEUED_FOR_MERGE]: new Set([STATES.MERGED, STATES.REPAIRING]),
  [STATES.REJECTED]: new Set([STATES.WORKING]),
  [STATES.MERGED]: new Set(),
  [STATES.DISCARDED]: new Set(),
  [STATES.BLOCKED]: new Set([STATES.DISCARDED]),
};

/** @param {string} from @param {string} to @returns {boolean} */
export function canTransition(from, to) {
  return Boolean(TRANSITIONS[from]?.has(to));
}

/** @returns {Set<string>} */
export function activeWorkStates() {
  return new Set([
    STATES.WORKING,
    STATES.VERIFYING,
    STATES.REPAIRING,
  ]);
}

/** @param {import('./store.mjs').TaskRecord} task @param {string} to @param {string} [cause] */
export function recordTransition(task, to, cause = '') {
  const from = /** @type {string} */ (task.state);
  if (!canTransition(from, to)) throw silkaError('E_POLICY', `Invalid transition: ${from} → ${to}`);
  task.state = to;
  task.version = (Number(task.version) || 0) + 1;
  task.transitions ||= [];
  task.transitions.push({ at: new Date().toISOString(), from, to, cause: cause || '' });
  return task;
}
