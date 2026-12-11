// Contract: run sync is off by default (the CLI refuses without the flag);
// with SILKA_RUN_SYNC=1 a run exported from node A imports on a fresh node B
// with the same state hash, and only an explicit failover moves the writer.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createPersistentRuns } from '../../src/silka/persistent-runs.mjs';
import { exportRun, importRun, failoverRun } from '../../src/silka/run-sync.mjs';

const cli = fileURLToPath(new URL('../../src/silka/cli.mjs', import.meta.url));
const projectSessionId = '00000000-0000-4000-8000-0000000000c1';

test('contract: `silka runs sync` refuses while SILKA_RUN_SYNC is unset', () => {
  const env = { ...process.env };
  delete env.SILKA_RUN_SYNC;
  const r = spawnSync(process.execPath, [cli, 'runs', 'sync', 'export', 'x', '--config', 'none.json', '--file', 'p.json'],
    { encoding: 'utf8', env, timeout: 30_000, windowsHide: true });
  assert.notEqual(r.status, 0);
  assert.match(r.stdout + r.stderr, /SILKA_RUN_SYNC is not enabled/);
});

test('contract: export on A, import on fresh B keeps the state hash; failover moves the single writer', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-contract-sync-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const make = (node) => createPersistentRuns({
    directory: path.join(root, node), nodeId: node, actor: 'alice',
    authorize(id) { if (id !== projectSessionId) throw Object.assign(new Error('unavailable'), { code: 'E_NOT_FOUND' }); },
    findRackSession: () => null,
    async observe(_id, sid) { return { sessionId: sid, turn: 1, status: 'completed', evidence: { observed: { exitCode: 0 } } }; },
  });
  const a = make('node-a');
  const { runId } = a.open({ projectSessionId });
  a.send({ runId, text: 'note on A' });
  const packet = exportRun(a, runId, { nodeId: 'node-a' });
  assert.equal(packet.kind, 'silka-run-sync');

  const b = make('node-b');
  importRun(b, packet, { nodeId: 'node-b' });
  assert.equal(exportRun(b, runId, { nodeId: 'node-b' }).stateHash, packet.stateHash);
  assert.equal(b.writerState({ runId }).isLocalWriter, false, 'import alone does not confer the writer');

  failoverRun(b, runId, { toNodeId: 'node-b', expectedEpoch: 0 });
  const after = b.writerState({ runId });
  assert.equal(after.writerNodeId, 'node-b');
  assert.equal(after.writeEpoch, 1);
});
