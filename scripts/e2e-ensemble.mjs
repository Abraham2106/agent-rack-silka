// Exercise two independent MCP clients and a real hub restart and one deterministic CLI worker.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { connectProjectClient } from '../src/silka/project-reconnect.mjs';
import { signalProcessTree } from '../src/silka/proc.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-ensemble-'));
const workspace = path.join(dir, 'sample');
const config = path.join(dir, 'hub.json');
const env = { ...process.env, SILKA_CONFIG: config, SILKA_CONFIG_DIR: path.join(dir, 'config'),
  SILKA_DATA_DIR: path.join(dir, 'data'), HOME: dir, USERPROFILE: dir };
const git = (...args) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid',
  '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=' + path.join(dir, 'empty'), ...args],
{ cwd: workspace, encoding: 'utf8' }).trim();
const clients = [];
let hub;
const open = 'silka_ensemble_open';
const charter = { workspace: 'sample', name: 'Build', originalRequest: '  Keep my exact words.\n',
  purpose: 'Build the sample', doneWhen: 'Checks pass', limits: 'No network' };
async function start() {
  const server = net.createServer();
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  fs.writeFileSync(config, JSON.stringify({ transport: 'sse', port, allowedWorkspaces: [workspace],
    agents: { codex: { name: 'Unused', command: 'node',
      args: [path.join(root, 'shims', 'agent-shim.mjs'), 'codex', 'exec', '--json'], transport: 'codex_exec_json' } },
    security: { executionPolicy: 'workspace-write', sanitizeEnv: true, requireSseAuth: true } }));
  const probe = path.join(dir, 'probe.mjs');
  if (env.SILKA_AUTHORITY_POLICY) {
    Object.assign(env, { CODEX_BIN: probe, GH_TOKEN: 'test-only' });
    fs.writeFileSync(probe, [
      'import fs from "node:fs";',
      'import {execFileSync} from "node:child_process";',
      'const context = JSON.parse(execFileSync(process.execPath, [' + JSON.stringify(path.join(root,'src/silka/cli.mjs')) + ',"open","charter"],{encoding:"utf8",windowsHide:true}));',
      'if(context.name!=="Build")throw Error("Missing worker context");',
      'import { DashboardRemoteClient } from ' + JSON.stringify(new URL('../node_modules/agent-rack/dist/cli/dashboard/remoteClient.js', import.meta.url).href) + ';',
      'const token=JSON.parse(fs.readFileSync(' + JSON.stringify(path.join(dir, '.config', 'agent-rack', 'runtime', 'sse-' + port + '.json')) + ')).token;',
      'const c=new DashboardRemoteClient("http://127.0.0.1:' + port + '/sse",token);',
      'await c.connect();',
      'let denied=false;',
      'try {await c.callTool("agent_session_create",{agent:"codex",workspace:process.cwd(),mode:"read-only",prompt:"deny"});}catch(e){denied=e.message.includes("E_POLICY");}',
      'await c.close();',
      'fs.appendFileSync(' + JSON.stringify(path.join(dir, 'probe.jsonl')) + ',JSON.stringify({denied,clean:!process.env.GH_TOKEN})+"\\n");',
      'const first = !fs.existsSync("feature.mjs");',
      'if (first) fs.writeFileSync("feature.mjs","export const limit = n => Math.min(10, Math.max(0, n));\\n");',
      'const git=(...args)=>execFileSync("git",["-c","user.name=Worker","-c","user.email=worker@example.invalid","-c","commit.gpgsign=false",...args],{windowsHide:true});',
      'if (first) { git("add","feature.mjs"); git("commit","-qm","deliver feature"); }',
      'console.log(JSON.stringify({type:"thread.started",thread_id:"probe"}));',
      'console.log(JSON.stringify({type:"item.completed",item:{type:"agent_message",text:"probe complete"}}));',
      'console.log(JSON.stringify({type:"turn.completed",usage:{input_tokens:1,output_tokens:1}}));',
    ].join('\n'));
  }
  hub = spawn(process.execPath, [path.join(root, 'src/silka/cli.mjs'), 'hub'],
    { cwd: root, env, windowsHide: true, detached: process.platform !== 'win32', stdio: 'ignore' });
  const runtime = path.join(dir, '.config', 'agent-rack', 'runtime', 'sse-' + port + '.json');
  for (let i = 0; i < 200 && !fs.existsSync(runtime); i++) {
    assert.equal(hub.exitCode, null, 'isolated hub exited');
    await delay(200);
  }
  assert.ok(fs.existsSync(runtime), 'hub did not publish runtime');
  for (const id of ['a', 'b']) {
    const profile = path.join(dir, id + '.json');
    const auth = env.SILKA_AUTHORITY_POLICY ? { ensembleCredential: fs.readFileSync(path.join(env.SILKA_CONFIG_DIR, 'authority', JSON.parse(fs.readFileSync(env.SILKA_AUTHORITY_POLICY)).grants[0].id + '.key'), 'utf8'), runCompletion: { projectSessionId: JSON.parse(fs.readFileSync(env.SILKA_AUTHORITY_POLICY)).grants[0].project, repo: 'local/fixture', pr: 1 } } : {};
    fs.writeFileSync(profile, JSON.stringify({ ...auth, persistentRuns: true, ensembles: true, workspaces: { sample: workspace } }));
    clients.push(await connectProjectClient(profile, { env }));
  }
}
async function stop() {
  await Promise.all(clients.splice(0).map(c => c.close()));
  if (hub?.pid && hub.exitCode === null && hub.signalCode === null) {
    signalProcessTree(hub.pid, { force: true });
    for (let i = 0; i < 100 && hub.exitCode === null && hub.signalCode === null; i++) await delay(100);
    assert.ok(hub.exitCode !== null || hub.signalCode !== null);
  }
}
try {
  fs.mkdirSync(workspace);
  git('init', '-q');
  git('commit', '--allow-empty', '-qm', 'initial');
  await start();
  const [a, b] = await Promise.all(clients.map(c => c.call(open, charter)));
  assert.deepEqual(a, b);
  assert.ok(a.id && a.rootRunId);
  assert.equal(a.charter.originalRequest, charter.originalRequest);
  assert.equal(a.charter.requestHash, createHash('sha256').update(charter.originalRequest).digest('hex'));
  await assert.rejects(clients[1].call(open, { ...charter, purpose: 'different' }), { code: 'E_CONFLICT' });
  const projectSessionId = a.projectSessionId;
  // The acceptance test is in the base and fails there: only a real delivery can pass it.
  fs.writeFileSync(path.join(workspace, 'accept.mjs'), [
    "import test from 'node:test';", "import assert from 'node:assert/strict';", "import { limit } from './feature.mjs';",
    "test('clamps both ends', () => assert.deepEqual([-1, 5, 11].map(limit), [0, 5, 10]));", ''].join('\n'));
  git('add', 'accept.mjs');
  git('commit', '-qm', 'advance');
  const newBase = git('rev-parse', 'HEAD');
  assert.equal((await clients[1].call(open, charter)).baseCommit, a.baseCommit);
  const move = { projectSessionId, expectedBase: a.baseCommit, newBase, reason: 'Accepted baseline' };
  const change = await clients[0].call('silka_ensemble_advance_base', move);
  assert.equal(change.to, newBase);
  await assert.rejects(clients[1].call('silka_ensemble_advance_base', move), { code: 'E_CONFLICT' });
  await stop();
  await start();
  assert.deepEqual(await clients[0].call(open, charter), { ...a, baseCommit: newBase });
  const { ensemble } = await clients[1].call('silka_ensemble_get', { projectSessionId });
  assert.deepEqual(ensemble.baseHistory, [change]);
  assert.equal(ensemble.id, a.id);
  assert.equal((await clients[1].call('silka_run_setup', { projectSessionId })).runId, a.rootRunId);
  console.log('PASS: concurrent clients, charter conflict, explicit base advancement, hub restart and recovery');
  await stop();
  const authorityDir = path.join(env.SILKA_CONFIG_DIR, 'authority');
  const policy = path.join(dir, 'policy.json');
  fs.writeFileSync(policy, JSON.stringify({ grants: [{ id: a.id, project: projectSessionId, maxTurns: 3,
    expiresAt: new Date(Date.now() + 600000).toISOString(), mode: 'workspace-write', agent: 'codex' }] }));
  env.SILKA_AUTHORITY_POLICY = policy;
  await start();
  const task = { projectSessionId, runId: a.rootRunId, role: 'implement', access: 'workspace-write',
    task: 'Run the local policy probe.', acceptance: 'A direct worker launch is denied.' };
  const finished = async id => {
    let last;
    for (let i = 0; i < 200; i++) {
      last = await clients[0].call('silka_delegation_status', { projectSessionId, sessionId: id });
      if (['completed', 'failed'].includes(last.status)) break;
      await delay(150);
    }
    assert.equal(last.status, 'completed', last.result?.summary);
    return last;
  };
  const turns = () => Object.keys(JSON.parse(fs.readFileSync(path.join(authorityDir, 'ledger.json'))).reservations).length;
  const first = await clients[0].call('silka', { argv: ['spawn', 'first', 'Deliver the feature.'] });
  await finished(first.sessionId);
  // Rack confirms a follow-up in plain text: it has to be accepted, and charged once.
  await clients[0].call('silka_delegation_send', { projectSessionId, sessionId: first.sessionId, text: 'Check it again.' });
  await finished(first.sessionId);
  assert.equal(turns(), 2);
  console.log('PASS: a credentialed follow-up is accepted and charged once');
  const requests = clients.map((_, i) => ['spawn', 'competing-' + i, task.task]);
  const results = await Promise.allSettled(clients.map((c, i) => c.call('silka', { argv: requests[i] })));
  console.log(results.map(r => r.status === 'fulfilled' ? 'admitted' : r.reason.code));
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal(results.find(r => r.status === 'rejected').reason.code, 'E_BUDGET_EXHAUSTED');
  const { sessionId } = results.find(r => r.status === 'fulfilled').value;
  await finished(sessionId);
  assert.deepEqual(fs.readFileSync(path.join(dir, 'probe.jsonl'), 'utf8').trim().split('\n').map(x => JSON.parse(x)),
    Array(3).fill({ denied: true, clean: true }));
  const audit = fs.readFileSync(path.join(authorityDir, 'audit.jsonl'), 'utf8').trim().split('\n').map(x => JSON.parse(x));
  assert.ok(audit.some(e => e.tool === 'agent_session_create' && e.code === 'E_POLICY'));
  assert.equal(turns(), 3);
  console.log('PASS: one turn left, one worker, direct launch denied and audited, publication token absent');
  // The operator, not the worker, decides: run the shipped command against the live hub.
  const task1 = path.join(env.SILKA_CONFIG_DIR, 'delegation', 'shared', projectSessionId + '.json');
  const { worktreePath } = Object.values(JSON.parse(fs.readFileSync(task1, 'utf8')).entries).find(e => e.sessionId === sessionId);
  const delivered = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: worktreePath, encoding: 'utf8' }).trim();
  assert.notEqual(delivered, newBase, 'the worker committed its delivery');
  const verdict = async () => (await clients[0].call('silka_delegation_status', { projectSessionId, sessionId })).evidence.verification;
  const verify = file => {
    try {
      return JSON.parse(execFileSync(process.execPath, [path.join(root, 'src/silka/cli.mjs'), 'verify', projectSessionId,
        sessionId, delivered, file], { cwd: root, env, windowsHide: true, encoding: 'utf8', timeout: 60000 }));
    } catch (error) {
      return JSON.parse(error.stdout);
    }
  };
  assert.notEqual((await verdict())?.outcome, 'passed', 'a completed turn is not a verdict');
  assert.equal(verify('missing.mjs').outcome, 'not_run');
  assert.notEqual((await verdict())?.outcome, 'passed');
  assert.equal(verify('accept.mjs').outcome, 'passed');
  assert.equal((await verdict()).outcome, 'passed');
  console.log('PASS: operator verification of the exact commit, over the live hub');
  const winner = results.findIndex(r => r.status === 'fulfilled');
  const cli = (argv, profile = 'a') => JSON.parse(execFileSync(process.execPath, [path.join(root, 'src/silka/cli.mjs'),
    ...argv, '--config', path.join(dir, profile + '.json')], { cwd: root, env, windowsHide: true, encoding: 'utf8', timeout: 30000 }));
  assert.deepEqual(cli(requests[winner], winner ? 'b' : 'a'), { sessionId });
  const surface = argv => clients[0].call('silka', { argv });
  const parity = async argv => {
    const result = await surface(argv);
    assert.deepEqual(cli(argv), result, argv[0]);
    return result;
  };
  const post = await parity(['post', 'p1', 'note', 'Independent check']);
  assert.equal((await parity(['search', 'Independent'])).items[0].id, post.eventId);
  assert.equal((await parity(['open', post.eventId])).view.text, 'Independent check');
  await parity(['open', 'evidence', sessionId]);
  await parity(['open', 'diff', sessionId]);
  await parity(['claim', 'c1', 't1', '10']);
  await assert.rejects(clients[1].call('silka', { argv: ['claim', 'c2', 't1', '5'] }), { code: 'E_CONFLICT' });
  const child = await parity(['spawn', 'shadow', 'Child task', '--board', 'new']);
  assert.equal(child.allowed, false);
  assert.equal((await surface(['open', child.eventId])).view.kind, 'child-denied');
  assert.ok((await parity(['wait', 'w1', 'new note'])).endTurn);
  assert.deepEqual(Object.keys(await parity(['submit', 's1', newBase])), ['requestId']);
  assert.deepEqual(cli(['stop', '--all']), { cancelling: [], paused: true });
  assert.equal((await surface(['budget'])).state, 'paused');
  await assert.rejects(surface(['spawn', 'paused', 'Wait']), { code: 'E_HALTED' });
  assert.deepEqual(cli(['resume']), { state: 'active' });
  await assert.rejects(surface(['spawn', 'paused', 'Wait']), { code: 'E_BUDGET_EXHAUSTED' }, 'the key is free again after a pause');
  const budget = await parity(['budget']);
  assert.equal(budget.state, 'active');
  assert.equal(budget.remaining, 0);
  assert.ok(Buffer.byteLength(budget.prefix) < 768);
  assert.equal(budget.prefix.includes('Independent check'), false);
  await stop();
  await start();
  assert.equal((await surface(['budget'])).remaining, 0);
  const second = await clients[0].call('silka_run_open', { projectSessionId });
  await assert.rejects(clients[0].call('silka_delegate', { ...task, runId: second.runId, idempotencyKey: 'other-run' }),
    { code: 'E_BUDGET_EXHAUSTED' });
  assert.equal(fs.readFileSync(path.join(dir, 'probe.jsonl'), 'utf8').trim().split('\n').length, 3);
  console.log('PASS: restart and second run cannot replenish the ensemble budget');
  console.log('PASS: CLI and MCP parity for eight commands, prefix bytes', Buffer.byteLength(budget.prefix));
} finally {
  await stop();
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
}
