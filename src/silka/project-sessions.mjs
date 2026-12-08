import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { withFileLock, writeAtomic } from './lock.mjs';
import { currentCommit, findGitRoot, diffSummary, gitRun } from './tasks/git.mjs';
import { createTaskWorktree, isValidWorktree, worktreePath } from './tasks/worktree.mjs';
import { redactSecrets } from './redact.mjs';

export const projectIdPattern = /^[0-9a-f-]{36}$/;
const sourcePattern = /^[a-z0-9_.:-]{1,100}$/i;
const fail = (code, message) => Object.assign(new Error(message), { code });
const normalize = (value) => value.normalize('NFKC').toLowerCase();

export function createProjectSessions({ directory, roots, resolveWorkspace, ensureReady }) {
  const file = path.join(directory, 'projects.json');
  const store = (action) => {
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    return withFileLock(file + '.lock', () => {
      let data;
      try { data = JSON.parse(fs.readFileSync(file, 'utf8')); }
      catch (error) {
        if (error.code !== 'ENOENT') throw error;
        data = { version: 1, projects: [] };
      }
      if (data.version !== 1 || !Array.isArray(data.projects)) throw fail('E_STATE', 'Registro de proyectos inválido.');
      const { rows, value } = action(data.projects);
      if (rows) writeAtomic(file, JSON.stringify({ version: 1, projects: rows }) + '\n');
      return value;
    });
  };
  const aliases = (root) => roots().filter((item) => item.root === root).map((item) => item.alias);
  const view = (project, allowed = aliases(project.root)) => ({
    projectSessionId: project.id, name: project.name, workspace: allowed[0],
    origin: project.origin, baseCommit: project.baseCommit, openedAt: project.openedAt,
  });

  function requireProject(id) {
    if (typeof id !== 'string' || !projectIdPattern.test(id)) throw fail('E_INPUT', 'projectSessionId completo requerido.');
    const project = store((rows) => ({ value: rows.find((item) => item.id === id) }));
    if (!project || !aliases(project.root).length) throw fail('E_NOT_FOUND', 'Sesión de proyecto no disponible para este cliente.');
    return project;
  }

  return {
    requireProject,
    async open(raw, clientName) {
      if (!raw || Object.keys(raw).some((key) => !['workspace', 'name', 'sourceSessionId'].includes(key))) {
        throw fail('E_INPUT', 'Usá workspace, name y, opcionalmente, sourceSessionId.');
      }
      const { workspace, sourceSessionId } = raw;
      const name = typeof raw.name === 'string' ? raw.name.trim() : '';
      if (!name || name.length > 80 || /[\u0000-\u001f/\\]/.test(name) || redactSecrets(name) !== name ||
          (sourceSessionId !== undefined && (typeof sourceSessionId !== 'string' || !sourcePattern.test(sourceSessionId)))) {
        throw fail('E_INPUT', 'Nombre o identificador de origen inválido.');
      }
      const origin = String(clientName || 'cliente-local').toLowerCase().replace(/[^a-z0-9_.-]/g, '-').slice(0, 60);
      const root = resolveWorkspace(workspace);
      if (findGitRoot(root) !== root) throw fail('E_SCOPE', 'Registrá la raíz del checkout Git, no una subcarpeta.');
      const baseCommit = currentCommit(root);
      if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(baseCommit)) throw fail('E_STATE', 'No se pudo fijar un commit base.');
      await ensureReady();
      return store((rows) => {
        const existing = rows.find((item) => item.root === root && normalize(item.name) === normalize(name)
          && item.origin === origin && item.sourceSessionId === sourceSessionId);
        if (existing) return { value: view(existing, [workspace]) };
        const project = { id: randomUUID(), name, root, origin, sourceSessionId, baseCommit, openedAt: new Date().toISOString() };
        return { rows: [...rows, project], value: view(project, [workspace]) };
      });
    },
    find(raw = {}) {
      if (!raw || Object.keys(raw).some((key) => !['name', 'origin'].includes(key)) ||
          (raw.name !== undefined && (typeof raw.name !== 'string' || !raw.name.trim() || raw.name.length > 80)) ||
          (raw.origin !== undefined && (typeof raw.origin !== 'string' || !sourcePattern.test(raw.origin)))) {
        throw fail('E_INPUT', 'Usá nombre u origen válidos para la búsqueda.');
      }
      const query = raw.name && normalize(raw.name.trim());
      const allowed = roots();
      return store((rows) => {
        const matches = rows.filter((row) => (!query || normalize(row.name) === query)
          && (!raw.origin || row.origin === raw.origin.toLowerCase())).reverse()
          .flatMap((row) => {
            const rootAliases = allowed.filter((item) => item.root === row.root).map((item) => item.alias);
            return rootAliases.length ? [view(row, rootAliases)] : [];
          });
        return { value: { matches: matches.slice(0, 30), total: matches.length, ambiguous: matches.length > 1 } };
      });
    },
    describe(id) { return view(requireProject(id)); },
  };
}

export function prepareProjectWorktree(project, key) {
  const taskId = 'shared-' + project.id.replaceAll('-', '').slice(0, 12) + '-' + key.slice(0, 24);
  return { taskId, ...createTaskWorktree(project.root, taskId, project.baseCommit, { excludeState: false }) };
}

export function projectWorktreeExists(project, task) {
  try {
    if (task.worktreePath !== worktreePath(project.root, task.taskId)
      || fs.realpathSync(task.worktreePath) !== task.worktreePath
      || !isValidWorktree(task.worktreePath)) return false;
    const common = (cwd) => gitRun(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir'], { repoRoot: project.root });
    const rootCommon = common(project.root);
    const taskCommon = common(task.worktreePath);
    const branch = gitRun(task.worktreePath, ['symbolic-ref', '--short', 'HEAD'], { repoRoot: project.root });
    return rootCommon.ok && taskCommon.ok && branch.ok && branch.stdout.trim() === task.branch
      && fs.realpathSync(rootCommon.stdout.trim()) === fs.realpathSync(taskCommon.stdout.trim());
  } catch { return false; }
}

export function projectChanges(project, task) {
  if (!projectWorktreeExists(project, task)) return { available: false };
  const diff = diffSummary(task.worktreePath, project.baseCommit, { repoRoot: project.root,
    ignoreUntracked: (file) => file === ".silka/tasks.json" });
  return {
    available: true, branch: task.branch, baseCommit: project.baseCommit,
    files: diff.files.slice(0, 30).map((file) => redactSecrets(file).slice(0, 180)),
    fileCount: diff.files.length, added: diff.added, removed: diff.removed,
  };
}
