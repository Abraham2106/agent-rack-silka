/**
 * @typedef {{message:number, request:boolean, reason:string}} Route
 * @typedef {{source:string,kind?:string,eventId:string,replyTo?:string|null,text?:string}} View
 * @typedef {{taskId:string,decisionId:string,passed:boolean}} Grade
 */

/** @param {unknown} routes @param {number} count */
export function validRoutes(routes, count) {
  if (routes === undefined) return true;
  if (!Array.isArray(routes) || routes.length > count || routes.length === 0) return false;
  const seen = new Set();
  for (const r of routes) {
    if (!r || Object.keys(r).some(k => !['message','request','reason'].includes(k))
      || !Number.isSafeInteger(r.message) || r.message < 1 || r.message > count || seen.has(r.message)
      || typeof r.request !== 'boolean' || typeof r.reason !== 'string' || !r.reason.trim()
      || r.reason.length > 400) return false;
    seen.add(r.message);
  }
  return true;
}

/** A child board asked for with `silka spawn --board new`, outside any coordinator turn. @param {View} e */
export const isCommandRequest = e => e.source === 'ensemble' && e.kind === 'child-denied';

/** Only operator-supplied grades count. Missing results remain unknown.
 * Command requests belong to no graded task, so they never enter the rates.
 * @param {View[]} events @param {Grade[]} grades
 */
export function shadowMetrics(events, grades) {
  const decisions = new Map();
  const tasks = new Set(events.filter(e => e.source !== 'coordinator').map(e => e.eventId));
  for (const e of events) {
    if (e.source !== 'coordinator' || !['child-denied','kept-local'].includes(e.kind ?? '')) continue;
    if (!e.replyTo || !tasks.has(e.replyTo) || decisions.has(e.replyTo)) throw Error('Invalid or repeated shadow decision.');
    decisions.set(e.replyTo, e);
  }
  const results = new Map();
  for (const g of grades) {
    if (!decisions.has(g.taskId) || decisions.get(g.taskId).eventId !== g.decisionId
      || typeof g.passed !== 'boolean' || results.has(g.taskId)) throw Error('Unbound or repeated grade.');
    results.set(g.taskId, g.passed);
  }
  /** @param {string} kind */
  const group = kind => {
    const ids = [...decisions].filter(([,e]) => e.kind === kind).map(([id]) => id);
    const graded = ids.filter(id => results.has(id));
    const passed = graded.filter(id => results.get(id)).length;
    return { tasks: ids.length, passed, failed: graded.length - passed, ungraded: ids.length - graded.length,
      passRate: graded.length ? passed / graded.length : null };
  };
  const denied = group('child-denied');
  const local = group('kept-local');
  return { decisions: decisions.size, requestRate: decisions.size ? denied.tasks / decisions.size : null,
    commandRequests: events.filter(isCommandRequest).length, denied, local, difference: denied.passRate === null || local.passRate === null ? null : denied.passRate - local.passRate };
}
