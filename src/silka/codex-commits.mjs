// Codex keeps the Git folder of its workspace read-only, so a worker in a linked
// worktree cannot commit. A grant can open only what a commit on its own branch
// writes (ADR-0035, "Commits from the Codex sandbox").
import fs from 'node:fs';
import path from 'node:path';
import { AsyncLocalStorage } from 'node:async_hooks';
import { pathsEqual } from './paths.mjs';
import { gitRun } from './tasks/git.mjs';
import { gitFolders } from './tasks/git-files.mjs';
import { workerArgs, workerEnv } from './worker-environment.mjs';

/**
 * @typedef {{ worktree: string, writable: string[], box?: string, browser?: string, local?: string }} CommitAccess
 * @typedef {import('agent-rack').AgentMCPServerContext['sessionManager']} SessionManager
 * @typedef {import('agent-rack/dist/engine/session.js').AgentSession} AgentSession
 */

/** @param {string} cwd @param {string[]} args @returns {string|undefined} */
const ask = (cwd, args) => {
  const { ok, stdout } = gitRun(cwd, args);
  return ok ? stdout.trim() : undefined;
};

/**
 * With this Git extension the folder of a worktree holds settings, and a setting can name a
 * program. The worker could write one there, and the hub's own Git would run it outside the sandbox.
 * @param {string} root
 */
export const hasWorktreeConfig = root => ask(root, ['config', '--type=bool', '--get', 'extensions.worktreeConfig']) === 'true';

/**
 * Call it only for a worktree that `projectWorktreeExists` accepted.
 * @param {string} root @param {string} worktree @param {string} branch
 * @returns {CommitAccess|undefined} undefined when it cannot be given
 */
export function commitAccess(root, worktree, branch) {
  const slashes = (/** @type {string|undefined} */ folder) => folder?.replaceAll('\\', '/');
  const common = slashes(gitFolders(root)?.common) ?? ask(root, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  const own = slashes(gitFolders(worktree)?.own) ?? ask(worktree, ['rev-parse', '--absolute-git-dir']);
  if (!common || !own || !pathsEqual(path.dirname(own), path.join(common, 'worktrees'))
    || !branch.startsWith('silka/') || hasWorktreeConfig(root)) return undefined;
  // Git replaces a branch through a new file beside it, so it needs the folder and not the file.
  // It has no access to the folders above, not even to create one that packing the branches removed.
  const branches = ['refs', 'logs/refs'].map(folder => path.posix.join(common, folder, 'heads', path.posix.dirname(branch)));
  for (const folder of branches) fs.mkdirSync(folder, { recursive: true });
  return { worktree, writable: [own, path.posix.join(common, 'objects'), ...branches] };
}

/**
 * Changes one session, never the configuration it came from. A conversation continued without
 * access is started from that configuration again, so nothing has to be taken back.
 * @param {SessionManager} manager
 * @returns {<T>(access: CommitAccess|undefined, start: () => T) => T} runs what starts a turn
 */
export function installCommitAccess(manager) {
  /** @type {AsyncLocalStorage<CommitAccess|undefined>} */
  const storage = new AsyncLocalStorage();
  const trackRun = /** @type {(this: SessionManager, session: AgentSession, ...rest: unknown[]) => unknown} */ (Reflect.get(manager, 'trackRun'));
  Reflect.set(manager, 'trackRun', /** @type {typeof trackRun} */ (function (session, ...rest) {
    const access = storage.getStore();
    if (access) {
      const { args, env = {} } = session.agentConfig;
      const at = args.indexOf('exec') + 1;
      Reflect.set(session.controller.adapter, 'defaultArgs', [...args.slice(0, at),
        '-c', 'sandbox_workspace_write.writable_roots=' + JSON.stringify(access.writable), ...workerArgs(env, access), ...args.slice(at)]);
      // On Windows the sandbox is another user, and Git refuses the folder of a stranger.
      const next = Number(env.GIT_CONFIG_COUNT) || 0;
      Reflect.set(session.controller, 'agentConfig', { ...session.agentConfig, env: { ...workerEnv(env, access), GIT_CONFIG_COUNT: String(next + 1),
        ['GIT_CONFIG_KEY_' + next]: 'safe.directory', ['GIT_CONFIG_VALUE_' + next]: access.worktree.replaceAll('\\', '/') } });
    }
    return trackRun.call(this, session, ...rest);
  }));
  return (access, start) => storage.run(access, start);
}
