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
export function taskIdFromWorktree(cwd) {
  if (!cwd) return '';
  const id = path.basename(path.resolve(String(cwd)));
  const repoDir = path.dirname(path.resolve(String(cwd)));
  const wtRoot = path.join(silkaDataDir(), 'wt');
  if (path.dirname(repoDir) !== wtRoot) return '';
  return TASK_ID_RE.test(id) ? id : '';
}

export function callerTaskId(env = process.env) {
  const id = String(env.SILKA_TASK_ID ?? '').trim();
  return TASK_ID_RE.test(id) ? id : '';
}

/** Record a blocked attempt and notify the manager with a note linked to the task. */
export function auditBlocked({ taskId = '', action, rule, message, now = new Date() }) {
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
    appendNote({
      sessionId: `task:${taskId || 'sin-tarea'}`,
      text: `[${row.rule} containment] ${row.action}: ${row.message}`,
      kind: 'contencion',
    });
  } catch { /* el aviso es mejor esfuerzo */ }
  return row;
}

/**
 * Save for Code Mode code within a task: a task only touches its own id.
 * Returns null if the call is valid; if not, the motive (the caller throws it as E_POLICY).
 */
export function taskScopeViolation(method, args, ownTaskId) {
  if (!ownTaskId) return null;
  const pick = (value) => String(value ?? '');
  if (method === 'card' || method.startsWith('review.') || method.startsWith('workspace.')) {
    const target = pick(args?.[0]);
    if (target && target !== ownTaskId) return `${ownTaskId} task cannot use ${method} over ${target}`;
    return null;
  }
  if (method === 'get') {
    const ref = pick(args?.[0]);
    // log:<tarea># label names your task: only those of your own. Ctx:<id> son opacos y no
    // They say what task they are, so a task doesn't read them.
    if (ref.startsWith('log:') && !ref.startsWith(`log:${ownTaskId}#`)) {
      return `${ownTaskId} task cannot read a log of another task`;
    }
    if (ref.startsWith('ctx:')) return `${ownTaskId} task cannot read contexts (ctx:)`;
  }
  return null;
}
