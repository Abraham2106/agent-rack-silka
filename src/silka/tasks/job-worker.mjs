// Separate process for the setup and verification of a task (BUG-11). These used to run via spawnSync
// inside the hub supervisor cycle: a ~ 3 min check would freeze the entire hub and fall
// your connection to agent-rack. Here they run as before (same code, synchronous), but in another
// process: the hub only launches it and reads the result of the task store.
// The merge (rebase, setup + verify on main, fast-forward) and wave integration run
// same in a separate process, for the same reason.
//   node job-worker.mjs <setup|verify> <repoRoot> <taskId>
//   node job-worker.mjs merge <repoRoot> <taskId> <fencingToken>
//   node job-worker.mjs integration <repoRoot> <planId> <ola>
import { createTaskManager } from './manager.mjs';
import { mutateTaskStore } from './store.mjs';

const [kind, repoRoot, taskId, ...extra] = process.argv.slice(2);
if (!kind || !['setup', 'verify', 'merge', 'integration'].includes(kind) || !repoRoot || !taskId) {
  console.error('uso: job-worker.mjs <setup|verify|merge|integration> <repoRoot> <taskId|planId> [...]');
  process.exit(2);
}

// Own start time: with it the hub distinguishes this process from another that reuses your pid.
const startedAt = Math.round(Date.now() - process.uptime() * 1000);
/**
 * @param {import('./store.mjs').JobRecord | null} value
 * @returns {void}
 */
const setJob = (value) => { mutateTaskStore(repoRoot, (store) => {
  const row = store.tasks.find((t) => t.id === taskId);
  if (!row) return store;
  if (value) row.job = value;
  else if (row.job?.pid === process.pid) delete row.job;
  return store;
}); };

let code = 0;
try {
  setJob({ kind, pid: process.pid, startedAt });
  if (kind === 'merge') {
    const { mergeOneTask } = await import('../merge/runner.mjs');
    const res = await mergeOneTask(repoRoot, taskId, { fencingToken: Number(extra[0]) });
    if (res?.repaired) console.error(`${taskId} merge failed: ${JSON.stringify(res.detail).slice(0, 300)}`);
  } else if (kind === 'integration') {
    const { recoverIntegrationRun } = await import('../integration/runner.mjs');
    recoverIntegrationRun(repoRoot, taskId, Number(extra[0]));
  } else {
    const mgr = createTaskManager(repoRoot);
    if (kind === 'setup') mgr.prepareWorktree(taskId);
    else mgr.finishAgentTurn(taskId);
  }
} catch (err) {
  console.error(err instanceof Error ? (err.stack || err.message) : String(err));
  code = 1;
} finally {
  try { setJob(null); } catch { /* the hub will see the dead pid */ }
}
process.exit(code);
