// Kill a disposable authenticated Rack host at each durable wake boundary.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { createServerContext, startSSEServer } from 'agent-rack';
import { installLaunchReceipts } from '../src/silka/rack-launch-receipts.mjs';
import { installAuthority } from '../src/silka/hub-authority.mjs';
import { startEnsembleSupervisor } from '../src/silka/ensemble-supervisor.mjs';
import { createPersistentRuns } from '../src/silka/persistent-runs.mjs';
import { createProjectSessions } from '../src/silka/project-sessions.mjs';
import { signalProcessTree } from '../src/silka/proc.mjs';
import { journalState } from '../test/journal-files.mjs';

const child = process.argv[2] === 'host';
const dir = child ? process.env.SILKA_CONFIG_DIR : fs.mkdtempSync(path.join(os.tmpdir(), 'silka-wake-'));
const repo = path.join(dir, 'repo');
const config = path.join(dir, 'rack.json');
const policy = path.join(dir, 'policy.json');
const receipts = path.join(dir, 'launch-receipts', 'authority');
const marker = path.join(dir, 'checkpoint');
const write = (file, data) => fs.writeFileSync(file, JSON.stringify(data));
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
if (child) {
  const ctx = await createServerContext(config);
  const barrier = point => {
    if (point === process.argv[3]) {
      fs.writeFileSync(marker, point);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60000);
    }
  };
  const track = ctx.sessionManager.trackRun.bind(ctx.sessionManager);
  ctx.sessionManager.trackRun = (...args) => { barrier('receipt'); return track(...args); };
  installLaunchReceipts(ctx, receipts);
  const auth = installAuthority(ctx, policy);
  await startSSEServer(ctx, ctx.config.port);
  startEnsembleSupervisor(ctx, auth, barrier);
  fs.writeFileSync(path.join(dir, 'ready'), 'yes');
} else {
  let host;
  const worker = path.join(dir, 'worker.mjs');
  const runsDir = path.join(dir, 'persistent-runs');
  const env = { ...process.env, SILKA_CONFIG_DIR: dir, SILKA_DATA_DIR: path.join(dir, 'data'),
    SILKA_AUTHORITY_POLICY: policy, HOME: dir, USERPROFILE: dir, CODEX_BIN: worker };
  const root = path.resolve(import.meta.dirname, '..');
  const stop = async () => {
    if (!host || host.exitCode !== null || host.signalCode !== null) return;
    signalProcessTree(host.pid, { force: true });
    for (let i = 0; i < 100 && host.exitCode === null && host.signalCode === null; i++) await delay(100);
    assert.ok(host.exitCode !== null || host.signalCode !== null);
  };
  const start = async point => {
    fs.rmSync(marker, { force: true });
    if (point === 'running') fs.writeFileSync(path.join(dir, 'pause-worker'), 'yes');
    else fs.rmSync(path.join(dir, 'pause-worker'), { force: true });
    fs.rmSync(path.join(dir, 'ready'), { force: true });
    const socket = net.createServer();
    await new Promise(resolve => socket.listen(0, '127.0.0.1', resolve));
    const port = socket.address().port;
    await new Promise(resolve => socket.close(resolve));
    write(config, { port, transport: 'sse', allowedWorkspaces: [repo],
      agents: { codex: { name: 'Coordinator fixture', command: 'node',
        args: [path.join(root, 'shims', 'agent-shim.mjs'), 'codex', 'exec', '--json'], transport: 'codex_exec_json' } },
      security: { executionPolicy: 'workspace-write', sanitizeEnv: true, requireSseAuth: true } });
    host = spawn(process.execPath, [import.meta.filename, 'host', point],
      { cwd: root, env, windowsHide: true, detached: process.platform !== 'win32', stdio: ['ignore','ignore','inherit'] });
  };
  try {
    fs.mkdirSync(repo);
    const git = (...args) => execFileSync('git', ['-c','core.hooksPath=' + path.join(dir,'empty'),...args], { cwd: repo, windowsHide: true });
    git('init', '-q');
    git('-c','user.name=Test','-c','user.email=test@example.invalid','-c','commit.gpgsign=false','commit','--allow-empty','-qm','initial');
    const projects = createProjectSessions({ directory: path.join(dir,'delegation','shared'),
      roots: () => [{ alias: 'test', root: repo }], resolveWorkspace: () => repo, ensureReady: async () => {} });
    const charter = { workspace: 'test', name: 'Wake', originalRequest: 'Check messages', purpose: 'Recover', doneWhen: 'Acknowledged', limits: 'Read only' };
    const project = await projects.open({ workspace: 'test', name: 'Wake' }, 'silka-ensemble');
    const runs = createPersistentRuns({ directory: runsDir, authorize: () => {}, actor: 'operator' });
    runs.setup({ projectSessionId: project.projectSessionId });
    const row = runs.openEnsemble(project, charter);
    write(policy, { grants: [{ id: row.id, project: project.projectSessionId, agent: 'codex', mode: 'read-only',
      expiresAt: new Date(Date.now() + 600000).toISOString(), maxTurns: 20, coordinator: { timeoutMs: 45000 } }] });
    const state = () => journalState(runsDir).coordinators[row.id];
    const launched = path.join(dir, 'actual.jsonl');
    fs.writeFileSync(worker, [
      'import fs from "node:fs";',
      'const input=fs.readFileSync(0,"utf8");',
      'const data=JSON.parse(input.split("\\n").find(line=>line.startsWith(\'{"epoch":\')));',
      'fs.appendFileSync(' + JSON.stringify(launched) + ',JSON.stringify(data.epoch)+"\\n");',
      'if(fs.existsSync(' + JSON.stringify(path.join(dir, 'pause-worker')) + ')){fs.writeFileSync(' + JSON.stringify(marker) + ',"running"); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,30000);}',
      'const decision={epoch:data.epoch,context:data.messages[0].text,note:"ack "+data.messages[0].text};',
      'console.log(JSON.stringify({type:"thread.started",thread_id:"probe"}));',
      'console.log(JSON.stringify({type:"item.completed",item:{type:"agent_message",text:JSON.stringify(decision)}}));',
      'console.log(JSON.stringify({type:"turn.completed",usage:{input_tokens:1,output_tokens:1}}));',
    ].join('\n'));
    const waitUntil = async check => {
      for (let i = 0; i < 350; i++) {
        if (check()) return;
        assert.equal(host.exitCode, null);
        if (state()?.blocked) throw Error('Blocked: ' + JSON.stringify(state()));
        await delay(100);
      }
      throw Error('Timed out: ' + JSON.stringify(state()));
    };
    const points = ['prepared','reserved','receipt','dispatched','bound','running','settled','committed'];
    for (const point of points) {
      runs.ensembleBoard(row, ['post',point,'note',point], { tree: [{ id: row.id }], remaining: 1 });
      await start(point);
      await waitUntil(() => fs.existsSync(marker));
      await stop();
      await start('normal');
      await waitUntil(() => fs.existsSync(path.join(dir, 'ready')) && state()?.context === point && !state()?.active);
      await delay(1200);
      await stop();
      assert.equal(state().active, undefined);
      assert.equal(state().history.filter(h => h.result === 'completed').length, points.indexOf(point) + 1);
      console.log('Recovered', point);
    }
    const history = state().history;
    assert.ok(history.every(h => ['interrupted','completed'].includes(h.result)));
    const epochs = fs.readFileSync(launched, 'utf8').trim().split('\n').map(Number);
    assert.ok(epochs.length > points.length, 'a running worker must actually have been interrupted');
    assert.equal(new Set(epochs).size, epochs.length);
    assert.equal(new Set(history.map(h => h.operation)).size, history.length);
    assert.equal(Object.keys(read(path.join(dir, 'authority/ledger.json')).reservations).length, history.length);
    assert.equal(fs.readdirSync(receipts).filter(f => f.endsWith('.json')).length, history.length);
    const successes = history.filter(h => h.result === 'completed');
    assert.ok(successes.every((h,i) => epochs.includes(h.epoch) && h.from === (successes[i-1]?.end ?? 0)));
    assert.deepEqual(Object.values(journalState(runsDir).events).filter(e => e.view.source === 'coordinator').map(e => e.view.text),
      points.map(point => 'ack ' + point));
    console.log('PASS', points.length, 'ranges,', epochs.length, 'distinct process epochs,', history.length, 'receipts');
  } finally {
    await stop();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
}
