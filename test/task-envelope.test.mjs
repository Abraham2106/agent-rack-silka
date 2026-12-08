import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createDelegation } from '../src/silka/delegation.mjs';
import { prepareProjectWorktree, projectChanges, projectWorktreeExists } from '../src/silka/project-sessions.mjs';
import { taskEnvelope, followUpEnvelope } from '../src/silka/task-envelope.mjs';

const task = 'Replace the contents of café.txt with silka-handoff-ok.\nKeep the other files unchanged.';
const acceptance = 'Only café.txt changes.\nIts contents match.';
const followUp = 'Confirm the exact file contents.';
const legacyFormat = 'Devolvé solo JSON: {"summary":"breve","files":["ruta relativa"],"tests":["prueba y resultado"],"blockers":["bloqueo"]}. No incluyás texto de archivos, credenciales ni rutas absolutas. No hagás push ni merge.';

test('minimal task envelope preserves the goal, acceptance, and result contract', (t) => {
  const preamble = `Tarea:\n${task}\n\nCriterio de aceptación:\n${acceptance}\n\n`;
  const result = taskEnvelope({ task, acceptance });
  assert.ok(result.startsWith(preamble));
  assert.ok(result.includes('{"summary":"","files":[],"tests":[],"blockers":[]}'));
  assert.ok(result.includes('No hagás push ni merge.'));
  assert.ok(followUpEnvelope(followUp).startsWith(followUp + '\n\n'));
  const metric = (previous, current) => [Buffer.byteLength(previous), Buffer.byteLength(current)];
  const launchBytes = metric(preamble + legacyFormat, result);
  const followUpBytes = metric(followUp + '\n\n' + legacyFormat, followUpEnvelope(followUp));
  assert.ok(launchBytes[0] > launchBytes[1]);
  assert.ok(followUpBytes[0] > followUpBytes[1]);
  t.diagnostic(JSON.stringify({ launchBytes, followUpBytes, units: 'UTF-8 bytes: [legacy, current]' }));
});

test('offline project delegation dispatches minimal envelope in the pinned worktree only once', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-envelope-'));
  const previousDataDir = process.env.SILKA_DATA_DIR;
  process.env.SILKA_DATA_DIR = path.join(directory, 'data');
  t.after(() => {
    if (previousDataDir === undefined) delete process.env.SILKA_DATA_DIR;
    else process.env.SILKA_DATA_DIR = previousDataDir;
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const root = path.join(directory, 'repo');
  fs.mkdirSync(root);
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  git(root, 'init', '-q');
  fs.writeFileSync(path.join(root, 'proof.txt'), 'before\n');
  git(root, 'add', 'proof.txt');
  git(root, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'fixture');
  const baseCommit = git(root, 'rev-parse', 'HEAD');
  const project = { id: '11111111-2222-4333-8444-555555555555', root, baseCommit };
  const spec = {
    workspace: 'demo', role: 'implement', task: 'Write silka-handoff-ok to proof.txt.', acceptance: 'Only proof.txt changes.',
    access: 'workspace-write', idempotencyKey: 'offline-autonomy-fixture',
  };
  const sessionId = 'offline-worker-1';
  const result = { sessionId, agentId: 'codex', status: 'completed', supportsFollowUp: true,
    summary: '{"summary":"synthetic","files":["proof.txt"],"tests":[],"blockers":[]}' };
  let creates = 0;
  const bridge = createDelegation({
    file: path.join(directory, 'ledger.json'), resolveWorkspace: () => root, selectAgent: () => ({ agent: 'codex' }),
    stamp: (prompt) => `[fixture-stamp]\n${prompt}`,
    prepareTask: (key) => prepareProjectWorktree(project, key),
    validateTask: (entry) => projectWorktreeExists(project, entry),
    taskChanges: (entry) => projectChanges(project, entry),
    async callHub(name, args) {
      if (name === 'agent_session_create') {
        creates++;
        assert.equal(args.prompt, '[fixture-stamp]\n' + taskEnvelope(spec));
        assert.equal(args.mode, 'workspace-write');
        assert.notEqual(args.workspace, root);
        assert.equal(git(args.workspace, 'rev-parse', 'HEAD'), baseCommit);
        fs.writeFileSync(path.join(args.workspace, 'proof.txt'), 'silka-handoff-ok\n');
        assert.equal(git(args.workspace, 'diff', '--name-only'), 'proof.txt');
      } else if (name === 'agent_session_send') {
        assert.equal(args.message, '[fixture-stamp]\n' + followUpEnvelope(followUp));
      } else assert.equal(name, 'agent_session_status');
      return result;
    },
  });
  assert.equal((await bridge.delegate(spec)).sessionId, sessionId);
  const replay = await bridge.delegate(spec);
  assert.equal(replay.sessionId, sessionId);
  assert.equal(replay.reused, true);
  assert.equal(creates, 1);
  const status = await bridge.status({ sessionId });
  assert.deepEqual(status.changes.files, ['proof.txt']);
  assert.equal(status.changes.baseCommit, baseCommit);
  await bridge.send({ sessionId, text: followUp });
  assert.equal(git(root, 'rev-parse', 'HEAD'), baseCommit);
  assert.equal(git(root, 'status', '--porcelain'), '');
  assert.equal(fs.readFileSync(path.join(root, 'proof.txt'), 'utf8'), 'before\n');
});
