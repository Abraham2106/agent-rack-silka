import path from 'node:path';
import { silkaDir } from '../state.mjs';

/**
 * @param {string} workspace
 * @returns {string}
 */
export function contextDir(workspace) {
  return path.join(silkaDir(workspace), 'context');
}

/**
 * @param {string} workspace
 * @param {string} sha
 * @returns {string}
 */
export function packagePath(workspace, sha) {
  return path.join(contextDir(workspace), `${String(sha).slice(0, 40)}.md`);
}

/**
 * @param {string} workspace
 * @returns {string}
 */
export function contextRefsDir(workspace) {
  return path.join(contextDir(workspace), 'refs');
}