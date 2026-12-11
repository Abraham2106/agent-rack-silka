// @ts-check
// Holder identity helpers (extracted from the run store module, TRIAGE-A3-SPLIT-WAVE2).
// The former closure variable localNodeId is now an explicit parameter on
// storedHolderId/isHolderCaller/assertHolder; behavior and error shapes unchanged.
// Separate module (not writer-lineage.mjs): holder CAS/presence is the multiplayer
// domain, writer lineage is the cross-node epoch domain; exports stay clear.

export const PRESENCE_TTL_MS = 60000;

/** @typedef {{ holderId?: string | null, holderSince?: string | null, projectId: string }} HolderRun */
/** @typedef {{ id?: string | null }} HolderCaller */
/** @typedef {{ participantId: string, effectiveParticipantId: string, actor?: string | null, selfAsserted?: boolean, projectSessionId: string, runId?: string | null, role?: string | null, lastSeenAt?: string, meta?: Record<string, unknown> }} PresenceRow */
/** @typedef {{ presence: Record<string, PresenceRow> }} HolderDb */
/** @typedef {{ participantId: string, effectiveParticipantId: string, actor: string | null, selfAsserted: boolean, projectSessionId: string, runId: string | null, role: string | null, lastSeenAt: string | undefined, meta?: Record<string, unknown> }} PresenceView */
/** @typedef {{ nodeId: string | null, participantId: string | null }} HolderParts */
/**
 * @param {HolderRun} run
 * @returns {Error & { code: string, holderId: string | null | undefined, holderSince: string | null }}
 */
export const heldError = (run) => Object.assign(
  new Error(`Run is held by ${run.holderId} since ${run.holderSince}.`),
  { code: 'E_HELD', holderId: run.holderId, holderSince: run.holderSince ?? null });
// Holder ids are either a plain participant token (legacy rows and
// node-less instances, unchanged) or the cross-node form
// 'node:<nodeId>:<participant>' stored by takeoverRun on node-configured
// instances. Reads always split the form back apart, so legacy rows and
// legacy instances keep matching by participant alone.
/**
 * @param {string | null | undefined} holderId
 * @returns {HolderParts}
 */
export function holderParts(holderId) {
  if (typeof holderId !== 'string' || !holderId) return { nodeId: null, participantId: holderId ?? null };
  if (!holderId.startsWith('node:')) return { nodeId: null, participantId: holderId };
  const rest = holderId.slice('node:'.length);
  const split = rest.indexOf(':');
  if (split < 1) return { nodeId: null, participantId: holderId };
  return { nodeId: rest.slice(0, split), participantId: rest.slice(split + 1) };
}
/**
 * @param {string} effective
 * @param {string | null | undefined} localNodeId
 * @returns {string}
 */
export const storedHolderId = (effective, localNodeId) => (localNodeId ? `node:${localNodeId}:${effective}` : effective);
/**
 * @param {HolderRun} run
 * @param {HolderCaller} caller
 * @param {string | null | undefined} localNodeId
 * @returns {boolean}
 */
export const isHolderCaller = (run, caller, localNodeId) => {
  if (!caller.id || !run.holderId) return false;
  const parts = holderParts(run.holderId);
  if (caller.id !== parts.participantId) return false;
  return parts.nodeId === null || localNodeId === null || parts.nodeId === localNodeId;
};
// A holder is live while its claim is fresh: the later of holderSince and
// its latest presence heartbeat, within PRESENCE_TTL_MS of now.
/**
 * @param {HolderDb} db
 * @param {HolderRun} run
 * @param {number} atMs
 * @returns {boolean}
 */
export function holderLive(db, run, atMs) {
  if (!run.holderId) return false;
  const holderParticipant = holderParts(run.holderId).participantId;
  let last = Date.parse(run.holderSince ?? '');
  for (const row of Object.values(db.presence)) {
    if (row.projectSessionId === run.projectId && row.effectiveParticipantId === holderParticipant) {
      const seen = Date.parse(row.lastSeenAt ?? '');
      if (Number.isFinite(seen)) last = Number.isFinite(last) ? Math.max(last, seen) : seen;
    }
  }
  return Number.isFinite(last) && Number.isFinite(atMs) && (atMs - last) <= PRESENCE_TTL_MS;
}
/**
 * @param {HolderDb} db
 * @param {HolderRun} run
 * @param {HolderCaller} caller
 * @param {number} atMs
 * @param {string | null | undefined} localNodeId
 * @returns {void}
 */
export function assertHolder(db, run, caller, atMs, localNodeId) {
  if (!run.holderId) return;
  if (isHolderCaller(run, caller, localNodeId)) return;
  if (!holderLive(db, run, atMs)) return;
  throw heldError(run);
}
/**
 * @param {HolderDb} db
 * @param {string} projectSessionId
 * @param {number} atMs
 * @param {PresenceRow[]} [expired]
 * @returns {void}
 */
export function prunePresence(db, projectSessionId, atMs, expired) {
  if (!Number.isFinite(atMs)) return;
  for (const [key, row] of Object.entries(db.presence)) {
    if (row.projectSessionId !== projectSessionId) continue;
    const seen = Date.parse(row.lastSeenAt ?? '');
    if (Number.isFinite(seen) && (atMs - seen) > PRESENCE_TTL_MS) {
      delete db.presence[key];
      expired?.push({ ...row });
    }
  }
}
/**
 * @param {PresenceRow} row
 * @returns {PresenceView}
 */
export function presenceView(row) {
  return {
    participantId: row.participantId, effectiveParticipantId: row.effectiveParticipantId,
    actor: row.actor ?? null, selfAsserted: Boolean(row.selfAsserted),
    projectSessionId: row.projectSessionId, runId: row.runId ?? null,
    role: row.role ?? null, lastSeenAt: row.lastSeenAt,
    ...(row.meta ? { meta: { ...row.meta } } : {}),
  };
}
