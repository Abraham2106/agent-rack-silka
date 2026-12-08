import fs from 'node:fs';
import path from 'node:path';

const LOCKFILES = ['package-lock.json', 'pnpm-lock.yaml', 'yarn.lock'];

/** Compara lockfiles Node entre dos raíces. */
export function nodeLockfilesMatch(repoRoot, worktreePath) {
  const a = path.resolve(repoRoot);
  const b = path.resolve(worktreePath);
  for (const name of LOCKFILES) {
    const pa = path.join(a, name);
    const pb = path.join(b, name);
    if (fs.existsSync(pa) || fs.existsSync(pb)) {
      if (!fs.existsSync(pa) || !fs.existsSync(pb)) return false;
      const norm = (p) => fs.readFileSync(p).toString('utf8').replace(/\r\n/g, '\n');
      return norm(pa) === norm(pb);
    }
  }
  return false;
}

/** node_modules es enlace o junction (no un directorio material). */
export function isNodeModulesLink(nmPath) {
  let st;
  try {
    // lstat examines the entry even when a symbolic link's target is gone.
    st = fs.lstatSync(nmPath);
  } catch (err) {
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return false;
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

/** Quita solo el enlace; nunca borra el árbol del destino. */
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

/** Antes de git worktree remove / rmSync del worktree: desengancha node_modules enlazado. */
export function prepareWorktreeRemoval(repoRoot, worktreePath) {
  const wt = path.resolve(worktreePath);
  const mainNm = path.join(path.resolve(repoRoot), 'node_modules');
  const hadMain = fs.existsSync(mainNm);
  const mainEntriesBefore = hadMain ? safeReaddir(mainNm).length : 0;
  const unlink = removeLinkedNodeModules(wt);
  // Comprobación real: el node_modules del repo sigue existiendo y con sus entradas (el enlace se quitó sin seguirlo).
  const mainOk = !hadMain || (fs.existsSync(mainNm) && safeReaddir(mainNm).length === mainEntriesBefore);
  return { ...unlink, mainNodeModulesIntact: mainOk };
}

function safeReaddir(dir) {
  try { return fs.readdirSync(dir); } catch { return []; }
}