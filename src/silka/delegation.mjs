import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { withFileLock, writeAtomic } from './lock.mjs';
import { redactSecrets } from './redact.mjs';

const aliasPattern = /^[a-z][a-z0-9-]{0,63}$/;
const idPattern = /^[A-Za-z0-9_-]{8,128}$/;
const keyPattern = /^[A-Za-z0-9_.:-]{1,128}$/;
const roles = Object.freeze({ plan: 'planificar', implement: 'implementar', review: 'revisar' });
const accessModes = ['read-only', 'workspace-write'];
const terminal = new Set(['completed', 'failed', 'cancelled']);
const format = 'Devolvé solo JSON: {"summary":"breve","files":["ruta relativa"],"tests":["prueba y resultado"],"blockers":["bloqueo"]}. No incluyás texto de archivos, credenciales ni rutas absolutas. No hagás push ni merge.';
const fail = (code, message) => Object.assign(new Error(message), { code });
const digest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const safeText = (value, size) => typeof value === 'string' ? redactSecrets(value).replace(/[\u0000-\u001f]+/g, ' ').trim().slice(0, size) : '';

function assertFields(raw, keys) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || Object.keys(raw).some((key) => !keys.includes(key))) {
    throw fail('E_INPUT', 'Campos no válidos para esta operación.');
  }
}

function promptText(text, max) {
  if (typeof text !== 'string' || !text.trim() || text.length > max || redactSecrets(text) !== text) {
    throw fail('E_INPUT', 'Texto vacío, demasiado largo o con una posible credencial.');
  }
  return text.trim();
}

function request(raw) {
  assertFields(raw, ['workspace', 'role', 'task', 'access', 'acceptance', 'idempotencyKey']);
  if (typeof raw.workspace !== 'string' || !aliasPattern.test(raw.workspace)
    || !Object.hasOwn(roles, raw.role) || !accessModes.includes(raw.access)
    || typeof raw.idempotencyKey !== 'string' || !keyPattern.test(raw.idempotencyKey)
    || (raw.role === 'review' && raw.access !== 'read-only')) {
    throw fail('E_INPUT', 'Especificá un alias, rol, acceso compatible y clave de idempotencia válidos.');
  }
  return { workspace: raw.workspace, role: raw.role, access: raw.access, task: promptText(raw.task, 12000),
    acceptance: promptText(raw.acceptance, 3000), idempotencyKey: raw.idempotencyKey };
}

function readLedger(file) {
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (data.version !== 1 || !data.entries || Array.isArray(data.entries) || typeof data.entries !== 'object') {
      throw fail('E_STATE', 'El registro de delegación no es válido.');
    }
    return data;
  } catch (error) {
    if (error.code === 'ENOENT') return { version: 1, entries: {} };
    throw error;
  }
}

function parseResult(text) {
  const raw = typeof text === 'string' ? text.split(/\n\n### Tool Calls Executed \(\d+\):/)[0].trim().slice(0, 18000) : '';
  const candidates = [raw, ...raw.split(/\n\n/).reverse()];
  let parsed;
  for (const candidate of candidates) {
    try {
      const value = JSON.parse(candidate.replace(/^```(?:json)?\s*|\s*```$/gi, ''));
      if (typeof value?.summary === 'string') { parsed = value; break; }
    } catch { /* the final turn may have returned plain text */ }
  }
  const array = (value, max) => Array.isArray(value) ? value.slice(0, 12).map((item) => safeText(item, max)).filter(Boolean) : [];
  return {
    summary: safeText(parsed?.summary ?? raw, 1200),
    files: array(parsed?.files, 200).filter((file) => !path.posix.isAbsolute(file) && !path.win32.isAbsolute(file)
      && !file.includes(':') && !file.split(/[\\/]+/).some((part) => part === '..' || part === '.git')),
    tests: array(parsed?.tests, 300),
    blockers: array(parsed?.blockers, 300),
    structured: typeof parsed?.summary === 'string' && ['files', 'tests', 'blockers'].every((key) => Array.isArray(parsed[key])),
  };
}

export function createDelegation({ file, resolveWorkspace, selectAgent, callHub, stamp, prepareTask, taskChanges, validateTask }) {
  const inflight = new Map();
  const ledger = (change) => {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    return withFileLock(file + '.lock', () => {
      const state = readLedger(file);
      const result = change(state.entries);
      if (result.write) writeAtomic(file, JSON.stringify(state) + '\n');
      return result.value;
    });
  };

  function sessionId(args, fields) {
    assertFields(args, fields);
    const id = args.sessionId;
    if (typeof id !== 'string' || !idPattern.test(id)) throw fail('E_INPUT', 'sessionId completo requerido.');
    const entry = ledger((entries) => ({ value: Object.values(entries).find((item) => item.sessionId === id) }));
    if (!entry) throw fail('E_NOT_FOUND', 'La sesión no pertenece a este conector.');
    if (resolveWorkspace(entry.workspace) !== entry.root) throw fail('E_SCOPE', 'El workspace de esta sesión cambió.');
    return entry;
  }

  async function lookup(id) {
    try {
      const info = await callHub('agent_session_status', { sessionId: id });
      if (info?.sessionId !== id || typeof info.status !== 'string') throw fail('E_HUB', 'Respuesta de estado inesperada.');
      return info;
    } catch (error) {
      if (error.code === 'E_EXPIRED') return { sessionId: id, status: 'unavailable' };
      throw error;
    }
  }

  async function start(spec, key) {
    const root = resolveWorkspace(spec.workspace);
    const fingerprint = digest([spec, root]);
    const reserved = ledger((entries) => {
      if (entries[key]) return { value: { entry: entries[key], created: false } };
      const selected = selectAgent(root, roles[spec.role], spec.access);
      const entry = { fingerprint, workspace: spec.workspace, root, agent: selected.agent, model: selected.model,
        status: 'launch-unknown' };
      entries[key] = entry;
      return { value: { entry, created: true }, write: true };
    });
    if (reserved.entry.fingerprint !== fingerprint) throw fail('E_CONFLICT', 'La misma clave ya corresponde a otra tarea o workspace.');
    if (!reserved.created) {
      const { sessionId, agent } = reserved.entry;
      if (!sessionId) throw fail('E_LAUNCH_UNKNOWN', 'El lanzamiento anterior no está confirmado. No se reenvió.');
      const info = await lookup(sessionId);
      return { sessionId, status: info.status, agent, reused: true };
    }

    let metadata = {};
    if (prepareTask) {
      try {
        metadata = prepareTask(key);
        if (validateTask && !validateTask(metadata)) throw new Error('Invalid worktree');
        ledger((entries) => {
          entries[key] = { ...reserved.entry, ...metadata };
          return { write: true };
        });
      } catch {
        throw fail('E_WORKTREE', 'No se pudo preparar el worktree. No se envió ninguna tarea al agente.');
      }
    }
    let info;
    try {
      info = await callHub('agent_session_create', {
        agent: reserved.entry.agent, model: reserved.entry.model, mode: spec.access, workspace: metadata.worktreePath ?? root,
        prompt: stamp('Tarea:\n' + spec.task + '\n\nCriterio de aceptación:\n' + spec.acceptance + '\n\n' + format),
      });
      if (!idPattern.test(info?.sessionId ?? '') || info.agentId !== reserved.entry.agent) throw new Error('Invalid launch response');
      ledger((entries) => {
        entries[key] = { ...reserved.entry, ...metadata, sessionId: info.sessionId, status: info.status };
        return { write: true };
      });
    } catch {
      // The hub may already have accepted the call. Never auto-retry an ambiguous launch.
      throw fail('E_LAUNCH_UNKNOWN', 'No se pudo confirmar el lanzamiento. No se reenviará con esta clave.');
    }
    return { sessionId: info.sessionId, status: info.status || 'queued', agent: reserved.entry.agent, reused: false };
  }

  return {
    async listTasks() {
      const rows = ledger((entries) => ({ value: Object.values(entries).reverse() }));
      const tasks = await Promise.all(rows.slice(0, 30).map(async (row) => {
        let status = row.sessionId ? 'unknown' : 'launch-unknown';
        if (row.sessionId) {
          try { status = (await lookup(row.sessionId)).status; } catch { /* el hub no dio estado */ }
        }
        return { taskId: row.taskId ?? null, sessionId: row.sessionId ?? null, agent: row.agent, status };
      }));
      return { tasks, total: rows.length };
    },
    async delegate(raw) {
      const spec = request(raw);
      const key = digest(spec.idempotencyKey);
      const signature = digest(spec);
      const current = inflight.get(key);
      if (current) {
        if (current.signature !== signature) throw fail('E_CONFLICT', 'La misma clave ya corresponde a otra tarea.');
        return { ...await current.promise, reused: true };
      }
      const promise = start(spec, key);
      inflight.set(key, { signature, promise });
      try { return await promise; } finally { inflight.delete(key); }
    },
    async status(args) {
      const entry = sessionId(args, ['sessionId']);
      const id = entry.sessionId;
      const info = await lookup(id);
      return { sessionId: id, status: info.status, ...(info.turnCount ? { turn: info.turnCount } : {}),
        ...(terminal.has(info.status) ? { result: parseResult(info.summary),
          ...(taskChanges ? { changes: taskChanges(entry) } : {}) } : {}) };
    },
    async send(args) {
      const entry = sessionId(args, ['sessionId', 'text']);
      const id = entry.sessionId;
      if (validateTask && !validateTask(entry)) throw fail('E_WORKTREE', 'No se puede continuar: el worktree ya no está disponible.');
      const text = promptText(args.text, 12000);
      const info = await lookup(id);
      if (!terminal.has(info.status) || !info.supportsFollowUp) throw fail('E_NOT_READY', 'La sesión todavía no admite otro turno.');
      await callHub('agent_session_send', { sessionId: id, message: stamp(text + '\n\n' + format) });
      return { sessionId: id, accepted: true };
    },
  };
}
