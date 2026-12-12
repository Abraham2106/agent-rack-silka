// Diff by lines (LCS) to show what `silka setup` would change. The files are small
// (config of agent-rack, bridge entry), so the quadratic cost is acceptable.

/**
 * Lines with prefix: "equal," - "is removed," + "is added. Empty if identical.
 * @param {unknown} before
 * @param {unknown} after
 * @returns {string[]}
 */
export function lineDiff(before, after) {
  const a = String(before ?? '').split('\n');
  const b = String(after ?? '').split('\n');
  if (a.join('\n') === b.join('\n')) return [];
  const n = a.length;
  const m = b.length;
  /** @type {number[][]} */
  const lcs = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i -= 1) {
    const row = /** @type {number[]} */ (lcs[i]);
    const nextRow = /** @type {number[]} */ (lcs[i + 1]);
    for (let j = m - 1; j >= 0; j -= 1) {
      row[j] = a[i] === b[j]
        ? /** @type {number} */ (nextRow[j + 1]) + 1
        : Math.max(/** @type {number} */ (nextRow[j]), /** @type {number} */ (row[j + 1]));
    }
  }
  /** @type {string[]} */
  const out = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) { out.push(`  ${a[i]}`); i += 1; j += 1; }
    else if (/** @type {number} */ (/** @type {number[]} */ (lcs[i + 1])[j]) >= /** @type {number} */ (/** @type {number[]} */ (lcs[i])[j + 1])) { out.push(`- ${a[i]}`); i += 1; }
    else { out.push(`+ ${b[j]}`); j += 1; }
  }
  while (i < n) { out.push(`- ${a[i]}`); i += 1; }
  while (j < m) { out.push(`+ ${b[j]}`); j += 1; }
  return out;
}
