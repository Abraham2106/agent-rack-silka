// Launch a batch of tasks with the current Silka code (without passing the MCP bridge, which can
// carry old code if it was started before a change), with a simultaneous task cap.
//   node scripts/silka-launch.mjs <tasks.json> [--max 4]
// tasks.json: list of TaskSpec (title, scope, deliver, prompt, agent, model, verify, dependsOn...).
import fs from 'node:fs';
import { ensureHub, withClient } from '../src/silka/hub.mjs';
import { createHubCallAdapter } from '../src/silka/tasks/hub-call.mjs';
import { createTaskManager } from '../src/silka/tasks/manager.mjs';

const [file, ...rest] = process.argv.slice(2);
if (!file) { console.error('Usage: node scripts/silka-launch.mjs <tasks.json> [--max 4]'); process.exit(1); }
const max = Number(rest[rest.indexOf('--max') + 1]) || 4;
const rules = '\n\nRules: work only in this directory. Do not commit, switch branches, or add dependencies. '
  + 'Read the referenced specification in openspec/specs/. Add tests under test/*.test.mjs with node:test; npm test discovers them automatically. '
  + 'Do not edit the test script in package.json. Run `npm test` before finishing. '
  + 'Report the actual npm test result in at most six lines.';
const tasks = JSON.parse(fs.readFileSync(file, 'utf8'))
  .map((t) => ({ verify: ['npm test'], maxRepairs: 1, ...t, prompt: `${t.prompt}${rules}` }));

await ensureHub();
await withClient(async (client) => {
  const mgr = createTaskManager(process.cwd(), { maxConcurrentTasks: max, preferManual: false });
  // The hub sets up and creates sessions (BUG-05): here only the worktrees are recorded and created.
  await mgr.launch(tasks, { cause: 'cli', callHub: createHubCallAdapter(client), manual: false, deferStart: true });
  const local = process.env.LOCALAPPDATA || '';
  for (const t of mgr.list().filter((x) => tasks.some((y) => y.id === x.id))) {
    const wt = t.worktreePath ? t.worktreePath.replace(local, '%LOCALAPPDATA%') : '-';
    console.log(`${t.id.padEnd(18)} ${t.state.padEnd(22)} ${wt} ${t.startError || ''}`);
  }
});
process.exit(0);
