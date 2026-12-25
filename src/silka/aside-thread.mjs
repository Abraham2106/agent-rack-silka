import { parentPort } from 'node:worker_threads';
import { lookAtProject, makeCopy } from './project-sessions.mjs';
import { gitRun } from './tasks/git.mjs';

/** What the hub may ask of this thread. @type {Record<string, (...args:any[]) => unknown>} */
const jobs = { gitRun, lookAtProject, makeCopy };

parentPort?.on('message', async ({ name, args }) => {
  try { parentPort?.postMessage({ value: await jobs[name]?.(...args) }); }
  catch (e) { parentPort?.postMessage({ error: e instanceof Error ? e.message : String(e) }); }
});
