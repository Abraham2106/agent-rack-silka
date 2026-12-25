import { parentPort } from 'node:worker_threads';

parentPort?.on('message', async ({ module, name, args }) => {
  try { parentPort?.postMessage({ value: await (await import(module))[name](...args) }); }
  catch (e) { parentPort?.postMessage({ error: e instanceof Error ? e.message : String(e) }); }
});
