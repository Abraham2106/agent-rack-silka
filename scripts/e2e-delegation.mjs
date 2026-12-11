// End-to-end: desktop stdio -> authenticated agent-rack -> deterministic synthetic CLI.
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isRuns } from './rack-boundary-probe.mjs';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { signalProcessTree } from '../src/silka/proc.mjs';
import { criterionDigest } from '../src/silka/evidence.mjs';
import { worktreeArtifactIdentity } from '../src/silka/project-evidence.mjs';
import { connectProjectClient } from '../src/silka/project-reconnect.mjs';
import { runFollowupPass } from '../src/silka/run-followup.mjs';
import { watchCompletion, githubCompletionPublisher } from '../src/silka/project-completion.mjs';
import {
  exitedFromRuntimeFileSync,
  isRetryableHubProbeError,
  probeAuthenticatedMcp,
  waitForHubReady,
} from './hub-ready.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));

// Validated before anything is spawned: an invalid override fails immediately.
function hubReadyTimeoutMs(envValue = process.env.SILKA_E2E_HUB_READY_TIMEOUT_MS) {
  if (envValue === undefined) return 60_000;
  const parsed = Number(envValue);
  if (!Number.isInteger(parsed) || parsed < 1_000 || parsed > 180_000) {
    throw new Error(`SILKA_E2E_HUB_READY_TIMEOUT_MS must be an integer between 1000 and 180000 (got ${JSON.stringify(envValue)})`);
  }
  return parsed;
}
const HUB_READY_TIMEOUT_MS = hubReadyTimeoutMs();
const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'silka-delegation-e2e-'));
const workspace = path.join(temp, 'sample-api');
const secondWorkspace = path.join(temp, 'sample-web');
const bin = path.join(temp, 'bin');
const fake = path.join(bin, 'codex.mjs');
const fakeOpenCode = path.join(bin, 'opencode-read-only.mjs');
const agentConfig = path.join(temp, 'agent-rack.json');
const connector = path.join(temp, 'connector.json');
const opencodeConnector = path.join(temp, 'opencode-connector.json');
const runsConnector = path.join(temp, 'runs-connector.json');
const configDir = path.join(temp, 'config');
const home = path.join(temp, 'home');
const cli = path.join(root, 'src', 'silka', 'cli.mjs');
const preload = ['--import', new URL('./rack-boundary-probe.mjs', import.meta.url).href];
const traceFor = (lane) => path.join(temp, 'loaded-' + lane + '.txt');
const bridgeExitTrace = path.join(temp, 'bridge-exit.txt');
const tracedEnv = (lane) => ({ ...env, SILKA_BOUNDARY_LANE: lane, SILKA_BOUNDARY_TRACE: traceFor(lane),
  SILKA_BOUNDARY_EXIT_TRACE: lane === 'bridge' ? bridgeExitTrace : '' });
const loaded = async (lane) => new Set((await fs.readFile(traceFor(lane), 'utf8')).trim().split('\n'));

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
for (const key of Object.keys(env)) if (/^(?:GH|GITHUB)_(?:ENTERPRISE_)?TOKEN$/i.test(key)) delete env[key];
let hub;
let client;
let opener;
let stderr = '';
let latestHubToken = null;
async function open(file = connector, name = 'silka-dot-e2e') {
  const disabled = file !== runsConnector;
  const next = new Client({ name, version: '0.0.0' });
  await next.connect(new StdioClientTransport({ command: process.execPath,
    args: [...(disabled ? preload : []), cli, 'delegation-mcp', file],
    env: disabled ? tracedEnv('bridge') : env, cwd: root, stderr: 'pipe' }));
  return next;
}
async function call(name, args) {
  const response = await client.callTool({ name, arguments: args });
  const result = response.structuredContent ?? JSON.parse(response.content[0].text);
  assert.ok(!response.isError, JSON.stringify(result));
  return result;
}
async function done(sessionId, projectSessionId) {
  for (let i = 0; i < 100; i += 1) {
    const result = await call('silka_delegation_status', { sessionId, ...(projectSessionId ? {projectSessionId} : {}) });
    if (result.status === 'completed') return result;
    assert.notEqual(result.status, 'failed', JSON.stringify(result));
    await delay(150);
  }
  throw new Error('Synthetic session timed out');
}
try {
  await Promise.all([fs.mkdir(workspace), fs.mkdir(secondWorkspace), fs.mkdir(bin), fs.mkdir(home)]);
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }).trim();
  for (const repo of [workspace, secondWorkspace]) {
    git(repo, 'init', '-q');
    await fs.writeFile(path.join(repo, 'base.txt'), 'pinned-base');
    git(repo, 'add', 'base.txt');
    git(repo, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'initial');
  }
  await fs.writeFile(fake, [
    'import fs from "node:fs";',
    'const args = process.argv.slice(2);',
    'const resume = args.includes("resume");',
    'const writable = args.includes("workspace-write");',
    'if (!writable && !args.includes(resume ? \'sandbox_mode="read-only"\' : "read-only")) process.exit(18);',
    'if (writable) { if (fs.readFileSync("base.txt","utf8")!=="pinned-base") process.exit(20); fs.writeFileSync("worker-result.txt","only in isolated worktree"); }',
    'if (resume && !args.includes("fixture-codex-thread")) process.exit(19);',
    'const emit = (event) => console.log(JSON.stringify(event));',
    'emit({type:"thread.started", thread_id:"fixture-codex-thread"});',
    'emit({type:"item.completed", item:{type:"agent_message",text:JSON.stringify({summary: resume?"turn two":"turn one",files:[],tests:[writable?"pinned-base checked":process.cwd().split(/[\\\\/]/).at(-1)],blockers:[]})}});',
    'emit({type:"turn.completed", usage:{input_tokens:1,output_tokens:1}});',
  ].join('\n'));
  // An explicit JS fixture is used on every platform, never the installed Codex.
  const openCodeFixture = "import fs from 'node:fs';\nconst args = process.argv.slice(2);\nif (args.some((a) => a.includes('force-fixture-exit-7'))) process.exit(7);\nif (args.includes('--resume') || fs.readFileSync('base.txt', 'utf8') !== 'pinned-base') process.exit(21);\nconst result = JSON.stringify({ summary: 'OpenCode fixture read the pinned worktree', files: [], tests: ['pinned-base checked'], blockers: [] });\nconsole.log(JSON.stringify({ type: 'result', is_error: false, result, session_id: 'ses_fixture_opencode' }));\n";
  await fs.writeFile(fakeOpenCode, openCodeFixture);
  const openCodeWorker = { launcher: fakeOpenCode, sha256: (await import('node:crypto')).createHash('sha256').update(openCodeFixture).digest('hex') };
  const listen = await port();
  await fs.writeFile(agentConfig, JSON.stringify({
    transport: 'sse', port: listen, allowedWorkspaces: [workspace, secondWorkspace],
    agents: { codex: { name: 'Synthetic Codex', command: 'node',
      args: [path.join(root, 'shims', 'agent-shim.mjs'), 'codex', 'exec', '--json'], transport: 'codex_exec_json' },
      opencode: { name: 'Synthetic OpenCode', command: process.execPath, args: [fakeOpenCode], transport: 'claude_stream_json' } },
    security: { executionPolicy: 'workspace-write', sanitizeEnv: true, requireSseAuth: true },
  }));
  await fs.writeFile(connector, JSON.stringify({ workspaces: { api: workspace, web: secondWorkspace } }));
  await fs.writeFile(opencodeConnector, JSON.stringify({ workspaces: { catarina: workspace } }));
  await fs.writeFile(runsConnector, JSON.stringify({ workspaces: { api: workspace }, persistentRuns: true }));
  // Authenticated MCP probe: ready means the isolated hub published its
  // runtime token (under the temp home, never the real one) and answers
  // listTools over authenticated SSE — not merely that a port accepts TCP.
  const hubRuntimeFile = path.join(home, '.config', 'agent-rack', 'runtime', `sse-${listen}.json`);
  const probeHubReady = async ({ remainingMs } = {}) => {
    let raw;
    try {
      raw = await fs.readFile(hubRuntimeFile, 'utf8');
    } catch (err) {
      const notReady = new Error(`runtime token not published yet (${err?.code ?? 'read failed'})`);
      notReady.code = 'E_HUB_TOKEN_NOT_READY';
      throw notReady;
    }
    let token = null;
    try { token = JSON.parse(raw)?.token; } catch { token = null; }
    if (typeof token !== 'string' || !token) {
      const notReady = new Error('runtime token not published yet (unreadable token file)');
      notReady.code = 'E_HUB_TOKEN_NOT_READY';
      throw notReady;
    }
    latestHubToken = token;
    if (remainingMs !== undefined && remainingMs <= 0) {
      const exhausted = new Error('hub readiness deadline exhausted before MCP probe');
      exhausted.code = 'E_HUB_READY_DEADLINE';
      throw exhausted;
    }
    return probeAuthenticatedMcp({
      url: `http://127.0.0.1:${listen}/sse`,
      token,
      remainingMs,
      clientName: 'silka-e2e-hub-ready',
    });
  };
  // On POSIX the teardown kills the hub's process group, not the test
  // runner's group. Without a new group, agent-rack survives the wrapper
  // and keeps its inherited stderr pipe open after the assertions passed.
  hub = spawn(process.execPath, [...preload, cli, 'hub'], {
    cwd: root, env: tracedEnv('rack'), stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true,
    detached: process.platform !== 'win32',
  });
  hub.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-1800); });
  const hubReady = await waitForHubReady({
    probe: probeHubReady,
    // Wrapper exit OR dead grandchild recorded in the runtime file (the
    // wrapper can stay alive while its agent-rack child is gone).
    isExited: () => {
      if (hub.exitCode !== null || hub.signalCode !== null) {
        return { code: hub.exitCode, signal: hub.signalCode };
      }
      return exitedFromRuntimeFileSync(hubRuntimeFile);
    },
    timeoutMs: HUB_READY_TIMEOUT_MS,
    intervalMs: 250,
    isRetryable: isRetryableHubProbeError,
    secrets: () => (latestHubToken ? [latestHubToken] : []),
    getStderr: () => stderr,
  });
  console.log(`OK: hub aislado listo por MCP autenticado (attempts=${hubReady.attempts}, elapsedMs=${hubReady.elapsedMs}).`);
  const bridgeStart = performance.now();
  client = await open();
  const coreTools = (await client.listTools()).tools.map(({ name }) => name).sort();
  const bridgeReadyMs = Math.round(performance.now() - bridgeStart);
  assert.deepEqual(coreTools, ['silka_delegate', 'silka_delegation_send', 'silka_delegation_status',
    'silka_project_find', 'silka_project_open', 'silka_project_status']);
  const spec = { workspace: 'api', role: 'review', task: 'Revisá este ejemplo sintético.', access: 'read-only',
    acceptance: 'Devolvé la tarjeta.', idempotencyKey: 'synthetic-brief' };
  const first = await call('silka_delegate', spec);
  const initial = await done(first.sessionId);
  assert.equal(initial.result.summary, 'turn one');
  assert.deepEqual(initial.result.tests, ['sample-api']);
  await client.close();
  assert.equal(await fs.readFile(bridgeExitTrace, 'utf8'), '0\n', 'bridge exits normally on stdin EOF');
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
  console.log('OK: stdio, hub authenticated, sandbox in argv, unduplicated reconnection, two turns and two projects (synthetic CLI).');
  const listed = execFileSync(process.execPath, [...preload, cli, 'ls'], {
    cwd: workspace, env: tracedEnv('rack'), encoding: 'utf8', windowsHide: true, timeout: 15_000,
  });
  assert.ok(listed.includes(replay.sessionId.slice(0, 8)), 'direct Rack CLI lists the same session');
  const rackFiles = await loaded('rack'), bridgeFiles = await loaded('bridge');
  assert.deepEqual([...bridgeFiles].filter(isRuns), []);
  assert.ok(rackFiles.has('hub.mjs') && rackFiles.has('commands.mjs') && bridgeFiles.has('delegation-bridge.mjs'),
    'load guard must have observed the real entries');
  await assert.rejects(fs.access(path.join(configDir, 'persistent-runs')), { code: 'ENOENT' });
  console.log('Rack baseline: ' + JSON.stringify({
    node: process.version, platform: process.platform, hubReadyMs: hubReady.elapsedMs, bridgeReadyMs,
    rackModules: rackFiles.size, bridgeModules: bridgeFiles.size,
    bridgeOptionalLoads: [...bridgeFiles].filter(isRuns).sort(),
  }));
  opener = await open(opencodeConnector, 'OpenCode');
  const openResponse = await opener.callTool({
    name: 'silka_project_open', arguments: { workspace: 'catarina', name: 'Catarina', sourceSessionId: 'example-chat' },
  });
  assert.ok(!openResponse.isError, openResponse.content[0].text);
  const project = JSON.parse(openResponse.content[0].text);
  assert.equal(project.origin, 'opencode');
  assert.equal(project.baseCommit, git(workspace, 'rev-parse', 'HEAD'));
  const found = await call('silka_project_find', { name: 'catarina', origin: 'opencode' });
  assert.deepEqual(found.matches.map((item) => [item.projectSessionId, item.workspace]), [[project.projectSessionId, 'api']]);
  // The coordinator advances the primary checkout after opening. Workers must still see the pinned fixture.
  await fs.writeFile(path.join(workspace, 'base.txt'), 'new-main');
  git(workspace, 'add', 'base.txt');
  git(workspace, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'new main');
  const mainBefore = git(workspace, 'status', '--porcelain');
  const excludes = path.join(workspace, '.git', 'info', 'exclude');
  const excludesBefore = await fs.readFile(excludes, 'utf8');
  const workers = { projectSessionId: project.projectSessionId, role: 'implement', access: 'workspace-write',
    task: 'Crear el artefacto sintético.', acceptance: 'El archivo queda solo en el worktree.' };
  const followTarget = { projectSessionId: project.projectSessionId, repo: 'fixture/silka', pr: 7, wakeOnMessages: true };
  await fs.writeFile(runsConnector, JSON.stringify({
    workspaces: { api: workspace }, persistentRuns: true, runCompletion: followTarget, openCodeWorker,
  }));
  const coordinator = await open(runsConnector);
  const toolsV2 = (await coordinator.listTools()).tools;
  assert.ok(toolsV2.some((x) => x.name === 'silka_run_evidence'));
  const runCall = async (name, args, operation) => {
    const response = await coordinator.callTool({ name, arguments: args,
      ...(operation ? { _meta: { 'silka/operation-id': operation } } : {}),
    });
    assert.ok(!response.isError, response.content[0]?.text);
    assert.deepEqual(response.content, []); // No duplicate JSON text to the model.
    return response.structuredContent;
  };
  const projectArgs = { projectSessionId: project.projectSessionId };
  assert.deepEqual(await runCall('silka_run_find_setup', projectArgs), { setup: null });
  const setup = await runCall('silka_run_setup', projectArgs);
  const { runId } = setup;
  assert.deepEqual(await runCall('silka_run_setup', projectArgs), setup);
  const note = { runId, to: 'dot', text: '¿Cuál es el alcance de esta entrega?' };
  const sent = await runCall('silka_run_send', note, 'msg-live-1');
  assert.deepEqual(await runCall('silka_run_send', note, 'msg-live-1'), sent);
  const page = await runCall('silka_run_inbox', { runId });
  assert.equal(page.items[0].kind, 'project-ready');
  assert.equal(page.items[1].text, note.text);
  const secondResponse = await coordinator.callTool({ name: 'silka_delegate',
    arguments: { ...workers, runId, idempotencyKey: 'worker-two' } });
  assert.ok(!secondResponse.isError, secondResponse.content[0]?.text);
  const secondWorker = JSON.parse(secondResponse.content[0].text);
  await coordinator.close();
  const firstWorker = await call('silka_delegate', { ...workers, idempotencyKey: 'worker-one' });
  const completion = await connectProjectClient(runsConnector, { env });
  const liveTarget = process.env.SILKA_E2E_COMPLETION_PR;
  let target = { repo: 'fixture/silka', pr: 7 };
  if (liveTarget) {
    const match = /^([a-zA-Z0-9-]+\/[a-zA-Z0-9_.-]+)#([1-9][0-9]*)$/.exec(liveTarget);
    assert.ok(match, 'Use owner/repo#number for SILKA_E2E_COMPLETION_PR');
    target = { repo: match[1].toLowerCase(), pr: Number(match[2]) };
    assert.ok(Number.isSafeInteger(target.pr));
  }
  const published = [];
  const publisher = liveTarget ? githubCompletionPublisher(target) : {
    publish: async (signal) => { published.push(signal); return 42; },
  };
  const opts = { ...target, runId, projectSessionId: project.projectSessionId, sessionId: firstWorker.sessionId,
    turn: 1, stateFile: path.join(temp, 'completion-state.json'), timeoutMs: 25_000 };
  const ports = { publisher, status: () => completion.call('silka_run_observe', {
    runId, projectSessionId: opts.projectSessionId, sessionId: opts.sessionId, turn: 1,
  }) };
  try {
    const receipt = await watchCompletion(opts, ports);
    assert.equal(receipt.status, 'completed');
    const resumed = await completion.call('silka_run_inbox', { runId, after: page.nextCursor });
    assert.equal(resumed.items.length, 1);
    assert.equal(resumed.items[0].eventId, receipt.eventId);
    assert.equal(resumed.items[0].receipt.exitCode, 0);
    assert.equal(resumed.items[0].receipt.verification, 'not_verified');
    const evidence = await completion.call('silka_run_evidence', { eventId: receipt.eventId });
    assert.equal(evidence.execution.binding.sessionId, firstWorker.sessionId);
    assert.equal(evidence.execution.binding.turn, 1);
    assert.deepEqual(await watchCompletion(opts, ports), receipt);
    if (!liveTarget) assert.deepEqual(published, ['silka:completed ' + receipt.eventId]);
    console.log(liveTarget ? 'OK: Silka posted completion comment ' + receipt.commentId
      : 'OK: confirmed terminal worker emitted one signal; replay did not republish (mock GitHub).');
  } finally {
    await completion.close();
  }
  const receipts = await Promise.all([done(firstWorker.sessionId, project.projectSessionId), done(secondWorker.sessionId, project.projectSessionId)]);
  const recoveredConnector = await connectProjectClient(runsConnector, { env });
  try {
    assert.deepEqual(await recoveredConnector.call('silka_run_find_setup', projectArgs), { setup });
    const emitted = [];
    const tick = () => runFollowupPass({ target: followTarget, directory: path.join(temp, 'followup'),
      call: recoveredConnector.call,
      publisher: { publish: async (body) => { emitted.push(body); return 46 + emitted.length; } },
    });
    const recovered = await tick();
    assert.deepEqual(recovered.map((row) => row.state), ['sent', 'sent', 'sent']);
    const question = await recoveredConnector.call('silka_run_inbox', { runId });
    assert.equal(question.items.find((item) => item.eventId === sent.eventId).text, note.text);
    const reply = await recoveredConnector.call('silka_run_send', {
      runId, to: 'worker', replyTo: sent.eventId, text: 'Solo el archivo del fixture.',
    });
    const answered = await recoveredConnector.call('silka_run_inbox', { runId });
    assert.equal(answered.items.find((item) => item.eventId === reply.eventId).replyTo, sent.eventId);
    assert.deepEqual(await tick(), recovered);
    assert.deepEqual(emitted, ['silka:message ' + setup.eventId, 'silka:message ' + sent.eventId,
      'silka:completed ' + recovered[2].eventId]);
    const proof = await recoveredConnector.call('silka_run_evidence', { eventId: recovered[2].eventId });
    assert.equal(proof.execution.binding.sessionId, secondWorker.sessionId);
    console.log('OK: setup, question and completion recover after reconnect; one marker per event (synthetic CLI).');
  } finally { await recoveredConnector.close(); }
  assert.notEqual(receipts[0].changes.branch, receipts[1].changes.branch);
  for (const receipt of receipts) {
    assert.equal(receipt.changes.baseCommit, project.baseCommit);
    assert.deepEqual(receipt.changes.files, ['worker-result.txt']);
    assert.deepEqual(receipt.result.tests, ['pinned-base checked']);
    assert.deepEqual(receipt.evidence.reported, { source: 'worker', ref: 'result' });
    assert.deepEqual(receipt.evidence.observed, { hubStatus: 'completed', exitCode: 0, changes: 'changes' });
    assert.equal(receipt.evidence.verification.outcome, 'not_verified');
  }
  // A verifier outside the worker checks the actual artifact, then writes a local
  // provenance record. An edit after verification must make the receipt stale.
  const receipt = receipts[0];
  const repoEntries = git(workspace, 'worktree', 'list', '--porcelain', '-z').split('\0\0');
  const worktree = repoEntries.find((row) => row.split('\0').includes('branch refs/heads/' + receipt.changes.branch))
    ?.split('\0').find((line) => line.startsWith('worktree '))?.slice(9);
  assert.ok(worktree);
  const artifactFile = path.join(worktree, 'worker-result.txt');
  assert.equal(await fs.readFile(artifactFile, 'utf8'), 'only in isolated worktree');
  process.env.SILKA_CONFIG_DIR = configDir;
  const artifact = worktreeArtifactIdentity(worktree, project.baseCommit);
  assert.match(artifact, /^[a-f0-9]{64}$/);
  const proofs = path.join(configDir, 'delegation', 'shared', project.projectSessionId, 'verification');
  await fs.mkdir(proofs, { recursive: true });
  await fs.writeFile(path.join(proofs, receipt.sessionId + '.json'), JSON.stringify({
    version: 1, sessionId: receipt.sessionId, turn: receipt.turn, criterionDigest: criterionDigest(workers.acceptance),
    artifact, outcome: 'passed', source: 'verifier', ref: 'fixture-content-check',
  }));
  const args = { sessionId: receipt.sessionId, projectSessionId: project.projectSessionId };
  assert.equal((await call('silka_delegation_status', args)).evidence.verification.outcome, 'passed');
  await fs.writeFile(artifactFile, 'changed after verification');
  assert.equal((await call('silka_delegation_status', args)).evidence.verification.outcome, 'not_verified');
  console.log('OK: external evidence accepted and revoked after changing the device (synthetic fixture).');
  const overview = await call('silka_project_status', { projectSessionId: project.projectSessionId });
  assert.equal(overview.total, 2);
  assert.deepEqual(new Set(overview.tasks.map((task) => task.status)), new Set(['completed']));
  const replayWorker = await call('silka_delegate', { ...workers, idempotencyKey: 'worker-one' });
  assert.equal(replayWorker.sessionId, firstWorker.sessionId);
  assert.equal(git(workspace, 'status', '--porcelain'), mainBefore);
  assert.equal(await fs.readFile(excludes, 'utf8'), excludesBefore);
  assert.equal(await fs.readFile(path.join(workspace, 'base.txt'), 'utf8'), 'new-main');
  await assert.rejects(fs.access(path.join(workspace, 'worker-result.txt')), { code: 'ENOENT' });
  const ocRequest = { ...projectArgs, runId, harness: 'opencode', role: 'review', access: 'read-only',
    task: 'Read the pinned fixture.', acceptance: 'Check base.txt without editing it.', idempotencyKey: 'opencode-worker' };
  const worker = await connectProjectClient(runsConnector, { env });
  let launched;
  try {
    await assert.rejects(worker.call('silka_delegate', { ...ocRequest, role: 'implement', access: 'workspace-write' }));
    launched = await worker.call('silka_delegate', ocRequest);
    assert.equal(launched.agent, 'opencode');
  } finally { await worker.close(); }
  const opencodeStatus = await done(launched.sessionId, project.projectSessionId);
  assert.equal(opencodeStatus.changes.baseCommit, project.baseCommit);
  assert.deepEqual(opencodeStatus.changes.files, []);
  assert.deepEqual(opencodeStatus.result.tests, ['pinned-base checked']);
  const reconnect = await connectProjectClient(runsConnector, { env });
  try {
    const ocReplay = await reconnect.call('silka_delegate', ocRequest);
    assert.equal(ocReplay.sessionId, launched.sessionId);
    assert.equal(ocReplay.reused, true);
    const { harness: _harness, ...defaultRequest } = ocRequest;
    await assert.rejects(reconnect.call('silka_delegate', defaultRequest));
    await assert.rejects(reconnect.call('silka_delegate', { ...ocRequest, task: 'Different task' }));
    const emitted = [];
    const tick = () => runFollowupPass({ target: followTarget, directory: path.join(temp, 'followup'),
      call: reconnect.call, publisher: { publish: async (body) => { emitted.push(body); return 87; } } });
    const result = await tick();
    assert.equal(result.length, 4);
    assert.ok(result.every((row) => row.state === 'sent'));
    assert.deepEqual(await tick(), result);
    assert.equal(emitted.length, 1);
    const eventId = emitted[0].split(' ')[1];
    const proof = await reconnect.call('silka_run_evidence', { eventId });
    assert.equal(proof.execution.binding.sessionId, launched.sessionId);
    assert.equal(proof.execution.binding.turn, 1);
    const failed = await reconnect.call('silka_delegate', {
      ...ocRequest, task: 'force-fixture-exit-7', idempotencyKey: 'opencode-worker-nonzero',
    });
    let failure;
    for (let i = 0; i < 80; i++) {
      failure = await reconnect.call('silka_run_observe', {
        runId, projectSessionId: project.projectSessionId, sessionId: failed.sessionId, turn: 1,
      });
      if (failure.state === 'terminal') break;
      await delay(100);
    }
    assert.equal(failure.status, 'failed', 'Rack must not classify a nonzero process exit as success');
    const failedProof = await reconnect.call('silka_run_evidence', { eventId: failure.eventId });
    assert.equal(failedProof.execution.exitCode, 7);
  } finally { await reconnect.close(); }
  console.log('OK: explicit OpenCode worker, pinned worktree and one terminal wake after reconnect (synthetic launcher).');
  await call('silka_project_open', { name: 'Catarina', workspace: 'web' });
  assert.equal((await call('silka_project_find', { name: 'Catarina' })).ambiguous, true);
  const privateFind = await opener.callTool({ name: 'silka_project_find', arguments: { name: 'Catarina' } });
  assert.equal(JSON.parse(privateFind.content[0].text).total, 1);
  console.log('OK: OpenCode opens, Dot finds, two worktrees fixed to the same commit, check intact (MCP test customers).');
} finally {
  await opener?.close().catch(() => {});
  await client?.close().catch(() => {});
  if (hub?.pid && hub.exitCode === null) signalProcessTree(hub.pid, { force: true });
  await delay(300);
  const relative = path.relative(await fs.realpath(os.tmpdir()), await fs.realpath(temp));
  assert.match(relative, /^silka-delegation-e2e-[A-Za-z0-9]+$/);
  await fs.rm(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
