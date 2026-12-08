import fs from 'node:fs';
import { pathsEqual } from './paths.mjs';

export const openCodeSessionId = /^ses_[A-Za-z0-9]{8,120}$/;
export const openCodeMessageId = /^msg_[A-Za-z0-9]{8,120}$/;
const failure = (code, message) => Object.assign(new Error(message), { code });

export function createOpenCodeObserver(origin, { fetchImpl = fetch, env = process.env } = {}) {
  let endpoint;
  try { endpoint = new URL(origin); } catch { /* checked below */ }
  if (typeof origin !== 'string' || endpoint?.protocol !== 'http:'
    || !['127.0.0.1', '[::1]'].includes(endpoint.hostname) || !endpoint.port
    || endpoint.username || endpoint.password || endpoint.pathname !== '/' || endpoint.search || endpoint.hash) {
    throw failure('E_INPUT', 'openCodeUrl requiere un origen HTTP de loopback con puerto explícito.');
  }
  const headers = { accept: 'application/json' };
  if (env.OPENCODE_SERVER_PASSWORD) {
    headers.authorization = 'Basic ' + Buffer.from(
      (env.OPENCODE_SERVER_USERNAME || 'opencode') + ':' + env.OPENCODE_SERVER_PASSWORD,
    ).toString('base64');
  }

  async function get(route) {
    try {
      const response = await fetchImpl(new URL(route, endpoint), {
        method: 'GET', redirect: 'error', headers, signal: AbortSignal.timeout(4500),
      });
      if (!response.ok) {
        await response.body?.cancel();
        if (response.status === 404) throw failure('E_NOT_FOUND', 'OpenCode no confirmó la sesión solicitada.');
        throw failure('E_OPENCODE', 'El servidor local de OpenCode no confirmó la consulta.');
      }
      if (!/^application\/json\b/i.test(response.headers.get('content-type') ?? '')) {
        await response.body?.cancel();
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
      throw failure('E_INPUT', 'La observación requiere IDs de sesión y mensaje de usuario de OpenCode.');
    }
    const sessionPath = '/session/' + sessionId;
    const scope = '?directory=' + encodeURIComponent(root);
    const info = await get(sessionPath + scope);
    let canonical;
    try { canonical = fs.realpathSync(info.directory); } catch { /* checked below */ }
    if (info?.id !== sessionId || !canonical || !pathsEqual(root, canonical)) {
      throw failure('E_NOT_FOUND', 'La sesión de OpenCode no corresponde al workspace autorizado.');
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
    if (userIndex === -1) throw failure('E_NOT_FOUND', 'El mensaje de usuario no está en el historial reciente de esta sesión.');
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
