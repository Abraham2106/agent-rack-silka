import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { silkaError } from '../codemode/errors.mjs';
import { redactSecrets } from '../redact.mjs';
import { writeAtomic } from '../lock.mjs';
import { contextRefsDir } from './paths.mjs';

/** @type {Map<string, string>} */
const mem = new Map();

/**
 * @returns {string}
 */
function newId() {
  return crypto.randomBytes(8).toString('hex');
}

/**
 * @returns {void}
 */
export function resetContextRefStore() {
  mem.clear();
}

/**
 * @param {string} workspace
 * @param {string} id
 * @returns {string}
 */
function refFile(workspace, id) {
  return path.join(contextRefsDir(workspace), `${id}.txt`);
}

/**
 * @typedef {{ ref: string, bytes: number, preview: string }} StoredContextBody
 */

/**
 * SEC-05: id opacos ctx: <id> issued here.
 * @param {string | undefined} workspace
 * @param {unknown} body
 * @returns {StoredContextBody}
 */
export function storeContextBody(workspace, body) {
  const text = redactSecrets(String(body ?? ''));
  const id = newId();
  const ws = workspace ? path.resolve(workspace) : '';
  if (ws) {
    const file = refFile(ws, id);
    writeAtomic(file, text);
  } else {
    mem.set(id, text);
  }
  return {
    ref: `ctx:${id}`,
    bytes: Buffer.byteLength(text, 'utf8'),
    preview: text.slice(0, 240),
  };
}

/**
 * @param {unknown} ref
 * @param {string | undefined} workspace
 * @returns {string}
 */
export function getContextRef(ref, workspace) {
  const raw = String(ref ?? '');
  if (!raw.startsWith('ctx:')) {
    throw silkaError('E_NOT_FOUND', `Invalid reference: only ctx:<id> references issued by Silka.`);
  }
  const id = raw.slice(4);
  if (!id || /[/\\.]/.test(id)) {
    throw silkaError('E_NOT_FOUND', 'Referencia ctx: mal formada.');
  }
  const hit = mem.get(id);
  if (hit !== undefined) return hit;
  const ws = workspace ? path.resolve(workspace) : '';
  if (!ws) throw silkaError('E_NOT_FOUND', `No context for ${raw}.`);
  const file = refFile(ws, id);
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    throw silkaError('E_NOT_FOUND', `No context for ${raw}.`);
  }
}