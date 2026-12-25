import { childFacts, NAME } from './child-store.mjs';

/**
 * What the coordinator asked for and what the hub saw of every worker. A request
 * is waiting until its prompt is frozen, launching until the delegation ledger
 * names its session, and then launched. Both tables live in the coordinator
 * state, so each change commits with its journal event.
 *
 * `session` continues that worker instead of starting one. `after` names tasks that have to pass first.
 * `check` asks another agent, read-only, for an opinion on what that worker delivered, which is `commit`.
 * `checking` is the report of a delivery that the hub is checking by itself. It waits for the verdict, to be read with it.
 * `unheard` is a commit whose check gave nothing: only the operator can bring its verdict now.
 * `given` are the messages of others that its prompt held.
 * `again` is a task the hub asks for by itself, because the account of its agent ran out of usage: the coordinator did not
 * spend it. `from` is what the earlier try left, when nobody can continue that conversation.
 *
 * @typedef {{ task:string, name?:string, after?:string[], doneWhen?:string, session?:string, check?:string }} WorkerAsk
 * @typedef {WorkerAsk & { id:string, state:'waiting'|'launching'|'launched'|'refused', commit?:string, worker?:string, prompt?:string, given?:string[], launches?:number, retryAt?:number, startedAt?:number, again?:boolean, from?:string, ensemble?:import('./child-store.mjs').ChildPart }} WorkerRequest `ensemble` asks for a child and not for a worker
 * @typedef {{ turn:number, done:boolean, since:number, request?:string, late?:boolean, status?:string, commit?:string|null, ref?:string, outcome?:string, judged?:string|null, checking?:string, unheard?:string, agents?:number, paused?:boolean }} WorkerRow a row with `agents` is a child ensemble that holds those places
 * @typedef {{ maxTotal:number, turns:()=>number, canContinue:(sessionId:string)=>boolean, checker?:boolean, children?:import('./child-store.mjs').ChildLimits }} WorkerLimits
 * @typedef {{ available:number, open:{request:string,name?:string,task:string,waitsFor?:string[]}[], more?:number, canContinue?:string[], canCheck?:string[], canSubmit?:string[], checking?:string[], outOfUsageUntil?:string, named?:Record<string,string>, ensembles?:import('./child-store.mjs').ChildFacts }} WorkerFacts
 * @typedef {Record<string, { waits:number, until:number }>} Dry the agents whose account has nothing left, and when to try again
 * @typedef {import('./wake-store.mjs').WakeState} WakeState
 * @typedef {import('./ensemble-methods.mjs').Ensemble} Ensemble
 */

// Enough to recognize a request. The prompt has other things to carry.
const TITLE = 80;
const LISTED = 20;

/** @param {WorkerRequest} r */
const unstarted = r => r.state === 'waiting' || r.state === 'launching';

/** @param {WorkerRow} w */
export const workerState = w => !w.done ? 'running' : w.outcome ?? (w.status === 'completed' ? 'delivered' : w.status ?? 'finished');

/**
 * What stands behind a name now. The last task with that name counts, and its worker keeps
 * it through every correction, so whoever waits for the name waits for the corrected work.
 * @param {WakeState} state @param {string} name @returns {{ state:string, commit?:string }}
 */
export function named(state, name) {
  const r = state.requests?.filter(request => request.name === name).at(-1);
  const w = state.workers?.[r?.worker ?? r?.session ?? ''];
  if (!r || r.state !== 'launched' || !w) return { state: r?.state ?? 'unknown' };
  // Only the commit that was checked is a base for others.
  return w.done && w.outcome === 'passed' && w.judged ? { state: 'passed', commit: w.judged } : { state: workerState(w) };
}
/** @param {WakeState} state @param {WorkerRequest} r the tasks that still have to pass before this one starts */
export const waitsFor = (state, r) => r.state === 'waiting' ? (r.after ?? []).filter(name => named(state, name).state !== 'passed') : [];

/**
 * A task that waits for others does not count: nothing brings its delivery by itself.
 * @param {WakeState} state
 */
export const awaitsWorkers = state => Boolean(state.requests?.some(r => unstarted(r) && !waitsFor(state, r).length)) || Object.values(state.workers ?? {}).some(w => !w.done && !w.paused);

// An account that has nothing left says so in seconds. A turn that lasts longer than this is working.
const ALIVE = 90000;
/** Minutes before each new try. An account can be out for hours, and every try costs one turn. @param {number} waits */
export const usageWait = waits => Math.min(60, 5 * 2 ** (waits - 1)) * 60000;

/**
 * Whether a worker of this agent can start. After a wait only one goes first, so that an account that is still
 * out costs one turn and not one for each task.
 * @param {WakeState} state @param {string} agent @param {(w:WorkerRow)=>string} agentOf @param {number} now
 */
export function hasUsage(state, agent, agentOf, now) {
  const dry = state.dry?.[agent];
  if (!dry) return true;
  if (now < dry.until) return false;
  const first = Object.values(state.workers ?? {}).filter(w => !w.done && !w.agents && w.since >= dry.until && agentOf(w) === agent);
  return !first.length || first.some(w => now - w.since >= ALIVE);
}

/** @type {Map<string, {seen:number, last:string|undefined, commits:Set<string>}>} */
const seen = new Map();

/**
 * Commits somebody asked the operator to check. A run only grows, so each look reads what is new.
 * @param {import('../persistent-runs.mjs').PersistentDb} db @param {string[]} events
 */
export function submittedCommits(db, events) {
  const run = events[0] ?? '';
  let known = seen.get(run);
  // The last event can be another one: a transaction that ran again, or another copy of the journal.
  if (!known || known.seen > events.length || events[known.seen - 1] !== known.last) known = { seen: 0, last: undefined, commits: new Set() };
  const commits = new Set(known.commits);
  for (const id of events.slice(known.seen)) {
    const view = db.events[id]?.view;
    if (view?.kind === 'verification-request') commits.add(view.text ?? '');
  }
  if (seen.size > 1000) seen.clear();
  seen.set(run, { seen: events.length, last: events.at(-1), commits });
  return new Set(commits);
}

/**
 * Every commit that can have a verdict, and whether that one is still to come: what each worker
 * delivered last, and what the operator checked in its place.
 * @param {WakeState} state @returns {Map<string, boolean>}
 */
export const deliveredCommits = state => new Map(Object.values(state.workers ?? {}).flatMap(w =>
  [w.judged, w.commit].flatMap(commit => commit ? [/** @type {[string, boolean]} */ ([commit, commit !== w.judged])] : [])));

/** @param {WakeState} state @param {WorkerLimits} limits @param {ReadonlySet<string>} [submitted] @returns {WorkerFacts} */
export function workerFacts(state, limits, submitted = new Set()) {
  const requests = state.requests ?? [];
  const running = new Set(Object.values(state.workers ?? {}).filter(w => !w.done).map(w => w.request));
  const open = requests.filter(r => unstarted(r) || running.has(r.id));
  // One turn is about to be charged for this wake and one is kept to read the results.
  const turns = limits.turns() - 2 - requests.filter(unstarted).reduce((sum, r) => sum + (r.ensemble?.turns ?? 1), 0);
  // Only workers the coordinator asked for: the others belong to the operator.
  const checks = new Set(requests.filter(r => r.check).map(r => r.id));
  const done = Object.entries(state.workers ?? {}).filter(([, w]) => w.done && w.request && !checks.has(w.request));
  const idle = done.map(([id]) => id).filter(id => !requests.some(r => r.session === id && unstarted(r))).slice(-LISTED).filter(limits.canContinue);
  const delivered = limits.checker ? done.filter(([, w]) => w.commit).map(([id]) => id).slice(-LISTED) : [];
  // Its verdict is still to come. A commit that its worker already replaced gets none.
  const checking = Object.values(state.workers ?? {}).flatMap(w => w.done && w.commit && w.commit !== w.judged && w.commit !== w.unheard && submitted.has(w.commit) ? w.commit : []).slice(-LISTED);
  const canSubmit = Object.values(state.workers ?? {}).flatMap(w => w.done && w.commit && w.commit !== w.judged && !submitted.has(w.commit) ? w.commit : []).slice(-LISTED);
  const names = [...new Set(requests.flatMap(r => r.name ?? []))].slice(-2 * LISTED);
  const until = Math.max(0, ...Object.values(state.dry ?? {}).map(d => d.until));
  return { available: Math.max(0, Math.min(limits.maxTotal - requests.filter(r => !r.again).length, turns)),
    open: open.slice(0, LISTED).map(r => {
      const missing = waitsFor(state, r);
      return { request: r.id, ...(r.name ? { name: r.name } : {}), task: r.task.slice(0, TITLE), ...(missing.length ? { waitsFor: missing } : {}) };
    }),
    ...(open.length > LISTED ? { more: open.length - LISTED } : {}), ...(idle.length ? { canContinue: idle } : {}), ...(delivered.length ? { canCheck: delivered } : {}), ...(canSubmit.length ? { canSubmit } : {}), ...(checking.length ? { checking } : {}),
    ...(until ? { outOfUsageUntil: new Date(until).toISOString() } : {}),
    ...(names.length ? { named: Object.fromEntries(names.map(name => [name, named(state, name).state])) } : {}),
    ...(limits.children ? { ensembles: childFacts(state, limits.children, turns) } : {}) };
}

/** @param {unknown} asks @param {Pick<WorkerFacts,'available'|'open'|'canContinue'|'canCheck'|'named'>} offer @returns {string|undefined} why the list is not valid */
export function workerAskProblem(asks, { available, open, canContinue = [], canCheck = [], named: known = {} }) {
  if (!Array.isArray(asks)) return 'workers must be a list';
  if (asks.length > available) return `workers asks for ${asks.length} and only ${available} can be asked for now`;
  /** @param {unknown} text */
  const valid = text => typeof text === 'string' && text.trim() !== '' && !text.includes('\0');
  if (!asks.every(ask => ask && typeof ask === 'object' && Object.keys(ask).every(key => ['task', 'name', 'after', 'doneWhen', 'session', 'check'].includes(key))
    && valid(ask.task) && (ask.doneWhen === undefined || valid(ask.doneWhen)))) {
    return 'each worker needs a nonempty task and may have name, after, doneWhen, session and check, nothing else';
  }
  const names = asks.map(ask => ask.name).filter(name => name !== undefined);
  if (!names.every(name => typeof name === 'string' && NAME.test(name)) || new Set(names).size !== names.length) {
    return 'name must be a short word in lowercase letters, digits and dashes, once in the list, and not coordinator, operator, human, verifier or worker';
  }
  const taken = open.find(r => r.name && names.includes(r.name));
  if (taken) return `the name ${taken.name} belongs to an open task`;
  // Only what is already there can be waited for, so two tasks of one answer cannot wait for each other.
  const earlier = new Set(Object.keys(known));
  for (const { name, after } of asks) {
    if (after !== undefined && (!Array.isArray(after) || !after.length || new Set(after).size !== after.length || !after.every(other => earlier.has(other)))) {
      return 'after must list names of workers.named or of earlier tasks in the list';
    }
    if (name) earlier.add(name);
  }
  if (asks.some(ask => ask.check !== undefined && (!canCheck.includes(ask.check) || ask.session !== undefined || ask.after !== undefined || ask.name !== undefined))) {
    return 'check must be one of workers.canCheck, without name, after or session';
  }
  const continued = asks.map(ask => ask.session).filter(id => id !== undefined);
  return continued.every(id => canContinue.includes(id)) && new Set(continued).size === continued.length
    ? undefined : 'session must be one of workers.canContinue, once each';
}

/**
 * @param {import('../persistent-runs.mjs').PersistentCore} core
 * @param {(row:Ensemble, change:(state:WakeState,run:import('../persistent-runs.mjs').PersistentRun,db:import('../persistent-runs.mjs').PersistentDb)=>boolean)=>WakeState} update
 */
export function createWorkerStore(core, update) {
  /** @param {WakeState} s @param {string} id */
  const request = (s, id) => {
    const found = s.requests?.find(r => r.id === id);
    if (!found) throw Error('Unknown worker request.');
    return found;
  };
  /** @param {WakeState} s @param {string|undefined} id @param {string} worker */
  const launched = (s, id, worker) => {
    if (!id) return;
    const r = request(s, id);
    r.state = 'launched';
    r.worker = worker;
    r.startedAt ??= Date.parse(core.now());
    delete r.prompt;
    delete r.retryAt;
  };
  return {
    /** @param {Ensemble} row */
    view(row) { return update(row, () => false); },
    /**
     * The first look at a ledger is a baseline: a session that ended before
     * anybody watched is history, not news.
     * @param {Ensemble} row
     * @param {()=>Record<string,string|undefined>} gone sessions the hub no longer knows, with the ref of their last check
     */
    watch(row, gone) {
      return update(row, s => {
        if (s.workers) return false;
        s.workers = Object.fromEntries(Object.entries(gone()).map(([id, ref]) => [id,
          { turn: 1, done: true, since: Date.parse(core.now()), ...(ref ? { ref } : {}) }]));
        return true;
      });
    },
    /** @param {Ensemble} row @param {string} sessionId @param {number} turn @param {string} [requestId] */
    running(row, sessionId, turn, requestId) {
      return update(row, s => {
        const workers = s.workers ??= {};
        const old = workers[sessionId];
        if (old && (old.turn > turn || (!old.done && old.turn === turn))) return false;
        if (old?.done && old.turn === turn && requestId && old.request === requestId) return false;
        const link = requestId ?? old?.request;
        workers[sessionId] = { turn, done: false, since: Date.parse(core.now()), ...(link ? { request: link } : {}) };
        launched(s, requestId, sessionId);
        return true;
      });
    },
    /** The hub is about to cancel this turn: the report has to say why. @param {Ensemble} row @param {string} sessionId */
    late(row, sessionId) {
      return update(row, s => {
        const worker = s.workers?.[sessionId];
        if (!worker || worker.done || worker.late) return false;
        return worker.late = true;
      });
    },
    /**
     * The event and the mark commit together: a restart neither repeats nor loses a delivery.
     * `dry` is the agent whose account ran out of usage in this turn. `again` starts the task again when it is back: in
     * the same conversation, or `from` what is left of it. The coordinator has nothing to decide then, so it is not woken.
     * @param {Ensemble} row @param {string} sessionId @param {{turn:number, request?:string, status:string, commit:string|null, check?:boolean, text:string, dry?:string, again?:{session?:string, from?:string}}} delivery
     */
    finished(row, sessionId, { turn, request: requestId, status, commit, check, text, dry, again }) {
      return update(row, (s, run, db) => {
        const workers = s.workers ??= {};
        const old = workers[sessionId];
        if (old?.done && old.turn === turn) return false;
        const now = Date.parse(core.now());
        const agent = dry ?? '';
        const wait = s.dry?.[agent];
        // Several workers find the same empty account at once. Only a try after the wait makes the next wait longer.
        if (dry && (!wait || wait.until <= now)) {
          const waits = wait && old && now - old.since < ALIVE ? wait.waits + 1 : 1;
          s.dry = { ...s.dry, [dry]: { waits, until: now + usageWait(waits) } };
        }
        const asked = again && s.requests?.find(r => r.id === requestId);
        const report = core.append(db, run, { source: asked ? 'hub' : 'worker', kind: 'worker-finished', text, ...(requestId ? { replyTo: requestId } : {}) });
        if (check && commit) core.append(db, run, { source: 'hub', kind: 'verification-request', text: commit });
        workers[sessionId] = { turn, done: true, since: Date.parse(core.now()), status, commit, ...(check && commit ? { checking: report } : {}), ...(requestId ? { request: requestId } : {}) };
        launched(s, requestId, sessionId);
        if (asked) {
          const { task, name, after, doneWhen, check: checkOf, commit: checked } = asked;
          const id = core.append(db, run, { source: 'hub', kind: 'worker-request', replyTo: asked.id, text: task });
          s.requests?.push({ id, task, ...(name ? { name } : {}), ...(after ? { after } : {}), ...(doneWhen ? { doneWhen } : {}),
            ...(checkOf ? { check: checkOf, commit: checked } : {}), ...again, again: true, state: 'waiting' });
        }
        return true;
      });
    },
    /** A worker of this agent ended with an answer, so its account works. @param {Ensemble} row @param {string} agent */
    usable(row, agent) {
      return update(row, s => {
        if (!s.dry?.[agent] || s.dry[agent].until > Date.parse(core.now())) return false;
        delete s.dry[agent];
        if (!Object.keys(s.dry).length) delete s.dry;
        return true;
      });
    },
    /** One commit passed every check of the operator. The last one is the result: a correction comes later. @param {Ensemble} row @param {string} commit */
    reached(row, commit) {
      return update(row, (s, run, db) => {
        if (s.reached === commit) return false;
        s.reached = commit;
        delete s.idle;
        core.append(db, run, { source: 'hub', kind: 'goal-reached', text: commit });
        return true;
      });
    },
    /**
     * @param {Ensemble} row @param {string} sessionId @param {string} ref the check already looked at
     * @param {{outcome:string, commit:string|null, text:string}} [verdict] absent when that check says nothing new
     */
    checked(row, sessionId, ref, verdict) {
      return update(row, (s, run, db) => {
        const worker = s.workers?.[sessionId];
        if (!worker || worker.ref === ref) return false;
        worker.ref = ref;
        if (!verdict) return true;
        if (verdict.outcome === 'withdrawn' && verdict.commit === s.reached) { delete s.reached; delete s.settled; }
        worker.outcome = verdict.outcome;
        worker.judged = verdict.commit;
        delete worker.checking;
        core.append(db, run, { source: 'verifier', kind: 'verdict', text: verdict.text, ...(worker.request ? { replyTo: worker.request } : {}) });
        return true;
      });
    },
    /**
     * The check gave nothing. The coordinator waits for its verdict, so it has to hear this, once. The commit still has no verdict and waits for the operator.
     * @param {Ensemble} row @param {string} sessionId
     */
    unchecked(row, sessionId) {
      return update(row, (s, run, db) => {
        const worker = s.workers?.[sessionId];
        if (!worker?.commit || worker.commit === worker.judged || worker.unheard === worker.commit) return false;
        worker.unheard = worker.commit;
        delete worker.checking;
        core.append(db, run, { source: 'verifier', kind: 'verdict', ...(worker.request ? { replyTo: worker.request } : {}),
          text: JSON.stringify({ session: sessionId, turn: worker.turn, commit: worker.commit, outcome: 'not_run', reason: 'check-did-not-run' }) });
        return true;
      });
    },
    /**
     * Freezes the text a retry has to repeat to be the same launch.
     * @param {Ensemble} row @param {string} id @param {string} prompt @param {string[]} [given] @returns {string}
     */
    launching(row, id, prompt, given = []) {
      const state = update(row, s => {
        const r = request(s, id);
        if (r.state !== 'waiting') return false;
        Object.assign(r, { state: 'launching', prompt, ...(given.length ? { given } : {}) });
        return true;
      });
      return request(state, id).prompt ?? prompt;
    },
    /** @param {Ensemble} row @param {string} id */
    retry(row, id) {
      return update(row, s => {
        const r = request(s, id);
        r.launches = (r.launches ?? 0) + 1;
        r.retryAt = Date.parse(core.now()) + Math.min(30000, 1000 * 2 ** (r.launches - 1));
        return true;
      });
    },
    /** @param {Ensemble} row @param {string} id @param {string} reason */
    refused(row, id, reason) {
      return update(row, (s, run, db) => {
        const r = request(s, id);
        if (!unstarted(r)) return false;
        r.state = 'refused';
        delete r.prompt;
        delete r.retryAt;
        core.append(db, run, { source: 'worker', kind: 'worker-finished', replyTo: id,
          text: JSON.stringify({ session: null, status: 'not-started', reason }) });
        return true;
      });
    },
    /** For the operator: who works, what was delivered and what still needs `silka verify`. @param {Ensemble} row */
    summary(row) {
      return core.tx(/** @returns {{value:{waiting:number, sessions:{sessionId:string,turn:number,status:string,commit?:string|null,verdict?:string}[], unverified:string[]}}} */ db => {
        const { requests = [], workers = {} } = db.coordinators?.[row.id] ?? {};
        const rows = Object.entries(workers);
        const judged = new Set(rows.map(([, w]) => w.judged));
        const submitted = submittedCommits(db, core.runOf(db, row.rootRunId).events);
        return { value: { waiting: requests.filter(unstarted).length,
          sessions: rows.map(([sessionId, w]) => ({ sessionId, turn: w.turn, status: w.done ? w.status ?? 'finished' : 'running',
            ...(w.commit ? { commit: w.commit } : {}), ...(w.outcome ? { verdict: w.outcome } : {}) })),
          unverified: [...submitted].filter(commit => !judged.has(commit)) } };
      });
    },
  };
}
