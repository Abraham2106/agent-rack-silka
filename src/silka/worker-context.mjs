// A worker may read its assignment and write to its team without receiving the coordinator profile.
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { delegationKey } from './delegation.mjs';
import { silkaConfigDir, pathsEqual } from './paths.mjs';
import { projectWorktreeExists } from './project-sessions.mjs';
import { createPersistentRuns } from './persistent-runs.mjs';
import { WAIT_MS, requestKey } from './runs/worker-messages.mjs';

/**
 * The lock of the journal retries a denied write for twenty seconds, which is longer than an
 * agent waits for a command. So a sandbox that forbids the write has to answer first.
 * @template T @param {string} directory @param {() => T} use @returns {T}
 */
function withJournal(directory, use) {
  try {
    const probe = path.join(directory, '.worker-' + randomUUID());
    fs.writeFileSync(probe, '', { flag: 'wx' });
    fs.rmSync(probe, { force: true });
    return use();
  } catch (e) {
    const { code = '', message = '' } = /** @type {{code?:string,message?:string}} */ (e);
    if (code === 'E_INPUT') throw e;
    throw Error(`The journal cannot be used from here (${code || message}). Put what you wanted to say in your final answer.`);
  }
}

/**
 * Reads again only when the journal changed, because every read takes its lock.
 * @template {{news:number}} T @param {string} journal @param {number} ms @param {() => T} read
 */
function waitForNews(journal, ms, read) {
  const end = performance.now() + ms;
  const version = () => fs.readdirSync(journal).filter(f => /^runs\.(json|log)$/.test(f)).map(f => { const { mtimeMs, size } = fs.statSync(path.join(journal, f)); return `${f} ${mtimeMs} ${size}`; }).join();
  for (let seen = '', box; ;) {
    const now = version();
    if (!box || now !== seen) box = read();
    seen = now;
    if (box.news) return box;
    if (performance.now() >= end) return { ...box, waited: 'Nothing new yet. Wait again, or go on with what does not need it and say in your final answer what is missing.' };
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.min(1000, Math.max(1, end - performance.now())));
  }
}

/** @param {string[]} argv @param {{waitMs?:number}} [options] */
export function workerContext(argv, { waitMs = WAIT_MS } = {}) {
  const [cmd, key, since] = argv;
  const waits = cmd === 'inbox' && key === '--wait' && argv.length <= 3;
  const talks = cmd === 'post' || (cmd === 'inbox' && argv.length === 1) || waits;
  if (!talks && (argv.length > 2 || !['open', 'search'].includes(cmd ?? ''))) throw Error('Worker context is read-only, except for post and inbox.');
  const directory = path.join(silkaConfigDir(), 'delegation', 'shared');
  const projects = JSON.parse(fs.readFileSync(path.join(directory, 'projects.json'), 'utf8')).projects;
  // An agent changes folder while it works. The outer ones say whose worktree this is.
  const folders = [fs.realpathSync(process.cwd())];
  for (let up = path.dirname(folders[0] ?? ''); up !== folders.at(-1); up = path.dirname(up)) folders.push(up);
  for (const project of projects) {
    if (project.origin !== 'silka-ensemble' || !/^[-a-f0-9]{36}$/.test(project.id)
      || !folders.some(dir => path.basename(dir).startsWith('shared-' + project.id.replaceAll('-', '').slice(0, 12) + '-'))) continue;
    const ledger = JSON.parse(fs.readFileSync(path.join(directory, project.id + '.json'), 'utf8'));
    const [ledgerKey, entry] = Object.entries(ledger.entries).find(([, e]) => e.worktreePath && folders.some(dir => pathsEqual(e.worktreePath, dir))) ?? [];
    if (!entry || (process.env.SILKA_TASK_ID && entry.taskId !== process.env.SILKA_TASK_ID)
      || !projectWorktreeExists(project, entry)) continue;
    const journal = path.join(silkaConfigDir(), 'persistent-runs');
    const runs = createPersistentRuns({ directory: journal,
      authorize: id => { if (id !== project.id) throw Error('Wrong project.'); } });
    if (talks) {
      return withJournal(journal, () => {
        const row = runs.findEnsemble(project.id);
        if (!row) throw Error('no ensemble');
        const { requests = [] } = runs.wakes.workers.view(row);
        const worker = { task: entry.taskId, session: entry.sessionId, started: requests.find(r => delegationKey(requestKey(r.id)) === ledgerKey)?.id };
        if (cmd === 'post') return runs.wakes.messages.post(row, worker, argv.slice(1));
        return waits ? waitForNews(journal, waitMs, () => runs.wakes.messages.inbox(row, worker, since)) : runs.wakes.messages.inbox(row, worker);
      });
    }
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
