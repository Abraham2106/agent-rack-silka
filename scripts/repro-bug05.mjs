// BUG-05: launches N batch tasks like the bridge (hub + launch client with callHub) with a single hub and
// measures the pause of the client process and if the connection is cut. Repo: disposable clone of the Silka repo
// (no node_modules); agent with non-existing model (sessions end on their own in seconds).
// Use ALSO against a test hub (another port and temporary config), not the real hub:
//   SILKA_CONFIG = <config con otro "port"> SILKA_CONFIG_DIR; <temp folder> node scripts/repro-bug05.mjs [N] [--setup-s S]
// With --setup-s 8 --como-antes (slow setup within the launch) was played ECONOMRESET with a single hub.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const R = new URL('../src/silka/', import.meta.url).href;
const SILKA_REPO = fileURLToPath(new URL('..', import.meta.url));
const setupS = Number(process.argv[process.argv.indexOf('--setup-s') + 1]) || 0;
if (!process.env.SILKA_CONFIG) { console.error('SILKA_CONFIG missing (config of a test hub in another port).'); process.exit(2); }
const { ensureHub, withClient } = await import(`${R}hub.mjs`);
const { createHubCallAdapter } = await import(`${R}tasks/hub-call.mjs`);
const { createTaskManager } = await import(`${R}tasks/manager.mjs`);
const { prepareWorktreeRemoval } = await import(`${R}tasks/worktree-cleanup.mjs`);
const { removeTaskWorktree } = await import(`${R}tasks/worktree.mjs`);
const n = Number(process.argv[2]) || 9;
const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-bug05-'));
execFileSync('git', ['clone', '-q', '--local', SILKA_REPO, repo]);
console.log(`clon: ${repo}`);
await ensureHub();
let maxLag = 0; let last = Date.now();
const lag = setInterval(() => { const now = Date.now(); maxLag = Math.max(maxLag, now - last - 100); last = now; }, 100);
const states = [];
const stamp = Date.now().toString(36);
const tasks = Array.from({ length: n }, (_, i) => ({
  id: `b05-${stamp}-${i}`, title: `t${i}`, scope: 'x', deliver: 'x', verify: 'node -e "0"', setup: setupS ? `node -e "setTimeout(()=>{},${setupS * 1000})"` : 'node -e "0"',
  agent: 'opencode', model: 'opencode/modelo-que-no-existe', prompt: 'Responde ok', maxRepairs: 0,
}));
let error = null; let mgr; const t0 = Date.now();
try {
  await withClient(async (client) => {
    mgr = createTaskManager(repo, { maxConcurrentTasks: n, preferManual: false });
    // Like the current bridge (deferStart: the hub makes setup and sessions); --como-antes repeats the old launch.
    await mgr.launch(tasks, { cause: 'bug05', callHub: createHubCallAdapter(client), manual: false, deferStart: !process.argv.includes('--como-antes') });
  }, { onState: (s) => states.push(s) });
} catch (err) { error = err; }
clearInterval(lag);
console.log(`${n} launch: ${Date.now() - t0} ms, ${maxLag} m process maximum pause`);
console.log(`error: ${error ? (error.message || String(error)) : 'none'}`);
console.log(`Link states: ${JSON.stringify(states)}`);
for (const t of mgr?.list() || []) console.log(`  ${t.id} ${t.state} ${t.startError ? `startError=${t.startError.slice(0, 90)}` : ''}`);
for (const t of mgr?.list() || []) {
  if (!t.worktreePath) continue;
  try { mgr.requestDiscard(t.id); } catch { prepareWorktreeRemoval(repo, t.worktreePath); removeTaskWorktree(repo, t.id, t.worktreePath); }
}
process.exit(0);
