// @ts-check
// Run role cluster (extracted from the run store module, TRIAGE-A3-SPLIT-WAVE3).
// The former closure variable `actor` is now an explicit parameter on
// callerOf; grantsOf/roleOf/assertRole were already db-parameterized and
// keep their signatures. Error codes and messages unchanged.
// Provenance honesty: the session ACTOR (this instance's configured actor —
// the connector id through MCP) is the authorization identity whenever it
// exists. A claimed participantId arg is a display claim: it is recorded
// verbatim next to the actor (selfAsserted when they differ, or when no
// actor is configured at all) and NEVER grants rights by itself. With no
// configured actor, the claimed id becomes the effective id — self-asserted
// library/CLI identity, weaker proof, stated as a residual.
import { fail, input, token } from './run-primitives.mjs';

/**
 * @typedef {'viewer'|'editor'|'coordinator'|'owner'} RunRole
 * @typedef {{ participantId: string, role: RunRole, runId: string, grantedBy?: string|null, grantedAt?: string|null }} RunGrant
 * @typedef {{ id: string|null, actor: string|null, claimed: string|null, selfAsserted: boolean }} Caller
 * @typedef {{ grants: Record<string, RunGrant> }} RunRolesDb
 * @typedef {{ id: string }} RunRef
 */

export const runRoleRank = { viewer: 0, editor: 1, coordinator: 2, owner: 3 };

/**
 * @param {string|undefined} claimed
 * @param {string|null|undefined} actor
 * @returns {Caller}
 */
export function callerOf(claimed, actor) {
  if (claimed !== undefined && (typeof claimed !== 'string' || !token.test(claimed))) throw input();
  const sessionActor = actor ?? null;
  if (sessionActor !== null) {
    const valid = typeof sessionActor === 'string' && token.test(sessionActor);
    return {
      id: valid ? sessionActor : null, actor: sessionActor,
      claimed: claimed ?? (valid ? sessionActor : null),
      selfAsserted: claimed !== undefined && claimed !== sessionActor,
    };
  }
  return { id: claimed ?? null, actor: null, claimed: claimed ?? null, selfAsserted: claimed !== undefined };
}
/** @param {Caller} caller @returns {string|null} */
export const effectiveOf = (caller) => caller.id ?? caller.claimed;
/**
 * @param {RunRolesDb} db
 * @param {string} runId
 * @returns {RunGrant[]}
 */
export function grantsOf(db, runId) {
  return Object.values(db.grants).filter((row) => row.runId === runId);
}
/**
 * @param {RunRolesDb} db
 * @param {RunRef} run
 * @param {Caller} caller
 * @returns {{ mode: 'legacy', role: RunRole, grants: RunGrant[] } | { mode: 'enforced', role: RunRole, grant: RunGrant|undefined, grants: RunGrant[] }}
 */
export function roleOf(db, run, caller) {
  const grants = grantsOf(db, run.id);
  if (!grants.length) return { mode: 'legacy', role: 'owner', grants };
  const grant = caller.id ? grants.find((row) => row.participantId === caller.id) : undefined;
  return { mode: 'enforced', role: grant?.role ?? 'viewer', grant, grants };
}
/**
 * @param {RunRolesDb} db
 * @param {RunRef} run
 * @param {Caller} caller
 * @param {RunRole} minRole
 * @returns {RunRole}
 */
export function assertRole(db, run, caller, minRole) {
  const { mode, role } = roleOf(db, run, caller);
  if (mode === 'legacy') return role;
  if ((runRoleRank[role] ?? 0) < runRoleRank[minRole]) {
    throw fail('E_FORBIDDEN', `Participant ${caller.id ?? 'unknown'} (${role}) cannot perform this action; ${minRole} is required.`);
  }
  return role;
}
