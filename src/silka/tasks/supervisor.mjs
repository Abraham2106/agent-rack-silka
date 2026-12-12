import { isBusy } from '../format.mjs';
import { loadSilkaConfig } from '../hub-config.mjs';
import { findGitRoot } from './git.mjs';
import { createHubCallAdapter } from './hub-call.mjs';
import { createJobRunner } from './jobs.mjs';
import { createTaskManager } from './manager.mjs';
import { readTaskStore } from './store.mjs';
import { listTaskRepos } from './repo-registry.mjs';
import { STATES } from './states.mjs';
import { runAutoReviews } from '../review/auto.mjs';

function repoRootsToWatch() {
  const { root } = loadSilkaConfig();
  const roots = new Set();
  const main = findGitRoot(root) || root;
  roots.add(main);
  for (const repo of listTaskRepos()) roots.add(repo);
  try {
    for (const task of readTaskStore(main).tasks) {
      if (task.worktreePath) {
        const wtRoot = findGitRoot(task.worktreePath);
        if (wtRoot) roots.add(wtRoot);
      }
    }
  } catch { /* No storage yet */ }
  return [...roots];
}

/** Final status of a agent-rack session: completed, failed, cancelled (or what you report).
 * @param {import('./hub-call.mjs').HubSession | null | undefined} session
 * @returns {string}
 */
export function sessionOutcomeOf(session) {
  const status = String(session?.status || '').trim();
  return status || 'desaparecida';
}

/**
 * How the session really ended. agent-rack marks `completed` even if the agent ends with
 * error (e.g. "Model unavailable": the latest `result` event carries `is_error: true`);
 * agent-rack real. You look at the log tail only once, at the end of the session.
 */
/**
 * @param {import('./hub-call.mjs').HubClient} client
 * @param {import('./hub-call.mjs').HubSession | null | undefined} session
 * @returns {Promise<{ outcome: string, detail: string }>}
 */
export async function sessionOutcomeFor(client, session) {
  if (!session) return { outcome: 'desaparecida', detail: 'the session is no longer in the hub' };
  const outcome = sessionOutcomeOf(session);
  const summary = String(session.summary || '').slice(0, 300);
  if (outcome !== 'completed' || typeof client.getSessionLogTail !== 'function') return { outcome, detail: summary };
  try {
    const tail = await client.getSessionLogTail(session.sessionId, 10);
    const result = [...(tail?.events || [])].reverse().find((e) => e?.metadata?.type === 'result');
    if (result?.metadata?.is_error) {
      return { outcome: 'failed', detail: String(result.metadata.result || result.content || summary).slice(0, 300) };
    }
  } catch { /* no log: it's worth the state the hub gave */ }
  return { outcome, detail: summary };
}

/**
 * A cycle of the supervisor. With `jobs` (the hub), setup and verify are launched in a separate process and
 * the cycle does not wait (BUG-11); without `jobs` (tests, CLI) run online as before.
 */
/**
 * @param {import('./hub-call.mjs').HubClient} client
 * @param {{ repoRoots?: string[], defaultAgent?: string, defaultModel?: string, log?: (msg: string) => void, jobs?: import('./jobs.mjs').JobRunner }} [options]
 * @returns {Promise<number>}
 */
export async function superviseTasksOnce(client, { repoRoots, defaultAgent = 'codex', defaultModel = '', log = () => {}, jobs } = {}) {
  const callHub = createHubCallAdapter(client);
  // The manager's inferred log signature is `() => void` (from its default);
  // the value passed is the same function either way.
  const mgrLog = /** @type {() => void} */ (log);
  let byId = new Map((await client.listSessions()).map((s) => [s.sessionId, s]));
  let n = 0;
  for (const repoRoot of repoRoots?.length ? repoRoots : repoRootsToWatch()) {
    let mgr;
    try {
      mgr = createTaskManager(repoRoot);
      // Tasks in waiting for quota: before they only advanced when another merged (or with another launch); a
      // The task that was being reviewed was to release the quota and no one took advantage of it.
      // if there is no quota or no tasks on hold.
      mgr.schedule({ manual: false });
      const startOptions = { callHub, defaultAgent, defaultModel, log: mgrLog, jobs };
      const started = await mgr.startPendingSessions(startOptions);
      n += started.length;
      if (started.length) {
        log(`[silka] ${repoRoot} started sessions: ${started.join(", ")}`);
        // The newly created sessions were not on the list taken at the beginning of the cycle: no
        // the supervisor thought they were finished and checked the task in the
        // the moment the agent started.
        byId = new Map((await client.listSessions()).map((s) => [s.sessionId, s]));
      }
    } catch (err) {
      // A problem repo doesn't stop others.
      log(`[silka] supervisor (${repoRoot}): ${err instanceof Error ? err.message : String(err)}`);
      if (!mgr) continue;
    }

    for (const task of mgr.list()) {
      // Verify interrupted (the hub or its process died midway): it renews if no one runs it.
      if (jobs && task.state === STATES.VERIFYING && !task.card && !jobs.busy(repoRoot, task)) {
        if (jobs.start('verify', repoRoot, task.id)) n += 1;
        continue;
      }
      if (task.state !== STATES.WORKING || !task.sessionId) continue;
      const session = byId.get(task.sessionId);
      const busy = session ? isBusy(session.status) : false;
      mgr.setSessionAlive(task.id, busy);
      if (!busy) {
        // BUG-09: how the session ended counts for the card. A session that no longer appears in
        // the hub (agent-rack was reinitiated, was deleted) is not a success.
        if (!task.sessionOutcome) {
          const { outcome, detail } = await sessionOutcomeFor(client, session);
          mgr.recordSessionOutcome(task.id, outcome, detail);
        }
        mgr.finalizePendingDiscard(task.id);
        if (mgr.tryFinishAfterSession(task.id, { jobs })) n += 1;
      }
    }
    const repairOptions = { callHub, log: mgrLog };
    n += await mgr.dispatchPendingRepairs(repairOptions);
    // review-guardrails: automatic review of the files in review (does not block or launch).
    const reviewOptions = { repoRoot, callHub, byId, defaultAgent, defaultModel, log: mgrLog };
    n += await runAutoReviews(reviewOptions);
  }
  return n;
}

/** A cycle that does not end at this time is given by hanging (e.g. a response of the hub that does not arrive). */
const TICK_HANG_MS = 120_000;

/**
 * @typedef {{ token?: string }} SupervisorRuntime
 */
/**
 * @typedef {{ readRuntime?: () => SupervisorRuntime | null | undefined, connect?: (runtime: SupervisorRuntime) => Promise<import('./hub-call.mjs').HubClient | null>, intervalMs?: number, defaultAgent?: string, defaultModel?: string, repoRoots?: string[], log?: (msg: string) => void, jobs?: import('./jobs.mjs').JobRunner }} TaskSupervisorOptions
 */

/**
 * @param {TaskSupervisorOptions} [options]
 * @returns {(() => Promise<void>) & { jobs: import('./jobs.mjs').JobRunner }}
 */
export function startTaskSupervisor({ readRuntime, connect, intervalMs = 400, defaultAgent, defaultModel, repoRoots, log = (m) => console.error(m), jobs = createJobRunner({ log }) } = {}) {
  /** @type {import('./hub-call.mjs').HubClient | null} */
  let client = null;
  let token = '';
  let running = false;
  let startedAt = 0;
  let tick = 0;
  let lastError = '';
  const timer = setInterval(async () => {
    if (running) {
      if (Date.now() - startedAt < TICK_HANG_MS) return;
      // Hanged: this cycle and its connection are abandoned; the next reconnect.
      log('[silka] task supervisor: cycle hung more than 2 min; reconnect.');
      if (client) client.close().catch(() => {});
      client = null;
      token = '';
    }
    const mine = ++tick;
    running = true;
    startedAt = Date.now();
    try {
      const runtime = readRuntime?.();
      if (!runtime?.token) return;
      if (!client || token !== runtime.token) {
        if (client) await client.close().catch(() => {});
        token = runtime.token;
        client = await (/** @type {(runtime: SupervisorRuntime) => Promise<import('./hub-call.mjs').HubClient | null>} */ (connect))(runtime);
      }
      if (!client) log('[silka] task supervisor: connecting with the hub');
      if (client) await superviseTasksOnce(client, { repoRoots, defaultAgent, defaultModel, log, jobs });
      lastError = '';
    } catch (err) {
      // He used to swallow in silence: the tasks were "planned" without anyone knowing why.
      const msg = err instanceof Error ? err.message : String(err);
      if (msg !== lastError) log(`[silka] task supervisor: ${msg}`);
      lastError = msg;
      if (client) await client.close().catch(() => {});
      client = null;
      token = '';
    } finally {
      if (mine === tick) running = false;
    }
  }, intervalMs);
  timer.unref?.();
  const stop = async () => {
    clearInterval(timer);
    if (client) await client.close().catch(() => {});
    client = null;
  };
  // Work in progress (verify) is not killed when you stop: the turn ends on its own and leaves its card.
  stop.jobs = jobs;
  return stop;
}