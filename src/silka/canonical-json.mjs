// Canonical JSON: deterministic serialization (object keys sorted
// recursively, arrays in authored order, UTF-8) shared by templates.mjs
// (template hashes) and release-signing.mjs (Ed25519 manifest signatures).
// Leaf module with no imports: it exists so release-signing.mjs does not
// import templates.mjs, which itself imports release-signing.mjs (the
// 2026-12-10 audit's only trivially breakable cycle; enforced by a
// no-restricted-imports rule in eslint.config.mjs).

/**
 * Deterministic JSON: keys sorted recursively; arrays keep authored order.
 * @param {unknown} value
 * @returns {string}
 */
export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  const record = /** @type {Record<string, unknown>} */ (value);
  /** @type {string[]} */
  const parts = [];
  for (const key of Object.keys(record).sort()) {
    if (record[key] === undefined) continue;
    parts.push(`${JSON.stringify(key)}:${canonicalJson(record[key])}`);
  }
  return `{${parts.join(',')}}`;
}
