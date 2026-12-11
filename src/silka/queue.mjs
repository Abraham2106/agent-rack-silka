import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { withFileLock, writeAtomic } from './lock.mjs';
import { silkaConfigDir } from './paths.mjs';
import { originLabel } from './origin.mjs';

/**
 * @typedef {{ id: string, author?: string, text?: string, at?: string, status: string, now?: boolean, error?: string }} QueuedMessage
 * @typedef {{ turnCount?: number | null | undefined, at?: string, ids?: string[] }} QueueDelivery
 * @typedef {{ sessionId: string, messages: QueuedMessage[], delivered: string[], delivery: QueueDelivery | null }} QueueFile
 * @typedef {{ messages?: QueuedMessage[], delivered?: unknown[], delivery?: QueueDelivery | null }} RawQueue
 */

/**
 * @returns {string}
 */
function queueDir() {
  return path.join(silkaConfigDir(), 'queue');
}

/**
 * @param {string} sessionId
 * @returns {string}
 */
function safeId(sessionId) {
  const id = String(sessionId || '');
  if (!/^[A-Za-z0-9._-]{1,80}$/.test(id)) throw new Error('Go to invalid session.');
  return id;
}

/**
 * @param {string} sessionId
 * @returns {string}
 */
export function queuePath(sessionId) {
  return path.join(queueDir(), `${safeId(sessionId)}.json`);
}

/**
 * @param {string} sessionId
 * @returns {QueueFile}
 */
function emptyQueue(sessionId) {
  return { sessionId, messages: [], delivered: [], delivery: null };
}

/**
 * @param {string} sessionId
 * @param {unknown} raw
 * @returns {QueueFile}
 */
function normalize(sessionId, raw) {
  const queue = emptyQueue(sessionId);
  if (!raw || typeof raw !== 'object') return queue;
  const rawQueue = /** @type {RawQueue} */ (raw);
  queue.messages = Array.isArray(rawQueue.messages) ? rawQueue.messages.filter((item) => item && item.id) : [];
  queue.delivered = Array.isArray(rawQueue.delivered) ? rawQueue.delivered.map(String) : [];
  queue.delivery = rawQueue.delivery && typeof rawQueue.delivery === 'object' ? rawQueue.delivery : null;
  return queue;
}

/**
 * @param {string} sessionId
 * @returns {QueueFile}
 */
function readQueueFile(sessionId) {
  try {
    return normalize(sessionId, JSON.parse(fs.readFileSync(queuePath(sessionId), 'utf8')));
  } catch {
    return emptyQueue(sessionId);
  }
}

/**
 * @param {string} sessionId
 * @param {QueueFile} queue
 * @returns {void}
 */
function writeQueueFile(sessionId, queue) {
  writeAtomic(queuePath(sessionId), `${JSON.stringify(queue)}\n`);
}

/**
 * @template T
 * @param {string} sessionId
 * @param {(queue: QueueFile) => T} fn
 * @returns {T}
 */
function withQueue(sessionId, fn) {
  const id = safeId(sessionId);
  const file = queuePath(id);
  return withFileLock(`${file}.lock`, () => {
    const queue = readQueueFile(id);
    const result = fn(queue);
    writeQueueFile(id, queue);
    return result;
  });
}

export const PRIORITY_LEAD = 'User message (priority over previous instructions):';
export const PRIORITY_TAIL = 'Check the status of the files before you go on; continue where you went without redoing what\'s already right.';

/**
 * @param {string} sessionId
 * @param {{ author?: string, text?: string, id?: string, now?: boolean }} [opts]
 * @returns {QueuedMessage}
 */
export function enqueueMessage(sessionId, { author = 'tú', text, id, now = false } = {}) {
  const body = String(text ?? '').trim();
  if (!body) throw new Error('The message is empty.');
  const item = {
    id: id || crypto.randomUUID(),
    author: originLabel(author || 'tú'),
    text: body,
    at: new Date().toISOString(),
    status: 'pending',
    now: Boolean(now),
  };
  return withQueue(sessionId, (queue) => {
    if (queue.delivered.includes(item.id) || queue.messages.some((message) => message.id === item.id)) return item;
    queue.messages.push(item);
    return item;
  });
}

/**
 * Pending ones and those mid-delivery.
 * @param {string} sessionId
 * @returns {QueuedMessage[]}
 */
export function listQueue(sessionId) {
  try {
    return readQueueFile(sessionId).messages.filter((message) => message.status !== 'delivered');
  } catch {
    return [];
  }
}

/**
 * @param {string} sessionId
 * @param {string} messageId
 * @param {boolean} [now]
 * @returns {QueuedMessage | null}
 */
export function setQueuedNow(sessionId, messageId, now = true) {
  return withQueue(sessionId, (queue) => {
    const message = queue.messages.find((item) => item.id === messageId && item.status === 'pending');
    if (!message) return null;
    message.now = Boolean(now);
    return { ...message };
  });
}

/**
 * @param {string} sessionId
 * @param {string} messageId
 * @returns {boolean}
 */
export function removeQueued(sessionId, messageId) {
  return withQueue(sessionId, (queue) => {
    const before = queue.messages.length;
    queue.messages = queue.messages.filter((message) => !(message.id === messageId && message.status === 'pending'));
    return before !== queue.messages.length;
  });
}

/**
 * @param {string} sessionId
 * @returns {number}
 */
export function clearQueue(sessionId) {
  return withQueue(sessionId, (queue) => {
    const count = queue.messages.length;
    queue.messages = [];
    queue.delivery = null;
    return count;
  });
}

/**
 * One message, in queue order, with the author of each.
 * @param {QueuedMessage[] | null | undefined} messages
 * @returns {string}
 */
export function formatQueueDelivery(messages) {
  return (messages || [])
    .map((message) => `${message.author || 'tú'}: ${String(message.text ?? '').trim()}`)
    .filter((line) => line.length > 2)
    .join('\n\n');
}

/**
 * "Send already" sends that message and the rest of the line, in one turn.
 * @param {QueuedMessage[] | null | undefined} messages
 * @returns {string}
 */
export function formatDelivery(messages) {
  const list = messages || [];
  if (!list.some((message) => message.now)) return formatQueueDelivery(list);
  const priority = list
    .filter((message) => message.now)
    .map((message) => String(message.text ?? '').trim())
    .filter(Boolean)
    .join('\n\n');
  const rest = formatQueueDelivery(list.filter((message) => !message.now));
  return [`${PRIORITY_LEAD} ${priority}`.trim(), rest, PRIORITY_TAIL].filter((part) => part && String(part).trim()).join('\n\n');
}

/**
 * Toma lo que toca entregar.
 * If there was a partial batch and the session turn has already advanced, that batch will be
 * considered delivered and is not sent again. If the turn did not advance, it will
 * retry the same batch (the process died before sendInput).
 * @param {string} sessionId
 * @param {{ turnCount?: number }} [opts]
 * @returns {QueuedMessage[]}
 */
export function takeForDelivery(sessionId, { turnCount } = {}) {
  try {
    if (!fs.existsSync(queuePath(sessionId))) return [];
  } catch {
    return [];
  }
  return withQueue(sessionId, (queue) => {
    const delivering = queue.messages.filter((message) => message.status === 'delivering');
    if (delivering.length) {
      const base = queue.delivery?.turnCount;
      const advanced = Number.isInteger(turnCount) && Number.isInteger(base) && typeof turnCount === 'number' && typeof base === 'number' && turnCount > base;
      if (advanced) {
        for (const message of delivering) {
          message.status = 'delivered';
          if (!queue.delivered.includes(message.id)) queue.delivered.push(message.id);
        }
        queue.messages = queue.messages.filter((message) => message.status !== 'delivered');
        queue.delivery = null;
      } else {
        return delivering.map((message) => ({ ...message }));
      }
    }
    const pending = queue.messages.filter((message) => message.status === 'pending');
    if (!pending.length) return [];
    for (const message of pending) message.status = 'delivering';
    queue.delivery = {
      turnCount: Number.isInteger(turnCount) ? turnCount : null,
      at: new Date().toISOString(),
      ids: pending.map((message) => message.id),
    };
    return pending.map((message) => ({ ...message }));
  });
}

/**
 * @param {string} sessionId
 * @param {string[] | null | undefined} ids
 * @returns {boolean}
 */
export function completeDelivery(sessionId, ids) {
  const done = new Set(ids || []);
  return withQueue(sessionId, (queue) => {
    for (const message of queue.messages) {
      if (!done.has(message.id)) continue;
      message.status = 'delivered';
      if (!queue.delivered.includes(message.id)) queue.delivered.push(message.id);
    }
    queue.messages = queue.messages.filter((message) => message.status !== 'delivered');
    if (!queue.messages.some((message) => message.status === 'delivering')) queue.delivery = null;
    if (queue.delivered.length > 200) queue.delivered = queue.delivered.slice(-200);
    return true;
  });
}

/**
 * @param {string} sessionId
 * @param {string[] | null | undefined} ids
 * @returns {boolean}
 */
export function releaseDelivery(sessionId, ids) {
  const back = new Set(ids || []);
  return withQueue(sessionId, (queue) => {
    for (const message of queue.messages) {
      if (back.has(message.id) && message.status === 'delivering') message.status = 'pending';
    }
    if (!queue.messages.some((message) => message.status === 'delivering')) queue.delivery = null;
    return true;
  });
}

/**
 * Mark a batch as undelivered (restart failure or lost session). It is visible in the chat.
 * @param {string} sessionId
 * @param {string[] | null | undefined} ids
 * @param {unknown} [reason]
 * @returns {boolean}
 */
export function failDelivery(sessionId, ids, reason) {
  const out = new Set(ids || []);
  return withQueue(sessionId, (queue) => {
    for (const message of queue.messages) {
      if (out.has(message.id) && message.status !== 'delivered') {
        message.status = 'failed';
        message.error = String(reason || 'delivery failed');
      }
    }
    if (!queue.messages.some((message) => message.status === 'delivering')) queue.delivery = null;
    return true;
  });
}

/**
 * Session Ids with messages that still await delivery.
 * @returns {string[]}
 */
export function queuedSessionIds() {
  /** @type {string[]} */
  let files = [];
  try { files = fs.readdirSync(queueDir()).filter((name) => name.endsWith('.json')); } catch { return []; }
  /** @type {string[]} */
  const ids = [];
  for (const name of files) {
    const id = name.slice(0, -5);
    try {
      if (readQueueFile(id).messages.some((m) => m.status === 'pending' || m.status === 'delivering')) ids.push(id);
    } catch { /* rare file: it is ignored */ }
  }
  return ids;
}
