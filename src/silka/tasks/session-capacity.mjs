/**
 * BUG-10: agent-rack has a simultaneous session cap (5 by default) that Silka does not know:
 * He discovered it when he failed. Before each outstanding task he retried every ~ 2 s and filled hub.log with the
 * Now, when you run into him, no one requests a session for 30 s, and it's only one time.
 * It is from the process (the hub), not from a repo: the top is agent-rack.
 */
export const SESSION_LIMIT_BACKOFF_MS = 30_000;
/** Status of waiting (exported for evidence). */
export const sessionLimit = { until: 0, logged: false };

/**
 * @param {unknown} msg
 * @returns {boolean}
 */
export function isSessionLimitError(msg) {
  return /Maximum concurrent sessions/i.test(String(msg || ''));
}

/** Just for testing: forget the waiting by session. */
export function resetSessionLimitBackoff() {
  sessionLimit.until = 0;
  sessionLimit.logged = false;
}

/**
 * @param {(msg: string) => void} log
 * @param {string} msg
 * @returns {void}
 */
export function noteSessionLimit(log, msg) {
  sessionLimit.until = Date.now() + SESSION_LIMIT_BACKOFF_MS;
  if (sessionLimit.logged) return;
  sessionLimit.logged = true;
  log(`[silka] agent-rack has reached its session limit (${msg.replace(/^.*?(Maximum)/i, '$1')}); pending tasks will retry every ${SESSION_LIMIT_BACKOFF_MS / 1000} s.`);
}

/**
 * @param {(msg: string) => void} log
 * @returns {void}
 */
export function noteSessionCapacity(log) {
  if (!sessionLimit.logged) return;
  sessionLimit.logged = false;
  log('[silka] agent-rack is accepting sessions again.');
}

export const sessionLimitActive = () => Date.now() < sessionLimit.until;
