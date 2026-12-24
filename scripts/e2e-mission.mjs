// One mission with the default verifier, from launch to complete, over a real hub,
// the real mission watcher and the shipped `silka verify`. The worker is a
// deterministic process, not a model. Nothing is published.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { harnessFreeEnv } from '../src/silka/hub-config.mjs';
import { watchMission } from '../src/silka/mission-supervisor.mjs';
import { signalProcessTree } from '../src/silka/proc.mjs';
import { connectProjectClient } from '../src/silka/project-reconnect.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'silka-mission-')));
const workspace = path.join(dir, 'sample');
const config = path.join(dir, 'hub.json');
const profile = path.join(dir, 'profile.json');
const worker = path.join(dir, 'worker.mjs');
const launches = path.join(dir, 'launches.txt');
const isolated = { SILKA_CONFIG: config, SILKA_CONFIG_DIR: path.join(dir, 'config'), SILKA_DATA_DIR: path.join(dir, 'data'),
  HOME: dir, USERPROFILE: dir, CODEX_BIN: worker };
const env = { ...harnessFreeEnv(process.env), ...isolated };
const git = (...args) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid',
  '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args], { cwd: workspace, encoding: 'utf8' }).trim();
const cli = (...args) => {
  try {
    return JSON.parse(execFileSync(process.execPath, [path.join(root, 'src/silka/cli.mjs'), ...args],
      { cwd: root, env, windowsHide: true, encoding: 'utf8', timeout: 60000 }));
  } catch (error) {
    if (error.stdout) return JSON.parse(error.stdout);
    throw error;
  }
};
// Local stand-in for the pull request where a mission reports its deliveries.
const comments = new Map();
const publisher = {
  checkTarget: async () => {},
  find: async body => comments.get(body),
  publish: async body => {
    assert.ok(!comments.has(body), 'published twice');
    comments.set(body, comments.size + 1);
    return comments.size;
  },
};
let hub;
try {
  fs.mkdirSync(workspace);
  fs.writeFileSync(path.join(workspace, 'accept.mjs'), [
    "import test from 'node:test';", "import assert from 'node:assert/strict';", "import { limit } from './feature.mjs';",
    "test('clamps both ends', () => assert.deepEqual([-1, 5, 11].map(limit), [0, 5, 10]));", ''].join('\n'));
  git('init', '-q');
  git('add', '.');
  git('commit', '-qm', 'acceptance test');
  fs.writeFileSync(worker, [
    'import fs from "node:fs";',
    'import { execFileSync } from "node:child_process";',
    'fs.appendFileSync(' + JSON.stringify(launches) + ', "launched\\n");',
    'fs.writeFileSync("feature.mjs", "export const limit = n => Math.min(10, Math.max(0, n));\\n");',
    'const git = (...args) => execFileSync("git", ["-c","user.name=Worker","-c","user.email=worker@example.invalid","-c","commit.gpgsign=false","-c","core.autocrlf=false",...args], { windowsHide: true });',
    'git("add", "feature.mjs"); git("commit", "-qm", "deliver feature");',
    'console.log(JSON.stringify({type:"thread.started",thread_id:"worker"}));',
    'console.log(JSON.stringify({type:"item.completed",item:{type:"agent_message",text:"delivered"}}));',
    'console.log(JSON.stringify({type:"turn.completed",usage:{input_tokens:1,output_tokens:1}}));',
  ].join('\n'));
  const server = net.createServer();
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  fs.writeFileSync(config, JSON.stringify({ transport: 'sse', port, allowedWorkspaces: [workspace],
    agents: { codex: { name: 'Deterministic worker', command: 'node', transport: 'codex_exec_json',
      args: [path.join(root, 'shims', 'agent-shim.mjs'), 'codex', 'exec', '--json'] } },
    security: { executionPolicy: 'workspace-write', sanitizeEnv: true, requireSseAuth: true } }));
  hub = spawn(process.execPath, [path.join(root, 'src/silka/cli.mjs'), 'hub'],
    { cwd: root, env, windowsHide: true, detached: process.platform !== 'win32', stdio: 'ignore' });
  const runtime = path.join(dir, '.config', 'agent-rack', 'runtime', 'sse-' + port + '.json');
  for (let i = 0; i < 200 && !fs.existsSync(runtime); i++) {
    assert.equal(hub.exitCode, null, 'isolated hub exited');
    await delay(100);
  }
  const settings = { persistentRuns: true, workspaces: { sample: workspace } };
  fs.writeFileSync(profile, JSON.stringify(settings));
  let client = await connectProjectClient(profile, { env });
  const { projectSessionId } = await client.call('silka_project_open', { workspace: 'sample', name: 'Mission' });
  await client.close();
  const runCompletion = { projectSessionId, repo: 'local/fixture', pr: 1 };
  fs.writeFileSync(profile, JSON.stringify({ ...settings, runCompletion }));
  client = await connectProjectClient(profile, { env });
  const { runId } = await client.call('silka_run_open', { projectSessionId });
  await client.close();
  // A retry is allowed on purpose: waiting for the operator must not consume it.
  fs.writeFileSync(profile, JSON.stringify({ ...settings, runCompletion, mission: { runId, checkpoints: [{
    task: 'Add feature.mjs.', acceptance: 'accept.mjs passes.', role: 'implement', access: 'workspace-write', retries: 1 }] } }));

  const states = [];
  let sessionId;
  let waits = 0;
  const abort = new AbortController();
  const timeout = setTimeout(() => abort.abort(), 90000);
  const watch = onPass => watchMission(profile, { publisher, quiet: true, fallbackMs: 1000, signal: abort.signal,
    directory: path.join(dir, 'delivery'), runsDirectory: path.join(isolated.SILKA_CONFIG_DIR, 'persistent-runs'),
    connect: () => connectProjectClient(profile, { env }),
    onPass });
  let worktree;
  const result = await watch(pass => {
    if (states.at(-1) !== pass.state) states.push(pass.state);
    sessionId ??= pass.sessionId;
    if (pass.state !== 'waiting-verification' || waits++) return;
    const ledger = JSON.parse(fs.readFileSync(path.join(isolated.SILKA_CONFIG_DIR, 'delegation', 'shared', projectSessionId + '.json'), 'utf8'));
    const [entry] = Object.values(ledger.entries);
    sessionId = entry.sessionId;
    worktree = entry.worktreePath;
    const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: entry.worktreePath, encoding: 'utf8' }).trim();
    assert.equal(cli('verify', projectSessionId, sessionId, commit, 'missing.mjs').outcome, 'not_run');
    // The operator decides later, while the watcher is already waiting.
    setTimeout(() => assert.equal(cli('verify', projectSessionId, sessionId, commit, 'accept.mjs').outcome, 'passed'), 3000);
  });
  console.log(states.join(' > '));
  assert.equal(result?.state, 'complete');
  assert.equal(waits, 1, 'the mission waited for the operator');
  // As after a merge. The check cannot be repeated, but it was made.
  git('worktree', 'remove', '--force', worktree);
  assert.equal((await watch(() => {}))?.state, 'complete', 'a finished mission does not reopen');
  clearTimeout(timeout);
  assert.equal(fs.readFileSync(launches, 'utf8').trim().split('\n').length, 1, 'waiting launched no second worker');
  assert.equal(comments.size, 1);
  console.log('PASS: a mission without its own verifier completes only after silka verify, with one worker');
} finally {
  if (hub?.pid && hub.exitCode === null && hub.signalCode === null) {
    const gone = new Promise(resolve => hub.once('exit', resolve));
    signalProcessTree(hub.pid, { force: true });
    await gone;
  }
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
}
