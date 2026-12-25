// The checks that the operator wrote in the grant, run by the hub when the coordinator submits a commit
// (ADR-0035, "Checks that start by themselves"). Without them, a person runs `silka verify` for each one.
import os from 'node:os';
import path from 'node:path';
import { SHARE_ENV, Worker } from 'node:worker_threads';
import { ensembleProject, recordedTurn } from './ensemble-workers.mjs';
import { silkaConfigDir } from './paths.mjs';
import { checkable, fittingTests } from './verifier.mjs';

/**
 * A test with `needs` runs only when the commit has all those files, so that a part can pass before the rest exists.
 * @typedef {string|{ file:string, needs:string[] }} PlannedTest
 * @typedef {{ tests:PlannedTest[], protect?:string[], minutes?:number }} CheckPlan
 * @typedef {(args:string[]) => Promise<unknown>} RunCheck
 */

// A check can fail to start on a busy machine. After this, it is for the operator.
const TRIES = 2;
// The verdict of the last one reaches the journal in a second or two. Until then it looks as if there was none.
const AGAIN = 30000;
// Tests need the processor, and too many at once would run out of their time.
const AT_ONCE = Math.max(1, Math.floor(os.availableParallelism() / 4));
/** The checks that run now, of all the ensembles of this hub. */
let running = 0;
/** @typedef {{ times:number, ended:number }} Tried `ended` is Infinity while it runs */
/** @type {Map<string, Map<string, Tried>>} what each grant tried */
const known = new Map();

/** @param {unknown} value @returns {value is string[]} */
const names = value => Array.isArray(value) && value.every(name => typeof name === 'string');

/** @param {unknown} plan @returns {boolean} */
export function validPlan(plan) {
  if (!plan || typeof plan !== 'object' || Array.isArray(plan) || Object.keys(plan).some(key => !['tests', 'protect', 'minutes'].includes(key))) return false;
  const { tests, protect = [], minutes = 2 } = /** @type {Record<string, unknown>} */ (plan);
  return Array.isArray(tests) && tests.length > 0 && names(protect) && typeof minutes === 'number' && minutes >= 1 && minutes <= 60
    && tests.every(test => typeof test === 'string' || (test && names([test.file]) && names(test.needs) && Object.keys(test).length === 2))
    // The verifier refuses anything else each time, and nobody would see it.
    && tests.every(test => checkable([typeof test === 'string' ? test : test.file], [...protect, ...(typeof test === 'string' ? [] : test.needs)]));
}

/**
 * The same as `silka verify`, in a thread, because a check stops the one that runs it. A process of its own took
 * more than two seconds only to load and to ask this hub how the session is.
 * @param {import('./ensemble-supervisor.mjs').Rack} ctx @param {import('./ensemble-supervisor.mjs').Authority} authority @returns {RunCheck}
 */
export const checkInThread = (ctx, authority) => args => new Promise(resolve => {
  const [project = '', sessionId = '', commit = ''] = args;
  const thread = new Worker(new URL('./check-thread.mjs', import.meta.url), { env: SHARE_ENV, execArgv: [], workerData: { directory: path.join(silkaConfigDir(), 'delegation', 'shared'), args } });
  thread.on('message', () => {
    const info = ctx.sessionManager.getSession(sessionId)?.getInfo() ?? recordedTurn(project, sessionId, commit, authority.runs);
    // Nobody knows it: the verifier refuses that by itself.
    thread.postMessage({ status: info?.status ?? 'unknown', turnCount: info?.turnCount ?? 0 });
  });
  thread.on('error', e => { console.error('Check failed', sessionId, e instanceof Error ? e.message.slice(0, 200) : 'error'); });
  thread.on('exit', resolve);
});

/**
 * Starts the next check that is due and does not wait for it: its verdict arrives like any other one.
 * @param {import('./ensemble-supervisor.mjs').Authority} authority @param {import('./hub-authority.mjs').Grant} grant @param {RunCheck} run @param {number} [atOnce]
 * @returns {Promise<unknown>|undefined} the check, for a test that waits for it
 */
export function startCheck(authority, grant, run, atOnce = AT_ONCE) {
  const plan = grant.coordinator?.workers?.check;
  if (!plan || running >= atOnce) return undefined;
  const tried = known.get(grant.id) ?? new Map();
  known.set(grant.id, tried);
  const { workers } = authority.runs.wakes;
  const row = authority.ensemble(grant);
  const { sessions, unverified } = workers.summary(row);
  const root = ensembleProject(grant.project)?.root;
  for (const { sessionId, turn, status, commit } of root ? sessions : []) {
    if (!commit || status === 'running' || !unverified.includes(commit)) continue;
    const key = [sessionId, turn, commit].join();
    const { times, ended } = /** @type {Tried} */ (tried.get(key) ?? { times: 0, ended: 0 });
    if (Date.now() - ended < AGAIN) continue;
    if (times >= TRIES) { workers.unchecked(row, sessionId); continue; }
    const tests = fittingTests(plan, String(root), commit);
    tried.set(key, { times: times + 1, ended: tests.length ? Infinity : Date.now() });
    if (!tests.length) { console.error('No check of the grant fits', commit.slice(0, 8), 'and the operator has to run it'); continue; }
    running += 1;
    return run([grant.project, sessionId, commit, ...tests, ...(plan.protect ?? []).flatMap(file => ['--protect', file]), '--minutes', String(plan.minutes ?? 2)])
      .finally(() => { running -= 1; tried.set(key, { times: times + 1, ended: Date.now() }); });
  }
  return undefined;
}
