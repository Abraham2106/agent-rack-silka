/**
 * BUG-10: agent-rack tiene un tope de sesiones simultáneas (5 por defecto) que Silka no conoce:
 * lo descubre al fallar. Antes cada tarea pendiente reintentaba cada ~2 s y llenaba hub.log con la
 * misma línea. Ahora, al toparse con él, nadie pide sesión durante 30 s, y se avisa una sola vez
 * hasta que vuelva a haber cupo. Es del proceso (el hub), no de un repo: el tope es de agent-rack.
 */
export const SESSION_LIMIT_BACKOFF_MS = 30_000;
/** Estado de la espera (exportado para pruebas). */
export const sessionLimit = { until: 0, logged: false };

export function isSessionLimitError(msg) {
  return /Maximum concurrent sessions/i.test(String(msg || ''));
}

/** Solo para pruebas: olvida la espera por tope de sesiones. */
export function resetSessionLimitBackoff() {
  sessionLimit.until = 0;
  sessionLimit.logged = false;
}

export function noteSessionLimit(log, msg) {
  sessionLimit.until = Date.now() + SESSION_LIMIT_BACKOFF_MS;
  if (sessionLimit.logged) return;
  sessionLimit.logged = true;
  log(`[silka] agent-rack no da más sesiones (${msg.replace(/^.*?(Maximum)/i, '$1')}); las tareas pendientes esperan y se reintenta cada ${SESSION_LIMIT_BACKOFF_MS / 1000} s.`);
}

export function noteSessionCapacity(log) {
  if (!sessionLimit.logged) return;
  sessionLimit.logged = false;
  log('[silka] agent-rack vuelve a tener cupo de sesiones.');
}

export const sessionLimitActive = () => Date.now() < sessionLimit.until;
