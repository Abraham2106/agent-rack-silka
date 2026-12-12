import { silkaError } from './errors.mjs';
import { MAX_IPC_MESSAGE_BYTES } from './limits.mjs';

/** @typedef {{path: string[], args?: unknown[], [key: string]: unknown}} IpcPayload */

/**
 * @param {unknown} value
 * @param {string} name
 * @returns {string}
 */
function assertString(value, name) {
  if (typeof value !== 'string' || !value.trim()) {
    throw silkaError('E_POLICY', `Argument '${name}' must be a non-empty string.`);
  }
  return value.trim();
}

/**
 * @param {unknown} value
 * @param {string} name
 * @returns {string | undefined}
 */
function assertOptionalString(value, name) {
  if (value == null) return undefined;
  return assertString(value, name);
}

/**
 * @param {unknown} value
 * @returns {Record<string, unknown> & {version: number}}
 */
function assertReviewOpts(value) {
  if (value == null || typeof value !== 'object') {
    throw silkaError('E_POLICY', 'Provide the version number from the task card as { version }.');
  }
  const version = Number((/** @type {{version?: unknown}} */ (value)).version);
  if (!Number.isFinite(version) || version < 1) {
    throw silkaError('E_POLICY', 'Provide the version number from the task card as { version }.');
  }
  return { ...(/** @type {Record<string, unknown>} */ (value)), version };
}

/**
 * @param {unknown} payload
 * @returns {IpcPayload}
 */
export function validateIpcPayload(payload) {
  const raw = JSON.stringify(payload ?? {});
  if (Buffer.byteLength(raw, 'utf8') > MAX_IPC_MESSAGE_BYTES) {
    throw silkaError('E_LIMIT', 'IPC message is too large.', { limit: 'ipcMessageBytes', max: MAX_IPC_MESSAGE_BYTES });
  }
  if (!payload || typeof payload !== 'object' || !Array.isArray((/** @type {{path?: unknown}} */ (payload)).path)) {
    throw silkaError('E_POLICY', 'Llamada IPC mal formada.');
  }
  return /** @type {IpcPayload} */ (payload);
}

/**
 * @param {string[]} path
 * @param {unknown} args
 * @returns {unknown[]}
 */
export function validateApiArgs(path, args) {
  const method = path.join('.');
  const list = Array.isArray(args) ? args : [];
  switch (method) {
    case 'launch': {
      if (!list[0]) throw silkaError('E_POLICY', 'launch requires a plan or task.');
      return list;
    }
    case 'plan.fromFile':
      return [assertString(list[0], 'path')];
    case 'plan.fromList': {
      if (!Array.isArray(list[0]) || !list[0].length) {
        throw silkaError('E_POLICY', 'plan.fromList requires a task array.');
      }
      return list;
    }
    case 'wait':
      return [assertString(list[0], 'sessionId'), list[1] || {}];
    case 'waitAll': {
      if (!Array.isArray(list[0]) || !list[0].length) throw silkaError('E_POLICY', 'waitAll requires an array of ids.');
      return list;
    }
    case 'status':
    case 'card':
    case 'cancel':
      return [assertString(list[0], 'sessionId')];
    case 'get':
      return [assertString(list[0], 'ref')];
    case 'send':
      return [assertString(list[0], 'sessionId'), assertString(list[1], 'text'), list[2] || {}];
    case 'state.summary':
      return list;
    case 'state.changes':
      return [assertOptionalString(list[0], 'since')];
    case 'state.decide':
      return [assertString(list[0], 'text')];
    case 'memory.list':
      return [list[0] || {}];
    case 'memory.add': {
      const opts = list[0];
      if (!opts || typeof opts !== 'object') throw silkaError('E_POLICY', 'memory.add requiere { type, text, tags? }.');
      const record = /** @type {{text?: unknown, type?: unknown, [key: string]: unknown}} */ (opts);
      return [{ ...record, text: assertString(record.text, 'text'), type: assertString(record.type, 'type') }];
    }
    case 'memory.confirm':
    case 'memory.expire':
      return [assertString(list[0], 'id')];
    case 'memory.replace':
      return [assertString(list[0], 'id'), assertString(list[1], 'text')];
    case 'agents.list':
      return list;
    case 'agents.models':
      return [assertString(list[0], 'agent')];
    case 'agents.stats':
      return [assertString(list[0], 'agent'), assertString(list[1], 'model')];
    case 'review.inbox':
      return list;
    case 'review.approve':
      return [assertString(list[0], 'id'), assertReviewOpts(list[1])];
    case 'review.reject':
      return [assertString(list[0], 'id'), assertString(list[1], 'note'), assertReviewOpts(list[2])];
    case 'review.discard':
      return [assertString(list[0], 'id'), assertReviewOpts(list[1])];
    case 'merge.queue':
      return list;
    case 'merge.status':
      return [assertString(list[0], 'id')];
    case 'plan.status':
      return [assertString(list[0], 'planId')];
    case 'workspace.runs':
    case 'workspace.archive':
      return [assertString(list[0], 'taskId')];
    case 'workspace.run':
      return [assertString(list[0], 'taskId'), assertString(list[1], 'name')];
    case 'workspace.stop':
      return [assertString(list[0], 'taskId'), assertOptionalString(list[1], 'name')];
    default:
      return list;
  }
}
