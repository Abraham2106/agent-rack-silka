import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { tokensReportedOf } from './budget.mjs';

/**
 * @typedef {{ sessionId?: string, criterionDigest?: string, [key: string]: unknown }} EvidenceEntry
 * @typedef {{ exitCode?: unknown, turnCount?: unknown, hubStatus?: unknown, status?: unknown, [key: string]: unknown }} EvidenceInfo
 * @typedef {{ summary?: unknown, structured?: unknown }} EvidenceResultInput
 * @typedef {{ version?: unknown, sessionId?: unknown, turn?: unknown, criterionDigest?: unknown, artifact?: unknown, outcome?: unknown, source?: unknown, ref?: unknown }} TrustedVerification
 * @typedef {{ outcome: string, source?: string, ref?: string, artifact?: string }} EvidenceVerification
 * @typedef {{ reported: { source: string, ref: string } | null, observed: { hubStatus: unknown, exitCode: number | null, tokensReported?: number, changes?: string | null }, verification: EvidenceVerification }} DelegationEvidenceResult
 * @typedef {{ info: EvidenceInfo, entry: EvidenceEntry, result: EvidenceResultInput | null | undefined, changes: unknown, readVerification?: (sessionId: string) => unknown, artifactIdentity?: (entry: EvidenceEntry) => unknown }} DelegationEvidenceInput
 */

const idPattern = /^[A-Za-z0-9_-]{8,128}$/;
const sha256 = /^[a-f0-9]{64}$/;
const safeRef = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;

// A larger record is not read at all, so the verifier must stay within this.
export const MAX_VERIFICATION_BYTES = 4096;

/** @param {string} value @returns {string} */
export const criterionDigest = (value) => createHash('sha256').update(value, 'utf8').digest('hex');

// Only an operator-controlled local verifier may supply this file. It is
// deliberately not a tool on the delegation MCP or part of a worker result.
/** @param {string} directory @param {string} sessionId @returns {TrustedVerification | null} */
export function readTrustedVerification(directory, sessionId) {
  if (!idPattern.test(sessionId)) return null;
  /** @type {number | undefined} */
  let fd;
  try {
    const file = path.join(directory, sessionId + '.json');
    const entry = fs.lstatSync(file);
    if (!entry.isFile() || entry.size > MAX_VERIFICATION_BYTES) return null;
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    const buffer = Buffer.alloc(MAX_VERIFICATION_BYTES + 1);
    const length = fs.readSync(fd, buffer);
    if (length > MAX_VERIFICATION_BYTES) return null;
    return JSON.parse(buffer.subarray(0, length).toString('utf8'));
  } catch {
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

// The one reading of a verification that may close work: a trusted check that
// passed against an exact artifact. Only an explicit failure says the work is
// wrong. Absent, stale (delegationEvidence reports it as not_verified) or
// malformed means nobody has checked it yet: pending, and still closed.
/** @param {unknown} verification @returns {{ passed: boolean, pending?: boolean, reason?: string }} */
export function trustedVerdict(verification) {
  const record = /** @type {{ outcome?: unknown, artifact?: unknown } | null | undefined} */ (verification);
  if (record?.outcome === 'failed') return { passed: false, reason: 'trusted verification failed' };
  if (record?.outcome !== 'passed') return { passed: false, pending: true, reason: 'no trusted verification recorded' };
  if (typeof record.artifact !== 'string' || !sha256.test(record.artifact)) {
    return { passed: false, pending: true, reason: 'trusted verification names no exact artifact' };
  }
  return { passed: true };
}

/** Whether a record is a well-formed check of this delegation. @param {TrustedVerification | null | undefined} record @param {EvidenceEntry} entry @returns {record is TrustedVerification & { turn: number, artifact: string, source: string, ref: string }} */
export const belongs = (record, entry) => record?.version === 1 && record.sessionId === entry.sessionId
  && Number.isSafeInteger(record.turn) && /** @type {number} */ (record.turn) > 0
  && sha256.test(entry.criterionDigest ?? '') && record.criterionDigest === entry.criterionDigest
  && typeof record.artifact === 'string' && sha256.test(record.artifact)
  && (record.source === 'verifier' || record.source === 'human')
  && typeof record.ref === 'string' && safeRef.test(record.ref);

/**
 * The operator's pass of a turn that can no longer be read live, because the
 * hub forgot the session or its worktree was removed after a merge. A worktree
 * that still exists must hold the verified artifact. The caller matches the
 * turn with a journaled receipt.
 * @param {Pick<DelegationEvidenceInput, 'entry'|'readVerification'|'artifactIdentity'>} input @param {unknown} [turnCount] known last turn
 * @returns {{ turn: number, artifact: string, ref: string } | undefined}
 */
export function settledVerification({ entry, readVerification, artifactIdentity }, turnCount) {
  const record = /** @type {TrustedVerification | null | undefined} */ (readVerification?.(/** @type {string} */ (entry.sessionId)));
  if (!belongs(record, entry) || record.outcome !== 'passed' || (turnCount !== undefined && turnCount !== record.turn)) return undefined;
  const { worktreePath } = entry;
  if (typeof worktreePath !== 'string' || (fs.existsSync(worktreePath) && artifactIdentity?.(entry) !== record.artifact)) return undefined;
  return { turn: record.turn, artifact: record.artifact, ref: record.ref };
}

/** @param {DelegationEvidenceInput} input @returns {DelegationEvidenceResult} */
export function delegationEvidence({ info, entry, result, changes, readVerification, artifactIdentity }) {
  const exitCode = Number.isSafeInteger(info.exitCode) ? /** @type {number} */ (info.exitCode) : null;
  // Tokens-as-reported (budget.mjs): a complete upstream usage report only.
  // Partial usage (input without output) reads null here and stays absent
  // from the observed evidence — never estimated, never a partial total.
  const tokensReported = tokensReportedOf(info);
  const reported = result?.summary && !exitCode
    ? { source: result.structured ? 'worker' : 'hub_summary', ref: 'result' } : null;
  /** @type {EvidenceVerification} */
  let verification = { outcome: 'not_verified' };
  // No verifier configured/recorded means no extra Git or file operations.
  const record = /** @type {TrustedVerification | null | undefined} */ (readVerification?.(/** @type {string} */ (entry.sessionId)));
  const changesRecord = /** @type {{ available?: unknown } | null | undefined} */ (changes);
  if (belongs(record, entry) && record.turn === info.turnCount
    && (record.outcome === 'passed' || record.outcome === 'failed')
    && changesRecord?.available === true && artifactIdentity?.(entry) === record.artifact) {
    verification = {
      outcome: record.outcome,
      source: record.source,
      ref: record.ref,
      artifact: record.artifact,
    };
  }
  return {
    reported,
    observed: { hubStatus: info.hubStatus ?? info.status, exitCode,
      ...(tokensReported !== null ? { tokensReported } : {}),
      ...(changes ? { changes: changesRecord?.available ? 'changes' : null } : {}) },
    verification,
  };
}
