import fs from 'node:fs';
import path from 'node:path';
import { mergeJournalPath } from './paths.mjs';

/**
 * @typedef {{ phase?: string, step?: string, taskId?: string, fencingToken?: number, worktreePath?: string, targetRef?: string, expectedOld?: string, expectedNew?: string, targetOld?: string, ok?: boolean, paths?: string[], retry?: boolean, at?: string, [key: string]: unknown }} MergeJournalRow
 */

/**
 * @param {string} repoRoot
 * @param {MergeJournalRow} row
 * @returns {MergeJournalRow}
 */
export function appendJournal(repoRoot, row) {
  const line = `${JSON.stringify({ at: new Date().toISOString(), ...row })}\n`;
  const file = mergeJournalPath(repoRoot);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, line);
  return row;
}

/**
 * @param {string} repoRoot
 * @returns {MergeJournalRow[]}
 */
export function readJournal(repoRoot) {
  const file = mergeJournalPath(repoRoot);
  if (!fs.existsSync(file)) return [];
  return /** @type {MergeJournalRow[]} */ (fs
    .readFileSync(file, 'utf8')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => JSON.parse(l)));
}

/**
 * Last open step (before without after) per task.
 * @param {string} repoRoot
 * @returns {MergeJournalRow[]}
 */
export function openJournalSteps(repoRoot) {
  const entries = readJournal(repoRoot);
  /** @type {Map<string, MergeJournalRow>} */
  const open = new Map();
  for (const row of entries) {
    const key = `${row.taskId}:${row.step}`;
    if (row.phase === 'before') open.set(key, row);
    if (row.phase === 'after') open.delete(key);
  }
  return [...open.values()];
}
