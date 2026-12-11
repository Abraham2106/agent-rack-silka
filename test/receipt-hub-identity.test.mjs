// §6.4: every receipt a store mints names the hub build (version + git
// revision) and, when the store is a sync node, that node — so a receipt
// alone is enough to tell which Silka revision observed the terminal turn.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { createPersistentRuns } from '../src/silka/persistent-runs.mjs';
import { silkaBuildIdentity } from '../src/silka/silka-build.mjs';
import { validateSyncReceipt } from '../src/silka/runs/sync-validation.mjs';

const projectSessionId = '00000000-0000-4000-8000-000000000001';
const sessionId = '00000000-0000-4000-8000-000000000002';

function store(t, extra = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-receipt-hub-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return createPersistentRuns({
    directory, actor: 'profile-1',
    authorize() {},
    async observe() { return { sessionId, turn: 1, status: 'completed', evidence: { observed: { exitCode: 0 } } }; },
    ...extra,
  });
}

test('§6.4 a minted receipt carries the running build version and revision', async (t) => {
  const runs = store(t);
  const { runId } = runs.open({ projectSessionId });
  const { eventId } = await runs.observe({ runId, projectSessionId, sessionId, turn: 1 });
  const { execution } = runs.evidence({ eventId });
  const build = silkaBuildIdentity();
  assert.deepEqual(execution.hub, { version: build.version, revision: build.revision });
  const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(execution.hub.version, pkg.version);
  const head = spawnSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' });
  if (head.status === 0) assert.equal(execution.hub.revision, head.stdout.trim());
  assert.doesNotThrow(() => validateSyncReceipt(execution));
});

test('§6.4 a sync node stamps its node id; unknown build fields stay null, never invented', async (t) => {
  const runs = store(t, { nodeId: 'node-a', buildIdentity: () => ({ version: null, revision: undefined }) });
  const { runId } = runs.open({ projectSessionId });
  const { eventId } = await runs.observe({ runId, projectSessionId, sessionId, turn: 1 });
  assert.deepEqual(runs.evidence({ eventId }).execution.hub, { version: null, revision: null, nodeId: 'node-a' });
});

test('§6.4 sync validation accepts receipts without hub and rejects malformed hub fields', () => {
  const base = { binding: { adapter: 'agent-rack', sessionId, turn: 1 } };
  assert.doesNotThrow(() => validateSyncReceipt(base));
  assert.throws(() => validateSyncReceipt({ ...base, hub: { version: '1', extra: 'x' } }), { code: 'E_INPUT' });
  assert.throws(() => validateSyncReceipt({ ...base, hub: { revision: 42 } }), { code: 'E_INPUT' });
  assert.throws(() => validateSyncReceipt({ ...base, hub: { nodeId: 'x'.repeat(129) } }), { code: 'E_INPUT' });
});
