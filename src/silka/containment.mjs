import fs from 'node:fs';
import path from 'node:path';
import { appendNote } from './notes.mjs';
import { silkaDataDir } from './paths.mjs';

// Containment of agents (SEC-15.. 17): each blocked attempt is audited and the manager is informed.

const TASK_ID_RE = /^[A-Za-z0-9_-]{1,80}$/;

export function auditFile() {
  return path.join(silkaDataDir(), 'containment.jsonl');
}

/**
 * Go of an agent's task: it is fixed by the shim (SILKA_TASK_ID) from its folder
 * work, which is `<silka>/wt/<repo>-<hash>/<id>` (see worktreesBase). Empty = is not a task.
 */
/**
 * @typedef {{ at: string, taskId: string, action: string, rule: string, message: string }} ContainmentAuditRow
 * @typedef {{ taskId?: string, action?: unknown, rule?: unknown, message?: unknown, now?: Date }} AuditBlockedInput
 */

/** @param {unknown} cwd @returns {string} */
export function taskIdFromWorktree(cwd) {
  if (!cwd) return '';
  const id = path.basename(path.resolve(String(cwd)));
  const repoDir = path.dirname(path.resolve(String(cwd)));
  const wtRoot = path.join(silkaDataDir(), 'wt');
  if (path.dirname(repoDir) !== wtRoot) return '';
  return TASK_ID_RE.test(id) ? id : '';
}

/** Whether a folder is the worktree of a task or is inside one. @param {string} cwd @returns {boolean} */
export function insideTaskWorktree(cwd) {
  const up = path.dirname(cwd);
  return taskIdFromWorktree(cwd) !== '' || (up !== cwd && insideTaskWorktree(up));
}

/** @param {Record<string, string | undefined>} [env] @returns {string} */
export function callerTaskId(env = process.env) {
  const id = String(env.SILKA_TASK_ID ?? '').trim();
  return TASK_ID_RE.test(id) ? id : '';
}

/**
 * Record a blocked attempt and notify the manager with a note linked to the task.
 * @param {AuditBlockedInput} input @returns {ContainmentAuditRow}
 */
export function auditBlocked({ taskId = '', action, rule, message, now = new Date() }) {
  /** @type {ContainmentAuditRow} */
  const row = {
    at: now.toISOString(),
    taskId: taskId || '',
    action: String(action || ''),
    rule: String(rule || ''),
    message: String(message || ''),
  };
  try {
    fs.mkdirSync(path.dirname(auditFile()), { recursive: true });
    fs.appendFileSync(auditFile(), `${JSON.stringify(row)}\n`);
  } catch { /* the audit should not knock down the response */ }
  try {
    appendNote(/** @type {{ sessionId: string, text: string, kind: string, workspace: string }} */ ({
      sessionId: `task:${taskId || 'no-task'}`,
      text: `[${row.rule} containment] ${row.action}: ${row.message}`,
      kind: 'contencion',
    }));
  } catch { /* the notice is best-effort */ }
  return row;
}

/**
 * Save for Code Mode code within a task: a task only touches its own id.
 * Returns null if the call is valid; if not, the reason (the caller throws it as E_POLICY).
 */
/** @param {string} method @param {unknown} args @param {string | undefined} ownTaskId @returns {string | null} */
export function taskScopeViolation(method, args, ownTaskId) {
  if (!ownTaskId) return null;
  const argList = /** @type {unknown[] | undefined} */ (args);
  /** @param {unknown} value @returns {string} */
  const pick = (value) => String(value ?? '');
  if (method === 'card' || method.startsWith('review.') || method.startsWith('workspace.')) {
    const target = pick(argList?.[0]);
    if (target && target !== ownTaskId) return `${ownTaskId} task cannot use ${method} over ${target}`;
    return null;
  }
  if (method === 'get') {
    const ref = pick(argList?.[0]);
    // log:<task># labels name your own task only. Ctx:<id> refs are opaque and do not
    // say which task they belong to, so a task must not read them.
    if (ref.startsWith('log:') && !ref.startsWith(`log:${ownTaskId}#`)) {
      return `${ownTaskId} task cannot read a log of another task`;
    }
    if (ref.startsWith('ctx:')) return `${ownTaskId} task cannot read contexts (ctx:)`;
  }
  return null;
}
