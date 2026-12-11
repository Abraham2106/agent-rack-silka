import fs from 'node:fs';
import path from 'node:path';
import { silkaError } from '../codemode/errors.mjs';
import { tasksRoot } from './store.mjs';

/**
 * @param {string} taskId
 * @param {string} [tag]
 * @returns {string}
 */
export function logRef(taskId, tag = 'verify') {
  return `log:${taskId}#${tag}`;
}

/**
 * @param {string} repoRoot
 * @param {string} taskId
 * @param {string} tag
 * @returns {string}
 */
function logPath(repoRoot, taskId, tag) {
  return path.join(tasksRoot(repoRoot), 'logs', `${taskId}-${tag}.log`);
}

/**
 * @param {string} repoRoot
 * @param {string} taskId
 * @param {string} tag
 * @param {unknown} body
 * @returns {string}
 */
export function writeTaskLog(repoRoot, taskId, tag, body) {
  const file = logPath(repoRoot, taskId, tag);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, String(body ?? ''));
  return logRef(taskId, tag);
}

/**
 * @param {string} ref
 * @param {string} repoRoot
 * @returns {string}
 */
export function readTaskLogRef(ref, repoRoot) {
  const raw = String(ref ?? '');
  const m = /^log:([^#]+)#(.+)$/.exec(raw);
  if (!m || m[1] === undefined || m[2] === undefined) {
    throw silkaError('E_NOT_FOUND', `Invalid log reference: ${raw}`);
  }
  const file = logPath(repoRoot, m[1], m[2]);
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    throw silkaError('E_NOT_FOUND', `No log for ${raw}.`);
  }
}