// The checks that the operator wrote in the grant, run by the hub when the coordinator submits a commit
// (ADR-0035, "Checks that start by themselves"). Without them, a person runs `silka verify` for each one.
import { spawn } from 'node:child_process';
import path from 'node:path';
import { ensembleProject } from './ensemble-workers.mjs';
import { gitRun } from './tasks/git.mjs';
import { checkable } from './verifier.mjs';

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
const cli = path.join(import.meta.dirname, 'cli.mjs');
/** @type {Map<string, { busy:boolean, tried:Map<string, { times:number, ended:number }> }>} one check at a time for each grant */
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
 * In a process of its own, because a check stops the one that runs it, and as the operator would.
 * @type {RunCheck}
 */
const runCheck = args => new Promise(resolve => {
  const child = spawn(process.execPath, [cli, 'verify', ...args], { windowsHide: true, stdio: 'ignore' });
  child.on('error', resolve);
  child.on('close', resolve);
});

/**
 * Starts the next check that is due and does not wait for it: its verdict arrives like any other one.
 * @param {import('./ensemble-supervisor.mjs').Authority} authority @param {import('./hub-authority.mjs').Grant} grant @param {RunCheck} [run]
 * @returns {Promise<unknown>|undefined} the check, for a test that waits for it
 */
export function startCheck(authority, grant, run = runCheck) {
  const plan = grant.coordinator?.workers?.check;
  if (!plan) return undefined;
  const mine = known.get(grant.id) ?? { busy: false, tried: new Map() };
  known.set(grant.id, mine);
  if (mine.busy) return undefined;
  const { sessions, unverified } = authority.runs.wakes.workers.summary(authority.ensemble(grant));
  const root = ensembleProject(grant.project)?.root;
  for (const { sessionId, turn, status, commit } of root ? sessions : []) {
    if (!commit || status !== 'completed' || !unverified.includes(commit)) continue;
    const key = [sessionId, turn, commit].join();
    const { times, ended } = mine.tried.get(key) ?? { times: 0, ended: 0 };
    if (times >= TRIES || Date.now() - ended < AGAIN) continue;
    mine.tried.set(key, { times: times + 1, ended: Date.now() });
    const listed = gitRun(String(root), ['ls-tree', '-r', '--name-only', '-z', commit]);
    const files = new Set(listed.stdout.split('\0'));
    const tests = plan.tests.flatMap(test => typeof test === 'string' ? test : test.needs.every(file => files.has(file)) ? test.file : []);
    if (!listed.ok || !tests.length) { console.error('No check of the grant fits', commit.slice(0, 8), 'and the operator has to run it'); continue; }
    mine.busy = true;
    return run([grant.project, sessionId, commit, ...tests, ...(plan.protect ?? []).flatMap(file => ['--protect', file]), '--minutes', String(plan.minutes ?? 2)])
      .finally(() => { mine.busy = false; mine.tried.set(key, { times: times + 1, ended: Date.now() }); });
  }
  return undefined;
}
