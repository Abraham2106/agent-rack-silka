import path from 'node:path';
import { currentCommit } from './git.mjs';
import { createTaskManager } from './manager.mjs';
import { planDocumentFromFile } from '../integration/parse.mjs';
import { registerPlanInStore } from '../integration/runner.mjs';

/**
 * @param {string} planFile
 * @param {{ workspace?: string, maxConcurrent?: number, callHub?: import('./manager.mjs').CallHubFn, defaultAgent?: string, defaultModel?: string, replaceDiscarded?: boolean }} [opts]
 * @returns {Promise<unknown>}
 */
export async function taskRunFromFile(planFile, opts = {}) {
  const workspace = path.resolve(opts.workspace || process.cwd());
  const doc = planDocumentFromFile(planFile, workspace);
  if (doc.plan) {
    registerPlanInStore(workspace, doc.plan, currentCommit(workspace));
  }
  const mgr = createTaskManager(workspace, { maxConcurrentTasks: opts.maxConcurrent });
  const launched = await mgr.launch(doc.tasks, {
    cause: 'cli',
    callHub: opts.callHub,
    manual: !opts.callHub,
    defaultAgent: opts.defaultAgent,
    defaultModel: opts.defaultModel,
    replaceDiscarded: opts.replaceDiscarded,
    deferStart: Boolean(opts.callHub),
  });
  console.log(JSON.stringify({ launched }, null, 2));
  return launched;
}

/**
 * @param {string} taskId
 * @param {string} [workspace]
 * @returns {unknown}
 */
export function taskVerify(taskId, workspace = process.cwd()) {
  const mgr = createTaskManager(workspace);
  const card = mgr.verifyTask(taskId);
  console.log(JSON.stringify(card, null, 2));
  return card;
}

/** `silka workspace run|stop|ls|archive <task> [name]` (FR-TK-15).
 * @param {string} action
 * @param {string} taskId
 * @param {string} [name]
 * @param {string} [workspace]
 * @returns {unknown}
 */
export function taskWorkspaceCommand(action, taskId, name, workspace = process.cwd()) {
  const mgr = createTaskManager(workspace);
  let out;
  if (action === 'run') out = mgr.startTaskRun(taskId, /** @type {string} */ (name));
  else if (action === 'stop') {
    // The manager infers stopTaskRun's name parameter as `null | undefined`
    // (from its default); the method itself accepts a run name or null.
    const stopper = /** @type {{ stopTaskRun: (taskId: string, name?: string | null) => unknown }} */ (mgr);
    out = stopper.stopTaskRun(taskId, name || null);
  }
  else if (action === 'ls') out = mgr.listTaskRuns(taskId);
  else if (action === 'archive') out = mgr.archiveTaskWorkspace(taskId);
  else throw new Error(`Unknown workspace action: ${action}`);
  console.log(JSON.stringify(out, null, 2));
  return out;
}

/**
 * @param {string} [workspace]
 * @returns {unknown[]}
 */
export function taskList(workspace = process.cwd()) {
  const mgr = createTaskManager(workspace);
  const tasks = mgr.list();
  if (!tasks.length) {
    console.log('No tasks in .silka/tasks-v1/');
    return [];
  }
  for (const t of tasks) {
    console.log(`${t.id}\t${t.state}\t${t.title}`);
  }
  return tasks;
}