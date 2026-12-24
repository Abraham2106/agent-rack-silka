// A worker may read its assignment without receiving the coordinator profile.
import fs from 'node:fs';
import path from 'node:path';
import { silkaConfigDir, pathsEqual } from './paths.mjs';
import { projectWorktreeExists } from './project-sessions.mjs';
import { createPersistentRuns } from './persistent-runs.mjs';

/** @param {string[]} argv */
export function workerContext(argv) {
  const [cmd, key] = argv;
  if (argv.length > 2 || !['open', 'search'].includes(cmd ?? '')) throw Error('Worker context is read-only.');
  const directory = path.join(silkaConfigDir(), 'delegation', 'shared');
  const projects = JSON.parse(fs.readFileSync(path.join(directory, 'projects.json'), 'utf8')).projects;
  const cwd = fs.realpathSync(process.cwd());
  for (const project of projects) {
    if (project.origin !== 'silka-ensemble' || !/^[-a-f0-9]{36}$/.test(project.id)
      || !path.basename(cwd).startsWith('shared-' + project.id.replaceAll('-', '').slice(0, 12) + '-')) continue;
    const ledger = JSON.parse(fs.readFileSync(path.join(directory, project.id + '.json'), 'utf8'));
    const entry = Object.values(ledger.entries).find(e => e.worktreePath && pathsEqual(e.worktreePath, cwd));
    if (!entry || (process.env.SILKA_TASK_ID && entry.taskId !== process.env.SILKA_TASK_ID)
      || !projectWorktreeExists(project, entry)) continue;
    const runs = createPersistentRuns({ directory: path.join(silkaConfigDir(), 'persistent-runs'),
      authorize: id => { if (id !== project.id) throw Error('Wrong project.'); } });
    const row = runs.findEnsemble(project.id);
    if (!row) break;
    if (cmd === 'open' && key === 'charter') return row;
    const items = [];
    let after;
    do {
      const page = runs.inbox({ runId: row.rootRunId, after, limit: 100 });
      for (const view of page.items) {
        // A task that was cut in its prompt is read by its id. Those of others are not listed.
        if (view.source !== 'ensemble' && !(cmd === 'open' && view.kind === 'worker-request')) continue;
        if (cmd === 'open' && view.eventId === key) return { view };
        if (cmd === 'search' && [view.eventId, view.kind, view.text].some(v => v?.toLowerCase().includes(key?.toLowerCase() ?? ''))) {
          items.push({ id: view.eventId, title: (view.kind ?? '') + ' ' + (view.text ?? '').split('\n')[0]?.slice(0, 80) });
        }
      }
      after = page.hasMore ? page.nextCursor : undefined;
    } while (after);
    if (cmd === 'search') return { items };
    break;
  }
  throw Error('No matching ensemble context for this worktree.');
}
