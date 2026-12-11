import { gitRun } from '../tasks/git.mjs';

/**
 * @typedef {{ committed?: boolean, ok?: boolean, stderr?: string, stdout?: string, sha?: string }} DeliveryCommitResult
 * @typedef {{ ok: boolean, kind?: string, paths?: string[], stdout: string, stderr: string }} RebaseResult
 * @typedef {{ synced: boolean, reason?: string, stderr?: string }} SyncBuilderResult
 */

/**
 * Branch that advances the queue (do not confuse with the branch checked out in the builder's worktree).
 * @param {string} repoRoot
 * @returns {string}
 */
export function mergeDestBranch(repoRoot) {
  const main = gitRun(repoRoot, ['rev-parse', '--verify', 'refs/heads/main'], { repoRoot });
  if (main.ok) return 'main';
  const head = headBranchName(repoRoot);
  return head || 'main';
}

/**
 * @deprecated alias
 * @param {string} repoRoot
 * @returns {string}
 */
export function targetBranch(repoRoot) {
  return mergeDestBranch(repoRoot);
}

/**
 * @param {string} repoRoot
 * @returns {string | null}
 */
export function headSymbolicRef(repoRoot) {
  const r = gitRun(repoRoot, ['symbolic-ref', '-q', 'HEAD'], { repoRoot });
  if (!r.ok || !r.stdout.trim()) return null;
  return r.stdout.trim();
}

/**
 * @param {string} repoRoot
 * @returns {string | null}
 */
export function headBranchName(repoRoot) {
  const r = gitRun(repoRoot, ['rev-parse', '--abbrev-ref', 'HEAD'], { repoRoot });
  const name = r.stdout.trim();
  if (r.ok && name && name !== 'HEAD') return name;
  return null;
}

/**
 * @param {string} repoRoot
 * @param {string} dest
 * @returns {boolean}
 */
export function destCheckedOutInBuilder(repoRoot, dest) {
  return headSymbolicRef(repoRoot) === `refs/heads/${dest}`;
}

/**
 * @param {string} repoRoot
 * @param {string} ref
 * @returns {string}
 */
export function refSha(repoRoot, ref) {
  const r = gitRun(repoRoot, ['rev-parse', ref], { repoRoot });
  if (!r.ok) throw new Error(r.stderr || `rev-parse ${ref} failed`);
  return r.stdout.trim();
}

/**
 * @param {string} repoRoot
 * @returns {boolean}
 */
export function builderTreeDirty(repoRoot) {
  const st = gitRun(repoRoot, ['status', '--porcelain'], { repoRoot });
  const lines = st.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  return lines.some((line) => {
    const rel = line.slice(3).trim().replace(/\\/g, '/');
    return rel && rel !== '.silka' && !rel.startsWith('.silka/');
  });
}

/**
 * FR-MQ-05: only different if the target branch is checked out and the tree is dirty.
 * @param {string} repoRoot
 * @param {string} dest
 * @returns {boolean}
 */
export function shouldDeferForDirtyBuilder(repoRoot, dest) {
  return destCheckedOutInBuilder(repoRoot, dest) && builderTreeDirty(repoRoot);
}

/**
 * After CAS: `reset --hard` only if HEAD is the target branch (non-intact tree).
 * @param {string} repoRoot
 * @param {string} dest
 * @returns {SyncBuilderResult}
 */
export function syncBuilderToDestAfterCas(repoRoot, dest) {
  if (!destCheckedOutInBuilder(repoRoot, dest)) {
    return { synced: false, reason: 'head_not_dest' };
  }
  const r = gitRun(repoRoot, ['reset', '--hard', dest], { repoRoot });
  return { synced: r.ok, stderr: r.stderr };
}

/**
 * Delivery commit on the task branch (agent's uncommitted changes).
 * @param {string} worktreePath
 * @param {string} taskId
 * @param {{ repoRoot?: string }} [options]
 * @returns {DeliveryCommitResult}
 */
export function ensureDeliveryCommit(worktreePath, taskId, { repoRoot } = {}) {
  const st = gitRun(worktreePath, ['status', '--porcelain'], { repoRoot });
  if (!st.stdout.trim()) return { committed: false };
  gitRun(worktreePath, ['add', '-A'], { repoRoot });
  const r = gitRun(worktreePath, ['commit', '-m', `silka: entrega ${taskId}`], { repoRoot });
  if (!r.ok) {
    return { ok: false, stderr: r.stderr, stdout: r.stdout };
  }
  return { ok: true, committed: true, sha: refSha(worktreePath, 'HEAD') };
}

/**
 * @param {string} worktreePath
 * @param {string} destBranch
 * @param {{ repoRoot?: string }} [options]
 * @returns {RebaseResult}
 */
export function rebaseOntoTarget(worktreePath, destBranch, { repoRoot } = {}) {
  const r = gitRun(worktreePath, ['rebase', destBranch], { repoRoot });
  if (r.ok) {
    return { ok: true, stdout: r.stdout, stderr: r.stderr };
  }
  /** @type {string[]} */
  const paths = [];
  const diff = gitRun(worktreePath, ['diff', '--name-only', '--diff-filter=U'], { repoRoot });
  for (const line of diff.stdout.split(/\r?\n/)) {
    const p = line.trim();
    if (p) paths.push(p);
  }
  gitRun(worktreePath, ['rebase', '--abort'], { repoRoot });
  return {
    ok: false,
    kind: paths.length ? 'conflict' : 'rebase',
    paths,
    stdout: r.stdout,
    stderr: r.stderr,
  };
}

/**
 * Fast-forward with compare-and-swap (SEC-10).
 * @param {string} repoRoot
 * @param {string} ref
 * @param {string} newSha
 * @param {string} oldSha
 * @returns {{ ok: boolean, stderr: string, stdout: string }}
 */
export function updateRefCas(repoRoot, ref, newSha, oldSha) {
  const r = gitRun(repoRoot, ['update-ref', ref, newSha, oldSha], { repoRoot });
  return { ok: r.ok, stderr: r.stderr, stdout: r.stdout };
}
