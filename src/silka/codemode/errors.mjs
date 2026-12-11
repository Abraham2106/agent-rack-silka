/** @typedef {{code: string, message: string, [key: string]: unknown}} SilkaErrorObject */

/**
 * @param {string} code
 * @param {string} message
 * @param {Record<string, unknown>} [extra]
 * @returns {SilkaErrorObject}
 */
export function silkaError(code, message, extra = {}) {
  return { code, message, ...extra };
}

/**
 * @param {unknown} value
 * @returns {value is SilkaErrorObject}
 */
export function isSilkaError(value) {
  return Boolean(value && typeof value === 'object' && typeof (/** @type {{code?: unknown}} */ (value)).code === 'string');
}

/**
 * @param {unknown} err
 * @param {{lineOffset?: number}} [opts]
 * @returns {SilkaErrorObject}
 */
export function formatRuntimeError(err, { lineOffset = 1 } = {}) {
  if (isSilkaError(err)) return err;
  const message = err instanceof Error ? err.message : String(err);
  /** @type {number | undefined} */
  let line;
  const stack = err instanceof Error ? err.stack : '';
  const m = /evalmachine\.<anonymous>:(\d+)|<anonymous>:(\d+)/.exec(stack || '');
  if (m) line = Number(m[1] || m[2]) - lineOffset;
  if (/Unexpected token|Invalid or unexpected token|SyntaxError/.test(message)) {
    return silkaError('E_SYNTAX', message, line != null ? { line } : {});
  }
  if ((/** @type {{code?: unknown} | null | undefined} */ (err))?.code === 'ERR_ACCESS_DENIED') {
    return silkaError('E_POLICY', message);
  }
  if (/no permitido en Code Mode/.test(message)) {
    return silkaError('E_POLICY', message);
  }
  return silkaError('E_RUNTIME', message, line != null ? { line } : {});
}
