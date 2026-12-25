// @ts-check
// Shared per-instance transaction and journal helpers. Listeners are
// process-local and keyed by resolved store directory so independent
// instances see one another's commits without crossing store boundaries.
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createRunStore } from './run-store.mjs';
import { assertUuid, fail, hash, input, recordOf, token, unavailable } from './run-primitives.mjs';

/**
 * @typedef {() => void} ChangeListener
 * @typedef {{ id: string, projectId: string, events: string[] }} StoreRun
 * @typedef {{ runId: string, at: string, actor: unknown, view: { eventId: string, source: string, kind?: string }, receipt?: unknown }} StoreEvent
 * @typedef {{ runId: string, eventId: string }} StoreSetup
 * @typedef {{ id: string, runId: string, projectSessionId: string, repo: unknown, pr: unknown, eventId: string }} StoreFollowup
 * @typedef {{ fingerprint: string, value: unknown }} StoreOperation
 * @typedef {{ setups: Record<string, StoreSetup>, runs: Record<string, StoreRun>, events: Record<string, StoreEvent>, followups: Record<string, StoreFollowup>, operations: Record<string, StoreOperation> } & Record<string, unknown>} StoreDb
 * @typedef {{ projectSessionId: string, repo: string, pr: number, wakeOnMessages?: boolean }} CompletionTarget
 * @typedef {{ seq: number, snapshotFile: string, logFile: string }} CompactionStepInfo
 * @typedef {string|{ backend?: string, compactionThresholdBytes?: number, onCompactionStep?: (step: string, info: CompactionStepInfo) => void, cache?: boolean }} RunStoreOption
 * @typedef {{ directory: string, authorize: (projectSessionId: string) => void, actor: string|null|undefined, now: () => string, localNodeId: string|null, runStore?: RunStoreOption, onChange?: ChangeListener }} StoreCoreOptions
 * @typedef {{ directory: string, authorize: (projectSessionId: string) => void, actor: string|null|undefined, now: () => string, localNodeId: string|null, tx: (<T>(fn: (db: StoreDb) => { value: T, changed?: boolean }, alone?: boolean) => T), runOf: (db: StoreDb, id: string) => StoreRun, append: (db: StoreDb, run: StoreRun, view: { source: string } & Record<string, unknown>, receipt?: { binding: { adapter: string } }) => string, once: (<T>(db: StoreDb, id: string, method: string, operation: string|undefined, args: unknown, apply: () => { value: T, changed?: boolean }) => { value: T, changed?: boolean }), subscribe: (listener: ChangeListener) => () => void, runStoreSeq: () => number|null, peek: () => StoreDb }} StoreCore
 */

/** @type {Map<string, Set<ChangeListener>>} */
const changeListenersByDirectory = new Map();
/** @param {string} directory @returns {Set<ChangeListener>} */
function changeListenersFor(directory) {
  const key = path.resolve(directory);
  let listeners = changeListenersByDirectory.get(key);
  if (!listeners) {
    listeners = new Set();
    changeListenersByDirectory.set(key, listeners);
  }
  return listeners;
}
/** @param {string} directory @returns {void} */
function notifyRunsChanged(directory) {
  const listeners = changeListenersByDirectory.get(path.resolve(directory));
  if (!listeners) return;
  for (const listener of [...listeners]) {
    try { listener(); } catch { /* a listener must never break a committed tx */ }
  }
}

/** @param {StoreDb} db @param {string} projectSessionId @returns {StoreSetup|undefined} */
export function setupOf(db, projectSessionId) {
  const setup = recordOf(db.setups, projectSessionId);
  if (!setup) return undefined;
  const run = recordOf(db.runs, setup.runId);
  const event = recordOf(db.events, setup.eventId);
  if (run?.projectId !== projectSessionId || event?.runId !== setup.runId
      || event.view?.source !== 'system' || event.view?.kind !== 'project-ready') {
    throw fail('E_STATE', 'Invalid project setup binding.');
  }
  return setup;
}
/**
 * @param {StoreDb} db @param {StoreRun} run @param {string} eventId
 * @param {CompletionTarget|null|undefined} completionTarget @returns {boolean}
 */
export function queueDotMessage(db, run, eventId, completionTarget) {
  if (completionTarget?.wakeOnMessages !== true || completionTarget.projectSessionId !== run.projectId) return false;
  const { projectSessionId, repo, pr } = completionTarget;
  const id = hash(['dot-message', projectSessionId, run.id, eventId]);
  if (recordOf(db.followups, id)) return false; // Keep the original destination.
  db.followups[id] = { id, runId: run.id, projectSessionId, repo, pr, eventId };
  return true;
}

/** @param {StoreCoreOptions} options @returns {StoreCore} */
export function createStoreCore({ directory, authorize, actor, now, localNodeId, runStore, onChange }) {
  if (onChange !== undefined) {
    if (typeof onChange !== 'function') throw input();
    changeListenersFor(directory).add(onChange);
  }
  // Persistence backend (see runs/run-store.mjs for the contract): the file
  // backend is the default and byte-identical to the pre-log store; the log
  // backend is opt-in via the `runStore` factory option or SILKA_RUN_STORE=log.
  // Listeners fire from onCommit: after the lock is released and the durable
  // commit done, never on failed writes, never before commit.
  const store = createRunStore({
    directory,
    ...(runStore !== undefined ? { runStore } : {}),
    onCommit: () => notifyRunsChanged(directory),
  });
  /**
   * @template T
   * @param {(db: StoreDb) => { value: T, changed?: boolean }} fn
   * @param {boolean} [alone] run once and under the lock, because it also writes outside the store
   * @returns {T}
   */
  function tx(fn, alone = false) {
    return store.transact(fn, alone);
  }
  /** @param {StoreDb} db @param {string} id @returns {StoreRun} */
  function runOf(db, id) {
    assertUuid(id);
    const run = recordOf(db.runs, id);
    if (!run) throw unavailable();
    authorize(run.projectId);
    return run;
  }
  /**
   * @param {StoreDb} db @param {StoreRun} run @param {{ source: string } & Record<string, unknown>} view
   * @param {{ binding: { adapter: string } }|undefined} [receipt] @returns {string}
   */
  function append(db, run, view, receipt) {
    const eventId = randomUUID();
    db.events[eventId] = { runId: run.id, at: now(), actor: view.source === 'runtime' ? ((/** @type {{ binding: { adapter: string } }} */ (receipt)).binding.adapter === 'opencode' ? 'opencode' : 'rack') : actor, view: { eventId, ...view }, receipt };
    run.events.push(eventId);
    return eventId;
  }
  /**
   * @template T
   * @param {StoreDb} db
   * @param {string} id
   * @param {string} method
   * @param {string|undefined} operation
   * @param {unknown} args
   * @param {() => { value: T, changed?: boolean }} apply
   * @returns {{ value: T, changed?: boolean }}
   */
  function once(db, id, method, operation, args, apply) {
    if (operation === undefined) return apply();
    if (typeof operation !== 'string' || !token.test(operation)) throw input();
    const key = hash([actor, id, method, operation]), fingerprint = hash(args);
    const old = recordOf(db.operations, key);
    if (old) {
      if (old.fingerprint !== fingerprint) throw fail('E_CONFLICT', 'The operation already has different content.');
      return { value: /** @type {T} */ (old.value) };
    }
    const result = apply();
    db.operations[key] = { fingerprint, value: result.value };
    return result;
  }
  /** @param {ChangeListener} listener @returns {() => void} */
  function subscribe(listener) {
    if (typeof listener !== 'function') throw input();
    const listeners = changeListenersFor(directory);
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  }
  /** @returns {number|null} */
  function runStoreSeq() {
    return store.seq();
  }
  return { directory, authorize, actor, now, localNodeId, tx, runOf, append, once, subscribe, runStoreSeq, peek: store.peek };
}
