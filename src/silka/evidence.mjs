import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { tokensReportedOf } from './budget.mjs';

const idPattern = /^[A-Za-z0-9_-]{8,128}$/;
const sha256 = /^[a-f0-9]{64}$/;
const safeRef = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;

export const criterionDigest = (value) => createHash('sha256').update(value, 'utf8').digest('hex');

// Only an operator-controlled local verifier may supply this file. It is
// deliberately not a tool on the delegation MCP or part of a worker result.
export function readTrustedVerification(directory, sessionId) {
  if (!idPattern.test(sessionId)) return null;
  let fd;
  try {
    const file = path.join(directory, sessionId + '.json');
    const entry = fs.lstatSync(file);
    if (!entry.isFile() || entry.size > 4096) return null;
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    const buffer = Buffer.alloc(4097);
    const length = fs.readSync(fd, buffer);
    if (length > 4096) return null;
    return JSON.parse(buffer.subarray(0, length).toString('utf8'));
  } catch {
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

export function delegationEvidence({ info, entry, result, changes, readVerification, artifactIdentity }) {
  const exitCode = Number.isSafeInteger(info.exitCode) ? info.exitCode : null;
  // Tokens-as-reported (budget.mjs): a complete upstream usage report only.
  // Partial usage (input without output) reads null here and stays absent
  // from the observed evidence — never estimated, never a partial total.
  const tokensReported = tokensReportedOf(info);
  const reported = result?.summary && !exitCode
    ? { source: result.structured ? 'worker' : 'hub_summary', ref: 'result' } : null;
  let verification = { outcome: 'not_verified' };
  // No verifier configured/recorded means no extra Git or file operations.
  const record = readVerification?.(entry.sessionId);
  if (record?.version === 1 && record.sessionId === entry.sessionId
    && Number.isSafeInteger(info.turnCount) && info.turnCount > 0 && record.turn === info.turnCount
    && sha256.test(entry.criterionDigest ?? '') && record.criterionDigest === entry.criterionDigest
    && typeof record.artifact === 'string' && sha256.test(record.artifact)
    && (record.outcome === 'passed' || record.outcome === 'failed')
    && (record.source === 'verifier' || record.source === 'human')
    && typeof record.ref === 'string' && safeRef.test(record.ref)
    && changes?.available === true && artifactIdentity?.(entry) === record.artifact) {
    verification = { outcome: record.outcome, source: record.source, ref: record.ref, artifact: record.artifact };
  }
  return {
    reported,
    observed: { hubStatus: info.hubStatus ?? info.status, exitCode,
      ...(tokensReported !== null ? { tokensReported } : {}),
      ...(changes ? { changes: changes.available ? 'changes' : null } : {}) },
    verification,
  };
}
