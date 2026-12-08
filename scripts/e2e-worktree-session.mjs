// Point-to-point test with agent-rack REAL (not a false hub): create a worktree in the folder
// Silka (% LOCALAPPDATA%\ silka\ wt in Windows), start agent-rack with the effective config it generates
// the hub and creates a real agent session in that worktree. It's the step that validated
// allowedWorkspaces and that the false hub tests did not cover (BUG-08).
//   node scripts/e2e-worktree-session.mjs [--port 18996] [--agent opencode] [--model opencode/hy4-flash-free]
// It does not start supervisors or play tasks: only agent-rack in a separate port.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { DashboardRemoteClient } from 'agent-rack/dist/cli/dashboard/remoteClient.js';
import { tokenFilePath } from 'agent-rack/dist/security/auth.js';
import { loadSilkaConfig, writeEffectiveAgentRackConfig } from '../src/silka/hub.mjs';
import { signalProcessTree } from '../src/silka/proc.mjs';
import { currentCommit, gitRun } from '../src/silka/tasks/git.mjs';
import { removeTaskWorktree, worktreePath } from '../src/silka/tasks/worktree.mjs';
import { prepareWorktreeRemoval } from '../src/silka/tasks/worktree-cleanup.mjs';

const arg = (name, def) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : def; };
const port = Number(arg('port', 18996));
const agent = arg('agent', 'opencode');
const model = arg('model', 'opencode/hy4-flash-free');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const { root, config } = loadSilkaConfig();
const id = `e2e-${Date.now().toString(36)}`;
const wt = worktreePath(root, id);
let server;
let ok = false;
try {
  fs.mkdirSync(path.dirname(wt), { recursive: true });
  const add = gitRun(root, ['worktree', 'add', '--detach', wt, currentCommit(root)], { repoRoot: root });
  if (!add.ok) throw new Error(`git worktree add: ${add.stderr}`);
  console.log(`worktree: ${wt}`);

  // --sin-arreglo: use the original user config to check that without the arrangement it fails.
  const cfgFile = process.argv.includes('--sin-arreglo')
    ? (() => { const f = path.join(path.dirname(tokenFilePath(port)), `e2e-original-${port}.json`); fs.writeFileSync(f, JSON.stringify({ ...config, port })); return f; })()
    : writeEffectiveAgentRackConfig({ ...config, port }, port);
  const bin = path.join(root, 'node_modules', 'agent-rack', 'bin', 'agent-rack.js');
  server = spawn(process.execPath, [bin, 'start', '-t', 'sse', '-c', cfgFile], { cwd: root, stdio: ['pipe', 'ignore', 'ignore'] });
  let runtime = null;
  for (let i = 0; i < 80 && !runtime; i += 1) {
    await sleep(250);
    try {
      const r = JSON.parse(fs.readFileSync(tokenFilePath(port), 'utf8'));
      if (r.pid === server.pid) runtime = r;
    } catch { /* Not yet. */ }
  }
  if (!runtime) throw new Error('agent-rack test did not start');

  const client = new DashboardRemoteClient(`http://127.0.0.1:${port}/sse`, runtime.token);
  await client.connect();
  // createSession launches the agent-rack error (e.g. "is not within allowedWorkspaces") if it is rejected.
  const { sessionId } = await client.createSession(agent, 'Responde solo: ok', wt, model);
  console.log(`session created in the worktree: ${sessionId}`);
  for (let i = 0; i < 120; i += 1) {
    const st = await client.getSessionStatus(sessionId);
    if (!/running|starting/.test(st.status)) { console.log(`session ended: ${st.status}`); ok = st.status === 'completed'; break; }
    await sleep(1000);
  }
  await client.close().catch(() => {});
} catch (err) {
  console.error(`FALLÓ: ${err instanceof Error ? err.message : String(err)}`);
} finally {
  if (server) signalProcessTree(server.pid, { force: true });
  try { fs.rmSync(tokenFilePath(port), { force: true }); } catch { /* It's gone. */ }
  prepareWorktreeRemoval(root, wt);
  removeTaskWorktree(root, id, wt);
  gitRun(root, ['worktree', 'prune'], { repoRoot: root });
  console.log(`worktree borrado: ${!fs.existsSync(wt)}`);
}
console.log(ok ? 'RESULTADO: OK' : 'RESULTADO: FALLA');
process.exit(ok ? 0 : 1);
