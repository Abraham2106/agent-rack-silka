// What says whether an ensemble is worth its cost, counted from its journal and nothing else.
import { parsed } from './ensemble-map.mjs';

/**
 * `failedChecks` are deliveries that said they were finished and were not. `turns` are the ones that ended, of the coordinator and
 * of its workers. `toldPerson` and `fromPerson` are the times that a person was called or wrote: minutes of attention are not in the journal.
 * @typedef {{ name:string, deliveries:number, failedChecks:number, accepted:number, turns:number, turnsPerAccepted:number|null, toldPerson:number, fromPerson:number }} EnsembleStats
 */

const OWN = new Set(['coordinator', 'worker', 'verifier', 'runtime', 'hub', 'system']);

/**
 * @param {import('../persistent-runs.mjs').PersistentCore} core @param {import('../persistent-runs.mjs').PersistentDb} db
 * @param {import('./ensemble-methods.mjs').Ensemble} row @returns {EnsembleStats}
 */
export function ensembleStats(core, db, row) {
  const events = core.runOf(db, row.rootRunId).events.map(id => db.events[id]).filter(e => e !== undefined);
  /** @param {string} kind */
  const of = kind => events.filter(({ view }) => view.kind === kind).map(({ view }) => parsed(view.text));
  const finished = of('worker-finished');
  const verdicts = of('verdict');
  const accepted = new Set(verdicts.filter(v => v.outcome === 'passed').map(v => v.commit)).size;
  const turns = (db.coordinators?.[row.id]?.history.length ?? 0) + finished.length;
  return { name: row.name, deliveries: finished.filter(f => f.commit).length, failedChecks: verdicts.filter(v => v.outcome === 'failed').length, accepted, turns,
    turnsPerAccepted: accepted ? Math.round(10 * turns / accepted) / 10 : null, toldPerson: events.filter(({ view }) => view.kind === 'needs-human').length,
    fromPerson: events.filter(({ view }) => !OWN.has(view.source)).length };
}
