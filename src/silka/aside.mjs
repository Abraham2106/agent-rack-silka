// Work with Git and with new files, in threads of its own. On Windows only to start a process stops its thread
// for 40 to 80 ms, and the first look at a new file waits for the antivirus. Meanwhile the hub attends the other agents.
import os from 'node:os';
import { SHARE_ENV, Worker } from 'node:worker_threads';

// More programs at once than this only make each one slower.
const AT_ONCE = Math.max(2, Math.min(12, os.availableParallelism()));
/** @typedef {{ work:{ module:string, name:string, args:unknown[] }, resolve:(value:any)=>void, reject:(error:Error)=>void }} Job */
/** @type {Map<Worker, Job|undefined>} what each thread does now */
const threads = new Map();
/** @type {Job[]} */
const queue = [];

/** @param {Worker} thread */
function takeJob(thread) {
  const job = queue.shift();
  threads.set(thread, job);
  // A thread that waits must not keep the program open.
  if (!job) { thread.unref(); return; }
  thread.ref();
  thread.postMessage(job.work);
}

function addThread() {
  const thread = new Worker(new URL('./aside-thread.mjs', import.meta.url), { env: SHARE_ENV, execArgv: [] });
  thread.on('message', ({ value, error }) => {
    const job = threads.get(thread);
    if (error === undefined) job?.resolve(value); else job?.reject(Error(error));
    takeJob(thread);
  });
  thread.on('error', e => {
    const job = threads.get(thread);
    threads.delete(thread);
    job?.reject(e instanceof Error ? e : Error(String(e)));
    if (queue.length) addThread();
  });
  takeJob(thread);
}

/**
 * Calls an exported function of a module in another thread. Only data goes in and out.
 * @param {string} module its URL @param {string} name @param {unknown[]} args @returns {Promise<any>}
 */
export function aside(module, name, ...args) {
  return new Promise((resolve, reject) => {
    queue.push({ work: { module, name, args }, resolve, reject });
    const idle = [...threads].find(([, job]) => !job);
    if (idle) takeJob(idle[0]);
    else if (threads.size < AT_ONCE) addThread();
  });
}
