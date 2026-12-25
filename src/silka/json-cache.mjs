import fs from 'node:fs';

/** @type {Map<string, { key:string, data:any }>} */
const kept = new Map();

/** @param {string} file */
function identity(file) {
  const s = fs.statSync(file, { bigint: true });
  return `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;
}

/**
 * After this process replaced the file, under its lock: the first read of a new file waits for the antivirus.
 * @param {string} file @param {unknown} data what it has now, which nobody may change from here on
 */
export function wroteShared(file, data) {
  kept.set(file, { key: identity(file), data });
}

/**
 * Reads a JSON file that others replace, and parses it again only when it is another file. Everybody
 * gets the same object, so nobody may change it.
 * @param {string} file @returns {any}
 */
export function readShared(file) {
  const key = identity(file);
  const known = kept.get(file);
  if (known?.key === key) return known.data;
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (kept.size > 1000) kept.clear();
  // A file replaced between both steps has another key, so the next look reads it again.
  kept.set(file, { key, data });
  return data;
}
