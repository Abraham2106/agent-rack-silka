import { createHash, randomUUID } from 'node:crypto';
import { redactSecrets } from '../redact.mjs';
import { ensembleMap } from './ensemble-map.mjs';
import { ensembleStats } from './ensemble-stats.mjs';
import { ensembleParts } from './ensemble-parts.mjs';

/**
 * @typedef {{ originalRequest: string, purpose: string, doneWhen: string, limits: string }} Charter
 * @typedef {{ id: string, name: string, projectSessionId: string, rootRunId: string, generation: number, parentId: string|null, part?: import('./child-store.mjs').ChildPart, charter: Charter & {version:number, requestHash:string}, createdAt:string }} Ensemble
 */

/** @param {Record<string, unknown>} args */
export function parseCharter(args) {
  const allowed = ['workspace', 'name', 'originalRequest', 'purpose', 'doneWhen', 'limits'];
  if (Object.keys(args).some(k => !allowed.includes(k)) || allowed.some(k => {
    const v = args[k];
    return typeof v !== 'string' || !v.trim() || v.includes('\0') || v.length > (k === 'originalRequest' ? 16000 : 3000)
      || redactSecrets(v) !== v;
  })) throw Object.assign(new Error('Provide a complete charter without secrets.'), { code: 'E_INPUT' });
  const { originalRequest, purpose, doneWhen, limits } = /** @type {Charter} */ (args);
  return { version: 1, originalRequest, purpose, doneWhen, limits,
    requestHash: createHash('sha256').update(originalRequest).digest('hex') };
}

/** @param {import('../persistent-runs.mjs').PersistentCore} core */
export function createEnsembleMethods(core) {
  return {
    /** Every ensemble of this store, the newest first. For the operator who owns the files. */
    ensembleMaps() {
      return core.tx(db => {
        const rows = Object.values(db.ensembles);
        for (const row of rows) core.authorize(row.projectSessionId);
        const maps = rows.map(row => {
          const map = ensembleMap(core, db, row);
          const events = core.runOf(db, row.rootRunId).events.map(id => db.events[id]).filter(e => e !== undefined);
          return { ...map, ...ensembleParts(map, events, db.coordinators?.[row.id]) };
        });
        return { value: maps.sort((a, b) => b.createdAt.localeCompare(a.createdAt)) };
      });
    },
    /** What each one cost and gave, the newest first. */
    ensembleStats() {
      const db = /** @type {import('../persistent-runs.mjs').PersistentDb} */ (core.peek());
      return Object.values(db.ensembles).sort((a, b) => b.createdAt.localeCompare(a.createdAt)).map(row => {
        core.authorize(row.projectSessionId);
        return ensembleStats(core, db, row);
      });
    },
    /** @param {string} projectSessionId */
    findEnsemble(projectSessionId) {
      core.authorize(projectSessionId);
      return core.tx(db => ({ value: Object.hasOwn(db.ensembles, projectSessionId) ? db.ensembles[projectSessionId] : null }));
    },
    /** @param {{projectSessionId:string,name:string}} project @param {Record<string,unknown>} args */
    openEnsemble({ projectSessionId, name }, args) {
      const charter = parseCharter(args);
      core.authorize(projectSessionId);
      return core.tx(db => {
        const setup = db.setups[projectSessionId];
        if (!setup || db.runs[setup.runId]?.projectId !== projectSessionId) {
          throw Object.assign(new Error('Missing project setup.'), { code: 'E_STATE' });
        }
        const existing = db.ensembles[projectSessionId];
        if (existing) {
          if (existing.rootRunId !== setup.runId || existing.name !== name ||
              JSON.stringify(existing.charter) !== JSON.stringify(charter)) {
            throw Object.assign(new Error('The ensemble already has a different charter.'), { code: 'E_CONFLICT' });
          }
          return { value: existing };
        }
        const row = db.ensembles[projectSessionId] = { id: randomUUID(), projectSessionId, name,
          rootRunId: setup.runId, parentId: null, generation: 0, charter, createdAt: core.now() };
        return { value: row, changed: true };
      });
    },
  };
}
