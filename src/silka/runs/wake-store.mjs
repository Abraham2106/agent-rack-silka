import { randomUUID } from 'node:crypto';
import { redactSecrets } from '../redact.mjs';
import { validRoutes } from './shadow.mjs';
import { assertWriter } from './writer-lineage.mjs';

/**
 * @typedef {{ epoch:number, context:string, routes?:import('./shadow.mjs').Route[], note?:string, submit?:string, wakeAt?:string }} Decision
 * @typedef {{ epoch:number, operation:string, from:number, end:number, attempt:number, messages:import('../persistent-runs.mjs').PersistentEventView[], started:number, sessionId?:string, decision?:Decision }} Batch
 * @typedef {{ epoch:number, cursor:number, context:string, retryAt?:number, wakeAt?:number, active?:Batch, blocked?:string, history:{operation:string,epoch:number,sessionId?:string,from:number,end:number,result:string}[] }} WakeState
 * @typedef {import('./ensemble-methods.mjs').Ensemble} Ensemble
 */

/** @param {unknown} text @param {number} epoch @returns {Decision|null} */
export function parseDecision(text, epoch, count = 0) {
  if (typeof text !== 'string' || text.length > 10000 || redactSecrets(text) !== text) return null;
  try {
    const d = JSON.parse(text);
    if (d.epoch !== epoch || typeof d.context !== 'string' || !d.context.trim() || d.context.length > 5000
      || Object.keys(d).some(key => !['epoch','context','note','submit','wakeAt','routes'].includes(key))
      || !validRoutes(d.routes, count)
      || (d.note !== undefined && (typeof d.note !== 'string' || !d.note.trim() || d.note.length > 3000))
      || (d.submit !== undefined && (typeof d.submit !== 'string' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(d.submit)))
      || (d.wakeAt !== undefined && (typeof d.wakeAt !== 'string' || !Number.isFinite(Date.parse(d.wakeAt))))) return null;
    return d;
  } catch { return null; }
}

/** @param {import('../persistent-runs.mjs').PersistentCore} core */
export function createWakeStore(core) {
  /**
   * Apply the epoch fence and the journal effect in the same transaction.
   * @param {Ensemble} row
   * @param {(state:WakeState,run:import('../persistent-runs.mjs').PersistentRun,db:import('../persistent-runs.mjs').PersistentDb)=>boolean} change
   */
  function update(row, change) {
    return core.tx(db => {
      const run = core.runOf(db, row.rootRunId);
      if (run.projectId !== row.projectSessionId || db.ensembles[run.projectId]?.id !== row.id) throw Error('Wrong ensemble.');
      assertWriter(run, core.localNodeId);
      const state = db.coordinators[row.id] ??= { epoch: 0, cursor: 0, context: '', history: [] };
      const changed = change(state, run, db);
      return { value: globalThis.structuredClone(state), changed };
    });
  }
  return {
    /** @param {Ensemble} row */
    prepare(row) {
      return update(row, (s, run, db) => {
        const now = Date.parse(core.now());
        if (run.halted || s.active || s.blocked || (s.retryAt ?? 0) > now) return false;
        const messages = [];
        let end = s.cursor;
        while (end < run.events.length && messages.length < 12) {
          const event = db.events[run.events[end++] ?? ''];
          if (!event) throw Error('Missing wake event.');
          const v = event.view;
          if (v.source === 'coordinator' || v.kind === 'project-ready' || v.kind === 'wake-request') continue;
          messages.push(v);
        }
        if (!messages.length && (!s.wakeAt || s.wakeAt > now)) return false;
        s.active = { epoch: ++s.epoch, operation: randomUUID(), from: s.cursor, end, messages, attempt: 1, started: now };
        delete s.wakeAt;
        return true;
      });
    },
    /** @param {Ensemble} row @param {Batch} batch @param {{sessionId?:string,decision?:Decision,fail?:string,commit?:boolean}} action @param {number} maxAttempts */
    step(row, batch, action, maxAttempts) {
      return update(row, (s, run, db) => {
        const b = s.active;
        if (!b || b.operation !== batch.operation || b.epoch !== batch.epoch || s.epoch !== batch.epoch) throw Error('Stale coordinator epoch.');
        if (action.sessionId && !b.sessionId) { b.sessionId = action.sessionId; return true; }
        if (action.decision && validRoutes(action.decision.routes, b.messages.length) && action.decision.epoch === b.epoch && b.sessionId && !b.decision && !run.halted) {
          b.decision = action.decision;
          return true;
        }
        const now = Date.parse(core.now());
        if (action.commit && b.decision && !run.halted) {
          const d = b.decision;
          for (const r of d.routes ?? []) {
            const target = b.messages[r.message - 1];
            if (!target?.eventId) throw Error('Missing shadow request target.');
            core.append(db, run, { source: 'coordinator', kind: r.request ? 'child-denied' : 'kept-local',
              replyTo: target.eventId, text: JSON.stringify({ epoch: b.epoch, operation: b.operation,
                sessionId: b.sessionId, reason: r.reason, request: r.request,
                ...(r.request ? { allowed: false, denial: 'shadow-mode', next: 'continue-locally' } : {}) }) });
          }
          if (d.note) core.append(db, run, { source: 'coordinator', kind: 'note', text: d.note });
          if (d.submit) core.append(db, run, { source: 'coordinator', kind: 'verification-request', text: d.submit });
          if (d.wakeAt) s.wakeAt = Math.max(now + 60000, Date.parse(d.wakeAt));
          s.context = d.context;
          s.cursor = b.end;
          delete s.retryAt;
        } else if (!action.fail) throw Error('Invalid coordinator transition.');
        s.history.push({ operation: b.operation, epoch: b.epoch, sessionId: b.sessionId, from: b.from, end: b.end,
          result: action.fail ?? 'completed' });
        delete s.active;
        if (action.fail) {
          if (run.halted || b.attempt >= maxAttempts || action.fail.startsWith('E_')) {
            s.blocked = action.fail;
            core.append(db, run, { source: 'coordinator', kind: 'needs-human', to: 'dot', text: action.fail });
          } else {
            s.retryAt = now + 1000 * b.attempt;
            s.active = { ...b, attempt: b.attempt + 1, operation: randomUUID(), epoch: ++s.epoch,
              started: s.retryAt, sessionId: undefined, decision: undefined };
          }
        }
        return true;
      });
    },
    /** @param {Ensemble} row */
    halted(row) { return core.tx(db => ({ value: Boolean(core.runOf(db, row.rootRunId).halted) })); },
  };
}
