// Exact field qualifier. Compare only the fields that the case declares in "expected";
// the rest of the output is ignored. No network or model: it is pure code.

/**
 * @typedef {{ campo: string, esperado: unknown, obtenido: unknown }} ExactDifference
 * @typedef {{ ok: boolean, diferencias: ExactDifference[] }} ExactResult
 */

/**
 * Serialize with ordered keys to compare objects no matter the order of the keys.
 * @param {unknown} value
 * @returns {unknown}
 */
function canonico(value) {
  if (Array.isArray(value)) return value.map(canonico);
  if (value && typeof value === 'object') {
    const record = /** @type {Record<string, unknown>} */ (value);
    return Object.fromEntries(Object.keys(record).sort().map((k) => [k, canonico(record[k])]));
  }
  return value;
}

/**
 * @param {unknown} a
 * @param {unknown} b
 * @returns {boolean}
 */
export function iguales(a, b) {
  return JSON.stringify(canonico(a)) === JSON.stringify(canonico(b));
}

/**
 * @param {unknown} obtenido  model output (or the reference function)
 * @param {unknown} expected  fields that must match exactly
 * @returns {ExactResult}
 */
export function exact(obtenido, expected) {
  /** @type {Record<string, unknown>} */
  const expectedRecord = /** @type {Record<string, unknown>} */ (expected ?? {});
  const obtainedRecord = /** @type {Record<string, unknown> | null | undefined} */ (obtenido);
  /** @type {ExactDifference[]} */
  const differences = [];
  for (const campo of Object.keys(expectedRecord)) {
    const value = obtainedRecord?.[campo];
    if (!iguales(value, expectedRecord[campo])) {
      differences.push({ campo, esperado: expectedRecord[campo], obtenido: value });
    }
  }
  return { ok: differences.length === 0, diferencias: differences };
}
