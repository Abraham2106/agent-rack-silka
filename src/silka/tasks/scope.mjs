/**
 * @param {string} glob
 * @returns {RegExp}
 */
function globToRegex(glob) {
  const esc = glob.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  const body = esc
    .replace(/\*\*/g, '\0')
    .replace(/\*/g, '[^/\\\\]*')
    .replace(/\0/g, '.*')
    .replace(/\?/g, '[^/\\\\]');
  return new RegExp(`^${body}$`, 'i');
}

/**
 * @param {string} file
 * @param {readonly string[] | null | undefined} scopes
 * @returns {boolean}
 */
export function pathInScope(file, scopes) {
  const norm = file.replace(/\\/g, '/');
  for (const scope of scopes || []) {
    const s = scope.replace(/\\/g, '/');
    if (s.endsWith('/') && norm.startsWith(s)) return true;
    if (!s.includes('*') && !s.includes('?')) {
      if (norm === s || norm.startsWith(`${s}/`)) return true;
      continue;
    }
    if (globToRegex(s).test(norm)) return true;
  }
  return false;
}

/**
 * @param {readonly string[] | null | undefined} files
 * @param {readonly string[] | null | undefined} scopes
 * @returns {{ inScope: string[], outOfScope: string[] }}
 */
export function partitionByScope(files, scopes) {
  /** @type {string[]} */
  const inScope = [];
  /** @type {string[]} */
  const outOfScope = [];
  for (const file of files || []) {
    const rel = file.replace(/\\/g, '/');
    if (pathInScope(rel, scopes)) inScope.push(rel);
    else outOfScope.push(rel);
  }
  return { inScope, outOfScope };
}