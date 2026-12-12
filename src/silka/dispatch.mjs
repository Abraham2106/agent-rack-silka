import { isBusy } from './format.mjs';
import { completeDelivery, failDelivery, formatDelivery, listQueue, queuedSessionIds, releaseDelivery, takeForDelivery } from './queue.mjs';
import { appendNote, migrateLegacyNotes, pruneNotes } from './notes.mjs';
import { describeNetError, isNotSentError } from './hub-link.mjs';

/**
 * @typedef {{ sessionId?: string, status?: string, turnCount?: unknown, [key: string]: unknown }} DispatchSession
 * @typedef {{ listSessions: () => Promise<unknown>, sendInput: (sessionId: string, text: string) => Promise<unknown>, close: () => Promise<void> }} DispatchClient
 * @typedef {{ port?: number, readRuntime?: () => import('./hub.mjs').HubRuntime | null, connect?: (runtime: { token?: string }) => Promise<DispatchClient>, intervalMs?: number }} QueueDispatcherOpts
 */

/**
 * @param {string} sessionId
 * @param {string} text
 * @returns {void}
 */
function warn(sessionId, text) {
  try { appendNote(/** @type {{ sessionId: string, text: string, kind: string, workspace: string }} */ ({ sessionId, text, kind: 'entrega-fallida' })); } catch { /* la nota es opcional */ }
}

/**
 * It migrates the global note file once and applies the volatile (FR-SN-01, FR-SN-03). Without a valid list of the hub it does not erase anything.
 * @param {unknown} list
 * @returns {void}
 */
function maintainNotes(list) {
  if (!Array.isArray(list)) return;
  const liveSessionIds = list.map((session) => /** @type {{ sessionId?: unknown } | null | undefined} */ (session)?.sessionId).filter(Boolean);
  try { migrateLegacyNotes({ liveSessionIds }); } catch { /* migration is retried in the next cycle */ }
  try { pruneNotes(/** @type {Parameters<typeof pruneNotes>[0] & { sessions: unknown }} */ ({ sessions: list })); } catch { /* the volatile are best effort */ }
}

/**
 * @param {unknown} message
 * @returns {boolean}
 */
function stillRunning(message) {
  return /is still (running|cancelling)|still running/i.test(/** @type {string} */ (message));
}

/**
 * When a session is not on one turn, it sends its full queue in one
 * sendInput. Each message has id: if this process falls half, the
 * next start takes the batch back or drops it if the turn has already advanced.
 * @param {DispatchClient} client
 * @returns {Promise<number>}
 */
export async function dispatchOnce(client) {
  const list = await client.listSessions();
  const sessions = /** @type {DispatchSession[]} */ (Array.isArray(list) ? list : []);
  maintainNotes(list);
  let sent = 0;
  for (const session of sessions) {
    if (!session?.sessionId || session.status === 'cancelled' || isBusy(/** @type {string} */ (session.status))) continue;
    const turnCount = Number.isInteger(session.turnCount) ? /** @type {number} */ (session.turnCount) : 0;
    const batch = takeForDelivery(session.sessionId, { turnCount });
    if (!batch.length) continue;
    const text = formatDelivery(batch);
    const ids = batch.map((message) => message.id);
    if (!text) {
      completeDelivery(session.sessionId, ids);
      continue;
    }
    try {
      await client.sendInput(session.sessionId, text);
      completeDelivery(session.sessionId, ids);
      sent += 1;
    } catch (err) {
      const detail = describeNetError(err);
      if (stillRunning(detail)) { releaseDelivery(session.sessionId, ids); continue; }
      if (isNotSentError(err)) {
        // The message did not reach the hub (the SSE was reinitiated or cut): it goes back to the queue and
        // the cycle of out reconnect. Before it was considered failed and lost.
        releaseDelivery(session.sessionId, ids);
        throw err;
      }
      // He was only going to stderr before. He's now in the chat and as a note for the manager.
      console.error(`queue ${String(session.sessionId).slice(0, 8)}: ${detail}`);
      failDelivery(session.sessionId, ids, detail);
      warn(session.sessionId, `${ids.length} message (s) could not be delivered to ${String(session.sessionId).slice(0, 8)}: ${detail}`);
    }
  }
  // Sessions that the hub no longer knows (e.g. reinitiated): are marked and warned,
  // instead of waiting forever.
  const known = new Set(sessions.map((s) => s?.sessionId).filter(Boolean));
  for (const id of queuedSessionIds()) {
    if (known.has(id)) continue;
    const ids = listQueue(id).filter((m) => m.status === 'pending' || m.status === 'delivering').map((m) => m.id);
    if (!ids.length) continue;
    const reason = 'the session no longer exists in the hub (did it reboot?); send it back to a new session';
    failDelivery(id, ids, reason);
    warn(id, `${ids.length} queue message (s) for ${id.slice(0, 8)} were not delivered: ${reason}.`);
  }
  return sent;
}

/**
 * He runs next to the hub. `readRuntime` and `connect` puts them silka hub.
 * @param {QueueDispatcherOpts} [opts]
 * @returns {() => Promise<void>}
 */
export function startQueueDispatcher({ port: _port, readRuntime, connect, intervalMs = 300 } = {}) {
  /** @type {DispatchClient | null} */
  let client = null;
  let token = '';
  let running = false;
  const timer = setInterval(async () => {
    if (running) return;
    running = true;
    try {
      const runtime = readRuntime?.();
      if (!runtime?.token) return;
      if (!client || token !== runtime.token) {
        if (client) await client.close().catch(() => {});
        token = runtime.token;
        client = await (/** @type {(runtime: { token?: string }) => Promise<DispatchClient>} */ (connect))(/** @type {{ token?: string }} */ (runtime));
      }
      if (client) await dispatchOnce(client);
    } catch {
      if (client) await client.close().catch(() => {});
      client = null;
      token = '';
    } finally {
      running = false;
    }
  }, intervalMs);
  timer.unref?.();
  return async () => {
    clearInterval(timer);
    if (client) await client.close().catch(() => {});
    client = null;
  };
}
