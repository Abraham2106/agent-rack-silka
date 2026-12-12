import path from 'node:path';
import { silkaDir } from '../state.mjs';

/**
 * @param {string} workspace
 * @returns {string}
 */
function contextDir(workspace) {
  return path.join(silkaDir(workspace), 'context');
}

/**
 * @param {string} workspace
 * @returns {string}
 */
export function contextRefsDir(workspace) {
  return path.join(contextDir(workspace), 'refs');
}