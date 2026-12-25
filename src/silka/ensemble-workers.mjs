// The hands of a persistent coordinator (ADR-0035): the hub launches the workers
// it asked for, and tells the journal what every worker of the ensemble delivered.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createDelegation, delegationKey } from './delegation.mjs';
import { belongs, readTrustedVerification } from './evidence.mjs';
import { stampPrompt } from './mark.mjs';
import { createPersistentRuns } from './persistent-runs.mjs';
import { silkaConfigDir } from './paths.mjs';
import { prepareProjectWorktree, projectState, projectWorktreeExists, warmProjectWorktree } from './project-sessions.mjs';
import { followUp } from './rack-conversations.mjs';
import { launchTool } from './rack-launch-receipts.mjs';
import { redactSecrets } from './redact.mjs';
import { clip } from './runs/wake-store.mjs';
import { CLI, requestKey } from './runs/worker-messages.mjs';
import { hasUsage, named, waitsFor } from './runs/worker-store.mjs';
import { createSafetyAssertion } from './safety-policy.mjs';
import { gitRun } from './tasks/git.mjs';
import { headCommit } from './tasks/git-files.mjs';
import { readShared } from './json-cache.mjs';
import { answerWorker } from './worker-context.mjs';
import { fittingTests, plannedFiles, readTree } from './verifier.mjs';
import { workerBrowser } from './worker-environment.mjs';
import { answerMail, mailbox } from './worker-mail.mjs';

/**
 * @typedef {import('./ensemble-supervisor.mjs').Authority} Authority
 * @typedef {import('./ensemble-supervisor.mjs').Rack} Rack
 * @typedef {import('./hub-authority.mjs').Grant} Grant
 * @typedef {import('./delegation.mjs').DelegationEntry} DelegationEntry
 * @typedef {import('./project-sessions.mjs').ProjectRecord} ProjectRecord
 * @typedef {Awaited<ReturnType<typeof projectState>>} Look
 */

// About two and a half minutes of backoff before a request is reported as not started.
export const MAX_LAUNCHES = 10;
const WORKER_TIMEOUT = 3600000;
// What one agent and its tests may need. Below it, a new one waits until another ends.
const LEAST_MEMORY = 512 * 2 ** 20;
/** The operator limits the spending with `maxTurns`, and the machine has its own limit. */
export const DEFAULT_ACTIVE = 15;
// What a check found is read whole, unlike the words of who did the work.
const OPINION = 6000;
// Asking again would get the same answer.
const REFUSALS = new Set(['E_BUDGET_EXHAUSTED', 'E_POLICY', 'E_APPROVAL_REQUIRED', 'E_CONFLICT', 'E_SCOPE', 'E_INPUT']);

// Why a check gave no result and the coordinator has to know. The rest are mistakes of the operator.
// A slow test and one that never ends look the same, so a timeout names the test and judges nothing.
// Delivered code that ends the process leaves no test behind, like a file of the operator without tests.
const TOLD = new Set(['no-delivery', 'needs-human-review', 'timeout', 'no-tests', 'incomplete-run']);

/** Rack ends every session on its own, after ten minutes by default. The hub's limit has to come first. @param {number} timeoutMs */
export const rackTimeout = timeoutMs => Math.ceil(timeoutMs / 1000) + 60;

/** Who thinks can be another agent than who writes. @param {Grant} grant */
export const coordinatorAgent = grant => grant.coordinator?.agent ?? grant.agent;

/** Whoever checks can have another account than whoever writes. @param {Grant} grant @param {{check?:string}} [request] */
const agentOf = (grant, request) => request?.check ? grant.coordinator?.workers?.checker ?? grant.agent : grant.agent;

/** @param {string} status */
const isLive = status => status === 'running' || status === 'cancelling';
/**
 * A CLI whose account has nothing left says so in one short line instead of an answer,
 * and its exit code is the same as for any other error.
 * @param {unknown} text the last words of a turn that failed
 */
export function outOfUsage(text) {
  const said = String(text ?? '').trim();
  // Without an answer, Rack quotes what the CLI wrote to stderr, and the reason comes last.
  const lines = said.split('\n');
  const line = (/^Execution completed with exit code \d+\./.test(said) ? lines.at(-1) : lines[0]) ?? '';
  return line.length < 400 && /\b(?:hit|reached|exceeded)\b.{0,40}\blimit\b|\b(?:usage|rate)[ -]limit|\bquota\b|\btoo many requests\b/i.test(line);
}

let queue = Promise.resolve();
/**
 * A launch takes tens of milliseconds of the hub. Of all the ensembles only one goes in each round of its loop,
 * so that a turn that ended or an answer never waits for more than one.
 */
export const others = () => queue = queue.then(() => new Promise(resolve => { setImmediate(resolve); }));

/** @param {string} code @param {string} message */
const error = (code, message) => Object.assign(new Error(message), { code });

/** Counts like Rack's own limit: a settled session holds its slot until the process exits. @param {Rack} ctx */
export function hubIsFull(ctx) {
  const live = ctx.sessionManager.listSessions().filter(s => isLive(s.status) || s.controller.isProcessLive());
  // One more agent on a machine without memory slows down all the others.
  return live.length >= ctx.config.security.maxConcurrentSessions || (live.length > 0 && os.freemem() < LEAST_MEMORY);
}

/** @param {string} id @returns {ProjectRecord|undefined} */
export function ensembleProject(id) {
  const file = path.join(silkaConfigDir(), 'delegation', 'shared', 'projects.json');
  const project = readShared(file).projects.find(/** @param {ProjectRecord} p */ p => p.id === id);
  return project?.origin === 'silka-ensemble' ? project : undefined;
}

/** @param {string} id @returns {[string, DelegationEntry][]} */
function ledgerEntries(id) {
  const file = path.join(silkaConfigDir(), 'delegation', 'shared', id + '.json');
  return fs.existsSync(file) ? Object.entries(readShared(file).entries) : [];
}

/**
 * The same delegation a connector uses, over the same ledger, from inside the hub.
 * @param {Rack} ctx @param {Authority} authority @param {Grant} grant @param {ProjectRecord} project
 * @param {string} [request] the follow-up to send, which is also its operation
 * @param {string} [agent] who starts, when it is not the agent of the grant
 * @param {(entry:DelegationEntry)=>unknown} [taskChanges] what a status says that changed
 */
function workerDelegation(ctx, authority, grant, project, request, agent = grant.agent, taskChanges = undefined) {
  const directory = path.join(silkaConfigDir(), 'delegation', 'shared');
  return createDelegation({
    file: path.join(directory, project.id + '.json'),
    // Only this hub launches these keys, so there is nobody to wait for.
    launchWaitMs: 0,
    resolveWorkspace: () => project.root,
    selectAgent: () => ({ agent }),
    stamp: prompt => stampPrompt(prompt, Math.max(1, Number(process.env.SILKA_MAX_DEPTH) || 1), 'silka-ensemble'),
    prepareTask: key => prepareProjectWorktree(project, key),
    taskChanges,
    validateTask: entry => projectWorktreeExists(project, entry),
    assertSafetyAllowed: createSafetyAssertion({ projectSessionId: project.id, profile: authority.safetyProfile(grant, agent) }),
    // One that already left its receipt only has to be recorded, even if nothing could continue it now.
    conversation: async id => followUp(ctx.sessionManager, id)
      ?? (request && authority.launched(request) ? { agentId: grant.agent, turnCount: 1 } : undefined),
    async callHub(name, { sessionId, message }) {
      if (name === 'agent_session_send') {
        const sent = JSON.parse((await authority.admit(grant, 'silka_internal_send', { operation: request, sessionId, message }, undefined, request)).content[0]?.text ?? '{}');
        if (sent.code) throw error(sent.code, 'The hub did not admit this follow-up.');
        return sent;
      }
      const session = name === 'agent_session_status' ? ctx.sessionManager.getSession(String(sessionId)) : undefined;
      if (!session) throw error('E_EXPIRED', 'The session is no longer in the hub.');
      return { ...session.getInfo() };
    },
    async durableLaunch(operation, payload) {
      await others();
      const timeout = rackTimeout(grant.coordinator?.workers?.timeoutMs ?? WORKER_TIMEOUT);
      const info = JSON.parse((await authority.admit(grant, launchTool, { ...payload, operation }, timeout)).content[0]?.text ?? '{}');
      if (info.code) throw error(info.code, 'The hub did not admit this worker.');
      return info;
    },
  });
}

/**
 * Workers that cannot touch the journal from their sandbox write to a folder of theirs (ADR-0035).
 * @param {Rack} _ctx @param {Authority} authority @param {Grant} grant
 */
export async function answerWorkers(_ctx, authority, grant) {
  if (!grant.allowCodexCommits) return;
  for (const found of ledgerEntries(grant.project)) {
    answerMail(mailbox(String(found[1].taskId)), argv => answerWorker(authority.runs, grant.project, found, argv));
  }
}

/**
 * Keeps what a worker left without committing, so that another one can go on from it. Its files,
 * its index and its branch stay as they are, because the worker itself may be continued.
 * @param {string} cwd @param {string} session @returns {string|undefined} a commit that nobody has checked
 */
function keepWork(cwd, session) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-index-'));
  const env = { GIT_INDEX_FILE: path.join(dir, 'index') };
  /** @param {string[]} args */
  const git = (...args) => {
    const done = gitRun(cwd, args, { env, timeoutMs: 30000 });
    if (!done.ok) throw Error(done.stderr.slice(0, 160) || 'git ' + args[0]);
    return done.stdout.trim();
  };
  try {
    git('read-tree', 'HEAD');
    git('add', '-A');
    const commit = git('-c', 'user.name=Silka', '-c', 'user.email=silka@localhost', 'commit-tree', git('write-tree'), '-p', 'HEAD', '-m', 'Unfinished work of a worker, kept by Silka');
    git('update-ref', 'refs/silka/kept/' + session, commit);
    return commit;
  } catch (e) {
    // The files are still in the worktree, and the report says that they are not committed.
    console.error('Unfinished work not kept', session, e instanceof Error ? e.message : 'error');
    return undefined;
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

/**
 * What the hub can see in the worktree, whatever the worker says about it.
 * @param {DelegationEntry} entry @param {Look} look
 */
function observedDelivery(entry, { changes, dirty, commit: found }) {
  const commit = found ?? null;
  if (!changes.available || typeof entry.worktreePath !== 'string') return { commit: null };
  const kept = dirty && entry.sessionId ? keepWork(entry.worktreePath, entry.sessionId) : undefined;
  return { commit: commit !== changes.baseCommit ? commit : null, uncommitted: dirty, ...(kept ? { kept } : {}),
    files: changes.files.slice(0, 10), fileCount: changes.fileCount };
}

/**
 * A copy that Git cannot read for a moment would look like a worker that delivered nothing, for ever.
 * @param {ProjectRecord} project @param {DelegationEntry} entry @returns {Promise<Look>}
 */
async function lookTwice(project, entry) {
  let look = await projectState(project, entry);
  for (let wait = 50; look.failed && wait <= 800; wait *= 2) {
    console.error('Git could not look at a delivery', entry.sessionId, look.failed);
    await new Promise(resolve => { setTimeout(resolve, wait); });
    look = await projectState(project, entry);
  }
  return look;
}

/** @type {Map<string, Promise<Look>>} what was seen of the turns that ended and nobody reported yet */
const looks = new Map();

/**
 * Looks at a delivery at the moment its turn ends, whatever its ensemble is doing.
 * @param {Rack} ctx @param {Grant} grant @param {string} sessionId @param {(point:string, session?:string)=>void} boundary
 */
export function lookNow(ctx, grant, sessionId, boundary) {
  const session = ctx.sessionManager.getSession(sessionId);
  const entry = session && !isLive(session.status) ? ledgerEntries(grant.project).find(([, e]) => e.sessionId === sessionId)?.[1] : undefined;
  const project = entry && ensembleProject(grant.project);
  if (!project) return;
  boundary('worker-ended', sessionId);
  looks.set(sessionId, lookTwice(project, entry));
}

/**
 * Journals every worker turn that ended and every verdict of the operator. Both wake the coordinator.
 * @param {Rack} ctx @param {Authority} authority @param {Grant} grant @param {(point:string, session?:string)=>void} boundary
 */
export async function reportWorkers(ctx, authority, grant, boundary) {
  const row = authority.ensemble(grant);
  const store = authority.runs.wakes.workers;
  const entries = ledgerEntries(grant.project).filter(([, entry]) => entry.sessionId);
  const session = /** @param {DelegationEntry} entry */ entry => ctx.sessionManager.getSession(/** @type {string} */ (entry.sessionId));
  const checks = path.join(silkaConfigDir(), 'delegation', 'shared', grant.project, 'verification');
  const state = store.watch(row, () => Object.fromEntries(entries.filter(([, entry]) => !session(entry)).map(([, { sessionId }]) =>
    [sessionId, readTrustedVerification(checks, /** @type {string} */ (sessionId))?.ref])));
  const links = new Map((state.requests ?? []).map(r => [delegationKey(requestKey(r.id)), r.id]));
  const project = entries.length ? ensembleProject(grant.project) : undefined;
  if (!project) return;
  const ended = entries.filter(([, entry]) => {
    const [info, known] = [session(entry)?.getInfo(), state.workers?.[/** @type {string} */ (entry.sessionId)]];
    return !(info && isLive(info.status)) && !(known?.done && known.turn === (info?.turnCount ?? known.turn ?? 1));
  });
  const plannedCheck = grant.coordinator?.workers?.check;
  // Git looks at everything that ended at the same time, and nobody waits for it.
  const seen = new Map(await Promise.all(ended.map(async ([, entry]) => {
    const early = looks.get(String(entry.sessionId));
    looks.delete(String(entry.sessionId));
    /** @param {string|null|undefined} commit */
    const files = commit => plannedCheck && commit && commit !== project.baseCommit ? readTree(project.root, commit).catch(() => {}) : undefined; // Who needs them asks again.
    // The files of its commit are read at the same time. That commit is only a guess until Git looked.
    const [look] = await Promise.all([early ?? lookTwice(project, entry), files(typeof entry.worktreePath === 'string' ? headCommit(entry.worktreePath) : null)]);
    await files(look.commit);
    return /** @type {const} */ ([entry.sessionId, look]);
  })));
  const delegation = workerDelegation(ctx, authority, grant, project, undefined, undefined, entry => seen.get(entry.sessionId)?.changes);
  const { timeoutMs = WORKER_TIMEOUT, check: plan } = grant.coordinator?.workers ?? {};
  for (const [key, entry] of entries) {
    const sessionId = /** @type {string} */ (entry.sessionId);
    const known = state.workers?.[sessionId];
    /** @type {{status:string, turnCount?:number, exitCode?:number, summary?:string}|undefined} rack-receipt-preload adds the exit code */
    const info = session(entry)?.getInfo();
    const turn = info?.turnCount ?? known?.turn ?? 1;
    // A new turn answers the follow-up being sent. Any other one answers what the worker was last asked.
    const sending = turn === known?.turn ? undefined : state.requests?.find(r => r.session === sessionId && r.state === 'launching');
    const request = sending?.id ?? known?.request ?? links.get(key);
    const looked = state.requests?.find(r => r.id === request && r.check);
    if (info && isLive(info.status)) {
      if (!known || known.done || known.turn !== turn) store.running(row, sessionId, turn, request);
      // The operator's own workers keep whatever time the operator gives them.
      else if (request && !known.late && info.status === 'running' && Date.now() - known.since >= timeoutMs) {
        store.late(row, sessionId);
        ctx.sessionManager.cancelSession(sessionId);
      }
      continue;
    }
    if (!known?.done || known.turn !== turn) {
      const look = seen.get(sessionId);
      // It ended while Git looked at the others.
      if (!look) { authority.hooks?.again?.(grant); continue; }
      const { status, result, finalText } = await delegation.status({ sessionId });
      /** @type {{commit:string|null, uncommitted?:boolean, kept?:string, files?:string[], fileCount?:number}} */
      const delivery = looked ? { commit: null } : observedDelivery(entry, look);
      // Rack failed the turn itself, so what it still holds are the words of an earlier one.
      const broken = info?.status === 'failed';
      const reason = known?.late ? 'timeout' : broken ? redactSecrets(session(entry)?.error ?? 'unknown').slice(0, 200)
        : info?.exitCode ? 'exit code ' + info.exitCode + (outOfUsage(info.summary) ? ', its account is out of usage' : '') : undefined;
      // The operator already chose the tests, so asking the coordinator first would only cost one of its turns.
      // Its account has nothing left, and time solves that. Work that is already in a clean commit is a delivery like any other.
      const dry = request && !known?.late && info?.exitCode && outOfUsage(info.summary) ? agentOf(grant, looked) : undefined;
      const left = delivery.kept ?? delivery.commit;
      const again = !dry || (delivery.commit && !delivery.uncommitted) ? undefined
        : !looked && followUp(ctx.sessionManager, sessionId) ? { session: sessionId }
          // Files that could not be saved are only in that copy, so somebody has to look.
          : delivery.uncommitted && !delivery.kept ? undefined : left ? { from: left } : {};
      if (request && !dry && !broken && !known?.late && !info?.exitCode && info) store.usable(row, agentOf(grant, looked));
      const check = Boolean(plan && request && delivery.commit && !delivery.uncommitted && fittingTests(plan, project.root, delivery.commit).length);
      store.finished(row, sessionId, { turn, request, status, commit: delivery.commit, check, dry, again, text: JSON.stringify({ session: sessionId, status, turn,
        reason, ...(looked ? { checkOf: looked.check, checked: looked.commit } : delivery),
        ...(result && !broken ? { claims: looked ? { summary: clip(opinion(finalText ?? result.summary), OPINION, 'the rest was cut') }
          : { summary: result.summary, tests: result.tests.slice(0, 4), blockers: result.blockers.slice(0, 4) } } : {}) }) });
      boundary('worker-reported');
      await new Promise(resolve => { setImmediate(resolve); });
      continue;
    }
    reportVerdict(sessionId, entry, known);
  }

  /** An operator can check less than the plan by hand, so the record of this very check decides. @param {string} ref */
  function ranAll(ref) {
    const { files = [], protect = [] } = JSON.parse(fs.readFileSync(path.join(checks, 'attempts', ref + '.json'), 'utf8'));
    return plannedFiles(plan).every(file => files.includes(file)) && (plan?.protect ?? []).every(file => protect.includes(file));
  }

  /** @param {string} sessionId @param {DelegationEntry} entry @param {import('./runs/worker-store.mjs').WorkerRow} known */
  function reportVerdict(sessionId, entry, known) {
    const record = readTrustedVerification(checks, sessionId);
    const { ref, outcome, reason, commit, finishedAt, failures, moreFailures } = /** @type {Record<string, unknown>} */ (record ?? {});
    // The verifier writes `not_run` before it starts: nothing to say until it ends.
    if (typeof ref !== 'string' || ref === known.ref || (outcome === 'not_run' && !reason && !finishedAt)) return;
    // It is about the commit it names, whatever happens to the worktree afterwards.
    const current = belongs(record, entry) && record.turn === known.turn;
    const refused = current && outcome === 'not_run' && TOLD.has(String(reason));
    const verdict = current && (outcome === 'passed' || outcome === 'failed') ? outcome
      : refused ? 'not_run' : known.outcome === 'passed' ? 'withdrawn' : undefined;
    const judged = typeof commit === 'string' ? commit : known.commit ?? null;
    store.checked(row, sessionId, ref, verdict ? { outcome: verdict, commit: judged,
      text: JSON.stringify({ session: sessionId, turn: known.turn, commit: judged, outcome: verdict, ...(refused ? { reason } : {}), ...((verdict === 'failed' || refused) && failures ? { failures, ...(moreFailures ? { moreFailures } : {}) } : {}) }) } : undefined);
    if (verdict === 'passed' && judged && grant.coordinator?.persist && ranAll(ref)) store.reached(row, judged);
  }
}

/**
 * The turn of a delivery the hub already forgot. Rack keeps a session for an
 * hour or two and none across a restart, and an operator checks when they can.
 * @param {string} project @param {string} sessionId @param {string} commit
 */
export function recordedTurn(project, sessionId, commit) {
  const runs = createPersistentRuns({ directory: path.join(silkaConfigDir(), 'persistent-runs'), authorize: () => {} });
  const row = runs.findEnsemble(project);
  const known = row && runs.wakes.workers.summary(row).sessions.find(s => s.sessionId === sessionId);
  return known && known.status !== 'running' && known.commit === commit ? { status: known.status, turnCount: known.turn, exitCode: 0 } : null;
}

// Facts about the check, not a way to work: how to solve the task is the worker's (ADR-0011).
const FINISH = ['Commit the finished work in this worktree: only a commit can be checked. The check runs its tests outside your sandbox and keeps, of all the variables, only PATH, the temporary folder, the language and where the system and its programs are.',
  'You can try as often as you need. Work that ends while a test still fails usually comes back to you in another turn.'];

/**
 * What the coordinator writes is only its own task, so the hub adds what the operator asked and forbade.
 * @param {import('./runs/ensemble-methods.mjs').Ensemble} row @param {string} task @param {string} mode @param {boolean} browser the hub gave it one
 */
function workerTask({ charter }, task, mode, browser) {
  return ['Your task, one part of a larger work:', task,
    'The operator asked for the whole work: ' + clip(charter.originalRequest, 1000, 'do only your task'),
    'The limits of the operator apply to you: ' + clip(charter.limits, 1500, 'full text in the stored charter'),
    ...(mode === 'read-only' ? [] : FINISH),
    ...(browser ? ['To test with a browser, start the one that the variable CHROME_PATH names: in your sandbox no other one answers.'] : [])];
}

/** The conversation already holds the work, the request and the limits. @param {import('./runs/worker-store.mjs').WorkerRequest} request @param {string} mode */
function nextMessage({ task, doneWhen, again }, mode) {
  return [again ? 'Your last turn stopped because its account had no usage left. It has now. What you did is still in your copy. Your task was:'
    : 'The coordinator reviewed your work. Continue it here, under the same limits:', task, ...(doneWhen ? ['Accept when: ' + doneWhen] : []),
    ...(mode === 'read-only' ? [] : FINISH)].join('\n');
}

/**
 * What does not fit in a prompt is whole in the journal, and the worker can read it there.
 * @param {import('./runs/worker-store.mjs').WorkerRequest} request
 */
function shown(request) {
  /** @param {string} text @param {number} max */
  const cut = (text, max) => text.length <= max ? text : clip(text, max - 500, `before you start, read all of it with: ${CLI} open ${request.id}`);
  return { ...request, task: cut(request.task, 8000), ...(request.doneWhen ? { doneWhen: cut(request.doneWhen, 3000) } : {}) };
}

/**
 * All that a check found, as text. The result format has no place for a problem with its line and its
 * input, and models put it as an object where names of files go, which a normal result leaves out.
 * @param {string} answer
 */
function opinion(answer) {
  const text = (answer.split(/\n\n### Tool Calls Executed \(\d+\):/)[0] ?? '').trim();
  let found;
  try { found = JSON.parse(text.replace(/^```(?:json)?\s*|\s*```$/gi, '')); } catch { return text; }
  if (!found || typeof found !== 'object') return text;
  const { summary = '', ...rest } = found;
  const line = (/** @type {unknown} */ item) => '- ' + (item && typeof item === 'object' ? Object.entries(item).map(([k, v]) => `${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`).join('; ') : String(item));
  return [summary, ...Object.entries(rest).flatMap(([name, items]) => { const list = [items].flat(); return list.length ? [name + ':', ...list.map(line)] : []; })].join('\n').trim();
}

/**
 * An opinion helps only if it does not start from the opinion of the worker, so its words are left out.
 * @param {import('./runs/ensemble-methods.mjs').Ensemble} row @param {import('./runs/wake-store.mjs').WakeState} state
 * @param {import('./runs/worker-store.mjs').WorkerRequest} request
 */
function checkTask({ charter }, state, { task, check, commit }) {
  const asked = state.requests?.filter(r => (r.worker ?? r.session) === check) ?? [];
  return ['Your task: say what is wrong with the work of another agent. You cannot change files.',
    `The work is commit ${commit}. Your copy has only the base it started from. See the work with: git diff HEAD ${commit}`,
    'Look at this: ' + task,
    'The other agent was asked: ' + clip(asked.map(r => r.task).join('\nThen: '), 3000, 'the rest was cut'),
    'It is part of: ' + clip(charter.originalRequest, 1000, 'full text in the stored charter'),
    'The limits of the operator apply to that work and to you: ' + clip(charter.limits, 1500, 'full text in the stored charter'),
    'Report only problems that you can show with an input that this work can really get. Put the worst first, each with its file, its line, that input, what should come out and what does. If there is none, say so.'];
}

/**
 * The commits this task waited for. The worker merges them, so that a conflict is its work and not the hub's.
 * @param {import('./runs/wake-store.mjs').WakeState} state @param {import('./runs/worker-store.mjs').WorkerRequest} request
 */
function passedParts(state, { after = [], from }) {
  return [...(from ? ['Another worker began this task and could not finish it. Start from what it left, which nobody checked: git merge --no-edit ' + from] : []), ...(after.length ? ['Your copy does not have these parts yet. They passed their checks, and your task builds on them. Bring them in first:',
    ...after.map(name => `git merge --no-edit ${named(state, name).commit}  (${name})`)] : [])];
}

/**
 * Launches what the coordinator asked for, within the limits of its grant.
 * @param {Rack} ctx @param {Authority} authority @param {Grant} grant @param {(point:string)=>void} boundary
 */
export async function startWorkers(ctx, authority, grant, boundary) {
  const limits = grant.coordinator?.workers;
  const row = authority.ensemble(grant);
  const { wakes, ensembleBoard } = authority.runs;
  if (!limits || wakes.halted(row)) return;
  const state = wakes.workers.view(row);
  const { requests = [], workers = {}, active: turn, retryAt = 0 } = state;
  // The same agent uses the account that the coordinator waits for.
  if (coordinatorAgent(grant) === grant.agent && turn?.waits && retryAt > Date.now()) return;
  const due = requests.filter(r => !r.ensemble && (r.state === 'waiting' || r.state === 'launching') && (r.retryAt ?? 0) <= Date.now() && !waitsFor(state, r).length);
  if (!due.length) return;
  const project = ensembleProject(grant.project);
  if (!project) return;
  const delegation = workerDelegation(ctx, authority, grant, project);
  let active = Object.values(workers).reduce((sum, w) => sum + (w.done ? 0 : w.agents ?? 1), 0);
  // All the copies that have a place now are made at the same time, before the first launch.
  const free = (limits.maxActive ?? DEFAULT_ACTIVE) - active;
  if (free > 0 && !hubIsFull(ctx)) await Promise.all(due.filter(r => !r.session).slice(0, free).map(r => warmProjectWorktree(project, delegationKey(requestKey(r.id)))));
  if (wakes.halted(row)) return;
  /** @type {Set<string>} agents that already got their one try after a wait */
  const tried = new Set();
  const workerAgent = (/** @type {import('./runs/worker-store.mjs').WorkerRow} */ w) => agentOf(grant, requests.find(r => r.id === w.request));
  for (const whole of due) {
    const request = shown(whole);
    const agent = agentOf(grant, whole);
    if (tried.has(agent) || !hasUsage(state, agent, workerAgent, Date.now())) continue;
    if (active >= (limits.maxActive ?? DEFAULT_ACTIVE) || hubIsFull(ctx)) return;
    const budget = authority.guard.budget(grant);
    if (request.state === 'waiting' && budget.remaining < 2) {
      // Nobody could read what it delivers.
      wakes.workers.refused(row, request.id, 'E_BUDGET_EXHAUSTED');
      continue;
    }
    const prefix = String(ensembleBoard(row, ['budget'], budget).prefix);
    // Whoever checks gets nothing of what the others say, so that its opinion is its own.
    const { prompt, given } = request.check ? { prompt: [prefix, ...checkTask(row, state, request)].join('\n'), given: [] }
      : wakes.messages.brief(row, request, [...(request.session ? [nextMessage(request, grant.mode)] : [prefix, ...workerTask(row, request.task, grant.mode, grant.allowCodexCommits === true && workerBrowser() !== undefined)]),
        ...passedParts(state, request)].join('\n'));
    await others();
    if (wakes.halted(row)) return;
    const task = wakes.workers.launching(row, request.id, prompt, given);
    boundary('worker-prepared');
    try {
      if (request.session) await workerDelegation(ctx, authority, grant, project, request.id).send({ sessionId: request.session, text: task });
      else if (request.check) {
        await workerDelegation(ctx, authority, grant, project, undefined, limits.checker).delegate({ workspace: 'shared-project', role: 'review', access: 'read-only',
          idempotencyKey: requestKey(request.id), task, acceptance: request.doneWhen ?? 'Every problem is shown with its file and line, or there is none.' });
      } else await delegation.delegate({ workspace: 'shared-project', role: 'implement', access: grant.mode, idempotencyKey: requestKey(request.id),
        task, acceptance: request.doneWhen ?? row.charter.doneWhen });
      active++;
      if (state.dry?.[agent] && !Object.values(workers).some(w => !w.done && !w.agents && w.since >= (state.dry?.[agent]?.until ?? 0) && workerAgent(w) === agent)) tried.add(agent);
    } catch (e) {
      const { code = '', message = '' } = /** @type {{code?:string,message?:string}} */ (e);
      if (code === 'E_HALTED') return;
      console.error('Worker launch failed', grant.id, code, message.slice(0, 160));
      // A worker that cannot take a message now needs another decision, not another try.
      if (REFUSALS.has(code) || (request.session && code) || (request.launches ?? 0) + 1 >= MAX_LAUNCHES) wakes.workers.refused(row, request.id, code || 'launch-failed');
      else wakes.workers.retry(row, request.id);
      continue;
    }
    boundary('worker-launched');
  }
}
