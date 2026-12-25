// One check, in a thread of the hub: Git and the tests stop this thread and not the hub. The tests still run in a process of their own.
import { parentPort, workerData } from 'node:worker_threads';
import { verifySession } from './verifier.mjs';

const { directory, args } = workerData;
/** The hub knows how each session is, so nobody has to connect to it. @returns {Promise<{status:string,turnCount:number}>} */
const status = () => new Promise(resolve => {
  parentPort?.once('message', resolve);
  parentPort?.postMessage('status');
});
await verifySession(directory, args, status);
