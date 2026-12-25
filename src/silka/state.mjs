import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { graphHint } from './graph.mjs';
import { pidAlive as processAlive, withFileLock, writeAtomic } from './lock.mjs';
import { readVigentDecisions } from './memory.mjs';
import { automaticMemoryEnabled } from './tasks/recipe.mjs';
import { recentInsertions } from './notes.mjs';
import { originLabel } from './origin.mjs';

/** @typedef {{code: string, hash?: string | null}} FileRow */
/** @typedef {Record<string, FileRow>} FileMap */
/** @typedef {{branch: string, head: string}} RepoInfo */
/** @typedef {{files: FileMap}} TaskStart */
/** @typedef {{id: string, agent: string, from?: string, branch?: string, base?: string, startedAt: string, finishedAt?: string | null, status: string, pid?: number, files: string[], ambiguous: string[], summary?: string, workspace?: string, start?: TaskStart | null, sessionId?: string, conversation?: {kind: string, id: string}, [key: string]: unknown}} TaskRecord */
/** @typedef {{key: string, file: string, taskIds: string[], at: string, resolved: boolean, resolvedAt?: string}} ConflictRow */
/** @typedef {{tasks: TaskRecord[], conflicts: ConflictRow[]}} TaskStore */
/** @typedef {{ok: boolean, out: string}} GitResult */
/** @typedef {{sessionId: string, workspace?: string, agentId?: string, createdAt?: string, [key: string]: unknown}} SessionLike */
/** @typedef {{at: string, author: string, sessionId: string, text: string}} DecisionRow */

const TWO_HOURS = 2 * 60 * 60 * 1000;
export const HEADER = 'Project status (Silka)';
const LEGACY_HEADER = 'Estado del proyecto (silka)';

/** @param {string} workspace @returns {string} */
export function silkaDir(workspace) {
  return path.join(path.resolve(workspace), '.silka');
}

/** @param {string} workspace @returns {string} */
function tasksFile(workspace) {
  return path.join(silkaDir(workspace), 'tasks.json');
}

/** @type {Set<string>} */
const excludedWorkspaces = new Set();

/**
 * What `git rev-parse --git-common-dir` says, without a process: this runs twice in each turn of an agent.
 * @param {string} dir absolute @returns {string|undefined}
 */
function commonGitDir(dir) {
  for (let at = dir; ; at = path.dirname(at)) {
    const dot = path.join(at, '.git');
    const stat = fs.statSync(dot, { throwIfNoEntry: false });
    if (stat?.isDirectory()) return dot;
    if (stat) {
      const target = /^gitdir: (.+)$/m.exec(fs.readFileSync(dot, 'utf8'))?.[1]?.trim();
      if (!target) return undefined;
      const own = path.resolve(at, target), common = path.join(own, 'commondir');
      return fs.existsSync(common) ? path.resolve(own, fs.readFileSync(common, 'utf8').trim()) : own;
    }
    if (path.dirname(at) === at) return undefined;
  }
}

/**
 * Keep workspace-local Silka state out of `git status`: ensure the repo's
 * local exclude file (linked worktrees share the one of the main repo)
 * contains a `.silka/` line, once per
 * process per workspace. Mirrors tasks/worktree.mjs excludeSilkaDir.
 * Best-effort and silent: never fail a task write because this failed.
 * @param {string} workspace @returns {boolean}
 */
export function ensureSilkaExcluded(workspace) {
  try {
    const resolved = path.resolve(String(workspace ?? ''));
    if (!resolved || excludedWorkspaces.has(resolved)) return excludedWorkspaces.has(resolved);
    const gitDir = commonGitDir(resolved);
    if (!gitDir) return false;
    const file = path.join(gitDir, 'info', 'exclude');
    const current = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    if (/^\/?\.silka\/?\s*$/m.test(current)) {
      excludedWorkspaces.add(resolved);
      return true;
    }
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const sep = current && !current.endsWith('\n') ? '\n' : '';
    fs.appendFileSync(file, `${sep}# Silka: internal state, never part of a deliverable\n.silka/\n`);
    excludedWorkspaces.add(resolved);
    return true;
  } catch {
    return false;
  }
}

/** @param {string} workspace @returns {string} */
function decisionsFile(workspace) {
  return path.join(silkaDir(workspace), 'decisions.jsonl');
}

/**
 * @template T
 * @param {string} workspace
 * @param {() => T} fn
 * @returns {T}
 */
function withLock(workspace, fn) {
  const dir = silkaDir(workspace);
  fs.mkdirSync(dir, { recursive: true });
  // Write chokepoint for workspace-local Silka state (tasks, decisions):
  // keep .silka/ out of the user's git status (best-effort, silent).
  ensureSilkaExcluded(workspace);
  return withFileLock(path.join(dir, '.lock'), fn);
}

/** @returns {TaskStore} */
function emptyStore() {
  return { tasks: [], conflicts: [] };
}

/** @param {unknown} pid @returns {boolean} */
function pidAlive(pid) {
  const id = Number(pid);
  if (!Number.isInteger(id) || id <= 0) return true; // old tasks without pid: do not touch
  return processAlive(id);
}

/** A 'running' task whose shim no longer exists (cancelled or dead) is closed as' cancelled '. */
/** @param {TaskRecord[]} tasks @param {(pid: number | undefined) => boolean} [alive] @returns {TaskRecord[]} */
export function reapDeadTasks(tasks, alive = pidAlive) {
  for (const task of tasks) {
    if (task?.status === 'running' && !alive(task.pid)) {
      task.status = 'cancelled';
      task.finishedAt = task.finishedAt || new Date().toISOString();
    }
  }
  return tasks;
}

/** @param {string} workspace @returns {TaskStore} */
export function readStore(workspace) {
  try {
    const parsed = JSON.parse(fs.readFileSync(tasksFile(workspace), 'utf8'));
    if (!parsed || typeof parsed !== 'object') return emptyStore();
    return {
      tasks: Array.isArray(parsed.tasks) ? reapDeadTasks(parsed.tasks) : [],
      conflicts: Array.isArray(parsed.conflicts) ? parsed.conflicts : [],
    };
  } catch {
    return emptyStore();
  }
}

/** @param {string} workspace @param {TaskStore} store @returns {void} */
function writeStore(workspace, store) {
  writeAtomic(tasksFile(workspace), `${JSON.stringify(store, null, 2)}\n`);
}

// Only existing decisions (agent-memory): pending ones — expired or replaced — do not enter the state.
/** @param {string} workspace @returns {import('./memory.mjs').MemoryEntry[]} */
export function readDecisions(workspace) {
  return readVigentDecisions(workspace);
}

/** @param {unknown} value @param {number} [max] @returns {string} */
export function oneLine(value, max = 88) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  if (text.length <= max) return text;
  return `${text.slice(0, Math.max(0, max - 1))}…`;
}

/** @param {unknown} a @param {unknown} b @returns {boolean} */
export function samePath(a, b) {
  if (!a || !b) return false;
  /** @param {unknown} value @returns {string} */
  function norm(value) { return path.resolve(String(value)).replaceAll('\\', '/').replace(/\/$/, '').toLowerCase(); }
  return norm(a) === norm(b);
}

// Cache Git reads only within withGitCache(): the TUI reviews several things from
// same workspace in a cycle and each git process costs ~ 100 ms in Windows.
/** @type {Map<string, GitResult> | null} */
let gitCache = null;

/**
 * @template T
 * @param {() => T} fn
 * @returns {T}
 */
export function withGitCache(fn) {
  const outer = gitCache;
  gitCache = outer || new Map();
  try {
    return fn();
  } finally {
    gitCache = outer;
  }
}

/** @param {string} cwd @param {string[]} args @returns {GitResult} */
function git(cwd, args) {
  const key = gitCache ? `${path.resolve(String(cwd))}\0${args.join('\0')}` : '';
  const cached = gitCache?.get(key);
  if (cached) return cached;
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, timeout: 20_000 });
  const out = { ok: result.status === 0, out: String(result.stdout || '').replace(/\r/g, '') };
  if (gitCache) gitCache.set(key, out);
  return out;
}

/** @param {string} workspace @returns {RepoInfo | null} */
export function repoInfo(workspace) {
  // A single process for the usual; the fallback remains for repos with no commits.
  // Order matters: --abbrev-ref affects the arguments that follow it.
  const quick = git(workspace, ['rev-parse', '--is-inside-work-tree', 'HEAD', '--abbrev-ref', 'HEAD']);
  if (quick.ok) {
    const [isInside, head, branch] = quick.out.trim().split('\n').map((line) => line.trim());
    if (isInside === 'true') return { branch: branch || 'HEAD', head: head || '' };
  }
  const inside = git(workspace, ['rev-parse', '--is-inside-work-tree']);
  if (!inside.ok || inside.out.trim() !== 'true') return null;
  const branch = git(workspace, ['rev-parse', '--abbrev-ref', 'HEAD']).out.trim();
  const head = git(workspace, ['rev-parse', 'HEAD']);
  return {
    branch: branch || 'HEAD',
    head: head.ok ? head.out.trim() : '',
  };
}

/** @param {string} file @returns {string | null} */
function hashFile(file) {
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile()) return null;
    if (stat.size > 2_000_000) return `size:${stat.size}:${Math.floor(stat.mtimeMs)}`;
    const data = fs.readFileSync(file);
    return crypto.createHash('sha1').update(data).digest('hex');
  } catch {
    return null;
  }
}

// Fields before the path in each kind of line of `--porcelain=v2`.
/** @type {Record<string, number>} */
const FIELDS = { 1: 8, 2: 9, u: 10, '?': 1 };

/** @param {string} text @returns {RepoInfo & {files: FileMap}} */
function parseStatus(text) {
  /** @type {FileMap} */
  const files = {};
  let branch = 'HEAD', head = '';
  for (const line of text.split('\n')) {
    if (line.startsWith('# branch.oid ')) head = line.slice(13).replace('(initial)', '');
    if (line.startsWith('# branch.head ')) branch = line.slice(14).replace('(detached)', 'HEAD');
    const skip = FIELDS[line[0] ?? ''];
    if (!skip || line[1] !== ' ') continue;
    const parts = line.split(' ');
    // A rename has its old name after a tab.
    const file = (parts.slice(skip).join(' ').split('\t')[0] ?? '').replaceAll('\\', '/').replace(/^"+|"+$/g, '');
    if (!file || file.endsWith('/')) continue;
    if (file === '.silka' || file.startsWith('.silka/') || file === '.git' || file.startsWith('.git/') || file.startsWith('graphify-out/')) continue;
    files[file] = { code: line[0] === '?' ? '??' : String(parts[1]).replaceAll('.', ' ') };
  }
  return { branch, head, files };
}

/** One process says all of it. @param {string} workspace @returns {(RepoInfo & {files: FileMap}) | null} */
export function captureFiles(workspace) {
  const status = git(workspace, ['-c', 'core.quotePath=false', 'status', '--porcelain=v2', '--branch', '-uall']);
  if (!status.ok) return null;
  const found = parseStatus(status.out);
  for (const [rel, row] of Object.entries(found.files)) {
    row.hash = hashFile(path.join(workspace, rel));
  }
  return found;
}

/** @param {FileMap | null | undefined} before @param {FileMap | null | undefined} after @returns {string[]} */
export function changedPaths(before, after) {
  const keys = new Set([...Object.keys(before || {}), ...Object.keys(after || {})]);
  /** @type {string[]} */
  const out = [];
  for (const key of keys) {
    const left = before?.[key];
    const right = after?.[key];
    if (!left || !right || left.hash !== right.hash || left.code !== right.code) out.push(key);
  }
  return out.sort();
}

/** @param {TaskRecord} a @param {TaskRecord} b @returns {boolean} */
function overlaps(a, b) {
  const startA = Date.parse(a.startedAt);
  const endA = Date.parse(a.finishedAt || '') || Date.now();
  const startB = Date.parse(b.startedAt);
  const endB = Date.parse(b.finishedAt || '') || Date.now();
  if (!Number.isFinite(startA) || !Number.isFinite(startB)) return false;
  return startA <= endB && startB <= endA;
}

/**
 * @param {TaskRecord} self @param {TaskRecord[]} peers @param {string[]} changed
 * @param {FileMap | undefined} [endFiles] @returns {{files: string[], ambiguous: string[]}}
 */
export function attributeChanges(self, peers, changed, endFiles) {
  const already = new Set(Object.keys(self.start?.files || {}));
  const fresh = (changed || []).filter((file) => !already.has(file));
  const active = (peers || []).some((peer) => peer.status === 'running' && overlaps(self, peer));
  if (active) return { files: [], ambiguous: fresh };
  /** @type {string[]} */
  const files = [];
  /** @type {string[]} */
  const ambiguous = [];
  for (const file of fresh) {
    const hit = (peers || []).filter((peer) => {
      if (!overlaps(self, peer)) return false;
      if ((peer.files || []).includes(file) || (peer.ambiguous || []).includes(file)) return true;
      if (peer.status === 'running' && peer.start?.files) {
        const start = peer.start.files[file];
        const end = endFiles?.[file];
        return (start?.hash ?? null) !== (end?.hash ?? null) || (start?.code ?? null) !== (end?.code ?? null);
      }
      return false;
    });
    if (hit.length) ambiguous.push(file);
    else files.push(file);
  }
  return { files, ambiguous };
}

/** @param {string[] | null | undefined} files @param {number} [max] @returns {string} */
function fileList(files, max = 3) {
  const list = (files || []).filter(Boolean).map((file) => oneLine(file, 40));
  if (!list.length) return '';
  const shown = list.slice(0, max).join(', ');
  const extra = list.length - max;
  return extra > 0 ? `${shown} +${extra}` : shown;
}

/** @param {TaskRecord} task @returns {string[]} */
function taskFiles(task) {
  return [...new Set([...(task.files || []), ...(task.ambiguous || [])])]
    .filter((file) => !String(file).startsWith('.silka/') && !String(file).startsWith('.git/') && !String(file).startsWith('graphify-out/'));
}

/** @param {string} workspace @param {{excludeId?: string, excludeTasks?: boolean, repo?: RepoInfo | null}} [opts] `repo` when the caller has just read it @returns {string} */
export function formatBlock(workspace, { excludeId, excludeTasks = false, repo = repoInfo(workspace) } = {}) {
  const store = readStore(workspace);
  const since = new Date(Date.now() - TWO_HOURS).toISOString();
  // SEC-16: a task does not see the status of other tasks (excludeTasks - without "ongoing" or completed).
  const tasks = excludeTasks ? [] : (store.tasks || []);
  const others = tasks
    .filter((task) => task.id !== excludeId && task.finishedAt && task.finishedAt >= since)
    .sort((a, b) => String(b.finishedAt).localeCompare(String(a.finishedAt)));
  const active = tasks.filter((task) => task.status === 'running' && task.id !== excludeId);
  const allDecisions = readDecisions(workspace);
  const decisions = (automaticMemoryEnabled(workspace) ? allDecisions : allDecisions.filter((entry) => entry.type === 'decisión'))
    .slice(-3).reverse();
  const inserts = recentInsertions(workspace).slice(-3);
  const graph = graphHint(workspace);
  /** @type {string[]} */
  const lines = [HEADER];
  lines.push(repo
    ? `${repo.branch} @ ${repo.head ? repo.head.slice(0, 7) : 'no commits'}`
    : 'not a Git repository');
  /** @type {string[]} */
  const tail = [];
  for (const task of active.slice(0, 4)) {
    const files = fileList(taskFiles(task));
    tail.push(`In progress: ${task.agent}${files ? ` [${files}]` : ''}`);
  }
  for (const note of inserts) tail.push(oneLine(note.text, 90));
  for (const decision of decisions.slice(0, 3)) tail.push(`Decision: ${oneLine(decision.text, 72)}`);
  if (graph) tail.push(graph);
  const room = Math.max(0, 15 - lines.length - tail.length);
  const limit = lines.length + room;
  const seen = new Set();
  for (const task of others) {
    if (lines.length >= limit) break;
    const files = fileList(taskFiles(task)) || 'no changes';
    const key = `${task.agent} ${files}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const summary = oneLine(task.summary, 48);
    lines.push(`Other sessions: ${task.agent} ${files}${summary ? ` — ${summary}` : ''}`);
  }
  lines.push(...tail);
  return lines.slice(0, 15).join('\n');
}

/**
 * @param {{workspace: string, agent?: unknown, from?: unknown, prompt?: unknown}} opts
 * @returns {{id: string, block: string, prompt: string}}
 */
export function beginTurn({ workspace, agent, from, prompt }) {
  const dir = path.resolve(workspace);
  const snap = captureFiles(dir);
  const id = crypto.randomUUID();
  /** @type {TaskRecord} */
  const task = {
    id,
    agent: originLabel(agent),
    from: originLabel(from || 'tú'),
    branch: snap?.branch || '',
    base: snap?.head || '',
    startedAt: new Date().toISOString(),
    finishedAt: null,
    status: 'running',
    pid: process.pid,
    files: [],
    ambiguous: [],
    summary: oneLine(prompt, 80),
    workspace: dir,
    start: snap ? { files: snap.files } : null,
  };
  withLock(dir, () => {
    const store = readStore(dir);
    store.tasks.push(task);
    writeStore(dir, store);
  });
  const block = formatBlock(dir, { excludeId: id, repo: snap });
  const body = String(prompt ?? '')
    .replaceAll(HEADER, 'Project status (quoted text)')
    .replaceAll(LEGACY_HEADER, 'Project status (quoted text)');
  return { id, block, prompt: `${block}\n\n${body}` };
}

/** @param {string} file @param {string[]} taskIds @returns {string} */
function conflictKey(file, taskIds) {
  return `${file}|${[...taskIds].sort().join(',')}`;
}

/** @param {TaskRecord} task @param {SessionLike[]} sessions @returns {SessionLike | null} */
export function matchTaskSession(task, sessions) {
  const pool = (sessions || []).filter((session) => samePath(session.workspace, task.workspace || ''));
  const sameAgent = pool.filter((session) => originLabel(session.agentId) === originLabel(task.agent));
  const list = sameAgent.length ? sameAgent : pool;
  if (!list.length) return null;
  const target = Date.parse(task.startedAt);
  return [...list].sort((a, b) => {
    const da = Math.abs(Date.parse(a.createdAt || '') - target);
    const db = Math.abs(Date.parse(b.createdAt || '') - target);
    return (Number.isFinite(da) ? da : 0) - (Number.isFinite(db) ? db : 0);
  })[0] ?? null;
}

/**
 * A conflict is the state of the task (FR-SN-04): one row per pair of tasks and
 * If it was already solved and it's reopened.
 * @param {TaskStore} store @param {Array<{file: string, taskIds: string[]}>} found @returns {boolean}
 */
function rememberConflicts(store, found) {
  let wrote = false;
  for (const item of found) {
    const key = conflictKey(item.file, item.taskIds);
    const row = store.conflicts.find((conflict) => conflict.key === key);
    if (!row) {
      store.conflicts.push({ key, file: item.file, taskIds: item.taskIds, at: new Date().toISOString(), resolved: false });
      wrote = true;
    } else if (row.resolved) {
      row.resolved = false;
      delete row.resolvedAt;
      row.at = new Date().toISOString();
      wrote = true;
    }
  }
  return wrote;
}

/** @param {string} workspace @returns {ConflictRow[]} */
export function refreshConflicts(workspace) {
  const dir = path.resolve(workspace);
  return withLock(dir, () => {
    const store = readStore(dir);
    const snap = captureFiles(dir);
    const live = snap ? liveConflicts(store.tasks, snap.files) : [];
    /** @type {Array<{file: string, taskIds: string[]}>} */
    const found = [...live];
    for (const task of store.tasks) {
      for (const file of task.ambiguous || []) {
        const peers = store.tasks.filter((other) => other.id !== task.id && overlaps(task, other)
          && ((other.files || []).includes(file) || (other.ambiguous || []).includes(file) || other.status === 'running'));
        if (!peers.length) continue;
        found.push({ file, taskIds: [task.id, ...peers.map((peer) => peer.id)] });
      }
    }
    let wrote = rememberConflicts(store, found);
    const seen = new Set(found.map((item) => conflictKey(item.file, item.taskIds)));
    const now = new Date().toISOString();
    for (const row of store.conflicts) {
      if (row.resolved || seen.has(row.key)) continue;
      row.resolved = true;
      row.resolvedAt = now;
      wrote = true;
    }
    if (wrote) writeStore(dir, store);
    return store.conflicts;
  });
}

/** @param {TaskRecord[]} tasks @param {FileMap} endFiles @returns {Array<{file: string, taskIds: string[]}>} */
export function liveConflicts(tasks, endFiles) {
  const running = (tasks || []).filter((task) => task.status === 'running' && task.start?.files);
  /** @type {Map<string, string[]>} */
  const map = new Map();
  for (const task of running) {
    if (!task.start?.files) continue;
    for (const file of changedPaths(task.start.files, endFiles)) {
      let ids = map.get(file);
      if (!ids) {
        ids = [];
        map.set(file, ids);
      }
      ids.push(task.id);
    }
  }
  return [...map.entries()]
    .filter(([, ids]) => ids.length >= 2)
    .map(([file, taskIds]) => ({ file, taskIds }));
}

/** @param {{workspace: string, id: string, status?: string, summary?: unknown}} opts @returns {TaskRecord | null} */
export function finishTurn({ workspace, id, status, summary }) {
  if (!id) return null;
  const dir = path.resolve(workspace);
  const end = captureFiles(dir);
  /** @type {TaskRecord | null} */
  let finished = null;
  withLock(dir, () => {
    const store = readStore(dir);
    const task = store.tasks.find((item) => item.id === id);
    if (!task) return;
    const peers = store.tasks.filter((item) => item.id !== id);
    const changed = end && task.start?.files ? changedPaths(task.start.files, end.files) : [];
    const owned = attributeChanges(
      { ...task, finishedAt: new Date().toISOString(), status: status || 'done' },
      peers,
      changed,
      end?.files || {},
    );
    task.files = owned.files;
    task.ambiguous = owned.ambiguous;
    task.status = status === 'failed' ? 'failed' : 'done';
    task.finishedAt = new Date().toISOString();
    if (summary) task.summary = oneLine(summary, 80);
    delete task.start;
    /** @type {Array<{file: string, taskIds: string[]}>} */
    const found = [];
    for (const file of task.ambiguous) {
      const peersHit = peers.filter((other) => overlaps(task, other)
        && ((other.files || []).includes(file) || (other.ambiguous || []).includes(file) || other.status === 'running'));
      if (peersHit.length) found.push({ file, taskIds: [task.id, ...peersHit.map((peer) => peer.id)] });
    }
    rememberConflicts(store, found);
    writeStore(dir, store);
    finished = task;
  });
  return finished;
}

/**
 * Save the sessionId agent-rack and the id of conversation of the
 * Codex, Cursor chat, meeting of OpenCode).
 * call when you could already associate the turn; see associateTurn.
 * @param {{workspace: string, id: string, sessionId?: unknown, conversation?: {kind?: unknown, id?: unknown} | null}} opts
 * @returns {TaskRecord | null}
 */
export function rememberTurnLink({ workspace, id, sessionId, conversation }) {
  if (!id) return null;
  const dir = path.resolve(workspace);
  return withLock(dir, () => {
    const store = readStore(dir);
    const task = store.tasks.find((item) => item.id === id);
    if (!task) return null;
    if (sessionId) task.sessionId = String(sessionId);
    if (conversation?.id) {
      task.conversation = {
        kind: String(conversation.kind || ''),
        id: String(conversation.id),
      };
    }
    writeStore(dir, store);
    return task;
  });
}

/** @param {{workspace: string, text?: unknown, author?: unknown, sessionId?: unknown}} opts @returns {DecisionRow} */
export function appendDecision({ workspace, text, author, sessionId }) {
  /** @type {DecisionRow} */
  const row = {
    at: new Date().toISOString(),
    author: originLabel(author || 'tú'),
    sessionId: String(sessionId || ''),
    text: String(text ?? '').trim(),
  };
  if (!row.text) throw new Error('The decision is empty.');
  const dir = path.resolve(workspace);
  withLock(dir, () => {
    const file = decisionsFile(dir);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `${JSON.stringify(row)}\n`);
  });
  return row;
}

/** @param {string} workspace @param {string} [since] @returns {TaskRecord[]} */
export function changesSince(workspace, since) {
  const when = since ? new Date(since) : new Date(Date.now() - TWO_HOURS);
  if (Number.isNaN(when.getTime())) throw new Error('since must be an ISO date.');
  const iso = when.toISOString();
  const store = readStore(workspace);
  return store.tasks
    .filter((task) => {
      const at = task.finishedAt || task.startedAt;
      return at && at >= iso && (task.files?.length || task.ambiguous?.length || task.status === 'running');
    })
    .sort((a, b) => String(a.startedAt).localeCompare(String(b.startedAt)));
}

/** @param {string} workspace @param {string} [since] @returns {string} */
export function formatChanges(workspace, since) {
  const when = since ? new Date(since) : new Date(Date.now() - TWO_HOURS);
  const tasks = changesSince(workspace, since);
  /** @type {string[]} */
  const lines = [`changes from ${when.toISOString()}`];
  if (!tasks.length) lines.push('no agent changes in that window');
  for (const task of tasks.slice(-12)) {
    const files = fileList(taskFiles(task)) || 'no files';
    const mark = task.ambiguous?.length ? ' (ambiguo)' : '';
    lines.push(`${task.agent} ${files}${mark} — ${oneLine(task.summary, 60) || task.status}`);
  }
  return lines.join('\n');
}

/** @param {string} workspace @param {number} [limit] @returns {string} */
export function formatDecisions(workspace, limit = 10) {
  const count = Number.isFinite(Number(limit)) ? Math.max(1, Math.min(50, Number(limit))) : 10;
  const rows = readDecisions(workspace).slice(-count);
  if (!rows.length) return 'without decisions';
  return rows.map((row) => `${row.at} ${row.author}${row.sessionId ? ` ${String(row.sessionId).slice(0, 8)}` : ''}: ${oneLine(row.text, 120)}`).join('\n');
}

/**
 * @param {string} workspace
 * @returns {{workspace: string, repo: RepoInfo | null, tasks: TaskRecord[], conflicts: ConflictRow[], decisions: import('./memory.mjs').MemoryEntry[], graph: string, block: string}}
 */
export function workspaceReport(workspace) {
  const dir = path.resolve(workspace);
  const repo = repoInfo(dir);
  const store = readStore(dir);
  const decisions = readDecisions(dir).slice(-8).reverse();
  const conflicts = store.conflicts || [];
  return {
    workspace: dir,
    repo,
    tasks: store.tasks,
    conflicts,
    decisions,
    graph: graphHint(dir),
    block: formatBlock(dir),
  };
}
