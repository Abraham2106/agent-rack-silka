import path from 'node:path';
import { openCodeSessionId, openCodeMessageId } from './opencode-ids.mjs';
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const repoPattern = /^[a-zA-Z0-9][a-zA-Z0-9-]{0,38}\/[a-zA-Z0-9_.-]{1,100}$/;
/**
 * @param {unknown} n
 * @returns {boolean}
 */
const positive = (n) => typeof n === 'number' && Number.isSafeInteger(n) && n > 0;
/**
 * @param {string} message
 * @returns {Error}
 */
const fail = (message) => new Error(message);

/**
 * @typedef {{ projectSessionId: string, sessionId: string, turn?: number, messageId?: string, repo: string, pr: number, stateFile: string, timeoutMs: number, runId?: string, profile: string }} CompletionArgsOpts
 */

/**
 * @param {string[]} argv
 * @returns {CompletionArgsOpts}
 */
export function parseCompletionArgs([projectSessionId, sessionId, ...args]) {
  /** @type {Map<string, string>} */
  const fields = new Map();
  for (let i = 0; i < args.length; i += 2) {
    const [key, value] = [args[i], args[i + 1]];
    if (!key || !['--config', '--repo', '--pr', '--state', '--timeout-ms', '--turn', '--run', '--message'].includes(key)
        || !value || value.startsWith('--') || fields.has(key)) throw fail('E_INPUT: invalid completion options.');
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
      || !repoPattern.test(repo ?? '') || ['.', '..'].includes(/** @type {string} */ ((repo ?? '').split('/')[1]))
      || (runId !== undefined && !uuid.test(runId)) || !positive(pr) || !positive(turn) || !positive(timeoutMs) || timeoutMs > 86_400_000) {
    throw fail('E_INPUT: full IDs and valid --config, --repo, --pr and --state options are required.');
  }
  return {
    projectSessionId: /** @type {string} */ (projectSessionId),
    sessionId: /** @type {string} */ (sessionId),
    ...(messageId ? { messageId } : { turn }),
    profile,
    ...(runId ? { runId } : {}),
    repo: /** @type {string} */ (repo).toLowerCase(),
    pr,
    stateFile: path.resolve(/** @type {string} */ (stateFile)),
    timeoutMs,
  };
}
