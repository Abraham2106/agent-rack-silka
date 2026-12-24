import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createPersistentRuns } from '../src/silka/persistent-runs.mjs';
import { createRunTools } from '../src/silka/run-connector.mjs';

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
  const tools = createRunTools({
    settings: { ensembles: true, ensembleCredential: 'fixture', runCompletion: { projectSessionId, repo: 'local/fixture', pr: 1 } },
    projects: { requireProject: id => ({ id, root: dir }),
      delegation: () => ({ async delegateProject(spec) { delegated.push(spec); return { sessionId: 'session-123456' }; } }) },
    ensembleBudget: async () => ({ mode, remaining: 1, tree: [{ id: row.id, turns: 0, own: 0, children: 0, maxTurns: 1,
      expiresAt: new Date(Date.now() + 60000).toISOString() }] }),
    ensureReady: async () => {}, connectorId: 'fixture',
    schema: (name, description, properties, required = Object.keys(properties)) => ({ name, description,
      inputSchema: { type: 'object', properties, required, additionalProperties: false } }),
    projectSessionIdProp: { type: 'string' }, sessionIdProp: { type: 'string' },
  });
  return { tools, delegated };
}

for (const mode of ['read-only', 'workspace-write']) {
  test('spawn asks for the access its grant allows: ' + mode, async t => {
    const { tools, delegated } = fixture(t, mode);
    await tools.actions.get('silka')({ argv: ['spawn', 'key', 'Task'] });
    assert.equal(delegated[0].access, mode);
  });
}
