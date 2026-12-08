// Exact field qualifier. Compare only the fields that the case declares in "expected";
// the rest of the output is ignored. No network or model: it is pure code.

/** Serialize with ordered keys to compare objects no matter the order of the keys. */
function canonico(value) {
  if (Array.isArray(value)) return value.map(canonico);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map((k) => [k, canonico(value[k])]));
  }
  return value;
}

export function iguales(a, b) {
  return JSON.stringify(canonico(a)) === JSON.stringify(canonico(b));
}

/**
 * @param {object} obtenido  model output (or the reference function)
 * @param {object} esperado  fields that must match exactly
 * @returns {{ ok: boolean, diferencias: Array<{campo: string, esperado: unknown, obtenido: unknown}> }} (field names are the code identifiers)
 */
export function exact(obtenido, expected) {
  const differences = [];
  for (const campo of Object.keys(expected ?? {})) {
    const value = obtenido?.[campo];
    if (!iguales(value, expected[campo])) {
      differences.push({ campo, esperado: expected[campo], obtenido: value });
    }
  }
  return { ok: differences.length === 0, diferencias: differences };
}
