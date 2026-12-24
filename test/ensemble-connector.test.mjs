import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { commands, ensembleRequest, help } from '../src/silka/ensemble-cli.mjs';
import { createPersistentRuns } from '../src/silka/persistent-runs.mjs';
import { createRunTools } from '../src/silka/run-connector.mjs';

const cli = fileURLToPath(new URL('../src/silka/cli.mjs', import.meta.url));

function fixture(t, mode) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-ensemble-connector-'));
  const previous = process.env.SILKA_CONFIG_DIR;
  process.env.SILKA_CONFIG_DIR = dir;
  t.after(() => { process.env.SILKA_CONFIG_DIR = previous; fs.rmSync(dir, { recursive: true, force: true }); });
  const projectSessionId = randomUUID();
  const runs = createPersistentRuns({ directory: path.join(dir, 'persistent-runs'), authorize: () => {}, actor: 'fixture' });
  runs.setup({ projectSessionId });
  const row = runs.openEnsemble({ projectSessionId, name: 'Build' }, { name: 'Build', workspace: 'test', purpose: 'check',
    originalRequest: 'check', doneWhen: 'verified', limits: 'local' });
  const delegated = [];
  const stopped = [];
  const tools = createRunTools({
    settings: { ensembles: true, ensembleCredential: 'fixture', runCompletion: { projectSessionId, repo: 'local/fixture', pr: 1 } },
    projects: { requireProject: id => ({ id, root: dir }),
      delegation: () => ({ async delegateProject(spec) { delegated.push(spec); return { sessionId: 'session-123456' }; } }) },
    ensembleBudget: async () => ({ mode, remaining: 1, tree: [{ id: row.id, turns: 0, own: 0, children: 0, maxTurns: 1,
      expiresAt: new Date(Date.now() + 60000).toISOString() }] }),
    ensembleStop: async (...args) => { stopped.push(args); return { cancelling: [] }; },
    ensembleResume: async project => ({ resumed: project }),
    ensureReady: async () => {}, connectorId: 'fixture',
    schema: (name, description, properties, required = Object.keys(properties)) => ({ name, description,
      inputSchema: { type: 'object', properties, required, additionalProperties: false } }),
    projectSessionIdProp: { type: 'string' }, sessionIdProp: { type: 'string' },
  });
  return { tools, delegated, stopped, projectSessionId };
}

for (const mode of ['read-only', 'workspace-write']) {
  test('spawn asks for the access its grant allows: ' + mode, async t => {
    const { tools, delegated } = fixture(t, mode);
    await tools.actions.get('silka')({ argv: ['spawn', 'key', 'Task'] });
    assert.equal(delegated[0].access, mode);
  });
}

test('stop reaches the hub without joining the commands agents see', async t => {
  const { tools, stopped, projectSessionId } = fixture(t, 'workspace-write');
  const stop = tools.actions.get('silka_ensemble_stop');
  assert.ok(stop);
  await stop({});
  await stop({ sessionId: '' });
  await stop({ sessionId: 'session-123456' });
  await assert.rejects(stop({ session: 'session-123456' }), { code: 'E_INPUT' });
  assert.deepEqual(stopped, [[projectSessionId, {}], [projectSessionId, { sessionId: '' }], [projectSessionId, { sessionId: 'session-123456' }]]);
  assert.ok(!tools.tools.some(({ name }) => name === 'silka_ensemble_stop'));
  await assert.rejects(tools.actions.get('silka')({ argv: ['stop'] }), { code: 'E_INPUT' });
  assert.deepEqual(await tools.actions.get('silka_ensemble_resume')(), { resumed: projectSessionId });
  assert.ok(!tools.tools.some(({ name }) => name === 'silka_ensemble_resume'));
  assert.ok(![...commands, ...help].some(line => /^(?:stop|resume)/.test(line)));
});

test('the CLI maps stop to its own request and every other command to the shared grammar', () => {
  assert.deepEqual(ensembleRequest(['stop', '--all']), ['silka_ensemble_stop', {}]);
  assert.throws(() => ensembleRequest(['stop']), /Usage: silka stop/, 'PowerShell drops an empty id');
  assert.deepEqual(ensembleRequest(['stop', 'session-123456']), ['silka_ensemble_stop', { sessionId: 'session-123456' }]);
  assert.deepEqual(ensembleRequest(['stop', '']), ['silka_ensemble_stop', { sessionId: '' }]);
  assert.throws(() => ensembleRequest(['stop', 'one', 'two']), /Usage: silka stop/);
  assert.deepEqual(ensembleRequest(['resume']), ['silka_ensemble_resume', {}]);
  assert.throws(() => ensembleRequest(['resume', 'one']), /Usage: silka resume/);
  assert.deepEqual(ensembleRequest(['budget']), ['silka', { argv: ['budget'] }]);
});

test('a worker cannot run stop, and a malformed one fails before connecting', () => {
  const env = { ...process.env };
  for (const name of ['SILKA_AGENT', 'SILKA_TASK_ID', 'SILKA_DEPTH', 'SILKA_ENSEMBLE_PROFILE']) delete env[name];
  const run = (extra, ...args) => spawnSync(process.execPath, [cli, 'stop', ...args],
    { env: { ...env, ...extra }, encoding: 'utf8', windowsHide: true, timeout: 30000 });
  assert.match(run({ SILKA_AGENT: 'codex' }).stderr, /read-only/);
  assert.match(run({}, 'one', 'two', '--config', 'missing.json').stderr, /Usage: silka stop/);
  assert.match(run({}).stderr, /--config/);
});
