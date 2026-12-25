import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { gitRun, gitSoon } from './tasks/git.mjs';

/** @typedef {{ files: string[], added: number, removed: number }} ObservedDiff */

/** @param {string | undefined} cwd @param {Array<string | undefined>} args @returns {ReturnType<typeof gitRun>} */
const git = (cwd, args) => gitRun(/** @type {string} */ (cwd), /** @type {string[]} */ (args), { timeoutMs: 5000 });
/** @param {string | undefined} cwd @returns {string[] | null} */
const untracked = (cwd) => {
  const r = git(cwd, ['ls-files', '--others', '--exclude-standard', '-z']);
  return r.ok ? r.stdout.split('\0').filter((f) => f && f !== '.silka/tasks.json') : null;
};

// One machine-readable diff gives both names and counts. Avoid separate
// --stat and --name-only processes, and distinguish failures from empty diffs.
/** @param {string | undefined} base */
const numstat = (base) => /** @type {string[]} */ (['diff', '--no-ext-diff', '--no-textconv', '--numstat', '-z', base, '--']);

/** @param {string | undefined} cwd @param {string | undefined} base @returns {ObservedDiff | null} */
export function observedDiff(cwd, base) {
  const d = git(cwd, numstat(base));
  if (!d.ok) return null;
  const u = untracked(cwd);
  return u && readDiff(d.stdout, u);
}

/**
 * The same and whether something is not committed, with two processes at once and without stopping the hub.
 * @param {string} cwd @param {string} base @returns {Promise<{ diff: ObservedDiff, dirty: boolean } | { failed: string }>}
 */
export async function observedState(cwd, base) {
  const [d, s] = await Promise.all([gitSoon(cwd, numstat(base)), gitSoon(cwd, ['--no-optional-locks', 'status', '--porcelain', '-z', '--untracked-files=all'])]);
  if (!d.ok || !s.ok) return { failed: (d.ok ? s : d).stderr.trim().slice(0, 200) || 'git ended with ' + (d.ok ? s : d).status };
  const diff = readDiff(d.stdout, s.stdout.split('\0').flatMap((row) => row.startsWith('?? ') && row.slice(3) !== '.silka/tasks.json' ? row.slice(3) : []));
  return diff ? { diff, dirty: s.stdout !== '' } : { failed: 'unknown answer of git diff' };
}

/** @param {string} stdout @param {string[]} u the files that Git does not know @returns {ObservedDiff | null} */
function readDiff(stdout, u) {
  const rows = stdout.split('\0');
  /** @type {Set<string>} */
  const files = new Set();
  let added = 0, removed = 0;
  for (let i = 0; rows[i]; i++) {
    const m = /^(\d+|-)\t(\d+|-)\t([\s\S]*)$/.exec(/** @type {string} */ (rows[i]));
    if (!m) return null;
    // Git emits old and new names as separate NUL-delimited values on rename.
    const file = m[3] || (i += 2, rows[i]);
    if (!file) return null;
    files.add(file);
    added += m[1] === '-' ? 0 : Number(m[1]);
    removed += m[2] === '-' ? 0 : Number(m[2]);
  }
  for (const file of u) files.add(file);
  return { files: [...files], added, removed };
}

// Hash the working artifact, not the JSON summary or the truncated file list.
// Files excluded by Git are out of the artifact. Unsupported or changing
// filesystem entries make verification unavailable, never accepted.
/** @param {string | undefined} cwd @param {string | undefined} base @returns {string | null} */
export function worktreeArtifactIdentity(cwd, base) {
  const diff = git(cwd, ['diff', '--no-ext-diff', '--no-textconv', '--binary', '--full-index', '--no-renames', base, '--']);
  const head = git(cwd, ['rev-parse', 'HEAD']);
  const paths = untracked(cwd);
  if (!diff.ok || !head.ok || !paths || paths.length > 1024) return null;
  const hash = createHash('sha256');
  /** @param {string | Buffer} value @returns {void} */
  const part = (value) => {
    const data = Buffer.isBuffer(value) ? value : Buffer.from(value);
    hash.update(String(data.length) + ':').update(data);
  };
  part('silka-worktree-v1'); part(/** @type {string} */ (base)); part(head.stdout.trim()); part(diff.stdout);
  let remaining = 16 * 1024 * 1024;
  // A bootstrap Git checkout may contain symlinks. Do not follow an untracked
  // symlink, a junction, or a path that is no longer inside this worktree.
  try {
    const root = fs.realpathSync(/** @type {string} */ (cwd));
    for (const name of paths.sort()) {
      if (name.includes('\ufffd') || path.posix.isAbsolute(name) || path.win32.isAbsolute(name)) return null;
      const file = path.resolve(root, name);
      const relative = path.relative(root, file);
      if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)
        || fs.realpathSync(file) !== file) return null;
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.size > remaining) return null;
      const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
      try {
        const opened = fs.fstatSync(fd);
        if (!opened.isFile() || opened.ino !== stat.ino || opened.dev !== stat.dev
          || opened.size !== stat.size) return null;
        const data = Buffer.alloc(opened.size + 1);
        let used = 0;
        while (used < data.length) {
          const read = fs.readSync(fd, data, used, data.length - used, null);
          if (!read) break;
          used += read;
        }
        const after = fs.fstatSync(fd);
        if (used !== opened.size || after.mtimeMs !== opened.mtimeMs || after.size !== opened.size) return null;
        part(name); part(opened.mode & 0o111 ? 'executable' : 'regular'); part(data.subarray(0, used));
        remaining -= used;
      } finally { fs.closeSync(fd); }
    }
  } catch { return null; }
  return hash.digest('hex');
}
