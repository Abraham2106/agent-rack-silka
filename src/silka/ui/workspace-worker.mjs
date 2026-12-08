// The separate thread for the state of the workspaces (git, conflicts). TUI,
// These `git` synchronous frozen keyboard and repainted ~ 1 s in each cycle.
import { parentPort } from 'node:worker_threads';
import { matchTaskSession, refreshConflicts, samePath, withGitCache, workspaceReport } from '../state.mjs';

const SIX_HOURS = 6 * 60 * 60 * 1000;

/** Same logic that used to live in the TUI cycle; it is also used without a worker. */
export function scanWorkspaces({ dirs, sessions, selectedWorkspace }) {
  const hot = new Set();
  let board = null;
  const fresh = Date.now() - SIX_HOURS;
  withGitCache(() => {
    for (const dir of dirs) {
      try {
        refreshConflicts(dir, sessions);
        const report = workspaceReport(dir);
        if (selectedWorkspace && samePath(selectedWorkspace, dir)) board = report;
        for (const conflict of report.conflicts) {
          if (conflict.resolved || Date.parse(conflict.at) < fresh) continue;
          for (const taskId of conflict.taskIds || []) {
            const task = report.tasks.find((item) => item.id === taskId);
            const session = task ? matchTaskSession({ ...task, workspace: dir }, sessions) : null;
            if (session) hot.add(session.sessionId);
          }
        }
      } catch { /* a state-of-the-art workspace does not stop the board */ }
    }
  });
  return { hot: [...hot], board, clear: !dirs.length };
}

parentPort?.on('message', (job) => {
  let result;
  try {
    result = { id: job.id, ...scanWorkspaces(job) };
  } catch (err) {
    result = { id: job.id, error: err instanceof Error ? err.message : String(err) };
  }
  // The board travels through structured clone; if something cannot be cloned, it is sent without it.
  try {
    parentPort.postMessage(result);
  } catch {
    parentPort.postMessage({ ...result, board: result.board ? JSON.parse(JSON.stringify(result.board)) : null });
  }
});
