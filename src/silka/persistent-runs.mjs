import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { withFileLock } from './lock.mjs';
import { openCodeSessionId, openCodeMessageId } from './opencode-observer.mjs';
import { redactSecrets } from './redact.mjs';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const token = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/;
const session = /^[a-zA-Z0-9_-]{8,128}$/;
const terminal = new Set(['completed', 'failed', 'cancelled']);
const unavailable = () => fail('E_NOT_FOUND', 'Corrida no disponible.');
const fail = (code, message) => Object.assign(new Error(message), { code });
const input = () => fail('E_INPUT', 'Argumentos de la corrida inválidos.');
const integer = (n) => Number.isSafeInteger(n);
const hash = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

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
function save(file, data) {
  const tmp = file + '.' + randomUUID() + '.tmp';
  try {
    const fd = fs.openSync(tmp, 'wx', 0o600);
    try { fs.writeFileSync(fd, JSON.stringify(data)); fs.fsyncSync(fd); }
    finally { fs.closeSync(fd); }
    fs.renameSync(tmp, file);
  } finally { fs.rmSync(tmp, { force: true }); }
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

export function createPersistentRuns({ directory, authorize, observe, observeOpenCode, completionTarget, findRackSession, actor, now = () => new Date().toISOString() }) {
  const file = path.join(directory, 'runs.json');
  function tx(fn) {
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    return withFileLock(file + '.lock', () => {
      let db;
      try { db = JSON.parse(fs.readFileSync(file, 'utf8')); }
      catch (err) {
        if (err.code !== 'ENOENT') throw fail('E_STATE', 'El registro de corridas no es legible.');
        db = { version: 1, runs: {}, events: {}, attempts: {}, operations: {} };
      }
      if (db?.version !== 1 || ['runs', 'events', 'attempts', 'operations'].some((key) =>
        !db[key] || typeof db[key] !== 'object' || Array.isArray(db[key]))) {
        throw fail('E_STATE', 'El registro de corridas es inválido.');
      }
      if (!Object.hasOwn(db, 'followups')) db.followups = {};
      if (!db.followups || typeof db.followups !== 'object' || Array.isArray(db.followups)) {
        throw fail('E_STATE', 'Seguimiento de corridas inválido.');
      }
      const { value, changed } = fn(db);
      if (changed) save(file, db);
      return value;
    });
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
      if (old.fingerprint !== fingerprint) throw fail('E_CONFLICT', 'La operación ya tiene otro contenido.');
      return { value: old.value };
    }
    const result = apply();
    db.operations[key] = { fingerprint, value: result.value };
    return result;
  }
  function registerFollowup(runId, target) {
    if (!completionTarget) throw fail('E_POLICY', 'El perfil local no tiene destino de seguimiento.');
    const { projectSessionId, repo, pr } = completionTarget;
    return tx((db) => {
      const run = runOf(db, runId);
      if (run.projectId !== projectSessionId) throw unavailable();
      const id = hash([projectSessionId, target]);
      const row = recordOf(db.followups, id);
      if (row && (row.runId !== runId || row.repo !== repo || row.pr !== pr)) {
        throw fail('E_CONFLICT', 'El seguimiento ya está ligado a otra corrida o destino.');
      }
      if (row) return { value: { followupId: id } };
      db.followups[id] = { id, runId, projectSessionId, repo, pr, ...target };
      return { value: { followupId: id }, changed: true };
    });
  }
  return {
    reserveDelegation(runId, projectSessionId, idempotencyKey) {
      if (projectSessionId !== completionTarget?.projectSessionId) throw unavailable();
      if (typeof idempotencyKey !== 'string' || !/^[A-Za-z0-9_.:-]{1,128}$/.test(idempotencyKey)) throw input();
      return registerFollowup(runId, { idempotencyKey });
    },
    follow(args) {
      fields(args, ['runId', 'sessionId', 'messageId']);
      if (!observeOpenCode) throw fail('E_POLICY', 'La observación de OpenCode no está configurada.');
      const { runId, sessionId, messageId } = args;
      if (typeof sessionId !== 'string' || !openCodeSessionId.test(sessionId)
        || typeof messageId !== 'string' || !openCodeMessageId.test(messageId)) throw input();
      return registerFollowup(runId, { sessionId, messageId });
    },
    followups(args = {}) {
      fields(args, []);
      if (!completionTarget) throw fail('E_POLICY', 'El perfil local no tiene destino de seguimiento.');
      const { projectSessionId, repo, pr } = completionTarget;
      authorize(projectSessionId);
      const rows = tx((db) => ({ value: Object.values(db.followups).filter((row) =>
        row.projectSessionId === projectSessionId && row.repo === repo && row.pr === pr
        && (!row.eventId || completionTarget.wakeOnMessages === true)) }));
      const targets = rows.map(({ id, runId, idempotencyKey, sessionId, messageId, eventId }) => {
        if (eventId) return { id, runId, projectSessionId, eventId };
        const resolved = idempotencyKey ? findRackSession(projectSessionId, idempotencyKey, id) : sessionId;
        return { id, runId, projectSessionId, sessionId: resolved ?? null,
          ...(messageId ? { messageId } : { turn: 1 }) };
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
      return tx((db) => {
        const run = runOf(db, runId);
        if (replyTo !== undefined && recordOf(db.events, replyTo)?.runId !== runId) throw unavailable();
        return once(db, runId, 'send', operation, [text, to ?? null, replyTo ?? null], () => {
          const eventId = append(db, run, { source: 'participant', text: redactSecrets(text),
            ...(to ? { to } : {}), ...(replyTo ? { replyTo } : {}) });
          if (to === 'dot' && completionTarget?.wakeOnMessages === true && completionTarget.projectSessionId === run.projectId) {
            const { projectSessionId, repo, pr } = completionTarget;
            const id = hash(['dot-message', projectSessionId, runId, eventId]);
            db.followups[id] = { id, runId, projectSessionId, repo, pr, eventId };
          }
          return { value: { eventId }, changed: true };
        });
      });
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
        return { value: { eventId, state: 'found',
          ...(detail !== 'verification' ? { execution: receipt } : {}),
          ...(detail !== 'execution' ? { verification: { state: 'not_verified' } } : {}) } };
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
      const resultOf = (old) => ({ state: 'terminal', eventId: old.view.eventId, status: old.receipt.status ?? old.receipt.rackStatus });
      function binding(db) {
        const run = runOf(db, runId);
        if (run.projectId !== projectSessionId) throw unavailable();
        const attempt = recordOf(db.attempts, key);
        if (attempt && attempt.runId !== runId) throw fail('E_CONFLICT', 'Ese turno ya pertenece a otra corrida.');
        const old = attempt?.eventId && db.events[attempt.eventId];
        if (attempt?.eventId && !old) throw fail('E_STATE', 'El recibo de ese intento no es legible.');
        return { run, attempt, old };
      }
      const existing = tx((db) => ({ value: binding(db).old }));
      if (existing) return resultOf(existing);
      let observed, atTarget, exitCode = null;
      if (external) {
        if (!observeOpenCode) throw fail('E_POLICY', 'La observación de OpenCode no está configurada.');
        observed = await observeOpenCode(projectSessionId, sessionId, messageId);
        if (observed?.state !== 'pending' && (observed?.state !== 'terminal' || !terminal.has(observed.status))) {
          throw fail('E_STATUS', 'OpenCode no confirmó el turno.');
        }
        atTarget = true;
      } else {
        observed = await observe(projectSessionId, sessionId);
        if (observed?.sessionId !== sessionId || (observed.turn != null && (!integer(observed.turn) || observed.turn < 1))
            || (observed.turn ?? 1) > turn || ['unavailable', 'launch-unknown'].includes(observed.status)) {
          throw fail('E_STATUS', 'Silka no confirmó ese turno.');
        }
        atTarget = observed.turn === turn;
        const exit = observed.evidence?.observed?.exitCode;
        exitCode = integer(exit) ? exit : null;
      }
      const finished = atTarget && terminal.has(observed.status);
      const execution = exitCode === null ? 'terminal_unknown' : 'exited';
      return tx((db) => {
        const { run, attempt: bound, old } = binding(db);
        if (old) return { value: resultOf(old) };
        if (!atTarget) return { value: { state: 'pending' } };
        const attempt = bound ?? { runId, attemptId: randomUUID() };
        if (!finished) {
          if (!bound) db.attempts[key] = attempt;
          return { value: { state: 'pending' }, changed: !bound };
        }
        const receipt = {
          receiptId: randomUUID(), projectId: run.projectId, runId,
          taskId: hash(external ? ['opencode', projectSessionId, sessionId] : [projectSessionId, sessionId]), attemptId: attempt.attemptId,
          binding: external ? { adapter: 'opencode', sessionId, messageId } : { adapter: 'agent-rack', sessionId, turn },
          observedAt: now(), ...(external ? { status: observed.status } : { rackStatus: observed.status }), execution, exitCode,
        };
        const text = (external ? 'Estado terminal en OpenCode: ' : 'Estado terminal en Rack: ') + observed.status
          + (exitCode === null ? '; código de salida no confirmado.' : '; código de salida ' + exitCode + '.');
        const eventId = append(db, run, { source: 'runtime', text,
          receipt: { execution, exitCode, verification: 'not_verified' } }, receipt);
        db.attempts[key] = { ...attempt, eventId };
        return { value: { state: 'terminal', eventId, status: observed.status }, changed: true };
      });
    },
  };
}
