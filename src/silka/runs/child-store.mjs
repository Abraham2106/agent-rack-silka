/**
 * Ensembles that an ensemble asks for (ADR-0039). For its parent a child is one more request with a name: it is open
 * until the hub sees that one commit passed its tests, and whoever waits for that name gets the commit. What it may
 * spend comes out of what its parent has left, and it is journaled together with the request that asked for it.
 *
 * @typedef {{ name:string, purpose:string, doneWhen?:string, limits?:string, turns:number, agents:number, tests?:string[], after?:string[] }} ChildAsk
 * @typedef {{ name:string, do:'tell'|'pause'|'resume'|'close', text?:string }} ChildOrder
 * @typedef {{ turns:number, agents:number, tests?:string[], limits?:string }} ChildPart what the parent gave of its own
 * @typedef {{ turns:number, agents:number, tests:string[], open?:{name:string,state:string,turns:string}[] }} ChildFacts what can be given now
 * @typedef {{ agents:number, tests:string[], used:(id:string)=>string }} ChildLimits
 * @typedef {import('./wake-store.mjs').WakeState} WakeState
 * @typedef {import('./ensemble-methods.mjs').Ensemble} Ensemble
 * @typedef {import('../persistent-runs.mjs').PersistentDb} Db
 * @typedef {import('../persistent-runs.mjs').PersistentCore} Core
 */
import { randomUUID } from 'node:crypto';

// The board already uses the excluded words for who speaks.
export const NAME = /^(?!(?:coordinator|operator|human|verifier|workers?)$)[a-z0-9][a-z0-9-]{0,39}$/;

// One to ask for work, one for the worker and one to read what it did.
const LEAST_TURNS = 3;
const ORDERS = ['tell', 'pause', 'resume', 'close'];

/** @param {unknown} ask @returns {ask is ChildOrder} */
const isOrder = ask => Boolean(ask && typeof ask === 'object' && Object.hasOwn(ask, 'do'));

/** The places that open children hold. @param {WakeState} s */
const held = s => Object.values(s.workers ?? {}).reduce((sum, w) => sum + (w.done ? 0 : w.agents ?? 0), 0)
  + (s.requests ?? []).reduce((sum, r) => sum + (r.ensemble && r.state === 'waiting' ? r.ensemble.agents : 0), 0);

/** @param {WakeState} s @param {ChildLimits} limits @param {number} turns @returns {ChildFacts} */
export function childFacts(s, { agents, tests, used }, turns) {
  const open = Object.entries(s.workers ?? {}).filter(([, w]) => w.agents && !w.done).map(([id, w]) =>
    ({ name: s.requests?.find(r => r.id === w.request)?.name ?? id, state: w.paused ? 'paused' : 'running', turns: used(id) }));
  return { turns: Math.max(0, turns), agents: Math.max(0, agents - held(s)), tests,
    ...(open.length ? { open } : {}) };
}

/** @param {unknown} list @param {import('./worker-store.mjs').WorkerFacts} offer @returns {string|undefined} why the list is not valid */
export function childAskProblem(list, { ensembles, open, named: known = {} }) {
  if (!Array.isArray(list)) return 'ensembles must be a list';
  if (!ensembles) return 'ensembles is not possible here';
  /** @param {unknown} text */
  const valid = text => typeof text === 'string' && text.trim() !== '' && !text.includes('\0');
  const running = (ensembles.open ?? []).map(child => child.name);
  const names = new Set();
  let { turns, agents } = ensembles;
  for (const item of list) {
    if (isOrder(item)) {
      if (Object.keys(item).some(key => !['name', 'do', 'text'].includes(key)) || !ORDERS.includes(item.do) || (item.do === 'tell') !== valid(item.text)) {
        return 'an order to a child has name, do (tell, pause, resume or close) and, only with tell, text';
      }
      if (!running.includes(item.name)) return 'an order needs the name of one of workers.ensembles.open';
      continue;
    }
    if (!item || typeof item !== 'object' || Object.keys(item).some(key => !['name', 'purpose', 'doneWhen', 'limits', 'turns', 'agents', 'tests', 'after'].includes(key))
      || !valid(item.purpose) || ![item.doneWhen, item.limits].every(text => text === undefined || valid(text))) {
      return 'each child ensemble needs name, purpose, turns and agents, and may have doneWhen, limits, tests and after, nothing else';
    }
    const { name, after, tests } = item;
    if (typeof name !== 'string' || !NAME.test(name) || names.has(name) || open.some(r => r.name === name)) return 'the name of a child ensemble must be a short word in lowercase letters, digits and dashes that no open task has';
    if (![item.turns, item.agents].every(Number.isSafeInteger) || item.turns < LEAST_TURNS || item.agents < 1) return `a child ensemble needs at least ${LEAST_TURNS} turns and 1 agent, as whole numbers`;
    turns -= item.turns;
    agents -= item.agents;
    if (turns < 0 || agents < 0) return `the child ensembles ask for more than workers.ensembles offers: ${ensembles.turns} turns and ${ensembles.agents} agents`;
    if (tests !== undefined && (!Array.isArray(tests) || !tests.length || !tests.every(file => ensembles.tests.includes(file)))) return 'tests must list files of workers.ensembles.tests';
    if (after !== undefined && (!Array.isArray(after) || !after.length || new Set(after).size !== after.length || !after.every(other => Object.hasOwn(known, other) || names.has(other)))) {
      return 'after must list names of workers.named or of earlier child ensembles in the list';
    }
    names.add(name);
  }
  return undefined;
}

/** @param {(ChildAsk|ChildOrder)[]|undefined} list */
export const childAsks = list => /** @type {ChildAsk[]} */ ((list ?? []).filter(item => !isOrder(item)));

/** @param {Db} db @param {string} id the ensemble and all that came from it, itself first */
function family(db, id) {
  const all = Object.values(db.ensembles);
  const found = all.filter(row => row.id === id);
  for (const row of found) found.push(...all.filter(other => other.parentId === row.id));
  return found;
}

const PAUSE = 'silka stop';
/**
 * @param {Core} core @param {Db} db @param {import('../persistent-runs.mjs').PersistentRun} run @param {WakeState} s
 * @param {string} who @param {boolean} paused @returns {boolean} whether something changed
 */
export function pauseEnsemble(core, db, run, s, who, paused) {
  const others = (s.paused ?? []).filter(id => id !== who);
  const already = others.length !== (s.paused ?? []).length;
  // A pause used to be only a halt of the run with this reason.
  const old = !already && !others.length && run.halted?.reason === PAUSE;
  if (paused ? already : !already && !old) return false;
  s.paused = paused ? [...others, who] : others;
  if (paused) run.halted ??= { at: core.now(), by: 'operator', reason: PAUSE };
  else if (!others.length && run.halted?.reason === PAUSE) delete run.halted;
  core.append(db, run, { source: 'coordinator', kind: paused ? 'paused' : 'resumed', text: who });
  return true;
}

/** The pause of a parent is not the one of the operator, so neither undoes the other. @param {string} id */
const by = id => 'parent:' + id;

/** @param {Db} db @param {string} id @param {string} why @returns {boolean} whether something was still open */
function close(db, id, why) {
  let changed = false;
  for (const row of family(db, id)) {
    const s = db.coordinators[row.id] ??= { epoch: 0, cursor: 0, context: '', history: [] };
    if (s.closed) continue;
    s.closed = row.id === id ? why : 'its parent ended';
    changed = true;
  }
  return changed;
}

/**
 * What the coordinator told its children, in the transaction that commits its answer.
 * @param {Core} core @param {Db} db @param {Ensemble} row @param {WakeState} s @param {(ChildAsk|ChildOrder)[]|undefined} list
 */
export function orderChildren(core, db, row, s, list) {
  for (const order of (list ?? []).filter(isOrder)) {
    const request = s.requests?.filter(r => r.ensemble && r.name === order.name).at(-1);
    const id = request?.worker ?? '';
    const mine = s.workers?.[id];
    // It can have ended since the prompt.
    if (!mine || mine.done) continue;
    if (order.do === 'close') close(db, id, 'closed by its parent');
    else if (order.do === 'tell') {
      const child = family(db, id)[0];
      if (child) core.append(db, core.runOf(db, child.rootRunId), { source: 'parent', kind: 'note', text: order.text ?? '' });
    } else {
      for (const child of family(db, id)) {
        const state = db.coordinators[child.id] ??= { epoch: 0, cursor: 0, context: '', history: [] };
        pauseEnsemble(core, db, core.runOf(db, child.rootRunId), state, by(row.id), order.do === 'pause');
      }
      if (order.do === 'pause') mine.paused = true;
      else delete mine.paused;
    }
    core.append(db, core.runOf(db, row.rootRunId), { source: 'coordinator', kind: 'child-order', replyTo: request?.id ?? null, text: JSON.stringify({ name: order.name, do: order.do }) });
  }
}

/**
 * One commit passed every check of the operator. The last one is the result, because a correction comes later.
 * It goes in one write with its verdict: a hub that died between both would never say that the goal is reached.
 * @param {Core} core @param {Db} db
 * @param {import('../persistent-runs.mjs').PersistentRun} run @param {WakeState} s @param {string} commit
 */
export function reachGoal(core, db, run, s, commit) {
  if (s.reached === commit) return;
  s.reached = commit;
  delete s.idle;
  core.append(db, run, { source: 'hub', kind: 'goal-reached', text: commit });
}

/**
 * @param {Core} core
 * @param {(row:Ensemble, change:(state:WakeState,run:import('../persistent-runs.mjs').PersistentRun,db:Db)=>boolean)=>WakeState} update
 */
export function createChildStore(core, update) {
  return {
    /**
     * The child, its first message and the mark in its parent are one transaction, so a hub that dies here
     * starts it once or not at all.
     * @param {Ensemble} row @param {string} requestId @param {{projectSessionId:string, name:string}} project already set up @param {string} message
     * @returns {Ensemble|undefined} nothing when the parent stopped meanwhile
     */
    start(row, requestId, { projectSessionId, name }, message) {
      update(row, (s, parentRun, db) => {
        const r = s.requests?.find(request => request.id === requestId);
        const setup = db.setups[projectSessionId];
        if (!r?.ensemble || r.state !== 'waiting' || !setup || s.closed || s.paused?.length || parentRun.halted || db.ensembles[projectSessionId]) return false;
        const { charter } = row;
        const now = core.now();
        const { turns, agents, tests, limits } = r.ensemble;
        const id = randomUUID();
        db.ensembles[projectSessionId] = { id, projectSessionId, name, rootRunId: setup.runId, parentId: row.id, generation: row.generation + 1, createdAt: now,
          part: { turns, agents, ...(tests ? { tests } : {}) },
          // The request of the operator arrives whole, and its limits can only grow.
          charter: { ...charter, purpose: r.task, doneWhen: r.doneWhen ?? charter.doneWhen, limits: charter.limits + (limits ? '\n' + limits : '') } };
        core.append(db, core.runOf(db, setup.runId), { source: 'parent', kind: 'note', text: message });
        Object.assign(r, { state: 'launched', worker: id, startedAt: Date.parse(now) });
        (s.workers ??= {})[id] = { turn: 1, done: false, since: Date.parse(now), request: r.id, agents };
        return true;
      });
      return core.peek().ensembles[projectSessionId];
    },
    /**
     * The child ended, whatever the reason: it spends nothing more and its parent hears it once.
     * @param {Ensemble} row @param {string} id @param {{ status:string, commit:string|null, passed:boolean, goal?:boolean, facts:Record<string,unknown> }} end `goal` when its checks are all those of its parent
     */
    finished(row, id, { status, commit, passed, goal, facts }) {
      return update(row, (s, run, db) => {
        const mine = s.workers?.[id];
        if (!mine || mine.done) return false;
        close(db, id, status);
        const name = s.requests?.find(r => r.id === mine.request)?.name;
        const reply = mine.request ? { replyTo: mine.request } : {};
        Object.assign(mine, { done: true, since: Date.parse(core.now()), status, commit, ...(passed ? { outcome: 'passed', judged: commit } : {}) });
        delete mine.paused;
        core.append(db, run, { source: 'worker', kind: 'worker-finished', ...reply, text: JSON.stringify({ session: id, ensemble: name, status, turn: 1, commit, ...facts }) });
        if (passed) core.append(db, run, { source: 'verifier', kind: 'verdict', ...reply, text: JSON.stringify({ session: id, turn: 1, commit, outcome: 'passed' }) });
        if (goal && commit) reachGoal(core, db, run, s, commit);
        return true;
      });
    },
    /** @param {Ensemble} row @param {string} id @param {string} why */
    close: (row, id, why) => update(row, (_s, _run, db) => close(db, id, why)),
  };
}
