import fs from 'node:fs';
import { readJsonRetry, writeAtomic } from '../lock.mjs';
import { mergeStatePath } from './paths.mjs';

/**
 * @typedef {{ taskId?: string, step?: string, fencingToken?: number, [key: string]: unknown }} MergeRuntime
 */

/**
 * @param {string} repoRoot
 * @returns {MergeRuntime | null}
 */
export function readMergeRuntime(repoRoot) {
  return /** @type {MergeRuntime | null} */ (readJsonRetry(mergeStatePath(repoRoot), { fallback: null }));
}

/**
 * @param {string} repoRoot
 * @param {MergeRuntime} row
 * @returns {void}
 */
export function writeMergeRuntime(repoRoot, row) {
  writeAtomic(mergeStatePath(repoRoot), `${JSON.stringify(row)}\n`);
}

/**
 * @param {string} repoRoot
 * @returns {void}
 */
export function clearMergeRuntime(repoRoot) {
  try { fs.rmSync(mergeStatePath(repoRoot), { force: true }); } catch { /* It's gone. */ }
}
