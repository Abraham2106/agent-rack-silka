import fs from 'node:fs';
import { pathsEqual } from './paths.mjs';

import { openCodeSessionId, openCodeMessageId } from './opencode-ids.mjs';

/**
 * @typedef {Error & { code: string }} ObserverFailure
 * @typedef {{ data?: unknown }} V2PageLike
 * @typedef {{ id?: unknown, directory?: unknown, location?: { directory?: unknown }, [key: string]: unknown }} ObserverSessionInfo
 * @typedef {{ info: { sessionID?: unknown, id?: unknown, role?: unknown, parentID?: unknown, time?: { completed?: unknown }, error?: { name?: unknown } | null, finish?: unknown }, parts?: Array<{ type?: unknown, state?: { status?: unknown } }>, [key: string]: unknown }} ObserverMessage
 * @typedef {{ state: string, status?: string }} ObserveResult
 * @typedef {(root: string, sessionId: string, messageId: string) => Promise<ObserveResult>} OpenCodeObserver
 * @typedef {{ data?: ObserverSessionInfo }} V2SessionLike
 */

export { openCodeSessionId, openCodeMessageId };
/**
 * @param {string} code
 * @param {string} message
 * @returns {ObserverFailure}
 */
const failure = (code, message) => Object.assign(new Error(message), { code });
/** @type {Map<string, string>} */
const v2Outcome = new Map([['succeeded', 'completed'], ['failed', 'failed'], ['interrupted', 'cancelled']]);

/**
 * @param {unknown} page
 * @param {string} messageId
 * @returns {ObserveResult}
 */
function observeV2(page, messageId) {
  const pageRecord = /** @type {V2PageLike | null | undefined} */ (page);
  const messages = pageRecord?.data;
  if (!Array.isArray(messages) || messages.some((m) => typeof m?.id !== 'string'
    || !openCodeMessageId.test(m.id) || typeof m.type !== 'string' || !Number.isFinite(m.time?.created))) {
    throw failure('E_OPENCODE', 'Unrecognized OpenCode V2 history.');
  }
  // V2 stores an idle record at the end of an execution, including prompts
  // steered into the same execution. A later user message is not a boundary.
  // The V2 page is newest-first (including messages in the same millisecond).
  const ordered = [...messages].reverse();
  const index = ordered.findIndex((m) => m.id === messageId && m.type === 'user');
  if (index === -1) throw failure('E_NOT_FOUND', 'The user message is not in the recent history for this session.');
  const boundary = ordered.slice(index + 1).find((m) => m.type === 'idle');
  if (!boundary) return { state: 'pending' };
  const status = v2Outcome.get(boundary.outcome);
  if (!status) throw failure('E_OPENCODE', 'Unrecognized OpenCode V2 completion.');
  return { state: 'terminal', status };
}

/**
 * @param {unknown} origin
 * @param {{ fetchImpl?: typeof fetch, env?: Record<string, string | undefined> }} [opts]
 * @returns {OpenCodeObserver}
 */
export function createOpenCodeObserver(origin, { fetchImpl = fetch, env = process.env } = {}) {
  /** @type {URL | undefined} */
  let endpoint;
  try { endpoint = new URL(/** @type {string} */ (origin)); } catch { /* checked below */ }
  if (typeof origin !== 'string' || endpoint?.protocol !== 'http:'
    || !['127.0.0.1', '[::1]'].includes(endpoint.hostname) || !endpoint.port
    || endpoint.username || endpoint.password || endpoint.pathname !== '/' || endpoint.search || endpoint.hash) {
    throw failure('E_INPUT', 'openCodeUrl requires a loopback HTTP origin with an explicit port.');
  }
  /** @type {Record<string, string>} */
  const headers = { accept: 'application/json' };
  if (env.OPENCODE_SERVER_PASSWORD) {
    headers.authorization = 'Basic ' + Buffer.from(
      (env.OPENCODE_SERVER_USERNAME || 'opencode') + ':' + env.OPENCODE_SERVER_PASSWORD,
    ).toString('base64');
  }

  /**
   * @param {string} route
   * @param {{ optionalRoute?: boolean }} [opts]
   * @returns {Promise<Record<string, unknown> | unknown[] | undefined>}
   */
  async function get(route, { optionalRoute = false } = {}) {
    try {
      const response = await fetchImpl(new URL(route, endpoint), {
        method: 'GET', redirect: 'error', headers, signal: AbortSignal.timeout(4500),
      });
      if (!response.ok) {
        await response.body?.cancel();
        if (response.status === 404 && optionalRoute) return undefined;
        if (response.status === 404) throw failure('E_NOT_FOUND', 'OpenCode did not confirm the requested session.');
        if (response.status === 401 || response.status === 403) {
          throw failure('E_OPENCODE', 'OpenCode rejected authentication for the local observer.');
        }
        throw failure('E_OPENCODE', 'The local OpenCode server did not confirm the request.');
      }
      if (!/^application\/json\b/i.test(response.headers.get('content-type') ?? '')) {
        await response.body?.cancel();
        if (optionalRoute) return undefined;
        throw failure('E_OPENCODE', 'Unexpected response from the local OpenCode server.');
      }
      /** @type {Uint8Array[]} */
      const chunks = [];
      let bytes = 0;
      for await (const chunk of /** @type {ReadableStream<Uint8Array>} */ (response.body)) {
        bytes += chunk.byteLength;
        if (bytes > 8 * 1024 * 1024) throw failure('E_OPENCODE', 'OpenCode response is too large.');
        chunks.push(chunk);
      }
      return JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch (err) {
      const record = /** @type {{ code?: unknown } | null | undefined} */ (err);
      if (['E_NOT_FOUND', 'E_OPENCODE'].includes(/** @type {string} */ (record?.code))) throw err;
      throw failure('E_OPENCODE', 'Could not reach the local OpenCode server.');
    }
  }

  return async function observe(root, sessionId, messageId) {
    if (!openCodeSessionId.test(sessionId) || !openCodeMessageId.test(messageId)) {
      throw failure('E_INPUT', 'Observation requires an OpenCode session ID and user message ID.');
    }
    const sessionPath = '/session/' + sessionId;
    const scope = '?directory=' + encodeURIComponent(root);
    const v2 = /** @type {V2SessionLike | undefined} */ (await get('/api' + sessionPath, { optionalRoute: true }));
    const info = /** @type {ObserverSessionInfo | undefined} */ (v2 === undefined ? await get(sessionPath + scope) : v2?.data);
    const directory = v2 === undefined ? info?.directory : info?.location?.directory;
    /** @type {string | undefined} */
    let canonical;
    try { canonical = fs.realpathSync(/** @type {string} */ (directory)); } catch { /* checked below */ }
    if (info?.id !== sessionId || !canonical || !pathsEqual(root, canonical)) {
      throw failure('E_NOT_FOUND', 'The OpenCode session does not belong to the authorized workspace.');
    }
    if (v2 !== undefined) {
      try {
        return observeV2(await get('/api' + sessionPath + '/message?limit=128'), messageId);
      } catch (err) {
        const record = /** @type {{ code?: unknown } | null | undefined} */ (err);
        if (record?.code !== 'E_NOT_FOUND') throw err;
        // Some transitional servers expose V2 session metadata but write a
        // V1 turn only to the legacy history. Recheck identity before reading it.
        const legacy = /** @type {ObserverSessionInfo | undefined} */ (await get(sessionPath + scope, { optionalRoute: true }));
        /** @type {string | undefined} */
        let legacyRoot;
        try { legacyRoot = fs.realpathSync(/** @type {string} */ (legacy?.directory)); } catch { /* checked below */ }
        if (legacy?.id !== sessionId || !legacyRoot || !pathsEqual(root, legacyRoot)) throw err;
      }
    }
    const statusRaw = await get('/session/status' + scope);
    if (!statusRaw || typeof statusRaw !== 'object' || Array.isArray(statusRaw)) {
      throw failure('E_OPENCODE', 'Unrecognized OpenCode status.');
    }
    const status = /** @type {Record<string, { type?: unknown } | undefined>} */ (statusRaw);
    const phase = Object.hasOwn(status, sessionId) ? status[sessionId]?.type : 'idle';
    // V1 omits idle sessions. Absence is not itself evidence of a completed turn.
    const messagesRaw = await get(sessionPath + '/message' + scope + '&limit=128');
    if (!Array.isArray(messagesRaw)) {
      throw failure('E_OPENCODE', 'Unrecognized OpenCode messages.');
    }
    const messages = /** @type {ObserverMessage[]} */ (messagesRaw);
    if (messages.some((m) => m?.info?.sessionID !== sessionId
      || !openCodeMessageId.test(/** @type {string} */ (m.info.id)) || !['assistant', 'user'].includes(/** @type {string} */ (m.info.role)))) {
      throw failure('E_OPENCODE', 'Unrecognized OpenCode messages.');
    }
    // V1 returns the page in chronological order. Use parentID, not a guessed turn count.
    const userIndex = messages.findIndex((entry) => entry.info.id === messageId && entry.info.role === 'user');
    if (userIndex === -1) throw failure('E_NOT_FOUND', 'The user message is not in the recent history for this session.');
    const nextUser = messages.findIndex((entry, i) => i > userIndex && entry.info.role === 'user');
    const replies = messages.slice(userIndex + 1, nextUser === -1 ? undefined : nextUser);
    const last = replies.at(-1);
    if (nextUser === -1 && phase !== 'idle') return { state: 'pending' };
    if (!last || last.info.parentID !== messageId || !Number.isFinite(last.info.time?.completed)
      || /** @type {number} */ (last.info.time?.completed) <= 0) return { state: 'pending' };
    if (last.info.error?.name === 'MessageAbortedError') return { state: 'terminal', status: 'cancelled' };
    if (last.info.error) return { state: 'terminal', status: 'failed' };
    // A completed model step is not a completed turn if it is asking for tools.
    if (last.info.finish !== 'stop' || !Array.isArray(last.parts)
      || last.parts.some((part) => part?.type === 'tool' && !['completed', 'error'].includes(/** @type {string} */ (part.state?.status)))) {
      return { state: 'pending' };
    }
    return { state: 'terminal', status: 'completed' };
  };
}
