import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { aside } from './aside.mjs';
import { withFileLock, writeAtomic } from './lock.mjs';
import { currentCommit, findGitRoot, gitRun } from './tasks/git.mjs';
import { branchTip, gitFolders, headBranch } from './tasks/git-files.mjs';
import { branchName, createTaskWorktree, hideDeniedFiles, isValidWorktree, worktreePath } from './tasks/worktree.mjs';
import { redactSecrets } from './redact.mjs';
import { pathsEqual } from './paths.mjs';
import { observedDiff, observedState, worktreeArtifactIdentity } from './project-evidence.mjs';

const projectIdPattern = /^[0-9a-f-]{36}$/;
const sourcePattern = /^[a-z0-9_.:-]{1,100}$/i;
/**
 * A project for a child ensemble, on the repository and base of its parent. The request names it, so asking again finds it.
 * @param {string} directory @param {ProjectRecord} parent @param {string} request @param {string} name
 * @returns {{projectSessionId:string, name:string}}
 */
export function openChildProject(directory, parent, request, name) {
  const file = path.join(directory, 'projects.json');
  return withFileLock(file + '.lock', () => {
    /** @type {{version:number, projects:ProjectRecord[]}} */
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    const sourceSessionId = 'child:' + request;
    const old = data.projects.find(p => p.origin === parent.origin && p.sourceSessionId === sourceSessionId);
    if (old) return { projectSessionId: old.id, name: old.name };
    const { root, origin, baseCommit } = parent;
    const project = { id: randomUUID(), name: parent.name.slice(0, 80 - name.length - 3) + ' · ' + name, root, origin, sourceSessionId, baseCommit, openedAt: new Date().toISOString() };
    writeAtomic(file, JSON.stringify({ version: 1, projects: [...data.projects, project] }) + '\n');
    return { projectSessionId: project.id, name: project.name };
  });
}

/**
 * @typedef {Error & { code: string }} ProjectError
 * @typedef {{ id: string, name: string, root: string, origin: string, baseCommit: string, baseHistory?: {from:string,to:string,reason:string,at:string}[], openedAt: string, sourceSessionId?: string, [key: string]: unknown }} ProjectRecord
 * @typedef {{ projectSessionId: string, name: string, workspace: string | undefined, origin: string, baseCommit: string, openedAt: string }} ProjectView
 * @typedef {{ alias: string, root: string }} ProjectRootEntry
 * @typedef {{ directory: string, roots: () => ProjectRootEntry[], resolveWorkspace: (alias: string) => string, ensureReady: () => Promise<unknown> }} CreateProjectSessionsOpts
 * @typedef {{ advanceBase: (id:string,expected:unknown,next:unknown,reason:unknown)=>unknown, requireProject: (id: string) => ProjectRecord, open: (raw: Record<string, unknown>, clientName?: string) => Promise<ProjectView>, find: (raw?: Record<string, unknown>) => { matches: ProjectView[], total: number, ambiguous: boolean }, describe: (id: string) => ProjectView }} ProjectSessionsApi
 * @typedef {{ workspace?: string, name?: unknown, sourceSessionId?: unknown, [key: string]: unknown }} OpenInput
 * @typedef {{ name?: string, origin?: string }} FindInput
 * @typedef {{ baseCommit?: unknown, taskId?: string, worktreePath?: string, branch?: unknown, [key: string]: unknown }} ProjectTaskInput
 * @typedef {{ taskId: string, worktreePath: string, branch: string }} RequiredProjectTask
 */

/** @param {string} code @param {string} message @returns {ProjectError} */
const fail = (code, message) => Object.assign(new Error(message), { code });
/** @param {string} value @returns {string} */
const normalize = (value) => value.normalize('NFKC').toLowerCase();

/** @param {CreateProjectSessionsOpts} opts @returns {ProjectSessionsApi} */
export function createProjectSessions({ directory, roots, resolveWorkspace, ensureReady }) {
  const file = path.join(directory, 'projects.json');
  /**
   * @template T
   * @param {(rows: ProjectRecord[]) => { rows?: ProjectRecord[], value: T }} action
   * @returns {T}
   */
  const store = (action) => {
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    return withFileLock(file + '.lock', () => {
      /** @type {{ version: number, projects: ProjectRecord[] }} */
      let data;
      try { data = JSON.parse(fs.readFileSync(file, 'utf8')); }
      catch (error) {
        const e = /** @type {{ code?: unknown } | null | undefined} */ (error);
        if (e?.code !== 'ENOENT') throw error;
        data = { version: 1, projects: [] };
      }
      if (data.version !== 1 || !Array.isArray(data.projects)) throw fail('E_STATE', 'Registration of invalid projects.');
      const { rows, value } = action(data.projects);
      if (rows) writeAtomic(file, JSON.stringify({ version: 1, projects: rows }) + '\n');
      return value;
    });
  };
  /** @param {string} root @returns {string[]} */
  const aliases = (root) => roots().filter((item) => pathsEqual(item.root, root)).map((item) => item.alias);
  /** @param {ProjectRecord} project @param {(string | undefined)[]} [allowed] @returns {ProjectView} */
  const view = (project, allowed = aliases(project.root)) => ({
    projectSessionId: project.id, name: project.name, workspace: allowed[0],
    origin: project.origin, baseCommit: project.baseCommit, openedAt: project.openedAt,
  });

  /** @param {string} id @returns {ProjectRecord} */
  function requireProject(id) {
    if (typeof id !== 'string' || !projectIdPattern.test(id)) throw fail('E_INPUT', 'Full projectSessionId required.');
    const project = store((rows) => ({ value: rows.find((item) => item.id === id) }));
    if (!project || !aliases(project.root).length) throw fail('E_NOT_FOUND', 'Project session not available to this client.');
    return project;
  }

  return {
    requireProject,
    /** @param {string} id @param {unknown} expected @param {unknown} next @param {unknown} reason */
    advanceBase(id, expected, next, reason) {
      requireProject(id);
      if (typeof reason !== 'string' || !reason.trim() || reason.length > 3000 || redactSecrets(reason) !== reason
        || typeof next !== 'string' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(next) || expected === next) {
        throw fail('E_INPUT', 'Provide a new commit and a reason.');
      }
      return store(rows => {
        const project = rows.find(row => row.id === id);
        if (!project || project.origin !== 'silka-ensemble' || project.baseCommit !== expected
          || currentCommit(project.root) !== next
          || !gitRun(project.root, ['merge-base', '--is-ancestor', project.baseCommit, next]).ok) {
          throw fail('E_CONFLICT', 'Expected the current base and a descendant at HEAD.');
        }
        const change = { from: project.baseCommit, to: next, reason, at: new Date().toISOString() };
        project.baseHistory = [...(project.baseHistory ?? []), change];
        project.baseCommit = next;
        return { rows, value: change };
      });
    },
    /**
     * @param {Record<string, unknown> | null | undefined} raw @param {string} [clientName]
     * @returns {Promise<ProjectView>}
     */
    async open(raw, clientName) {
      if (!raw || Object.keys(raw).some((key) => !['workspace', 'name', 'sourceSessionId'].includes(key))) {
        throw fail('E_INPUT', 'Use workspace, name and, optionally, sourceSessionId.');
      }
      const input = /** @type {OpenInput} */ (raw);
      const { workspace, sourceSessionId } = input;
      const name = typeof input.name === 'string' ? input.name.trim() : '';
      if (!name || name.length > 80 || /[\u0000-\u001f/\\]/.test(name) || redactSecrets(name) !== name ||
          (sourceSessionId !== undefined && (typeof sourceSessionId !== 'string' || !sourcePattern.test(sourceSessionId)))) {
        throw fail('E_INPUT', 'Name or identifier of invalid origin.');
      }
      const origin = String(clientName || 'cliente-local').toLowerCase().replace(/[^a-z0-9_.-]/g, '-').slice(0, 60);
      const root = resolveWorkspace(/** @type {string} */ (workspace));
      if (findGitRoot(root) !== root) throw fail('E_SCOPE', 'Record the root of the Git checkout, not a subfolder.');
      // Fresh pin: read HEAD after ensureReady, which may have advanced it
      // while waiting for the hub. Reopening still returns the original pin
      // (an existing identity returns before a new row is created).
      await ensureReady();
      const baseCommit = currentCommit(root);
      if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(baseCommit)) throw fail('E_STATE', 'You couldn\'t fix a base commit.');
      return store((rows) => {
        const existing = rows.find((item) => pathsEqual(item.root, root) && normalize(item.name) === normalize(name)
          && item.origin === origin && item.sourceSessionId === sourceSessionId);
        if (existing) return { value: view(existing, [workspace]) };
        /** @type {ProjectRecord} */
        const project = { id: randomUUID(), name, root, origin, sourceSessionId: /** @type {string | undefined} */ (sourceSessionId), baseCommit, openedAt: new Date().toISOString() };
        return { rows: [...rows, project], value: view(project, [workspace]) };
      });
    },
    /**
     * @param {Record<string, unknown> | null} [raw]
     * @returns {{ matches: ProjectView[], total: number, ambiguous: boolean }}
     */
    find(raw = {}) {
      const input = /** @type {FindInput} */ (raw);
      if (!raw || Object.keys(raw).some((key) => !['name', 'origin'].includes(key)) ||
          (input.name !== undefined && (typeof input.name !== 'string' || !input.name.trim() || input.name.length > 80)) ||
          (input.origin !== undefined && (typeof input.origin !== 'string' || !sourcePattern.test(input.origin)))) {
        throw fail('E_INPUT', 'Use valid name or origin for the search.');
      }
      const query = input.name && normalize(input.name.trim());
      const queryOrigin = input.origin;
      const allowed = roots();
      return store((rows) => {
        const matches = rows.filter((row) => (!query || normalize(row.name) === query)
          && (!queryOrigin || row.origin === queryOrigin.toLowerCase())).reverse()
          .flatMap((row) => {
            const rootAliases = allowed.filter((item) => pathsEqual(item.root, row.root)).map((item) => item.alias);
            return rootAliases.length ? [view(row, rootAliases)] : [];
          });
        return { value: { matches: matches.slice(0, 30), total: matches.length, ambiguous: matches.length > 1 } };
      });
    },
    /** @param {string} id @returns {ProjectView} */
    describe(id) { return view(requireProject(id)); },
  };
}

/** Copies that were made whole and that no agent has got yet, with what was found in them. @type {Map<string, { hiddenSecrets:string[] }>} */
const whole = new Map();

/** @param {ProjectRecord} project @param {string} key */
const copyOf = (project, key) => {
  const taskId = 'shared-' + project.id.replaceAll('-', '').slice(0, 12) + '-' + key.slice(0, 24);
  return { taskId, wt: worktreePath(project.root, taskId), branch: branchName(taskId) };
};

/**
 * Makes the copy of a worker before its launch, so that several are made at once and the hub does not stop.
 * It never fails: what it leaves undone, `prepareProjectWorktree` does or repairs.
 * @param {ProjectRecord} project @param {string} key
 */
export async function warmProjectWorktree(project, key) {
  const { taskId, wt } = copyOf(project, key);
  if (whole.has(wt) || fs.existsSync(wt)) return;
  const made = await aside('makeCopy', project, taskId).catch(() => undefined);
  if (made) whole.set(wt, made);
}

/** For the thread of `warmProjectWorktree`. @param {ProjectRecord} project @param {string} taskId */
export function makeCopy(project, taskId) {
  const { hiddenSecrets, ...copy } = createTaskWorktree(project.root, taskId, project.baseCommit, { excludeState: false });
  // The antivirus looks at each new file when it is read first, and the hub is about to read these.
  if (!projectWorktreeExists(project, { taskId, ...copy })) throw Error('The new copy is not valid.');
  return { hiddenSecrets };
}

/**
 * @param {ProjectRecord} project @param {string} key
 * @returns {{ taskId: string, worktreePath: string, branch: string, baseCommit?: string, hiddenSecrets?: string[] }}
 */
export function prepareProjectWorktree(project, key) {
  const { taskId, wt: expectedPath, branch } = copyOf(project, key);
  // Idempotent: a launch that failed definitively after preparing (e.g. the
  // hub never received the create) cleared its reservation but left this
  // worktree behind; the retry under the same key must reuse it, not die
  // on "worktree already exists". Reuse additionally requires HEAD to still
  // sit exactly on the pinned baseCommit — a branch that gained commits
  // inside the worktree must not silently become a new task's base. (HEAD
  // only, not a clean tree: the worktree's own .silka/ state may dirty it.)
  // An existing-but-invalid path with files in it still falls through to
  // createTaskWorktree's error — nothing is deleted there.
  const made = whole.get(expectedPath);
  if (made) {
    whole.delete(expectedPath);
    return { taskId, worktreePath: expectedPath, branch, baseCommit: project.baseCommit, ...made };
  }
  const exists = fs.existsSync(expectedPath);
  let headMatchesBase = false;
  if (exists) {
    try { headMatchesBase = currentCommit(expectedPath) === project.baseCommit; } catch { headMatchesBase = false; }
  }
  if (headMatchesBase
    && projectWorktreeExists(project, { taskId, worktreePath: expectedPath, branch })) {
    finishWorktree(project, expectedPath);
    return { taskId, worktreePath: expectedPath, branch, baseCommit: project.baseCommit };
  }
  // Killed before HEAD was written, `git worktree add` leaves the branch, maybe
  // registered and locked, and at most a directory holding only `.git`. Those
  // block every retry. A branch that moved off the base is somebody's work.
  const known = branchTip(project.root, 'refs/heads/' + branch);
  const tip = known === undefined ? gitRun(project.root, ['rev-parse', '--verify', '--quiet', 'refs/heads/' + branch], { repoRoot: project.root }).stdout.trim() : known;
  if (tip === project.baseCommit
    && (!exists || fs.readdirSync(expectedPath).every((name) => name === '.git'))) {
    // Not recursive on purpose: it can only remove Git's link file and an empty directory.
    fs.rmSync(path.join(expectedPath, '.git'), { force: true });
    if (exists) fs.rmdirSync(expectedPath);
    // Forced twice because of the lock; the directory is gone, so this only drops the registration.
    gitRun(project.root, ['worktree', 'remove', '--force', '--force', expectedPath], { repoRoot: project.root });
    gitRun(project.root, ['branch', '-D', branch], { repoRoot: project.root });
  }
  return { taskId, ...createTaskWorktree(project.root, taskId, project.baseCommit, { excludeState: false }) };
}

/**
 * Completes a `git worktree add` killed during or after its checkout. No worker has run here yet,
 * so tracked files that differ from the base are Git's unfinished ones. Repairing in place deletes
 * no directory, and changes nothing in a worktree that was complete.
 * @param {ProjectRecord} project @param {string} wt @returns {void}
 */
function finishWorktree(project, wt) {
  const gitDir = gitRun(wt, ['rev-parse', '--absolute-git-dir'], { repoRoot: project.root });
  if (!gitDir.ok) throw new Error(gitDir.stderr || 'git rev-parse failed');
  const inGitDir = (/** @type {string} */ name) => path.join(gitDir.stdout.trim(), name);
  fs.rmSync(inGitDir('index.lock'), { force: true });
  // The command `git worktree add` itself runs here.
  const reset = gitRun(wt, ['reset', '--hard', '--no-recurse-submodules', project.baseCommit], { repoRoot: project.root });
  if (!reset.ok) throw new Error(reset.stderr || 'git reset failed');
  // Git's own lock would stop a later removal; one placed by a person stays.
  if (fs.existsSync(inGitDir('locked')) && fs.readFileSync(inGitDir('locked'), 'utf8').trim() === 'initializing') {
    gitRun(project.root, ['worktree', 'unlock', wt], { repoRoot: project.root });
  }
  hideDeniedFiles(wt);
}

/** The files are only asked when the names differ. @param {string} a @param {string} b */
const samePlace = (a, b) => path.resolve(a) === path.resolve(b) || fs.realpathSync(a) === fs.realpathSync(b);

/** @param {ProjectRecord} project @param {ProjectTaskInput} task @returns {boolean} */
export function projectWorktreeExists(project, task) {
  const t = /** @type {RequiredProjectTask} */ (task);
  try {
    // Both sides realpath'd: a junctioned SILKA_DATA_DIR makes the stored
    // spelling may differ from the real path without the worktree being wrong.
    if (!samePlace(t.worktreePath, worktreePath(project.root, t.taskId))) return false;
    const [main, linked] = [gitFolders(project.root), gitFolders(t.worktreePath)];
    if (main && linked) return headBranch(t.worktreePath) === 'refs/heads/' + t.branch && samePlace(main.common, linked.common);
    if (!isValidWorktree(t.worktreePath)) return false;
    const args = ['rev-parse', '--path-format=absolute', '--git-common-dir'];
    const rootCommon = gitRun(project.root, args, { repoRoot: project.root });
    const info = gitRun(t.worktreePath, [...args, '--symbolic-full-name', 'HEAD'], { repoRoot: project.root });
    const output = info.stdout.trimEnd();
    const separator = output.lastIndexOf('\n');
    return rootCommon.ok && info.ok && separator > 0
      && output.slice(separator + 1) === 'refs/heads/' + t.branch
      && fs.realpathSync(rootCommon.stdout.trim()) === fs.realpathSync(output.slice(0, separator).trim());
  } catch { return false; }
}

/**
 * @param {ProjectRecord} project @param {ProjectTaskInput} task
 * @returns {{ available: false } | { available: true, branch: string, baseCommit: string, files: string[], fileCount: number, added: number, removed: number }}
 */
export function projectChanges(project, task) {
  const t = /** @type {RequiredProjectTask} */ (task);
  if (!projectWorktreeExists(project, task)) return { available: false };
  const baseCommit = typeof task.baseCommit === 'string' ? task.baseCommit : project.baseCommit;
  return changesOf(t.branch, baseCommit, observedDiff(t.worktreePath, baseCommit));
}

/**
 * The same and what else a delivery needs. It runs in another thread.
 * @param {ProjectRecord} project @param {ProjectTaskInput} task
 * @returns {Promise<{ changes: ReturnType<typeof projectChanges>, dirty: boolean, commit?: string, failed?: string }>} failed: the copy is there and Git could not look at it
 */
export async function lookAtProject(project, task) {
  const t = /** @type {RequiredProjectTask} */ (task);
  if (!projectWorktreeExists(project, task)) return { changes: { available: false }, dirty: true, ...(fs.existsSync(t.worktreePath) ? { failed: 'its copy is not on its branch' } : {}) };
  const baseCommit = typeof task.baseCommit === 'string' ? task.baseCommit : project.baseCommit;
  const state = await observedState(t.worktreePath, baseCommit);
  return 'failed' in state ? { changes: { available: false }, dirty: true, failed: state.failed }
    : { changes: changesOf(t.branch, baseCommit, state.diff), dirty: state.dirty, commit: currentCommit(t.worktreePath) };
}

/** @param {ProjectRecord} project @param {ProjectTaskInput} task @returns {ReturnType<typeof lookAtProject>} */
export const projectState = (project, task) => aside('lookAtProject', project, task)
  .catch(e => ({ changes: { available: false }, dirty: true, failed: String(e?.message) }));

/** @param {string} branch @param {string} baseCommit @param {ReturnType<typeof observedDiff>} diff @returns {ReturnType<typeof projectChanges>} */
function changesOf(branch, baseCommit, diff) {
  if (!diff) return { available: false };
  return {
    available: true, branch, baseCommit,
    files: diff.files.slice(0, 30).map((file) => redactSecrets(file).slice(0, 180)),
    fileCount: diff.files.length, added: diff.added, removed: diff.removed,
  };
}

/** @param {ProjectRecord} project @param {ProjectTaskInput} task @returns {string | null} */
export function projectArtifactIdentity(project, task) {
  return projectWorktreeExists(project, task) ? worktreeArtifactIdentity(task.worktreePath, typeof task.baseCommit === 'string' ? task.baseCommit : project.baseCommit) : null;
}
