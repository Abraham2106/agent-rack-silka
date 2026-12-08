import fs from 'node:fs';
import { pathsEqual } from './paths.mjs';

import { openCodeSessionId, openCodeMessageId } from './opencode-ids.mjs';

export { openCodeSessionId, openCodeMessageId };
const failure = (code, message) => Object.assign(new Error(message), { code });
const v2Outcome = new Map([['succeeded', 'completed'], ['failed', 'failed'], ['interrupted', 'cancelled']]);

function observeV2(page, messageId) {
  const messages = page?.data;
  if (!Array.isArray(messages) || messages.some((m) => typeof m?.id !== 'string'
    || !openCodeMessageId.test(m.id) || typeof m.type !== 'string' || !Number.isFinite(m.time?.created))) {
    throw failure('E_OPENCODE', 'Historial V2 de OpenCode no reconocido.');
  }
  // V2 stores an idle record at the end of an execution, including prompts
  // steered into the same execution. A later user message is not a boundary.
  // The V2 page is newest-first (including messages in the same millisecond).
  const ordered = [...messages].reverse();
  const index = ordered.findIndex((m) => m.id === messageId && m.type === 'user');
  if (index === -1) throw failure('E_NOT_FOUND', 'El mensaje de usuario no est� en el historial reciente de esta sesi�n.');
  const boundary = ordered.slice(index + 1).find((m) => m.type === 'idle');
  if (!boundary) return { state: 'pending' };
  const status = v2Outcome.get(boundary.outcome);
  if (!status) throw failure('E_OPENCODE', 'Cierre V2 de OpenCode no reconocido.');
  return { state: 'terminal', status };
}

export function createOpenCodeObserver(origin, { fetchImpl = fetch, env = process.env } = {}) {
  let endpoint;
  try { endpoint = new URL(origin); } catch { /* checked below */ }
  if (typeof origin !== 'string' || endpoint?.protocol !== 'http:'
    || !['127.0.0.1', '[::1]'].includes(endpoint.hostname) || !endpoint.port
    || endpoint.username || endpoint.password || endpoint.pathname !== '/' || endpoint.search || endpoint.hash) {
    throw failure('E_INPUT', 'openCodeUrl requiere un origen HTTP de loopback con puerto expl�cito.');
  }
  const headers = { accept: 'application/json' };
  if (env.OPENCODE_SERVER_PASSWORD) {
    headers.authorization = 'Basic ' + Buffer.from(
      (env.OPENCODE_SERVER_USERNAME || 'opencode') + ':' + env.OPENCODE_SERVER_PASSWORD,
    ).toString('base64');
  }

  async function get(route, { optionalRoute = false } = {}) {
    try {
      const response = await fetchImpl(new URL(route, endpoint), {
        method: 'GET', redirect: 'error', headers, signal: AbortSignal.timeout(4500),
      });
      if (!response.ok) {
        await response.body?.cancel();
        if (response.status === 404 && optionalRoute) return undefined;
        if (response.status === 404) throw failure('E_NOT_FOUND', 'OpenCode no confirm� la sesi�n solicitada.');
        if (response.status === 401 || response.status === 403) {
          throw failure('E_OPENCODE', 'OpenCode rechaz� la autenticaci�n del observador local.');
        }
        throw failure('E_OPENCODE', 'El servidor local de OpenCode no confirm� la consulta.');
      }
      if (!/^application\/json\b/i.test(response.headers.get('content-type') ?? '')) {
        await response.body?.cancel();
        if (optionalRoute) return undefined;
        throw failure('E_OPENCODE', 'Respuesta inesperada del servidor local de OpenCode.');
      }
      const chunks = [];
      let bytes = 0;
      for await (const chunk of response.body) {
        bytes += chunk.byteLength;
        if (bytes > 8 * 1024 * 1024) throw failure('E_OPENCODE', 'Respuesta de OpenCode demasiado grande.');
        chunks.push(chunk);
      }
      return JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch (err) {
      if (['E_NOT_FOUND', 'E_OPENCODE'].includes(err?.code)) throw err;
      throw failure('E_OPENCODE', 'No se pudo consultar el servidor local de OpenCode.');
    }
  }

  return async function observe(root, sessionId, messageId) {
    if (!openCodeSessionId.test(sessionId) || !openCodeMessageId.test(messageId)) {
      throw failure('E_INPUT', 'La observaci�n requiere IDs de sesi�n y mensaje de usuario de OpenCode.');
    }
    const sessionPath = '/session/' + sessionId;
    const scope = '?directory=' + encodeURIComponent(root);
    const v2 = await get('/api' + sessionPath, { optionalRoute: true });
    const info = v2 === undefined ? await get(sessionPath + scope) : v2?.data;
    const directory = v2 === undefined ? info?.directory : info?.location?.directory;
    let canonical;
    try { canonical = fs.realpathSync(directory); } catch { /* checked below */ }
    if (info?.id !== sessionId || !canonical || !pathsEqual(root, canonical)) {
      throw failure('E_NOT_FOUND', 'La sesi�n de OpenCode no corresponde al workspace autorizado.');
    }
    if (v2 !== undefined) {
      try {
        return observeV2(await get('/api' + sessionPath + '/message?limit=128'), messageId);
      } catch (err) {
        if (err.code !== 'E_NOT_FOUND') throw err;
        // Some transitional servers expose V2 session metadata but write a
        // V1 turn only to the legacy history. Recheck identity before reading it.
        const legacy = await get(sessionPath + scope, { optionalRoute: true });
        let legacyRoot;
        try { legacyRoot = fs.realpathSync(legacy.directory); } catch { /* checked below */ }
        if (legacy?.id !== sessionId || !legacyRoot || !pathsEqual(root, legacyRoot)) throw err;
      }
    }
    const status = await get('/session/status' + scope);
    if (!status || typeof status !== 'object' || Array.isArray(status)) {
      throw failure('E_OPENCODE', 'Estado de OpenCode no reconocido.');
    }
    const phase = Object.hasOwn(status, sessionId) ? status[sessionId]?.type : 'idle';
    // V1 omits idle sessions. Absence is not itself evidence of a completed turn.
    const messages = await get(sessionPath + '/message' + scope + '&limit=128');
    if (!Array.isArray(messages) || messages.some((m) => m?.info?.sessionID !== sessionId
      || !openCodeMessageId.test(m.info.id) || !['assistant', 'user'].includes(m.info.role))) {
      throw failure('E_OPENCODE', 'Mensajes de OpenCode no reconocidos.');
    }
    // V1 returns the page in chronological order. Use parentID, not a guessed turn count.
    const userIndex = messages.findIndex(({ info }) => info.id === messageId && info.role === 'user');
    if (userIndex === -1) throw failure('E_NOT_FOUND', 'El mensaje de usuario no est� en el historial reciente de esta sesi�n.');
    const nextUser = messages.findIndex(({ info }, i) => i > userIndex && info.role === 'user');
    const replies = messages.slice(userIndex + 1, nextUser === -1 ? undefined : nextUser);
    const last = replies.at(-1);
    if (nextUser === -1 && phase !== 'idle') return { state: 'pending' };
    if (!last || last.info.parentID !== messageId || !Number.isFinite(last.info.time?.completed)
      || last.info.time.completed <= 0) return { state: 'pending' };
    if (last.info.error?.name === 'MessageAbortedError') return { state: 'terminal', status: 'cancelled' };
    if (last.info.error) return { state: 'terminal', status: 'failed' };
    // A completed model step is not a completed turn if it is asking for tools.
    if (last.info.finish !== 'stop' || !Array.isArray(last.parts)
      || last.parts.some((part) => part?.type === 'tool' && !['completed', 'error'].includes(part.state?.status))) {
      return { state: 'pending' };
    }
    return { state: 'terminal', status: 'completed' };
  };
}
