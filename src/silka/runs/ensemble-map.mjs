/**
 * What a person needs to see of an ensemble, read from its journal: who is in it, what
 * each one does and what they told each other. It only reads. Everything a worker or the
 * coordinator wrote is shown as their own words, and only a verdict says that work passed.
 *
 * `waits` are the names of `after` that have not passed yet. `delivery` is the last report of the hub about that worker,
 * where only `said` are words of the worker. `verdict` is the last check of the operator, maybe of an earlier turn.
 *
 * @typedef {{ id:string, title:string, name:string|null, after:string[], waits:string[], state:string, agent:string|null, commit:string|null }} MapTask
 * @typedef {{ turn:number, status:string, reason:string|null, commit:string|null, kept:string|null, files:string[], fileCount:number, said:string|null }} MapDelivery
 * @typedef {{ turn:number, outcome:string, commit:string|null, why:string|null }} MapVerdict
 * @typedef {{ label:string, sessionId:string, state:string, turn:number, title:string, asked:boolean, checks:string|null, delivery:MapDelivery|null, verdict:MapVerdict|null }} MapAgent
 * @typedef {{ id:string, at:string, from:string, to:string, kind:string, text:string }} MapMessage
 * @typedef {{ id:string, name:string, projectSessionId:string, createdAt:string, request:string, coordinator:{ state:string, turns:number, agent?:string },
 *   tasks:MapTask[], agents:MapAgent[], messages:MapMessage[], notes:MapMessage[], checks:{ passed:number, other:number, pending:number } }} EnsembleMap
 * @typedef {import('./wake-store.mjs').WakeState} WakeState
 */

import { waitsFor, workerState } from './worker-store.mjs';

const NOTES = new Set(['note', 'decision', 'rule']);
// Records of the machinery. They say nothing that the tasks and the agents do not show.
const SILENT = new Set(['project-ready', 'kept-local', 'child-denied', 'wake-request']);

/** @param {number} i A to Z, then A2 to Z2 */
const label = i => String.fromCharCode(65 + i % 26) + (i < 26 ? '' : String(Math.floor(i / 26) + 1));
/** @param {string|undefined} text */
const firstLine = text => { const line = (text ?? '').trim().split('\n')[0] ?? ''; return line.length > 300 ? line.slice(0, 299) + '…' : line; };
/** @param {string|undefined} text @returns {Record<string, any>} */
export function parsed(text) {
  try {
    const value = JSON.parse(text ?? '');
    return value && typeof value === 'object' ? value : {};
  } catch { return {}; }
}

/** Four looks for every state: moving, good, bad or waiting for somebody. @param {string} state */
export function tone(state) {
  if (['running', 'thinking', 'starting', 'launching'].includes(state)) return 'moving';
  if (state === 'passed') return 'good';
  if (['idle', 'waiting', 'blocked', 'continued', 'refused'].includes(state)) return 'quiet';
  return state === 'delivered' || state === 'paused' || state === 'out of usage' ? 'pending' : 'bad';
}

/** @param {WakeState|undefined} s @param {boolean} halted @param {number} now */
function coordinatorState(s, halted, now) {
  if (s?.paused?.length) return 'paused';
  if (halted) return 'halted';
  if (s?.blocked) return 'needs a person: ' + s.blocked;
  if (s?.active?.waits && (s.retryAt ?? 0) > now) return 'out of usage';
  if (s?.active) return s.active.sessionId ? 'thinking' : 'starting';
  return 'idle';
}

/**
 * The session that did each request. The journal still knows it after a later request continued that session.
 * @param {import('../persistent-runs.mjs').PersistentEventRecord[]} events @param {WakeState|undefined} state
 * @returns {Map<string, string>}
 */
export function answeredBy(events, state) {
  const { requests = [], workers = {} } = state ?? {};
  /** @type {Map<string, string>} */
  const by = new Map(requests.flatMap(r => r.worker ?? r.session ? [[r.id, r.worker ?? r.session ?? '']] : []));
  for (const { view } of events) {
    const { session } = view.kind === 'worker-finished' && view.replyTo ? parsed(view.text) : {};
    if (typeof session === 'string') by.set(String(view.replyTo), session);
  }
  for (const [id, w] of Object.entries(workers)) if (w.request) by.set(w.request, id);
  return by;
}

/** The tests that failed, with what they printed. @param {{test:string, file:string, error:string}[]|undefined} failures */
const whyOf = failures => failures?.length ? failures.map(f => `${f.test || f.file}: ${f.error}`).join(' · ') : null;

/** The last report and the last verdict of every session. @param {import('../persistent-runs.mjs').PersistentEventRecord[]} events */
function evidenceOf(events) {
  /** @type {Map<string, MapDelivery>} */
  const deliveries = new Map();
  /** @type {Map<string, MapVerdict>} */
  const verdicts = new Map();
  for (const { view } of events) {
    if (view.kind !== 'worker-finished' && view.kind !== 'verdict') continue;
    const { session, turn, commit = null, outcome, status, reason = null, kept = null, files = [], fileCount = files.length, claims, failures } = parsed(view.text);
    if (view.kind === 'verdict') verdicts.set(session, { turn, outcome, commit, why: whyOf(failures) });
    else deliveries.set(session, { turn, status, reason, commit, kept, files, fileCount, said: claims?.summary ?? null });
  }
  return { deliveries, verdicts };
}

/**
 * @param {import('../persistent-runs.mjs').PersistentCore} core @param {import('../persistent-runs.mjs').PersistentDb} db
 * @param {import('./ensemble-methods.mjs').Ensemble} row @returns {EnsembleMap}
 */
export function ensembleMap(core, db, row) {
  const run = core.runOf(db, row.rootRunId);
  /** @type {WakeState|undefined} */
  const state = db.coordinators?.[row.id];
  const { requests = [], workers = {} } = state ?? {};
  const events = run.events.map(id => db.events[id]).filter(e => e !== undefined);

  const doneBy = answeredBy(events, state);
  const sessions = [...new Set([...requests.map(r => doneBy.get(r.id)), ...Object.keys(workers)])].filter(id => id !== undefined);
  const labels = new Map(sessions.map((id, i) => [id, label(i)]));

  const tasks = requests.map(r => {
    const session = doneBy.get(r.id);
    const w = session ? workers[session] : undefined;
    const current = w?.request === r.id;
    const waits = state ? waitsFor(state, r) : [];
    return { id: r.id, name: r.name ?? null, after: r.after ?? [], waits, title: (r.name ? r.name + ': ' : '') + firstLine(r.task), agent: session && r.state !== 'refused' ? labels.get(session) ?? null : null, commit: current ? w?.commit ?? null : null,
      state: waits.length ? 'blocked' : r.state !== 'launched' ? r.state : w && current ? workerState(w) : 'continued' };
  });
  const { deliveries, verdicts: judgements } = evidenceOf(events);
  const agents = sessions.map(sessionId => {
    const w = workers[sessionId];
    const own = requests.filter(r => doneBy.get(r.id) === sessionId);
    return { label: labels.get(sessionId) ?? '', sessionId, state: w ? workerState(w) : 'starting', turn: w?.turn ?? 1,
      // The first request says what the agent is for. A later one is usually a correction.
      title: (own[0]?.name ? own[0].name + ': ' : '') + firstLine(own[0]?.task), asked: own.length > 0,
      checks: own[0]?.check ? labels.get(own[0].check) ?? null : null,
      delivery: deliveries.get(sessionId) ?? null, verdict: judgements.get(sessionId) ?? null };
  });

  /** @type {MapMessage[]} */
  const all = events.filter(({ view }) => view.source !== 'runtime' && !SILENT.has(view.kind ?? '')).map(({ at, actor, view }) => {
    const { eventId: id, kind = 'message', text = '', source } = view;
    const data = kind === 'worker-finished' || kind === 'verdict' ? parsed(text) : {};
    const commit = typeof data.commit === 'string' ? data.commit.slice(0, 8) : '';
    const asked = labels.get(doneBy.get(id) ?? '') ?? 'worker';
    const worker = labels.get(data.session ?? doneBy.get(String(view.replyTo)) ?? actor ?? '') ?? 'worker';
    // A name can be used again: the last worker that got it is the one who reads the message now.
    const named = requests.filter(r => r.name === view.to && doneBy.has(r.id)).at(-1);
    const reader = view.to ? labels.get(doneBy.get(named?.id ?? '') ?? '') ?? view.to : 'coordinator';
    const [from, to] = source === 'worker' ? [worker, reader] : source === 'verifier' ? ['verifier', 'coordinator']
      : source !== 'coordinator' ? ['human', kind === 'decision' || kind === 'rule' ? 'workers' : 'coordinator'] : kind === 'worker-request' ? ['coordinator', asked]
        : kind === 'verification-request' ? ['coordinator', 'verifier'] : ['coordinator', kind === 'decision' ? 'workers' : 'human'];
    return { id, at, from, to, kind, text: kind === 'verdict' ? [`${worker} ${data.outcome ?? ''} ${commit}`.trim(), whyOf(data.failures)].filter(Boolean).join(' · ')
      : kind === 'worker-finished' ? [data.status, data.reason, data.checkOf ? 'an opinion on ' + (labels.get(data.checkOf) ?? 'a worker') : commit, data.kept && 'unfinished work kept as ' + String(data.kept).slice(0, 8), data.claims?.summary && 'says: ' + data.claims.summary].filter(Boolean).join(' · ')
        : kind === 'verification-request' ? text.slice(0, 8) : text };
  });
  const verdicts = events.filter(({ view }) => view.kind === 'verdict').map(({ view }) => parsed(view.text));
  const judged = new Set(verdicts.map(v => v.commit));
  const submitted = new Set(events.filter(({ view }) => view.kind === 'verification-request').map(({ view }) => view.text));
  const passed = verdicts.filter(v => v.outcome === 'passed').length;
  return { id: row.id, name: row.name, projectSessionId: row.projectSessionId, createdAt: row.createdAt, request: row.charter.originalRequest,
    coordinator: { state: coordinatorState(state, Boolean(run.halted), Date.parse(core.now())), turns: state?.history.length ?? 0, ...(state?.agent ? { agent: state.agent } : {}) },
    tasks, agents, messages: all.filter(m => !NOTES.has(m.kind)), notes: all.filter(m => NOTES.has(m.kind)),
    checks: { passed, other: verdicts.length - passed, pending: [...submitted].filter(commit => !judged.has(commit)).length } };
}
