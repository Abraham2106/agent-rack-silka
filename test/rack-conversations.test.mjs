// The real session manager of Agent Rack with a small process as the agent. A new
// context over the same directory stands for a restarted hub.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createServerContext } from 'agent-rack';
import '../src/silka/rack-receipt-preload.mjs';
import { followUp } from '../src/silka/rack-conversations.mjs';
import { continueTool, installLaunchReceipts } from '../src/silka/rack-launch-receipts.mjs';

// Says its id first, like the real CLIs, then answers, waits or fails as the prompt asks.
const AGENT = `
import fs from 'node:fs';
const args = process.argv.slice(2);
// Rack writes resume after the first argument, which is this file and not exec.
const codex = args.includes('exec');
const resumed = codex ? (args.includes('resume') ? args.at(-2) : undefined) : args[args.indexOf('--resume') + 1 || -1];
const prompt = args.at(-1);
const id = resumed ?? 'conversation-of-' + prompt;
fs.appendFileSync(process.env.RUNS_FILE, JSON.stringify({ args, resumed, prompt, cwd: process.cwd() }) + '\\n');
console.log(JSON.stringify(codex ? { type: 'thread.started', thread_id: id } : { type: 'system', session_id: id, message: 'start' }));
if (prompt === 'wait') await new Promise(resolve => setTimeout(resolve, 20000));
if (prompt === 'fail') process.exit(3);
const text = 'answer to ' + prompt;
console.log(JSON.stringify(codex ? { type: 'item.completed', item: { type: 'agent_message', text } } : { type: 'result', result: text, session_id: id }));
`;

async function fixture(t, { policy = 'workspace-write' } = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'silka-conversations-')));
  const previous = { SILKA_CONFIG_DIR: process.env.SILKA_CONFIG_DIR };
  process.env.SILKA_CONFIG_DIR = path.join(dir, 'config');
  const agent = path.join(dir, 'agent.mjs');
  const runsFile = path.join(dir, 'runs.jsonl');
  fs.writeFileSync(agent, AGENT);
  const file = path.join(dir, 'rack.json');
  const hubs = [];
  const hub = async (changes = {}) => {
    const entry = (transport, args = []) => ({ name: transport, command: process.execPath, args: [agent, ...args], transport, env: { RUNS_FILE: runsFile, MARKER: 'private-value' } });
    fs.writeFileSync(file, JSON.stringify({ port: 4321, allowedWorkspaces: [dir],
      agents: { claude: entry('claude_stream_json'), codex: entry('codex_exec_json', ['exec', '--json']), ...changes.agents },
      security: { executionPolicy: changes.policy ?? policy, sanitizeEnv: true, requireSseAuth: true, maxConcurrentSessions: 2 } }));
    const ctx = await createServerContext(file);
    installLaunchReceipts(ctx, path.join(dir, 'receipts'));
    hubs.push(ctx);
    return ctx;
  };
  t.after(async () => {
    for (const ctx of hubs) await ctx.sessionManager.shutdown();
    Object.assign(process.env, previous);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const saved = id => path.join(process.env.SILKA_CONFIG_DIR, 'conversations', '4321', id + '.json');
  return { dir, hub, saved, runs: () => fs.existsSync(runsFile) ? fs.readFileSync(runsFile, 'utf8').trim().split('\n').map(l => JSON.parse(l)) : [],
    record: id => JSON.parse(fs.readFileSync(saved(id), 'utf8')) };
}
const settled = (ctx, id) => ctx.sessionManager.waitForSession(id);
const until = async check => { for (let i = 0; i < 200; i++) { if (check()) return; await new Promise(resolve => setTimeout(resolve, 50)); } assert.fail('timed out'); };
const info = (ctx, id) => ctx.sessionManager.getSession(id)?.getInfo();

test('a finished conversation goes on after a restart, in the same place and with the same limits', async t => {
  const f = await fixture(t);
  const first = await f.hub();
  const { id } = first.sessionManager.createSession('claude', 'one', f.dir, 'plan', { timeoutSeconds: 77 });
  await settled(first, id);
  await until(() => f.record(id).pid === undefined);

  const second = await f.hub();
  assert.equal(second.sessionManager.getSession(id), undefined, 'the hub still says that it forgot the session');
  assert.deepEqual(followUp(second.sessionManager, id), { agentId: 'claude', turnCount: 1 });
  second.sessionManager.sendToSession(id, 'two');
  assert.equal((await settled(second, id)).summary.includes('answer to two'), true);
  const [, run] = f.runs();
  assert.deepEqual([run.resumed, run.cwd, run.args[run.args.indexOf('--permission-mode') + 1]], ['conversation-of-one', f.dir, 'plan']);
  assert.deepEqual([info(second, id).turnCount, info(second, id).status], [2, 'completed']);
  assert.equal(second.sessionManager.getSession(id).baseRunOptions.timeoutSeconds, 77);
  await until(() => f.record(id).turn === 2 && f.record(id).pid === undefined);
  const text = fs.readFileSync(f.saved(id), 'utf8');
  for (const secret of ['private-value', 'answer to', '"one"', '"two"']) assert.equal(text.includes(secret), false, secret);
});

test('OpenCode and Cursor say their conversation while the first turn runs, and the answer stays clean', async t => {
  const f = await fixture(t);
  const cli = path.join(f.dir, 'cli.mjs');
  fs.writeFileSync(cli, `
if (process.argv.includes('--help')) process.exit(0);
const say = event => console.log(JSON.stringify(event));
const opencode = process.argv.includes('run');
say(opencode ? { type: 'step_start', sessionID: 'ses_early', part: {} } : { type: 'system', session_id: 'ses_early' });
await new Promise(resolve => setTimeout(resolve, 3000));
say(opencode ? { type: 'text', sessionID: 'ses_early', part: { text: 'done' } } : { type: 'result', subtype: 'success', result: 'done', session_id: 'ses_early' });`);
  const shim = path.resolve('shims/agent-shim.mjs');
  const agent = (target, bin) => ({ name: target, command: process.execPath, args: [shim, target], transport: 'claude_stream_json',
    env: { [bin]: cli, AGENT_SHIM_NO_LOG: '1', SILKA_CONFIG_DIR: process.env.SILKA_CONFIG_DIR } });
  const ctx = await f.hub({ agents: { opencode: agent('opencode', 'OPENCODE_BIN'), cursor: agent('cursor', 'CURSOR_AGENT_BIN') } });
  await Promise.all(['opencode', 'cursor'].map(async target => {
    const { id } = ctx.sessionManager.createSession(target, 'one', f.dir);
    await until(() => fs.existsSync(f.saved(id)));
    assert.equal(info(ctx, id).status, 'running', target);
    assert.equal(f.record(id).conversation, 'ses_early');
    await settled(ctx, id);
    assert.equal(info(ctx, id).summary, 'done', target);
  }));
});

test('a command that OpenCode left in the background does not keep a finished turn open', async t => {
  const f = await fixture(t);
  const cli = path.join(f.dir, 'cli.mjs');
  fs.writeFileSync(cli, `
if (process.argv.includes('--help')) process.exit(0);
const say = event => console.log(JSON.stringify({ sessionID: 'ses_open', ...event }));
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
say({ type: 'background_wait', jobs: [{ id: 'sh_1', kind: 'shell' }] });
await wait(300); // It ended, and the agent goes on in silence for longer than the limit.
say({ type: 'step_start', part: {} });
await wait(2500);
say({ type: 'text', part: { text: 'done' } });
say({ type: 'step_finish', part: { reason: 'stop' } });
say({ type: 'background_wait', jobs: [{ id: 'sh_2', kind: 'shell' }] });
setInterval(() => {}, 1000);`);
  const ctx = await f.hub({ agents: { opencode: { name: 'opencode', command: process.execPath, args: [path.resolve('shims/agent-shim.mjs'), 'opencode'], transport: 'claude_stream_json',
    env: { OPENCODE_BIN: cli, AGENT_SHIM_NO_LOG: '1', SILKA_OPENCODE_QUIET_MS: '1000', SILKA_CONFIG_DIR: process.env.SILKA_CONFIG_DIR } } } });
  const { id } = ctx.sessionManager.createSession('opencode', 'one', f.dir);
  await settled(ctx, id);
  assert.deepEqual([info(ctx, id).status, info(ctx, id).summary], ['completed', 'done']);
});

test('Codex conversations and the model of the session also survive', async t => {
  const f = await fixture(t);
  const first = await f.hub();
  const base = first.config.agents.codex;
  const { id } = first.sessionManager.createSession('codex', 'one', f.dir, 'workspace-write',
    { agentConfigOverride: { ...base, args: [...base.args, '--model', 'small'] } });
  await settled(first, id);
  const plain = first.sessionManager.createSession('codex', 'plain', f.dir, 'read-only').id;
  await settled(first, plain);
  const second = await f.hub();
  for (const session of [id, plain]) { second.sessionManager.sendToSession(session, 'two'); await settled(second, session); }
  const [, , run, other] = f.runs();
  assert.deepEqual(run.args, ['resume', 'exec', '--json', '--model', 'small', '--sandbox', 'workspace-write', 'conversation-of-one', 'two']);
  assert.deepEqual(other.args, ['resume', 'exec', '--json', '--sandbox', 'read-only', 'conversation-of-plain', 'two']);
});

test('a turn cut by a crash can be continued, but not while its process still runs', async t => {
  const f = await fixture(t);
  const first = await f.hub();
  const { id } = first.sessionManager.createSession('claude', 'wait', f.dir);
  await until(() => fs.existsSync(f.saved(id)));
  assert.ok(f.record(id).pid, 'recorded while the turn runs');
  const second = await f.hub();
  assert.equal(followUp(second.sessionManager, id), undefined);
  assert.throws(() => second.sessionManager.sendToSession(id, 'two'), /not found/);
  // A hub that stops cancels its agents, and their conversations stay open.
  await first.sessionManager.shutdown();
  await until(() => followUp(second.sessionManager, id));
  second.sessionManager.sendToSession(id, 'two');
  await settled(second, id);
  assert.equal(f.runs()[1].resumed, 'conversation-of-wait');
});

test('a process born after the record only reuses the number of the old one', async t => {
  const f = await fixture(t);
  const first = await f.hub();
  const { id } = first.sessionManager.createSession('claude', 'one', f.dir);
  await settled(first, id);
  await until(() => f.record(id).pid === undefined);
  fs.writeFileSync(f.saved(id), JSON.stringify({ ...f.record(id), pid: process.pid }));
  const second = await f.hub();
  assert.equal(followUp(second.sessionManager, id), undefined);
  fs.utimesSync(f.saved(id), new Date(0), new Date(0));
  assert.ok(followUp(second.sessionManager, id));
});

test('what somebody cancelled or deleted, and what the configuration no longer allows, stays closed', async t => {
  const f = await fixture(t);
  const first = await f.hub();
  const { sessionManager } = first;
  const cancelled = sessionManager.createSession('claude', 'wait', f.dir).id;
  await until(() => fs.existsSync(f.saved(cancelled)));
  sessionManager.cancelSession(cancelled);
  await settled(first, cancelled);
  const [deleted, writer] = ['one', 'two'].map(prompt => sessionManager.createSession('claude', prompt, f.dir, 'acceptEdits').id);
  await Promise.all([settled(first, deleted), settled(first, writer)]);
  await until(() => [deleted, writer].every(id => f.record(id).pid === undefined));
  sessionManager.deleteSession(deleted);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual([cancelled, deleted].map(id => fs.existsSync(f.saved(id))), [false, false]);
  const strict = await f.hub({ policy: 'read-only' });
  assert.throws(() => strict.sessionManager.sendToSession(writer, 'more'), /more authority/);
  assert.equal(strict.sessionManager.getSession(writer), undefined);
  const without = await f.hub({ agents: { claude: undefined } });
  assert.equal(followUp(without.sessionManager, writer), undefined);
  assert.equal(f.runs().length, 3);
});

test('a follow-up operation runs once, however often it is sent and across a restart', async t => {
  const f = await fixture(t);
  const first = await f.hub();
  const { id } = first.sessionManager.createSession('claude', 'one', f.dir);
  await settled(first, id);
  const project = randomUUID(), operation = randomUUID();
  const send = async (ctx, message = 'two', op = operation) => JSON.parse((await ctx.toolMap.get(continueTool)
    .handler({ operation: op, project, sessionId: id, message })).content[0].text);
  assert.deepEqual(await send(first), { sessionId: id, turn: 2, status: 'running' });
  assert.deepEqual(await send(first), { sessionId: id, turn: 2, status: 'running', reused: true });
  await settled(first, id);
  assert.deepEqual(await send(first, 'other'), { code: 'E_CONFLICT' });
  const second = await f.hub();
  assert.deepEqual(await send(second), { sessionId: id, turn: 2, status: 'interrupted', reused: true });
  assert.equal(f.runs().length, 2);
  assert.equal((await send(second, 'three', randomUUID())).turn, 3);
  await settled(second, id);
});

test('a follow-up that could not start leaves no receipt and no running session', async t => {
  const f = await fixture(t);
  const ctx = await f.hub();
  const { id } = ctx.sessionManager.createSession('claude', 'one', f.dir);
  await settled(ctx, id);
  const busy = ['a', 'b'].map(() => ctx.sessionManager.createSession('claude', 'wait', f.dir).id);
  const args = { operation: randomUUID(), project: randomUUID(), sessionId: id, message: 'two' };
  const receipt = path.join(f.dir, 'receipts', args.operation + '.json');
  await assert.rejects(ctx.toolMap.get(continueTool).handler(args), /Maximum concurrent sessions/);
  assert.equal(fs.existsSync(receipt), false);
  busy.forEach(session => ctx.sessionManager.cancelSession(session));
  await Promise.all(busy.map(session => settled(ctx, session)));
  // The receipt cannot be written: a directory has its name.
  fs.mkdirSync(receipt);
  assert.deepEqual(JSON.parse((await ctx.toolMap.get(continueTool).handler(args)).content[0].text), { code: 'E_LAUNCH_UNKNOWN' });
  fs.rmdirSync(receipt);
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from, to) => { if (to === receipt) throw Error('disk'); return rename(from, to); });
  await assert.rejects(ctx.toolMap.get(continueTool).handler(args), /disk/);
  assert.equal(info(ctx, id).status, 'failed');
  t.mock.restoreAll();
  await ctx.toolMap.get(continueTool).handler(args);
  await settled(ctx, id);
  assert.equal(f.runs().filter(run => run.prompt === 'two').length, 1);
});

test('a second turn never shows the answer of the first one as its own', async t => {
  const f = await fixture(t);
  const ctx = await f.hub();
  const { id } = ctx.sessionManager.createSession('claude', 'one', f.dir);
  await settled(ctx, id);
  assert.match(info(ctx, id).summary, /answer to one/);
  const session = ctx.sessionManager.getSession(id);
  session.baseRunOptions.timeoutSeconds = 1;
  ctx.sessionManager.sendToSession(id, 'wait');
  assert.deepEqual([info(ctx, id).summary, info(ctx, id).exitCode], [undefined, undefined]);
  await assert.rejects(settled(ctx, id), /timed out after 1 seconds/);
  assert.deepEqual([info(ctx, id).status, info(ctx, id).summary], ['failed', 'Agent execution timed out after 1 seconds.']);
});

// Says its id only when it ends, like Claude Code with `--output-format json`.
const QUIET = `
const args = process.argv.slice(2);
const at = name => args.includes(name) ? args[args.indexOf(name) + 1] : undefined;
const id = at('--resume') ?? at('--session-id') ?? 'its-own';
if (args.at(-1) === 'wait') await new Promise(resolve => setTimeout(resolve, 20000));
if (args.at(-1) === 'fail') process.exit(1);
console.log(JSON.stringify({ type: 'result', result: 'answer in ' + id, session_id: id }));`;

test('Claude Code can go on when the hub died in its first turn, and a wrapper of it gets no argument', async t => {
  const f = await fixture(t);
  fs.writeFileSync(path.join(f.dir, 'quiet.mjs'), QUIET);
  const command = path.join(f.dir, process.platform === 'win32' ? 'claude.cmd' : 'claude');
  fs.writeFileSync(command, process.platform === 'win32' ? `@"${process.execPath}" "%~dp0quiet.mjs" %*\r\n` : `#!/bin/sh\nexec "${process.execPath}" "${path.join(f.dir, 'quiet.mjs')}" "$@"\n`, { mode: 0o755 });
  const entry = { name: 'Claude Code', command, args: ['-p'], transport: 'claude_stream_json' };
  const agents = { claude: entry, wrapper: { ...entry, command: process.execPath, args: [path.join(f.dir, 'quiet.mjs')] } };
  const first = await f.hub({ agents });
  const { id } = first.sessionManager.createSession('claude', 'wait', f.dir);
  await until(() => fs.existsSync(f.saved(id)));
  const { conversation, pid } = f.record(id);
  assert.match(conversation, /^[a-f0-9-]{36}$/);
  assert.ok(pid, 'while it runs');
  // The hub dies: nobody writes how it ended.
  const record = fs.readFileSync(f.saved(id), 'utf8');
  await first.sessionManager.shutdown();
  fs.writeFileSync(f.saved(id), record);

  const second = await f.hub({ agents });
  assert.deepEqual(followUp(second.sessionManager, id), { agentId: 'claude', turnCount: 1 });
  second.sessionManager.sendToSession(id, 'go on');
  assert.equal((await settled(second, id)).summary, 'answer in ' + conversation);

  const failed = second.sessionManager.createSession('claude', 'fail', f.dir);
  await settled(second, failed.id);
  await until(() => !fs.existsSync(f.saved(failed.id)));
  assert.equal(followUp(second.sessionManager, failed.id), undefined, 'it never opened a conversation');
  const wrapper = second.sessionManager.createSession('wrapper', 'one', f.dir);
  assert.equal((await settled(second, wrapper.id)).summary, 'answer in its-own');
});
