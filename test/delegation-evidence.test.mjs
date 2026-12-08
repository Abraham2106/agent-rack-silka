import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createDelegation } from '../src/silka/delegation.mjs';
import { registerDelegationTools } from '../src/silka/delegation-bridge.mjs';
import { criterionDigest, readTrustedVerification } from '../src/silka/evidence.mjs';
import { observedDiff, worktreeArtifactIdentity } from '../src/silka/project-evidence.mjs';

const sessionId = 'test-session-01';
const criterion = 'Confirm the proof artifact.';

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-evidence-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const root = path.join(dir, 'repo');
  fs.mkdirSync(root);
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-q'); git('config', 'user.name', 'Silka Test'); git('config', 'user.email', 'test@example.invalid');
  fs.writeFileSync(path.join(root, 'tracked.txt'), 'before\n');
  git('add', 'tracked.txt');
  git('commit', '-qm', 'baseline');
  return { dir, root, git, base: git('rev-parse', 'HEAD') };
}

test('MCP observes Git separately from worker claims and invalidates evidence after untracked edits', async (t) => {
  const { dir, root, base } = fixture(t);
  const proof = path.join(root, 'proof.txt');
  const verificationDir = path.join(dir, 'verifier');
  fs.mkdirSync(verificationDir);
  fs.writeFileSync(proof, 'initial proof');
  let calls = 0, changeReads = 0, turnCount = 1, exitCode, summary =
    '{"summary":"done","files":["claimed.txt"],"tests":["passed"],"blockers":[]}';
  const api = createDelegation({
    file: path.join(dir, 'ledger.json'), resolveWorkspace: () => root, selectAgent: () => ({ agent: 'codex' }),
    stamp: (p) => p, taskChanges: () => {
      const d = observedDiff(root, base);
      return d ? { available: true, ...d } : { available: false };
    }, readVerification: (id) => readTrustedVerification(verificationDir, id),
    artifactIdentity: () => { changeReads++; return worktreeArtifactIdentity(root, base); },
    callHub: async (tool) => {
      if (tool === 'agent_session_create') { calls++; return { sessionId, status: 'running', agentId: 'codex' }; }
      return { sessionId, status: 'completed', summary, turnCount, exitCode };
    },
  });
  const server = new Server({ name: 'silka-test', version: '1.0.0' }, { capabilities: { tools: {} } });
  registerDelegationTools(server, api);
  const client = new Client({ name: 'dot-test', version: '1.0.0' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a); await client.connect(b);
  t.after(async () => { await client.close(); await server.close(); });
  const call = async (name, args) => {
    const r = await client.callTool({ name, arguments: args });
    assert.equal(Boolean(r.isError), false);
    return JSON.parse(r.content[0].text);
  };
  await call('silka_delegate', { workspace: 'fixture', role: 'implement', access: 'workspace-write',
    task: 'Produce a proof.', acceptance: criterion, idempotencyKey: 'proof-1' });
  const status = () => call('silka_delegation_status', { sessionId });
  const before = await status();
  assert.deepEqual(before.result.files, ['claimed.txt']);
  assert.deepEqual(before.changes.files, ['proof.txt']);
  assert.deepEqual(before.evidence, { reported: { source: 'worker', ref: 'result' },
    observed: { hubStatus: 'completed', exitCode: null, changes: 'changes' },
    verification: { outcome: 'not_verified' } });
  assert.equal(changeReads, 0);
  const record = { version: 1, sessionId, turn: 1, criterionDigest: criterionDigest(criterion),
    artifact: worktreeArtifactIdentity(root, base), outcome: 'passed', source: 'verifier', ref: 'report-1' };
  const write = (r) => fs.writeFileSync(path.join(verificationDir, sessionId + '.json'), JSON.stringify(r));
  write(record);
  assert.equal((await status()).evidence.verification.outcome, 'passed');
  assert.equal(changeReads, 1);
  fs.writeFileSync(proof, 'changed proof');
  assert.equal((await status()).evidence.verification.outcome, 'not_verified');
  fs.writeFileSync(proof, 'initial proof');
  write({ ...record, outcome: 'failed' });
  assert.equal((await status()).evidence.verification.outcome, 'failed');
  write(record);
  turnCount++;
  assert.equal((await status()).evidence.verification.outcome, 'not_verified');
  exitCode = 7;
  const failed = await status();
  assert.equal(failed.status, 'failed');
  assert.deepEqual(failed.evidence.observed, { hubStatus: 'completed', exitCode: 7, changes: 'changes' });
  assert.equal(failed.evidence.reported, null);
  exitCode = undefined;
  summary = 'Error: provider quota';
  const quota = await status();
  assert.equal(quota.status, 'completed');
  assert.equal(quota.evidence.reported.source, 'hub_summary');
  assert.equal(quota.evidence.verification.outcome, 'not_verified');
  assert.equal(calls, 1);
});

test('observation preserves rename destinations and rejects unavailable Git evidence', (t) => {
  const { root, base, git } = fixture(t);
  git('mv', 'tracked.txt', 'renamed.txt');
  assert.deepEqual(observedDiff(root, base), { files: ['renamed.txt'], added: 0, removed: 0 });
  assert.equal(observedDiff(root, 'missing-ref'), null);
  assert.equal(worktreeArtifactIdentity(root, 'missing-ref'), null);
});
