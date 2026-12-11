import fs from 'node:fs';
import path from 'node:path';

const LOCKFILES = ['package-lock.json', 'pnpm-lock.yaml', 'yarn.lock'];

/** Compare Node files between two roots.
 * @param {string} repoRoot
 * @param {string} worktreePath
 * @returns {boolean}
 */
export function nodeLockfilesMatch(repoRoot, worktreePath) {
  const a = path.resolve(repoRoot);
  const b = path.resolve(worktreePath);
  for (const name of LOCKFILES) {
    const pa = path.join(a, name);
    const pb = path.join(b, name);
    if (fs.existsSync(pa) || fs.existsSync(pb)) {
      if (!fs.existsSync(pa) || !fs.existsSync(pb)) return false;
      /**
       * @param {string} p
       * @returns {string}
       */
      const norm = (p) => fs.readFileSync(p).toString('utf8').replace(/\r\n/g, '\n');
      return norm(pa) === norm(pb);
    }
  }
  return false;
}

/** node_modules is link or junction (not a material directory).
 * @param {string} nmPath
 * @returns {boolean}
 */
export function isNodeModulesLink(nmPath) {
  let st;
  try {
    // lstat examines the entry even when a symbolic link's target is gone.
    st = fs.lstatSync(nmPath);
  } catch (err) {
    if (typeof err === 'object' && err !== null && 'code' in err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) return false;
    throw err;
  }
  if (st.isSymbolicLink()) return true;
  if (process.platform === 'win32') {
    try {
      const target = fs.readlinkSync(nmPath);
      return Boolean(target);
    } catch {
      return false;
    }
  }
  return false;
}

/** Remove only the link; never erase the tree from the destination.
 * @param {string} worktreePath
 * @returns {{ removed: boolean, path?: string, error?: string }}
 */
export function removeLinkedNodeModules(worktreePath) {
  const nm = path.join(path.resolve(worktreePath), 'node_modules');
  if (!isNodeModulesLink(nm)) return { removed: false };
  try {
    if (process.platform === 'win32') {
      // Directory junctions are reparse points. Preserve the known Windows
      // removal path; never recurse into the link's target.
      fs.rmdirSync(nm);
    } else {
      // POSIX rmdir rejects symlinks, even ones that target a directory.
      fs.unlinkSync(nm);
    }
    return { removed: true, path: nm };
  } catch (err) {
    return { removed: false, error: String(err) };
  }
}

/** Before git worktree remove / rmSync from worktree: unhook node_modules linked.
 * @param {string} repoRoot
 * @param {string} worktreePath
 * @returns {{ removed: boolean, path?: string, error?: string, mainNodeModulesIntact: boolean }}
 */
export function prepareWorktreeRemoval(repoRoot, worktreePath) {
  const wt = path.resolve(worktreePath);
  const mainNm = path.join(path.resolve(repoRoot), 'node_modules');
  const hadMain = fs.existsSync(mainNm);
  const mainEntriesBefore = hadMain ? safeReaddir(mainNm).length : 0;
  const unlink = removeLinkedNodeModules(wt);
  // Real check: the repository node_modules and its contents still exist; removal did not follow the link.
  const mainOk = !hadMain || (fs.existsSync(mainNm) && safeReaddir(mainNm).length === mainEntriesBefore);
  return { ...unlink, mainNodeModulesIntact: mainOk };
}

/**
 * @param {string} dir
 * @returns {string[]}
 */
function safeReaddir(dir) {
  try { return fs.readdirSync(dir); } catch { return []; }
}