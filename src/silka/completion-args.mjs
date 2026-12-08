import path from 'node:path';
import { openCodeSessionId, openCodeMessageId } from './opencode-ids.mjs';
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const repoPattern = /^[a-zA-Z0-9][a-zA-Z0-9-]{0,38}\/[a-zA-Z0-9_.-]{1,100}$/;
const positive = (n) => Number.isSafeInteger(n) && n > 0;
const fail = (message) => new Error(message);

export function parseCompletionArgs([projectSessionId, sessionId, ...args]) {
  const fields = new Map();
  for (let i = 0; i < args.length; i += 2) {
    const [key, value] = [args[i], args[i + 1]];
    if (!['--config', '--repo', '--pr', '--state', '--timeout-ms', '--turn', '--run', '--message'].includes(key)
        || !value || value.startsWith('--') || fields.has(key)) throw fail('E_INPUT: opciones de activación inválidas.');
    fields.set(key, value);
  }
  const profile = fields.get('--config'), repo = fields.get('--repo'), stateFile = fields.get('--state');
  const pr = Number(fields.get('--pr')), timeoutMs = Number(fields.get('--timeout-ms') ?? '1800000');
  const turn = Number(fields.get('--turn') ?? '1');
  const runId = fields.get('--run');
  const messageId = fields.get('--message');
  const validTarget = messageId !== undefined
    ? openCodeSessionId.test(sessionId ?? '') && openCodeMessageId.test(messageId) && !fields.has('--turn') && Boolean(runId)
    : uuid.test(sessionId ?? '');
  if (!uuid.test(projectSessionId ?? '') || !validTarget || !profile || !stateFile
      || !repoPattern.test(repo ?? '') || ['.', '..'].includes(repo.split('/')[1])
      || (runId !== undefined && !uuid.test(runId)) || !positive(pr) || !positive(turn) || !positive(timeoutMs) || timeoutMs > 86_400_000) {
    throw fail('E_INPUT: IDs completos, --config, --repo, --pr y --state válidos son requeridos.');
  }
  return { projectSessionId, sessionId, ...(messageId ? { messageId } : { turn }), profile, ...(runId ? { runId } : {}), repo: repo.toLowerCase(), pr, stateFile: path.resolve(stateFile), timeoutMs };
}

