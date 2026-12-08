// End-to-end: desktop stdio -> authenticated agent-rack -> deterministic synthetic CLI.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { signalProcessTree } from '../src/silka/proc.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'silka-delegation-e2e-'));
const workspace = path.join(temp, 'sample-api');
const secondWorkspace = path.join(temp, 'sample-web');
const bin = path.join(temp, 'bin');
const fake = path.join(bin, 'codex.mjs');
const agentConfig = path.join(temp, 'agent-rack.json');
const connector = path.join(temp, 'connector.json');
const configDir = path.join(temp, 'config');
const home = path.join(temp, 'home');
const cli = path.join(root, 'src', 'silka', 'cli.mjs');

async function port() {
  const server = net.createServer();
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const number = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return number;
}
const env = { ...process.env, SILKA_CONFIG: agentConfig, SILKA_CONFIG_DIR: configDir,
  SILKA_DATA_DIR: path.join(temp, 'data'), HOME: home, USERPROFILE: home, CODEX_BIN: fake, PATH: bin + path.delimiter + process.env.PATH };
for (const key of ['SILKA_DEPTH', 'SILKA_AGENT', 'SILKA_TASK_ID', 'SILKA_HUB_OWNER_TOKEN']) delete env[key];
let hub;
let client;
let stderr = '';
async function open() {
  const next = new Client({ name: 'silka-dot-e2e', version: '0.0.0' });
  await next.connect(new StdioClientTransport({ command: process.execPath,
    args: [cli, 'delegation-mcp', connector], env, cwd: root, stderr: 'pipe' }));
  return next;
}
async function call(name, args) {
  const response = await client.callTool({ name, arguments: args });
  const result = JSON.parse(response.content[0].text);
  assert.ok(!response.isError, JSON.stringify(result));
  return result;
}
async function done(sessionId) {
  for (let i = 0; i < 100; i += 1) {
    const result = await call('silka_delegation_status', { sessionId });
    if (result.status === 'completed') return result;
    assert.notEqual(result.status, 'failed', JSON.stringify(result));
    await delay(150);
  }
  throw new Error('Synthetic session timed out');
}

try {
  await Promise.all([fs.mkdir(workspace), fs.mkdir(secondWorkspace), fs.mkdir(bin), fs.mkdir(home)]);
  await fs.writeFile(fake, [
    'const args = process.argv.slice(2);',
    'const resume = args.includes("resume");',
    'if (!args.includes(resume ? \'sandbox_mode="read-only"\' : "read-only")) process.exit(18);',
    'if (resume && !args.includes("fixture-codex-thread")) process.exit(19);',
    'const emit = (event) => console.log(JSON.stringify(event));',
    'emit({type:"thread.started", thread_id:"fixture-codex-thread"});',
    'emit({type:"item.completed", item:{type:"agent_message",text:JSON.stringify({summary: resume?"turn two":"turn one",files:[],tests:[process.cwd().split(/[\\\\/]/).at(-1)],blockers:[]})}});',
    'emit({type:"turn.completed", usage:{input_tokens:1,output_tokens:1}});',
  ].join('\n'));
  // An explicit JS fixture is used on every platform, never the installed Codex.
  const listen = await port();
  await fs.writeFile(agentConfig, JSON.stringify({
    transport: 'sse', port: listen, allowedWorkspaces: [workspace, secondWorkspace],
    agents: { codex: { name: 'Synthetic Codex', command: 'node',
      args: [path.join(root, 'shims', 'agent-shim.mjs'), 'codex', 'exec', '--json'], transport: 'codex_exec_json' } },
    security: { executionPolicy: 'read-only', sanitizeEnv: true, requireSseAuth: true },
  }));
  await fs.writeFile(connector, JSON.stringify({ workspaces: { api: workspace, web: secondWorkspace } }));
  hub = spawn(process.execPath, [cli, 'hub'], { cwd: root, env, stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
  hub.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-1800); });
  for (let i = 0; i < 80; i += 1) {
    if (hub.exitCode !== null) throw new Error('Isolated hub exited: ' + stderr);
    try { await fs.access(path.join(configDir, 'agent-rack.effective-' + listen + '.json')); break; } catch { await delay(125); }
  }
  // Let the isolated hub publish its runtime marker before the bridge tries to start it.
  for (let i = 0; i < 80; i += 1) {
    const connected = await new Promise((resolve) => {
      const socket = net.createConnection({ host: '127.0.0.1', port: listen });
      socket.once('connect', () => { socket.destroy(); resolve(true); });
      socket.once('error', () => resolve(false));
    });
    if (connected) break;
    if (i === 79) throw new Error('Isolated hub did not listen: ' + stderr);
    await delay(125);
  }
  client = await open();
  assert.equal((await client.listTools()).tools.length, 3);
  const spec = { workspace: 'api', role: 'review', task: 'Revisá este ejemplo sintético.', access: 'read-only',
    acceptance: 'Devolvé la tarjeta.', idempotencyKey: 'synthetic-brief' };
  const first = await call('silka_delegate', spec);
  const initial = await done(first.sessionId);
  assert.equal(initial.result.summary, 'turn one');
  assert.deepEqual(initial.result.tests, ['sample-api']);
  await client.close();
  client = await open();
  const replay = await call('silka_delegate', spec);
  assert.equal(replay.sessionId, first.sessionId);
  assert.equal(replay.reused, true);
  await call('silka_delegation_send', { sessionId: replay.sessionId, text: 'Continuá con la segunda parte.' });
  const second = await done(replay.sessionId);
  assert.equal(second.turn, 2);
  assert.equal(second.result.summary, 'turn two');
  const other = await call('silka_delegate', { ...spec, workspace: 'web', idempotencyKey: 'synthetic-web' });
  assert.notEqual(other.sessionId, replay.sessionId);
  assert.deepEqual((await done(other.sessionId)).result.tests, ['sample-web']);
  console.log('OK: stdio, hub autenticado, sandbox en argv, reconexión sin duplicados, dos turnos y dos proyectos (CLI sintético).');
} finally {
  await client?.close().catch(() => {});
  if (hub?.pid && hub.exitCode === null) signalProcessTree(hub.pid, { force: true });
  await delay(300);
  const relative = path.relative(await fs.realpath(os.tmpdir()), await fs.realpath(temp));
  assert.match(relative, /^silka-delegation-e2e-[A-Za-z0-9]+$/);
  await fs.rm(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
