import path from 'node:path';

/**
 * @param {string} repoRoot
 * @returns {string}
 */
export function mergeJournalPath(repoRoot) {
  return path.join(repoRoot, '.silka', 'merge-journal.jsonl');
}

/**
 * @param {string} repoRoot
 * @returns {string}
 */
export function mergeOwnerPath(repoRoot) {
  return path.join(repoRoot, '.silka', 'merge-owner.json');
}

/**
 * @param {string} repoRoot
 * @returns {string}
 */
export function mergeStatePath(repoRoot) {
  return path.join(repoRoot, '.silka', 'merge-state.json');
}
