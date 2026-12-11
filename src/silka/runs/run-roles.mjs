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

export const runRoleRank = { viewer: 0, editor: 1, coordinator: 2, owner: 3 };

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
export const effectiveOf = (caller) => caller.id ?? caller.claimed;
export function grantsOf(db, runId) {
  return Object.values(db.grants).filter((row) => row.runId === runId);
}
export function roleOf(db, run, caller) {
  const grants = grantsOf(db, run.id);
  if (!grants.length) return { mode: 'legacy', role: 'owner', grants };
  const grant = caller.id ? grants.find((row) => row.participantId === caller.id) : undefined;
  return { mode: 'enforced', role: grant?.role ?? 'viewer', grant, grants };
}
export function assertRole(db, run, caller, minRole) {
  const { mode, role } = roleOf(db, run, caller);
  if (mode === 'legacy') return role;
  if ((runRoleRank[role] ?? 0) < runRoleRank[minRole]) {
    throw fail('E_FORBIDDEN', `Participant ${caller.id ?? 'unknown'} (${role}) cannot perform this action; ${minRole} is required.`);
  }
  return role;
}
