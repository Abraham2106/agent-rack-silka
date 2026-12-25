// The same ensemble by its parts: what was asked under one name, every attempt at it, and when each thing happened.
import { answeredBy, parsed } from './ensemble-map.mjs';

/**
 * Times are milliseconds. `state` has the words of MapTask. A `checker` gives its opinion of another part, so it never passes.
 * `restedAt` is the last event of an ensemble where nobody works and nothing waits, and `commit` what its last parts delivered.
 *
 * @typedef {{ file:string, test:string, error:string }} Failure
 * @typedef {{ id:string, sessionId:string|null, agent:string|null, turn:number, state:string, waits:string[], task:string, askedAt:number, startedAt:number|null, endedAt:number|null,
 *   reason:string|null, commit:string|null, files:string[], said:string|null, checkAt:number|null, verdictAt:number|null, outcome:string|null, failures:Failure[], more:number }} Attempt
 * @typedef {{ key:string, after:string[], checker:boolean, attempts:Attempt[] }} Part
 * @typedef {{ id:string, at:number, replyTo?:string|null, text?:string, session?:string, turn?:number, commit?:string|null, reason?:string|null, files?:string[], claims?:{ summary?:string },
 *   outcome?:string, failures?:Failure[], moreFailures?:number }} Report
 * @typedef {{ parts:Part[], about:Record<string, { part:string, attempt?:string }>, decidedAt:number[], restedAt:number|null, commit:string|null }} EnsembleParts `about` says what each message is about
 */

/**
 * @param {import('./ensemble-map.mjs').EnsembleMap} map @param {import('../persistent-runs.mjs').PersistentEventRecord[]} events
 * @param {import('./wake-store.mjs').WakeState|undefined} state @returns {EnsembleParts}
 */
export function ensembleParts(map, events, state) {
  const doneBy = answeredBy(events, state);
  const at = new Map(events.map(e => [e.view.eventId, Date.parse(e.at)]));
  /** @param {string} kind @returns {Report[]} */
  const of = kind => events.filter(e => e.view.kind === kind).map(e => ({ ...parsed(e.view.text), id: String(e.view.eventId), at: Date.parse(e.at), replyTo: e.view.replyTo, text: e.view.text }));
  const [reports, verdicts, asked] = [of('worker-finished'), of('verdict'), of('verification-request')];
  /** @type {Map<string, Part>} */
  const parts = new Map();
  /** @type {Map<string, number>} */
  const turns = new Map();
  /** @type {EnsembleParts['about']} */
  const about = {};
  /** @param {string|null|undefined} session the part that this session works on now */
  const keyOf = session => [...parts.values()].reverse().find(p => p.attempts.some(a => a.sessionId === session))?.key;

  for (const request of state?.requests ?? []) {
    const task = map.tasks.find(t => t.id === request.id);
    if (!task || request.state === 'refused') continue;
    const session = doneBy.get(request.id) ?? null;
    const key = request.name ?? (session && keyOf(session)) ?? task.title.slice(0, 40);
    /** @type {Part} */
    const part = parts.get(key) ?? { key, after: [], checker: false, attempts: [] };
    parts.set(key, part);
    part.checker = Boolean(request.check);
    const checked = request.check && keyOf(request.check);
    if (checked) part.after = [checked];
    else if (request.after?.length) part.after = request.after;
    const turn = (turns.get(session ?? '') ?? 0) + 1;
    if (session) turns.set(session, turn);
    const report = reports.find(r => r.replyTo === request.id);
    const check = report?.commit ? asked.find(a => a.text === report.commit) : undefined;
    const verdict = report && verdicts.filter(v => v.session === session && v.turn === report.turn && v.commit === report.commit).at(-1);
    part.attempts.push({ id: request.id, sessionId: session, agent: session ? map.agents.find(a => a.sessionId === session)?.label ?? null : null, turn, state: task.state, waits: task.waits,
      task: request.task, askedAt: at.get(request.id) ?? 0, startedAt: request.startedAt ?? null,
      endedAt: report?.at ?? null, reason: report?.reason ?? null, commit: report?.commit ?? null, files: report?.files ?? [], said: report?.claims?.summary ?? null,
      checkAt: check?.at ?? null, verdictAt: verdict?.at ?? null, outcome: verdict?.outcome ?? null, failures: verdict?.failures ?? [], more: verdict?.moreFailures ?? 0 });
    const told = { part: key, attempt: request.id };
    for (const id of [request.id, report?.id, check?.id]) if (id) about[id] ??= told;
    if (report) for (const v of verdicts) if (v.session === session && v.turn === report.turn && v.commit === report.commit) about[v.id] = told;
  }
  for (const { view, actor } of events) {
    if (view.source !== 'worker' || about[String(view.eventId)]) continue;
    const key = keyOf(doneBy.get(String(view.replyTo)) ?? actor);
    if (key) about[String(view.eventId)] = { part: key };
  }

  const list = [...parts.values()];
  const quiet = ['idle', 'paused', 'halted'].includes(map.coordinator.state) || map.coordinator.state.startsWith('needs a person');
  const rests = list.length > 0 && quiet && !map.checks.pending && !(state?.requests ?? []).some(r => r.state === 'waiting' || r.state === 'launching') && Object.values(state?.workers ?? {}).every(w => w.done);
  // What nobody builds on is what the ensemble was for.
  const last = list.filter(p => !p.checker && !list.some(other => !other.checker && other.after.includes(p.key))).map(p => p.attempts.at(-1));
  return { parts: list, about, decidedAt: [...new Set(events.filter(e => e.view.source === 'coordinator').map(e => Date.parse(e.at)))],
    restedAt: rests ? Math.max(...events.map(e => Date.parse(e.at))) : null,
    commit: rests && last.length && last.every(a => a?.outcome === 'passed') ? last.at(-1)?.commit ?? null : null };
}
