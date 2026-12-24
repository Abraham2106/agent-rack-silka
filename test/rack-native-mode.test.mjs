// Rack drops a mode its adapter does not know, so check what the CLI would get.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createServerContext } from 'agent-rack';
import { pathKey } from '../src/silka/paths.mjs';
import { installLaunchReceipts, launchTool } from '../src/silka/rack-launch-receipts.mjs';

async function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-native-mode-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const agent = transport => ({ name: transport, command: 'node', args: ['worker'], transport });
  fs.writeFileSync(path.join(dir, 'rack.json'), JSON.stringify({ allowedWorkspaces: [dir],
    agents: { claude: agent('claude_stream_json'), codex: agent('codex_exec_json'), pty: agent('pty_interactive') },
    security: { executionPolicy: 'workspace-write', sanitizeEnv: true, requireSseAuth: true } }));
  const ctx = await createServerContext(path.join(dir, 'rack.json'));
  const started = [];
  // Stands in for the process start: Rack has chosen the mode by now.
  Reflect.set(ctx.sessionManager, 'trackRun', session => {
    started.push(session.controller.adapter.getCLIArgs('PROMPT', session.baseRunOptions.mode).slice(1));
  });
  const journal = path.join(dir, 'journal');
  installLaunchReceipts(ctx, journal);
  const project = randomUUID();
  const launch = async (agentId, mode, operation = randomUUID()) => JSON.parse((await ctx.toolMap.get(launchTool)
    .handler({ operation, project, workspace: dir, agent: agentId, mode, prompt: 'PROMPT' })).content[0].text);
  const receipts = () => fs.existsSync(journal) ? fs.readdirSync(journal) : [];
  return { launch, started, receipts, journal, project, dir };
}

test('each transport receives its own spelling of the Silka access', async t => {
  const { launch, started } = await fixture(t);
  await launch('claude', 'read-only');
  await launch('claude', 'workspace-write');
  await launch('codex', 'read-only');
  await launch('codex', 'workspace-write');
  assert.deepEqual(started.slice(0, 2), [
    ['--permission-mode', 'plan', 'PROMPT'], ['--permission-mode', 'acceptEdits', 'PROMPT']]);
  assert.ok(started[2].includes('read-only'));
  assert.ok(started[3].includes('workspace-write'));
});

test('a transport without native read-only refuses it before a receipt or process exists', async t => {
  const { launch, started, receipts } = await fixture(t);
  assert.deepEqual(await launch('pty', 'read-only'), { code: 'E_POLICY' });
  assert.deepEqual(await launch('unknown', 'read-only'), { code: 'E_POLICY' });
  assert.deepEqual(receipts(), []);
  assert.equal(started.length, 0);
  assert.ok((await launch('pty', 'workspace-write')).sessionId);
});

test('a receipt from an older hub still matches, even for a launch it would now refuse', async t => {
  const { launch, started, journal, project, dir } = await fixture(t);
  fs.mkdirSync(journal, { recursive: true });
  for (const agentId of ['claude', 'pty']) {
    const operation = randomUUID(), sessionId = randomUUID();
    // The binding as released: Silka's own mode, never the translated one.
    const binding = createHash('sha256').update(JSON.stringify(
      [project, agentId, pathKey(dir), 'read-only', undefined, 'PROMPT'])).digest('hex');
    fs.writeFileSync(path.join(journal, operation + '.json'), JSON.stringify({ version: 1, binding, sessionId }));
    assert.deepEqual(await launch(agentId, 'read-only', operation),
      { sessionId, agentId, status: 'interrupted', reused: true });
    assert.deepEqual(await launch(agentId, 'workspace-write', operation), { code: 'E_CONFLICT' });
  }
  assert.equal(started.length, 0);
});
