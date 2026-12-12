import crypto from 'node:crypto';
import { silkaError } from './errors.mjs';
import { OUTPUT_INLINE_MAX_BYTES, OUTPUT_PREVIEW_CHARS } from './limits.mjs';

/** @type {Map<string, string>} */
const store = new Map();

/**
 * @returns {string}
 */
function newId() {
  return crypto.randomBytes(8).toString('hex');
}

/**
 * @returns {void}
 */
export function resetOutputStore() {
  store.clear();
}

/**
 * @param {unknown} value
 * @returns {unknown}
 */
export function storeExecutionResult(value) {
  const text = JSON.stringify(value);
  const bytes = Buffer.byteLength(text, 'utf8');
  if (bytes <= OUTPUT_INLINE_MAX_BYTES) return value;
  const id = newId();
  store.set(id, text);
  return {
    ref: `out:${id}`,
    bytes,
    preview: text.slice(0, OUTPUT_PREVIEW_CHARS),
  };
}

/** SEC-05: only opaque refs issued here (`out:<id>`). */
/**
 * @param {unknown} ref
 * @returns {unknown}
 */
export function getStoredRef(ref) {
  const raw = String(ref ?? '');
  if (!raw.startsWith('out:')) {
    throw silkaError('E_NOT_FOUND', `Invalid reference: only out:<id> references issued by Silka are allowed.`);
  }
  const id = raw.slice(4);
  if (!id || id.includes('/') || id.includes('\\') || id.includes('..')) {
    throw silkaError('E_NOT_FOUND', 'Referencia out: mal formada.');
  }
  const text = store.get(id);
  if (text == null) throw silkaError('E_NOT_FOUND', `No output found for ${raw}.`);
  return JSON.parse(text);
}

/**
 * @returns {number}
 */
export function outputStoreSize() {
  return store.size;
}
