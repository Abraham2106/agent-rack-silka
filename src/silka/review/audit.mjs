import fs from 'node:fs';
import path from 'node:path';

/**
 * @typedef {{ taskId?: string, actor?: string, decision?: string, seenVersion?: number, taskVersion?: number | string | undefined, note?: string, at?: string, [key: string]: unknown }} ReviewAuditRow
 * @typedef {{ at: string, taskId?: string, actor?: string, decision?: string, seenVersion?: number, taskVersion?: number | string | undefined, note?: string, [key: string]: unknown }} ReviewAuditEntry
 */

/**
 * @param {string} repoRoot
 * @returns {string}
 */
function auditFile(repoRoot) {
  return path.join(repoRoot, '.silka', 'reviews.jsonl');
}

/**
 * FR-RV-06: the only audit of review decisions.
 * @param {string} repoRoot
 * @param {ReviewAuditRow} row
 * @returns {ReviewAuditEntry}
 */
export function appendReviewAudit(repoRoot, row) {
  const file = auditFile(repoRoot);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const entry = {
    at: new Date().toISOString(),
    ...row,
  };
  fs.appendFileSync(file, `${JSON.stringify(entry)}\n`, 'utf8');
  return entry;
}

/**
 * @param {string} repoRoot
 * @returns {ReviewAuditEntry[]}
 */
export function readReviewAudit(repoRoot) {
  const file = auditFile(repoRoot);
  try {
    return /** @type {ReviewAuditEntry[]} */ (fs.readFileSync(file, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line)));
  } catch {
    return [];
  }
}
