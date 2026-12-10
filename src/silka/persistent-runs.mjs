import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { withFileLock, writeDurableJson } from './lock.mjs';
import { openCodeSessionId, openCodeMessageId } from './opencode-observer.mjs';
import { redactSecrets } from './redact.mjs';
import { resolveTelemetryEmitter } from './telemetry.mjs';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const token = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/;
const session = /^[a-zA-Z0-9_-]{8,128}$/;
const sha256Hex = /^[0-9a-f]{64}$/;
const terminal = new Set(['completed', 'failed', 'cancelled']);
const unavailable = () => fail('E_NOT_FOUND', 'Run not available.');
const fail = (code, message) => Object.assign(new Error(message), { code });
const input = () => fail('E_INPUT', 'Invalid run arguments.');
const integer = (n) => Number.isSafeInteger(n);
const hash = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const variantKeyPattern = /^[A-Za-z0-9_.:-]{1,128}$/;

// Variant spawning (§7.6 smallest slice): N sibling follow-up rows for one
// checkpoint, keyed deterministically as baseKey + ':v' + index so a
// restarted supervisor re-derives identical followup ids and the delegation
// ledger returns the same sessions (no duplicate launches). The default
// baseKey mirrors the mission supervisor's checkpoint key.
export const variantBaseKey = (runId, checkpointIndex) => `mission:${runId}:cp:${checkpointIndex}`;
export const variantIdempotencyKey = (baseKey, index) => `${baseKey}:v${index}`;

function variantBudgetOf(budget) {
  if (budget === undefined) return {};
  if (!budget || typeof budget !== 'object' || Array.isArray(budget)
      || Object.keys(budget).some((key) => !['maxTurns', 'maxWallMs'].includes(key))) throw input();
  const normalized = {};
  for (const key of ['maxTurns', 'maxWallMs']) {
    if (budget[key] !== undefined) {
      if (!integer(budget[key]) || budget[key] < 1) throw input();
      normalized[key] = budget[key];
    }
  }
  return normalized;
}
const sameVariantBudget = (a, b) => JSON.stringify(a ?? {}) === JSON.stringify(b ?? {});

function fields(args, allow, required = allow) {
  if (!args || typeof args !== 'object' || Array.isArray(args)
      || Object.keys(args).some((key) => !allow.includes(key))
      || required.some((key) => !Object.hasOwn(args, key))) throw input();
}
function assertUuid(id) {
  if (typeof id !== 'string' || !uuid.test(id)) throw input();
}
function recordOf(table, key) {
  return Object.hasOwn(table, key) ? table[key] : undefined;
}
// Process-local change registry, keyed by resolved store directory: any
// instance in this process notifies every subscriber for the same directory.
// This is NOT a cross-process signal (see watch-wake.mjs for the fs.watch
// topology that covers the separate watcher/bridge processes). Listeners run
// synchronously after the file lock is released and after writeDurableJson
// has committed; a throwing listener never breaks the mutation.
const changeListenersByDirectory = new Map();
function changeListenersFor(directory) {
  const key = path.resolve(directory);
  let listeners = changeListenersByDirectory.get(key);
  if (!listeners) {
    listeners = new Set();
    changeListenersByDirectory.set(key, listeners);
  }
  return listeners;
}
function notifyRunsChanged(directory) {
  const listeners = changeListenersByDirectory.get(path.resolve(directory));
  if (!listeners) return;
  for (const listener of [...listeners]) {
    try { listener(); } catch { /* a listener must never break a committed tx */ }
  }
}

function position(after, id, count) {
  if (after === undefined) return 0;
  if (typeof after !== 'string' || after.length > 96) throw input();
  const value = Buffer.from(after, 'base64url').toString('utf8');
  const [bound, sequence] = value.split(':');
  const n = Number(sequence);
  if (bound !== id || !integer(n) || n < 0 || n > count
      || Buffer.from(id + ':' + n).toString('base64url') !== after) throw input();
  return n;
}

export function createPersistentRuns({ directory, authorize, observe, observeOpenCode, completionTarget, findRackSession, resumeWorker, actor, telemetry, onChange, now = () => new Date().toISOString() }) {
  // Opt-in injected sink (default shared no-op emitter: one enabled check per
  // instrumented step, no now()/I/O when unset). See telemetry.mjs.
  const emit = resolveTelemetryEmitter(telemetry, { now });
  const file = path.join(directory, 'runs.json');
  if (onChange !== undefined) {
    if (typeof onChange !== 'function') throw input();
    changeListenersFor(directory).add(onChange);
  }
  function tx(fn) {
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    let committed = false;
    const value = withFileLock(file + '.lock', () => {
      let db;
      try { db = JSON.parse(fs.readFileSync(file, 'utf8')); }
      catch (err) {
        if (err.code !== 'ENOENT') throw fail('E_STATE', 'The run store could not be read.');
        db = { version: 1, runs: {}, events: {}, attempts: {}, operations: {} };
      }
      if (db?.version !== 1 || ['runs', 'events', 'attempts', 'operations'].some((key) =>
        !db[key] || typeof db[key] !== 'object' || Array.isArray(db[key]))) {
        throw fail('E_STATE', 'The run store is invalid.');
      }
      if (!Object.hasOwn(db, 'followups')) db.followups = {};
      if (!db.followups || typeof db.followups !== 'object' || Array.isArray(db.followups)) {
        throw fail('E_STATE', 'Invalid run follow-up state.');
      }
      if (!Object.hasOwn(db, 'setups')) db.setups = {};
      if (!db.setups || typeof db.setups !== 'object' || Array.isArray(db.setups)) {
        throw fail('E_STATE', 'Invalid project setup state.');
      }
      if (!Object.hasOwn(db, 'variants')) db.variants = {};
      if (!db.variants || typeof db.variants !== 'object' || Array.isArray(db.variants)) {
        throw fail('E_STATE', 'Invalid run variant state.');
      }
      const { value, changed } = fn(db);
      if (changed) {
        writeDurableJson(file, db);
        committed = true;
      }
      return value;
    });
    // AFTER the lock is released and the durable write committed: never on
    // failed writes, never before commit. A listener may safely read the
    // store re-entrantly from here.
    if (committed) notifyRunsChanged(directory);
    return value;
  }
  function runOf(db, id) {
    assertUuid(id);
    const run = recordOf(db.runs, id);
    if (!run) throw unavailable();
    authorize(run.projectId);
    return run;
  }
  function append(db, run, view, receipt) {
    const eventId = randomUUID();
    db.events[eventId] = { runId: run.id, at: now(), actor: view.source === 'runtime' ? (receipt.binding.adapter === 'opencode' ? 'opencode' : 'rack') : actor, view: { eventId, ...view }, receipt };
    run.events.push(eventId);
    return eventId;
  }
  function once(db, id, method, operation, args, apply) {
    if (operation === undefined) return apply();
    if (typeof operation !== 'string' || !token.test(operation)) throw input();
    const key = hash([actor, id, method, operation]), fingerprint = hash(args);
    const old = recordOf(db.operations, key);
    if (old) {
      if (old.fingerprint !== fingerprint) throw fail('E_CONFLICT', 'The operation already has different content.');
      return { value: old.value };
    }
    const result = apply();
    db.operations[key] = { fingerprint, value: result.value };
    return result;
  }
  function setupOf(db, projectSessionId) {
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
  function queueDotMessage(db, run, eventId) {
    if (completionTarget?.wakeOnMessages !== true || completionTarget.projectSessionId !== run.projectId) return false;
    const { projectSessionId, repo, pr } = completionTarget;
    const id = hash(['dot-message', projectSessionId, run.id, eventId]);
    if (recordOf(db.followups, id)) return false; // Keep the original destination.
    db.followups[id] = { id, runId: run.id, projectSessionId, repo, pr, eventId };
    return true;
  }
  function registerFollowup(runId, target, event) {
    if (!completionTarget) throw fail('E_POLICY', 'The local profile has no follow-up target.');
    const { projectSessionId, repo, pr } = completionTarget;
    const startedAt = emit.enabled ? performance.now() : 0;
    let createdRow = false;
    const value = tx((db) => {
      const run = runOf(db, runId);
      if (run.projectId !== projectSessionId) throw unavailable();
      const id = hash([projectSessionId, target]);
      const row = recordOf(db.followups, id);
      if (row && (row.runId !== runId || row.repo !== repo || row.pr !== pr)) {
        throw fail('E_CONFLICT', 'The follow-up is already bound to another run or target.');
      }
      if (row) return { value: { followupId: id } };
      db.followups[id] = { id, runId, projectSessionId, repo, pr, ...target };
      createdRow = true;
      return { value: { followupId: id }, changed: true };
    });
    if (event && emit.enabled) {
      emit(event.name, { runId, projectSessionId, ...(event.sessionId ? { sessionId: event.sessionId } : {}),
        ...(event.turn != null ? { turn: event.turn } : {}), followupId: value.followupId,
        outcome: createdRow ? 'created' : 'reused',
        attributes: { created: createdRow, ...(event.messageId ? { messageId: event.messageId } : {}) } }, startedAt);
    }
    return value;
  }
  // Variant rows live in their own table keyed by followup id; the followup
  // row itself keeps the plain {idempotencyKey} target shape so the existing
  // delegation/followup machinery (expectedFollowupId, ledger adoption)
  // treats variants exactly like first delegations.
  function variantRowsOf(db, runId, checkpointIndex) {
    return Object.values(db.variants)
      .filter((row) => row.runId === runId && row.checkpointIndex === checkpointIndex)
      .sort((a, b) => a.index - b.index);
  }
  function variantSelectionOf(db, runId, checkpointIndex) {
    return recordOf(db.operations, hash(['variant-select', runId, checkpointIndex]))?.value ?? null;
  }
  return {
    // Process-local change subscription for this store directory (any
    // instance in this process writing commits notifies). Returns an
    // unsubscribe function. See watch-wake.mjs for cross-process wakeups.
    subscribe(listener) {
      if (typeof listener !== 'function') throw input();
      const listeners = changeListenersFor(directory);
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    setup(args) {
      fields(args, ['projectSessionId']);
      const { projectSessionId } = args;
      assertUuid(projectSessionId);
      authorize(projectSessionId);
      return tx((db) => {
        const old = setupOf(db, projectSessionId);
        if (old) {
          const queued = queueDotMessage(db, db.runs[old.runId], old.eventId);
          return { value: old, changed: queued };
        }
        const runId = randomUUID();
        const run = db.runs[runId] = { id: runId, projectId: projectSessionId, events: [] };
        const eventId = append(db, run, { source: 'system', kind: 'project-ready', to: 'dot',
          text: 'Persistent Runs is configured for this project.' });
        const setup = db.setups[projectSessionId] = { runId, eventId };
        queueDotMessage(db, run, eventId);
        return { value: setup, changed: true };
      });
    },
    findSetup(args) {
      fields(args, ['projectSessionId']);
      const { projectSessionId } = args;
      assertUuid(projectSessionId);
      authorize(projectSessionId);
      return tx((db) => ({ value: setupOf(db, projectSessionId) ?? null }));
    },
    reserveDelegation(runId, projectSessionId, idempotencyKey) {
      if (projectSessionId !== completionTarget?.projectSessionId) throw unavailable();
      if (typeof idempotencyKey !== 'string' || !/^[A-Za-z0-9_.:-]{1,128}$/.test(idempotencyKey)) throw input();
      return registerFollowup(runId, { idempotencyKey }, { name: 'run.delegation_reserved' });
    },
    // A send-turn reservation binds the exact turn the send will create.
    // The target shape carries sessionId+turn (plus the kind marker), so its
    // hash cannot collide with first-delegation ({idempotencyKey}) or
    // OpenCode ({sessionId, messageId}) rows; reserving the same
    // (run, session, turn) again returns the same row via registerFollowup.
    reserveSendTurn(runId, projectSessionId, sessionId, turn) {
      if (projectSessionId !== completionTarget?.projectSessionId) throw unavailable();
      if (typeof sessionId !== 'string' || !session.test(sessionId)
          || !integer(turn) || turn < 1) throw input();
      return registerFollowup(runId, { kind: 'send-turn', sessionId, turn },
        { name: 'run.send_turn_reserved', sessionId, turn });
    },
    // Reserve N sibling variant follow-ups for one checkpoint. Idempotent:
    // replaying with the same shape returns the same rows (created=false);
    // a different count/baseKey/budget for an already-spawned checkpoint is
    // E_CONFLICT. Session creation stays with the existing delegate path,
    // called once per variant idempotency key.
    spawnVariants(args) {
      fields(args, ['runId', 'projectSessionId', 'checkpointIndex', 'count', 'budget', 'baseKey'],
        ['runId', 'projectSessionId', 'checkpointIndex', 'count']);
      const { runId, projectSessionId, checkpointIndex, count } = args;
      assertUuid(runId);
      if (projectSessionId !== completionTarget?.projectSessionId) throw unavailable();
      if (!integer(checkpointIndex) || checkpointIndex < 0
          || !integer(count) || count < 2 || count > 8) throw input();
      const budget = variantBudgetOf(args.budget);
      const baseKey = args.baseKey ?? variantBaseKey(runId, checkpointIndex);
      if (typeof baseKey !== 'string' || !variantKeyPattern.test(baseKey)
          || variantIdempotencyKey(baseKey, 7).length > 128) throw input();
      const { repo, pr } = completionTarget;
      const startedAt = emit.enabled ? performance.now() : 0;
      const value = tx((db) => {
        const run = runOf(db, runId);
        if (run.projectId !== projectSessionId) throw unavailable();
        const existing = variantRowsOf(db, runId, checkpointIndex);
        if (existing.length) {
          const first = existing[0];
          if (first.count !== count || first.baseKey !== baseKey
              || !sameVariantBudget(first.budget, budget)) {
            throw fail('E_CONFLICT', 'This checkpoint already spawned variants with a different shape.');
          }
        }
        const alreadySpawned = existing.length === count;
        const variants = [];
        let anyCreated = false;
        for (let index = 0; index < count; index += 1) {
          const idempotencyKey = variantIdempotencyKey(baseKey, index);
          const followupId = hash([projectSessionId, { idempotencyKey }]);
          const followup = recordOf(db.followups, followupId);
          if (followup && (followup.runId !== runId || followup.repo !== repo || followup.pr !== pr)) {
            throw fail('E_CONFLICT', 'The variant follow-up is already bound to another run or target.');
          }
          let created = false;
          if (!followup) {
            db.followups[followupId] = { id: followupId, runId, projectSessionId, repo, pr, idempotencyKey };
            created = true;
          }
          const row = recordOf(db.variants, followupId);
          if (!row) {
            db.variants[followupId] = { id: followupId, runId, checkpointIndex, index, count,
              baseKey, idempotencyKey, projectSessionId, budget: { ...budget }, spawnedAt: now() };
            created = true;
          } else if (row.runId !== runId || row.checkpointIndex !== checkpointIndex || row.index !== index) {
            throw fail('E_CONFLICT', 'The variant follow-up is already bound to another checkpoint or index.');
          }
          anyCreated ||= created;
          variants.push({ index, idempotencyKey, followupId, created, budget: { ...budget },
            exhausted: Boolean(row?.exhaustedAt) });
        }
        return { value: { runId, checkpointIndex, count, baseKey, alreadySpawned, variants },
          changed: anyCreated };
      });
      const resolved = value.variants.map((variant) => ({
        ...variant,
        sessionId: findRackSession
          ? findRackSession(projectSessionId, variant.idempotencyKey, variant.followupId) ?? null
          : null,
      }));
      if (emit.enabled) {
        for (const variant of resolved) {
          emit('run.variant_spawned', { runId, projectSessionId,
            ...(variant.sessionId ? { sessionId: variant.sessionId } : {}),
            followupId: variant.followupId, outcome: variant.created ? 'created' : 'reused',
            attributes: { checkpointIndex, variantIndex: variant.index, variantCount: count,
              created: variant.created } }, startedAt);
        }
      }
      return { ...value, variants: resolved };
    },
    listVariants(args) {
      fields(args, ['runId', 'checkpointIndex']);
      const { runId, checkpointIndex } = args;
      assertUuid(runId);
      if (!integer(checkpointIndex) || checkpointIndex < 0) throw input();
      const { variants, selection } = tx((db) => {
        const run = runOf(db, runId);
        return { value: {
          variants: variantRowsOf(db, runId, checkpointIndex).map((row) => ({ ...row, budget: { ...row.budget } })),
          selection: variantSelectionOf(db, runId, checkpointIndex) ? { ...variantSelectionOf(db, runId, checkpointIndex) } : null,
        }, projectSessionId: run.projectId };
      });
      return {
        runId, checkpointIndex,
        variants: variants.map((row) => ({
          index: row.index, followupId: row.id, idempotencyKey: row.idempotencyKey,
          checkpointIndex: row.checkpointIndex, count: row.count, baseKey: row.baseKey,
          budget: row.budget, spawnedAt: row.spawnedAt,
          exhausted: Boolean(row.exhaustedAt),
          ...(row.exhaustedAt ? { exhaustedAt: row.exhaustedAt, exhaustReason: row.exhaustReason } : {}),
          sessionId: findRackSession
            ? findRackSession(row.projectSessionId, row.idempotencyKey, row.id) ?? null
            : null,
        })),
        selection,
      };
    },
    // Authoritative budget claim: recorded only when the observed counts
    // actually exceed the stored budget (turns first, then wall-clock).
    // Idempotent: replaying returns the stored marking; within budget is a
    // no-op that records nothing. First marking emits run.variant_exhausted.
    markVariantExhausted(args) {
      fields(args, ['runId', 'projectSessionId', 'checkpointIndex', 'index', 'turnCount', 'wallMs'],
        ['runId', 'projectSessionId', 'checkpointIndex', 'index']);
      const { runId, projectSessionId, checkpointIndex, index, turnCount, wallMs } = args;
      assertUuid(runId);
      if (projectSessionId !== completionTarget?.projectSessionId) throw unavailable();
      if (!integer(checkpointIndex) || checkpointIndex < 0
          || !integer(index) || index < 0 || index > 7
          || (turnCount !== undefined && (!integer(turnCount) || turnCount < 0))
          || (wallMs !== undefined && (!integer(wallMs) || wallMs < 0))) throw input();
      const startedAt = emit.enabled ? performance.now() : 0;
      let marking;
      const value = tx((db) => {
        const run = runOf(db, runId);
        if (run.projectId !== projectSessionId) throw unavailable();
        const row = variantRowsOf(db, runId, checkpointIndex).find((r) => r.index === index);
        if (!row) throw unavailable();
        if (row.exhaustedAt) {
          return { value: { exhausted: true, alreadyExhausted: true, index, checkpointIndex,
            exhaustReason: row.exhaustReason } };
        }
        const budget = row.budget ?? {};
        const reason = budget.maxTurns != null && turnCount != null && turnCount > budget.maxTurns
          ? 'turns'
          : budget.maxWallMs != null && wallMs != null && wallMs > budget.maxWallMs ? 'wall-clock' : null;
        if (!reason) return { value: { exhausted: false, alreadyExhausted: false, index, checkpointIndex } };
        row.exhaustedAt = now();
        row.exhaustReason = reason;
        if (turnCount != null) row.exhaustedTurnCount = turnCount;
        if (wallMs != null) row.exhaustedWallMs = wallMs;
        marking = { followupId: row.id, reason };
        return { value: { exhausted: true, alreadyExhausted: false, index, checkpointIndex,
          exhaustReason: reason,
          ...(turnCount != null ? { turnCount } : {}), ...(wallMs != null ? { wallMs } : {}) },
          changed: true };
      });
      if (emit.enabled && marking) {
        emit('run.variant_exhausted', { runId, projectSessionId, followupId: marking.followupId,
          outcome: 'exhausted',
          attributes: { checkpointIndex, variantIndex: index, exhaustReason: marking.reason,
            ...(turnCount != null ? { turnCount } : {}), ...(wallMs != null ? { wallMs } : {}) } }, startedAt);
      }
      return value;
    },
    // Send guard threaded into delegation.send: only tracked variant
    // follow-ups are checked; every other session (followupId undefined or a
    // plain delegation/send-turn row) passes untouched.
    assertVariantSendable(followupId) {
      if (typeof followupId !== 'string') return true;
      return tx((db) => {
        const row = recordOf(db.variants, followupId);
        if (row?.exhaustedAt) {
          throw fail('E_BUDGET_EXHAUSTED', 'This variant exhausted its budget and cannot receive further turns.');
        }
        return { value: true };
      });
    },
    // One-time winner claim (operations-table pattern of acceptDecision):
    // key hash(['variant-select', runId, checkpointIndex]); identical replay
    // returns the same winner, a different winner is E_CONFLICT, and an
    // exhausted variant can never be selected. Emits only on first claim.
    selectVariant(args) {
      fields(args, ['runId', 'projectSessionId', 'checkpointIndex', 'winnerIndex']);
      const { runId, projectSessionId, checkpointIndex, winnerIndex } = args;
      assertUuid(runId);
      if (projectSessionId !== completionTarget?.projectSessionId) throw unavailable();
      if (!integer(checkpointIndex) || checkpointIndex < 0
          || !integer(winnerIndex) || winnerIndex < 0 || winnerIndex > 7) throw input();
      const startedAt = emit.enabled ? performance.now() : 0;
      let claimed;
      const value = tx((db) => {
        const run = runOf(db, runId);
        if (run.projectId !== projectSessionId) throw unavailable();
        const rows = variantRowsOf(db, runId, checkpointIndex);
        if (!rows.length) throw unavailable();
        const winner = rows.find((r) => r.index === winnerIndex);
        if (!winner) throw input();
        if (winner.exhaustedAt) {
          throw fail('E_BUDGET_EXHAUSTED', 'An exhausted variant cannot be selected.');
        }
        const key = hash(['variant-select', runId, checkpointIndex]);
        const fingerprint = hash([winnerIndex, winner.id]);
        const old = recordOf(db.operations, key);
        if (old) {
          if (old.fingerprint !== fingerprint) {
            throw fail('E_CONFLICT', 'A different variant was already selected for this checkpoint.');
          }
          return { value: { ...old.value, alreadySelected: true } };
        }
        const selection = { winnerIndex, followupId: winner.id, checkpointIndex, selectedAt: now() };
        db.operations[key] = { fingerprint, value: selection };
        claimed = selection;
        return { value: { ...selection, alreadySelected: false }, changed: true };
      });
      if (emit.enabled && claimed) {
        emit('run.variant_selected', { runId, projectSessionId, followupId: claimed.followupId,
          outcome: 'selected',
          attributes: { checkpointIndex, winnerIndex, created: true } }, startedAt);
      }
      return value;
    },
    follow(args) {
      fields(args, ['runId', 'sessionId', 'messageId']);
      if (!observeOpenCode) throw fail('E_POLICY', 'OpenCode observation is not configured.');
      const { runId, sessionId, messageId } = args;
      if (typeof sessionId !== 'string' || !openCodeSessionId.test(sessionId)
        || typeof messageId !== 'string' || !openCodeMessageId.test(messageId)) throw input();
      return registerFollowup(runId, { sessionId, messageId },
        { name: 'run.followup_registered', sessionId, messageId });
    },
    followups(args = {}) {
      fields(args, []);
      if (!completionTarget) throw fail('E_POLICY', 'The local profile has no follow-up target.');
      const { projectSessionId, repo, pr } = completionTarget;
      authorize(projectSessionId);
      const rows = tx((db) => ({ value: Object.values(db.followups).filter((row) =>
        row.projectSessionId === projectSessionId && row.repo === repo && row.pr === pr
        && (!row.eventId || completionTarget.wakeOnMessages === true)) }));
      const targets = rows.map(({ id, runId, idempotencyKey, sessionId, messageId, turn, eventId }) => {
        if (eventId) return { id, runId, projectSessionId, eventId };
        const resolved = idempotencyKey ? findRackSession(projectSessionId, idempotencyKey, id) : sessionId;
        return { id, runId, projectSessionId, sessionId: resolved ?? null,
          ...(messageId ? { messageId } : { turn: turn ?? 1 }) };
      });
      return { target: completionTarget, targets };
    },
    open(args, operation) {
      fields(args, ['projectSessionId']);
      const { projectSessionId } = args;
      assertUuid(projectSessionId);
      authorize(projectSessionId);
      return tx((db) => once(db, projectSessionId, 'open', operation, [], () => {
        const runId = randomUUID();
        db.runs[runId] = { id: runId, projectId: projectSessionId, events: [] };
        return { value: { runId }, changed: true };
      }));
    },
    inbox(args) {
      fields(args, ['runId', 'after', 'limit'], ['runId']);
      const { runId, after, limit = 12 } = args;
      if (!integer(limit) || limit < 1) throw input();
      return tx((db) => {
        const run = runOf(db, runId);
        const from = position(after, run.id, run.events.length);
        const end = Math.min(run.events.length, from + Math.min(limit, 100));
        return { value: {
          items: run.events.slice(from, end).map((key) => db.events[key].view),
          nextCursor: Buffer.from(run.id + ':' + end).toString('base64url'),
          hasMore: end < run.events.length,
        } };
      });
    },
    send(args, operation) {
      fields(args, ['runId', 'text', 'to', 'replyTo'], ['runId', 'text']);
      const { runId, text, to, replyTo } = args;
      if (typeof text !== 'string' || !text.trim() || text.length > 12000
          || (to !== undefined && (typeof to !== 'string' || !token.test(to)))) throw input();
      if (replyTo !== undefined) assertUuid(replyTo);
      const startedAt = emit.enabled ? performance.now() : 0;
      let sentEventId;
      let sentProjectId;
      const value = tx((db) => {
        const run = runOf(db, runId);
        sentProjectId = run.projectId;
        if (replyTo !== undefined && recordOf(db.events, replyTo)?.runId !== runId) throw unavailable();
        return once(db, runId, 'send', operation, [text, to ?? null, replyTo ?? null], () => {
          const eventId = append(db, run, { source: 'participant', text: redactSecrets(text),
            ...(to ? { to } : {}), ...(replyTo ? { replyTo } : {}) });
          sentEventId = eventId;
          if (to === 'dot') queueDotMessage(db, run, eventId);
          return { value: { eventId }, changed: true };
        });
      });
      if (emit.enabled) {
        emit('run.sent', { runId, projectSessionId: sentProjectId,
          eventId: sentEventId ?? value.eventId, outcome: sentEventId ? 'created' : 'replayed',
          attributes: { created: Boolean(sentEventId) } }, startedAt);
      }
      return value;
    },
    // One-time decision gate: a coordinator decision binds to one exact
    // runtime receipt. The intrinsic key hash([runId, eventId]) in the
    // operations table (the replyWorker pattern) makes acceptance one-time
    // with or without a client operation id: an identical replay returns the
    // stored acceptance, a different payload is E_CONFLICT. Acceptance is
    // coordinator-side, so nothing is queued for Dot (queued stays false).
    acceptDecision(args, operation) {
      fields(args, ['runId', 'eventId', 'commentId', 'draftSha256', 'criterion', 'rationale', 'reference', 'verification'],
        ['runId', 'eventId', 'commentId', 'draftSha256', 'criterion']);
      const { runId, eventId, commentId, draftSha256, criterion, rationale, reference, verification } = args;
      assertUuid(runId);
      assertUuid(eventId);
      if (!integer(commentId) || commentId < 1
          || typeof draftSha256 !== 'string' || !sha256Hex.test(draftSha256)
          || operation !== undefined && (typeof operation !== 'string' || !token.test(operation))) throw input();
      for (const value of [criterion, rationale, reference, verification]) {
        if (value !== undefined && (typeof value !== 'string' || !value.trim() || value.length > 12000)) throw input();
      }
      const stored = {
        criterion: redactSecrets(criterion),
        ...(rationale !== undefined ? { rationale: redactSecrets(rationale) } : {}),
        ...(reference !== undefined ? { reference: redactSecrets(reference) } : {}),
        ...(verification !== undefined ? { verification: redactSecrets(verification) } : {}),
      };
      const startedAt = emit.enabled ? performance.now() : 0;
      let acceptance;
      const value = tx((db) => {
        const run = runOf(db, runId);
        const target = recordOf(db.events, eventId);
        if (!target || target.runId !== runId || target.view?.source !== 'runtime' || !target.receipt) throw unavailable();
        const key = hash(['decision-accept', runId, eventId]);
        const fingerprint = hash([commentId, draftSha256, stored.criterion,
          stored.rationale ?? null, stored.reference ?? null, stored.verification ?? null]);
        const old = recordOf(db.operations, key);
        if (old) {
          if (old.fingerprint !== fingerprint) {
            throw fail('E_CONFLICT', 'This receipt already has a different accepted decision.');
          }
          acceptance = { eventId: old.value.eventId, projectSessionId: run.projectId, created: false };
          return { value: { ...old.value, alreadyAccepted: true } };
        }
        const decision = { commentId, draftSha256, ...stored, acceptedAt: now() };
        const acceptanceEventId = append(db, run, { source: 'participant', to: 'coordinator',
          replyTo: eventId, text: stored.criterion, decision });
        const accepted = { eventId: acceptanceEventId, accepted: true, alreadyAccepted: false, queued: false };
        db.operations[key] = { fingerprint, value: accepted };
        acceptance = { eventId: acceptanceEventId, projectSessionId: run.projectId, created: true };
        return { value: accepted, changed: true };
      });
      if (emit.enabled && acceptance) {
        emit(acceptance.created ? 'run.decision_accepted' : 'run.decision_replayed',
          { runId, projectSessionId: acceptance.projectSessionId, eventId: acceptance.eventId,
            outcome: acceptance.created ? 'accepted' : 'replayed',
            attributes: { receiptEventId: eventId, commentId, created: acceptance.created } }, startedAt);
      }
      return value;
    },
    async replyWorker(args) {
      fields(args, ['eventId', 'text']);
      const { eventId } = args;
      assertUuid(eventId);
      if (typeof args.text !== 'string' || !args.text.trim() || args.text.length > 12000) throw input();
      const text = redactSecrets(args.text);
      const startedAt = emit.enabled ? performance.now() : 0;
      let replyInfo;
      const finish = (value, outcome) => {
        if (emit.enabled && replyInfo) {
          emit('run.reply_dispatched', { runId: replyInfo.runId, projectSessionId: replyInfo.projectSessionId,
            sessionId: replyInfo.sessionId, turn: replyInfo.turn, eventId: value.eventId, outcome,
            attributes: { state: value.state } }, startedAt);
        }
        return value;
      };
      const claim = tx((db) => {
        const question = recordOf(db.events, eventId);
        if (question?.view.source !== 'participant' || question.view.to !== 'dot') throw unavailable();
        const run = runOf(db, question.runId);
        const origin = recordOf(db.events, question.view.replyTo);
        const receipt = origin?.receipt;
        if (origin?.runId !== run.id || receipt?.binding?.adapter !== 'agent-rack'
            || receipt.rackStatus !== 'completed' || receipt.exitCode !== 0 || !resumeWorker) throw unavailable();
        const { sessionId, turn } = receipt.binding;
        // Exhausted variants receive no further turns (delegation.send has
        // the same guard for direct sends; this covers the reply path).
        const exhaustedVariant = Object.values(db.variants).find((row) => row.runId === run.id
          && row.exhaustedAt && findRackSession?.(run.projectId, row.idempotencyKey, row.id) === sessionId);
        if (exhaustedVariant) {
          throw fail('E_BUDGET_EXHAUSTED', 'This variant exhausted its budget and cannot receive further turns.');
        }
        if (emit.enabled) replyInfo = { runId: run.id, projectSessionId: run.projectId, sessionId, turn };
        const key = hash(['worker-reply', origin.view.eventId]);
        const fingerprint = hash([eventId, text]);
        const old = recordOf(db.operations, key);
        if (old) {
          if (old.fingerprint !== fingerprint) throw fail('E_CONFLICT', 'This turn already has a different reply.');
          return { value: { result: old.value } };
        }
        const answer = append(db, run, { source: 'participant', text, to: 'worker', replyTo: eventId });
        const result = { eventId: answer, state: 'dispatch_unknown' };
        db.operations[key] = { fingerprint, value: result };
        return { value: { key, projectId: run.projectId, runId: run.id, sessionId, turn, result }, changed: true };
      });
      if (!claim.key) return finish(claim.result, 'replayed');
      // Never resend an ambiguous request: the hub may already have accepted it.
      try {
        const result = await resumeWorker(claim.projectId, claim.sessionId, claim.turn, text, claim.runId);
        if (result?.accepted !== true || result.sessionId !== claim.sessionId) {
          return finish(claim.result, claim.result.state);
        }
      } catch (err) {
        // This specific error is raised before dispatch by the existing send path.
        if (err?.code !== 'E_STALE_TURN') return finish(claim.result, claim.result.state);
        return finish(tx((db) => {
          const value = { ...claim.result, state: 'stale' };
          db.operations[claim.key].value = value;
          return { value, changed: true };
        }), 'stale');
      }
      return finish(tx((db) => {
        const value = { ...claim.result, state: 'sent' };
        db.operations[claim.key].value = value;
        return { value, changed: true };
      }), 'sent');
    },
    evidence(args) {
      fields(args, ['eventId', 'detail'], ['eventId']);
      const { eventId, detail = 'both' } = args;
      assertUuid(eventId);
      if (!['execution', 'verification', 'both'].includes(detail)) throw input();
      return tx((db) => {
        const event = recordOf(db.events, eventId);
        const none = { value: { state: 'unavailable', eventId } };
        if (!event) return none;
        try { runOf(db, event.runId); }
        catch (err) { if (['E_NOT_FOUND', 'E_SCOPE'].includes(err.code)) return none; throw err; }
        if (!event.receipt) return none;
        const { receipt } = event;
        // Additive only: surface a decision accepted for this exact receipt.
        const accepted = recordOf(db.operations, hash(['decision-accept', event.runId, eventId]));
        const acceptance = accepted?.value?.eventId && recordOf(db.events, accepted.value.eventId);
        const decision = acceptance?.runId === event.runId && acceptance.view?.decision
          && acceptance.view.replyTo === eventId
          ? { state: 'accepted', eventId: acceptance.view.eventId, ...acceptance.view.decision } : undefined;
        return { value: { eventId, state: 'found',
          ...(detail !== 'verification' ? { execution: receipt } : {}),
          ...(detail !== 'execution' ? { verification: { state: 'not_verified' } } : {}),
          ...(decision ? { decision } : {}) } };
      });
    },
    async observe(args) {
      fields(args, ['runId', 'projectSessionId', 'sessionId', 'turn', 'messageId'], ['runId', 'projectSessionId', 'sessionId']);
      const { runId, projectSessionId, sessionId, turn, messageId } = args;
      assertUuid(projectSessionId);
      const external = Object.hasOwn(args, 'messageId');
      if (typeof sessionId !== 'string' || (external
        ? !openCodeSessionId.test(sessionId) || typeof messageId !== 'string' || !openCodeMessageId.test(messageId) || Object.hasOwn(args, 'turn')
        : !session.test(sessionId) || !integer(turn) || turn < 1)) throw input();
      const key = hash(external ? ['opencode', projectSessionId, sessionId, messageId] : [projectSessionId, sessionId, turn]);
      // A nonzero exit over a completed Rack claim is a failure, whatever Rack
      // reported. Older receipts without a status normalize the same way here.
      const statusOf = (receipt) => receipt.status
        ?? (receipt.rackStatus === 'completed' && integer(receipt.exitCode) && receipt.exitCode !== 0 ? 'failed' : receipt.rackStatus);
      const resultOf = (old) => ({ state: 'terminal', eventId: old.view.eventId, status: statusOf(old.receipt) });
      function binding(db) {
        const run = runOf(db, runId);
        if (run.projectId !== projectSessionId) throw unavailable();
        const attempt = recordOf(db.attempts, key);
        if (attempt && attempt.runId !== runId) throw fail('E_CONFLICT', 'That turn already belongs to another run.');
        const old = attempt?.eventId && db.events[attempt.eventId];
        if (attempt?.eventId && !old) throw fail('E_STATE', 'The receipt for that attempt could not be read.');
        return { run, attempt, old };
      }
      const startedAt = emit.enabled ? performance.now() : 0;
      const existing = tx((db) => ({ value: binding(db).old }));
      if (existing) {
        if (emit.enabled) {
          emit('run.observe_terminal', { runId, projectSessionId, sessionId, ...(external ? {} : { turn }),
            eventId: existing.view.eventId, outcome: 'replayed',
            attributes: { ...(external ? { messageId } : {}), status: statusOf(existing.receipt),
              execution: existing.receipt.execution, exitCode: existing.receipt.exitCode } }, startedAt);
        }
        return resultOf(existing);
      }
      let observed, atTarget, exitCode = null;
      if (external) {
        if (!observeOpenCode) throw fail('E_POLICY', 'OpenCode observation is not configured.');
        observed = await observeOpenCode(projectSessionId, sessionId, messageId);
        if (observed?.state !== 'pending' && (observed?.state !== 'terminal' || !terminal.has(observed.status))) {
          throw fail('E_STATUS', 'OpenCode did not confirm the turn.');
        }
        atTarget = true;
      } else {
        observed = await observe(projectSessionId, sessionId);
        if (observed?.sessionId === sessionId && observed.status === 'interrupted') {
          throw fail('E_LAUNCH_INTERRUPTED', 'The launch receipt survived, but completion is unverified. Review the worktree before starting new work.');
        }
        if (observed?.sessionId !== sessionId || (observed.turn != null && (!integer(observed.turn) || observed.turn < 1))
            || (observed.turn ?? 1) > turn || ['unavailable', 'launch-unknown'].includes(observed.status)) {
          throw fail('E_STATUS', 'Silka did not confirm that turn.');
        }
        atTarget = observed.turn === turn;
        const exit = observed.evidence?.observed?.exitCode;
        exitCode = integer(exit) ? exit : null;
      }
      const finished = atTarget && terminal.has(observed.status);
      const effective = observed.status === 'completed' && exitCode !== null && exitCode !== 0 ? 'failed' : observed.status;
      const execution = exitCode === null ? 'terminal_unknown' : 'exited';
      let observedOutcome;
      const value = tx((db) => {
        const { run, attempt: bound, old } = binding(db);
        if (old) {
          if (emit.enabled) {
            observedOutcome = { kind: 'replayed', eventId: old.view.eventId, status: statusOf(old.receipt),
              execution: old.receipt.execution, exitCode: old.receipt.exitCode };
          }
          return { value: resultOf(old) };
        }
        if (!atTarget) {
          if (emit.enabled) observedOutcome = { kind: 'pending' };
          return { value: { state: 'pending' } };
        }
        const attempt = bound ?? { runId, attemptId: randomUUID() };
        if (!finished) {
          if (!bound) db.attempts[key] = attempt;
          if (emit.enabled) observedOutcome = { kind: 'pending' };
          return { value: { state: 'pending' }, changed: !bound };
        }
        const receipt = {
          receiptId: randomUUID(), projectId: run.projectId, runId,
          taskId: hash(external ? ['opencode', projectSessionId, sessionId] : [projectSessionId, sessionId]), attemptId: attempt.attemptId,
          binding: external ? { adapter: 'opencode', sessionId, messageId } : { adapter: 'agent-rack', sessionId, turn },
          observedAt: now(), status: effective, ...(external ? {} : { rackStatus: observed.status }), execution, exitCode,
        };
        const text = (external ? 'Terminal status in OpenCode: ' : 'Terminal status in Rack: ') + effective
          + (effective !== observed.status ? ' (reported ' + observed.status + ')' : '')
          + (exitCode === null ? '; exit code not confirmed.' : '; exit code ' + exitCode + '.');
        const eventId = append(db, run, { source: 'runtime', text,
          receipt: { execution, exitCode, verification: 'not_verified' } }, receipt);
        db.attempts[key] = { ...attempt, eventId };
        if (emit.enabled) observedOutcome = { kind: 'terminal', eventId, status: effective, execution, exitCode };
        return { value: { state: 'terminal', eventId, status: effective }, changed: true };
      });
      if (emit.enabled && observedOutcome) {
        if (observedOutcome.kind === 'pending') {
          emit('run.observe_pending', { runId, projectSessionId, sessionId, ...(external ? {} : { turn }),
            outcome: 'pending', attributes: { ...(external ? { messageId } : {}) } }, startedAt);
        } else {
          emit('run.observe_terminal', { runId, projectSessionId, sessionId, ...(external ? {} : { turn }),
            eventId: observedOutcome.eventId, outcome: observedOutcome.kind,
            attributes: { ...(external ? { messageId } : {}), status: observedOutcome.status,
              execution: observedOutcome.execution, exitCode: observedOutcome.exitCode } }, startedAt);
        }
      }
      return value;
    },
  };
}
