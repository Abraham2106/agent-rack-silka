import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Sensitive file denial list (SEC-17). Agents do not receive these files in their
 * worktree or in its context, and a card whose diff touches them raises risk to high (SEC-08).
 *
 * Syntax type .gitignore: each pattern is a glob (`*`, `**` and `?`); without `/` it is compared with the
 * file name, with `/` it is compared against the repo-relative path. `~/` points to the user's
 * home and is compared against the absolute path. A pattern starting with `!` allows what
 * matched before (the last match wins). The configuration can replace the entire list with
 * `secretDenylist` in agent-rack/silka config; without it, it rules the default list.
 */
export const DEFAULT_SECRET_DENYLIST = Object.freeze([
  '.env*',
  '!.env.example',
  '~/.ssh/**',
  '*.pem',
  '*.key',
  'id_*',
]);

/**
 * The active list: the config's list if it is an array of strings, otherwise the default.
 * @param {{ secretDenylist?: unknown } | null} config
 * @returns {string[]}
 */
export function secretDenylist(config) {
  const list = config?.secretDenylist;
  if (Array.isArray(list) && list.every((/** @type {unknown} */ p) => typeof p === 'string')) return [...list];
  return [...DEFAULT_SECRET_DENYLIST];
}

/**
 * Silka config list (the same as that which reads hub.loadSilkaConfig: SILKA_CONFIG or
 * agent-rack.config.json at the root of Silka). It is read here and not with hub.mjs to not create a cycle
 * (hub starts the supervisor, who uses the manager). If there is no config or cannot be read, it rules the
 * default list: protection is never disabled by a reading error.
 */
export function silkaSecretDenylist() {
  try {
    const silkaRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
    const configPath = process.env.SILKA_CONFIG
      ? path.resolve(process.env.SILKA_CONFIG)
      : path.join(silkaRoot, 'agent-rack.config.json');
    return secretDenylist(JSON.parse(fs.readFileSync(configPath, 'utf8')));
  } catch {
    return secretDenylist(null);
  }
}

/**
 * @param {string} glob
 * @returns {RegExp}
 */
function globToRegExp(glob) {
  let re = '';
  for (let i = 0; i < glob.length; i += 1) {
    const c = glob[i] ?? '';
    if (c === '*') {
      if (glob[i + 1] === '*') {
        re += '.*';
        i += 1;
        if (glob[i + 1] === '/') i += 1;
      } else {
        re += '[^/]*';
      }
    } else if (c === '?') {
      re += '[^/]';
    } else {
      re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp(`^${re}$`, 'i');
}

/**
 * @param {string} file
 * @returns {string}
 */
function normalize(file) {
  return String(file).replace(/\\/g, '/').replace(/^\.\//, '');
}

/**
 * @typedef {{ homeDir?: string }} DenylistOptions
 */

/**
 * @param {string} pattern
 * @param {string} file
 * @param {DenylistOptions} options
 * @returns {boolean}
 */
function matchesOne(pattern, file, { homeDir }) {
  if (pattern.startsWith('~/')) {
    const home = normalize(homeDir || os.homedir()).replace(/\/$/, '');
    return globToRegExp(`${home}/${pattern.slice(2)}`).test(normalize(file));
  }
  if (pattern.includes('/')) {
    return globToRegExp(pattern.replace(/^\//, '')).test(normalize(file).replace(/^\//, ''));
  }
  const base = normalize(file).split('/').pop() ?? '';
  return globToRegExp(pattern).test(base);
}

/**
 * `file` House with a pattern with the same syntax as the denial list (without `!`)?
 * Workspace recipes (`copy`, `.worktreeinclude`) to choose files; denial follows
 * siendo `isDeniedPath`.
 */
/**
 * @param {string} pattern
 * @param {string} file
 * @param {DenylistOptions} [options]
 * @returns {boolean}
 */
export function matchesGlob(pattern, file, options = {}) {
  return matchesOne(pattern, file, options);
}

/** Is the file in the denial list? `file` can be relative to the repo or absolute.
 * @param {string} file
 * @param {readonly string[]} [patterns]
 * @param {DenylistOptions} [options]
 * @returns {boolean}
 */
export function isDeniedPath(file, patterns = DEFAULT_SECRET_DENYLIST, options = {}) {
  let denied = false;
  for (const raw of patterns) {
    const negate = raw.startsWith('!');
    const pattern = negate ? raw.slice(1) : raw;
    if (!pattern || !matchesOne(pattern, file, options)) continue;
    denied = !negate;
  }
  return denied;
}

/** Filter the list of paths and return only those denied.
 * @param {readonly string[] | null | undefined} files
 * @param {readonly string[]} [patterns]
 * @param {DenylistOptions} [options]
 * @returns {string[]}
 */
export function deniedFiles(files, patterns = DEFAULT_SECRET_DENYLIST, options = {}) {
  return (files || []).filter((file) => isDeniedPath(file, patterns, options));
}
