// What Git keeps in small files, read without starting Git. On Windows a process costs far more than all the
// work of the hub in one pass, and a launch asked for these facts five times.
// Every function answers `undefined` when only Git can tell, and the caller asks it then.
import fs from 'node:fs';
import path from 'node:path';

const HASH = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

/** @param {string} file @returns {string|undefined} undefined only when there is no such file */
function read(file) {
  try { return fs.readFileSync(file, 'utf8').trim(); } catch (e) {
    if (['ENOENT', 'ENOTDIR'].includes(String(/** @type {{code?:string}} */ (e).code))) return undefined;
    throw e;
  }
}

/** @type {Map<string, { key:string, shared:string|undefined, folders:{ own:string, common:string } }>} */
const found = new Map();

/**
 * @param {string} root the top folder of a checkout, main or linked
 * @returns {{ own:string, common:string }|undefined} its Git folder, and the one it shares with the other checkouts
 */
export function gitFolders(root) {
  // These variables make Git look somewhere else.
  if (process.env.GIT_DIR || process.env.GIT_COMMON_DIR) return undefined;
  try {
    const link = path.join(root, '.git');
    const stat = fs.statSync(link, { bigint: true });
    // The same file or folder leads to the same Git folder. Where that one says that the rest is, a worker can change.
    const key = [stat.dev, stat.ino, stat.birthtimeNs, stat.isDirectory() ? '' : stat.mtimeNs].join();
    const known = found.get(root);
    // Git can move the branches of a repository to the other format at any time.
    if (known?.key === key && read(path.join(known.folders.own, 'commondir')) === known.shared) return fs.existsSync(path.join(known.folders.common, 'reftable')) ? undefined : known.folders;
    let own = link;
    if (!stat.isDirectory()) {
      const target = /^gitdir: (.+)$/.exec(read(link) ?? '')?.[1];
      if (!target) return undefined;
      own = path.resolve(root, target);
    }
    const shared = read(path.join(own, 'commondir'));
    const common = shared ? path.resolve(own, shared) : own;
    // Branches in another format are not in files that can be read here.
    if (!fs.existsSync(path.join(own, 'HEAD')) || !fs.existsSync(path.join(common, 'objects')) || fs.existsSync(path.join(common, 'reftable'))) return undefined;
    if (found.size > 5000) found.clear();
    found.set(root, { key, shared, folders: { own, common } });
    return { own, common };
  } catch { return undefined; }
}

/** @param {string} root @returns {string|undefined} the full name of the branch of this checkout; none when it is on a commit */
export function headBranch(root) {
  const folders = gitFolders(root);
  return folders && /^ref: (refs\/heads\/\S+)$/.exec(read(path.join(folders.own, 'HEAD')) ?? '')?.[1];
}

/** @param {string} root @param {string} branch full name @returns {string|null|undefined} its commit, or null when it does not exist */
export function branchTip(root, branch) {
  const folders = gitFolders(root);
  if (!folders || !branch.startsWith('refs/heads/') || branch.split('/').includes('..')) return undefined;
  try {
    // Packing writes the list first and deletes the file later, so this order never misses a branch.
    const loose = read(path.join(folders.common, branch));
    if (loose !== undefined) return HASH.test(loose) ? loose : undefined;
    const line = (read(path.join(folders.common, 'packed-refs')) ?? '').split('\n').find(l => l.trimEnd().endsWith(' ' + branch));
    if (!line) return null;
    const tip = line.slice(0, line.indexOf(' '));
    return HASH.test(tip) ? tip : undefined;
  } catch { return undefined; }
}

/** @param {string} root @returns {string|undefined} the commit of this checkout */
export function headCommit(root) {
  const branch = headBranch(root);
  if (branch) return branchTip(root, branch) ?? undefined;
  const folders = gitFolders(root);
  const head = folders && read(path.join(folders.own, 'HEAD'));
  return head && HASH.test(head) ? head : undefined;
}
