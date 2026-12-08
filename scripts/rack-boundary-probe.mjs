// Test-only ESM load guard. When preloaded, register this file in Node's hook worker.
import fs from 'node:fs';
import { register } from 'node:module';
import { isMainThread } from 'node:worker_threads';

const source = new URL('../src/silka/', import.meta.url).href;
let config;
if (isMainThread && process.env.SILKA_BOUNDARY_TRACE) {
  register(import.meta.url, { parentURL: import.meta.url, data: {
    trace: process.env.SILKA_BOUNDARY_TRACE,
    lane: process.env.SILKA_BOUNDARY_LANE,
  } });
}

export function initialize(data) {
  if (!['rack', 'bridge'].includes(data.lane)) throw new Error('Invalid Rack boundary lane');
  config = data;
}

// Observed legacy debt in the disabled delegation bridge. The next cut can
// empty this inventory without weakening the direct Rack guarantee.
const bridgeBaseline = new Set([
  'opencode-observer.mjs', 'persistent-runs.mjs', 'project-completion.mjs', 'run-followup.mjs',
]);
const isRuns = (file) => bridgeBaseline.has(file) || file === 'run-tools-v2.json'
  || /^(?:run-followup|persistent-runs|runs)[./-]/.test(file);
const isTui = (file) => file === 'ui.mjs' || file.startsWith('ui/');

export async function load(url, context, nextLoad) {
  if (!url.startsWith(source)) return nextLoad(url, context);
  const file = decodeURIComponent(url.slice(source.length).split(/[?#]/, 1)[0]);
  if (isTui(file) || (isRuns(file) && !(config.lane === 'bridge' && bridgeBaseline.has(file)))) {
    throw Object.assign(new Error('E_RACK_BOUNDARY: forbidden module in ' + config.lane + ': ' + file),
      { code: 'E_RACK_BOUNDARY' });
  }
  const result = await nextLoad(url, context);
  fs.appendFileSync(config.trace, file + '\n');
  return result;
}
