import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createDelegation } from '../src/silka/delegation.mjs';
import { registerDelegationTools, supportsSandboxedCodex } from '../src/silka/delegation-bridge.mjs';

const args = { workspace: 'sample-api', role: 'review', task: 'Revisar un catálogo sintético.',
  access: 'read-only', acceptance: 'Citar la prueba.', idempotencyKey: 'review-1' };
const sessionId = 'session-123456';

function fixture(t, { uncertain = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-delegation-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'ledger.json');
  const calls = [];
  let root = path.join(dir, 'fixture');
  let status = 'running';
  const options = {
    file,
    resolveWorkspace(alias) {
      if (alias !== 'sample-api') throw Object.assign(new Error('invalid alias'), { code: 'E_SCOPE' });
      return root;
    },
    selectAgent(workspace, role, access) {
      assert.equal(workspace, root);
      assert.equal(role, 'revisar');
      assert.equal(access, 'read-only');
      return { agent: 'codex' };
    },
    stamp: (prompt) => 'from-test ' + prompt,
    async callHub(name, payload) {
      calls.push([name, payload]);
      if (name === 'agent_session_create') {
        if (uncertain) throw new Error('lost socket');
        return { status, sessionId, agentId: 'codex' };
      }
      if (name === 'agent_session_status') return { status, sessionId, supportsFollowUp: true,
        turnCount: 1, workspace: root, summary: 'Nota previa\n\n{"summary":"OK","files":["src/index.mjs","../private"],"tests":["1 passed"],"blockers":[]}\n\n### Tool Calls Executed (1):\n- shell: NEVER_RETURN_THIS' };
      if (name === 'agent_session_send') return 'ok';
      throw new Error('unexpected tool');
    },
  };
  return { file, options, calls, complete: () => { status = 'completed'; }, move: () => { root += '-other'; } };
}

async function connect(t, options) {
  const server = new Server({ name: 'silka-test', version: '0.0.0' }, { capabilities: { tools: {} } });
  registerDelegationTools(server, createDelegation(options));
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'dot-test', version: '0.0.0' });
  await server.connect(a);
  await client.connect(b);
  t.after(async () => { await client.close(); await server.close(); });
  return client;
}

test('MCP delegation deduplicates, returns a compact closure and continues the same session', async (t) => {
  const f = fixture(t);
  const client = await connect(t, f.options);
  assert.deepEqual((await client.listTools()).tools.map((tool) => tool.name).sort(),
    ['silka_delegate', 'silka_delegation_send', 'silka_delegation_status']);
  const call = async (name, args) => {
    const response = await client.callTool({ name, arguments: args });
    return JSON.parse(response.content[0].text);
  };
  const [first, second] = await Promise.all([call('silka_delegate', args), call('silka_delegate', args)]);
  assert.equal(first.sessionId, sessionId);
  assert.equal(second.sessionId, sessionId);
  assert.equal(f.calls.filter(([name]) => name === 'agent_session_create').length, 1);
  assert.equal(f.calls[0][1].mode, 'read-only');
  assert.match(f.calls[0][1].prompt, /Citar la prueba/);
  assert.equal((await call('silka_delegation_send', { sessionId, text: 'Otra pregunta' })).code, 'E_NOT_READY');
  f.complete();
  const result = await call('silka_delegation_status', { sessionId });
  assert.deepEqual(result.result, { summary: 'OK', files: ['src/index.mjs'], tests: ['1 passed'], blockers: [], structured: true });
  assert.equal(result.workspace, undefined);
  assert.equal((await call('silka_delegation_send', { sessionId, text: 'Otra pregunta' })).sessionId, sessionId);
  assert.equal(f.calls.at(-1)[1].sessionId, sessionId);
  assert.match(f.calls.at(-1)[1].message, /^from-test /);
  assert.equal((await call('agent_session_logs', { sessionId })).code, 'E_POLICY');
  const reopened = createDelegation(f.options);
  assert.equal((await reopened.delegate(args)).sessionId, sessionId);
  assert.equal(f.calls.filter(([name]) => name === 'agent_session_create').length, 1);
  assert.doesNotMatch(fs.readFileSync(f.file, 'utf8'), /Revisar un catálogo|Citar la prueba|NEVER_RETURN_THIS/);
});

test('aliases, keys, access and session ownership are fail closed', async (t) => {
  const f = fixture(t);
  const api = createDelegation(f.options);
  await assert.rejects(api.delegate({ ...args, workspace: '../alaira' }), { code: 'E_INPUT' });
  await assert.rejects(api.delegate({ ...args, workspace: 'other' }), { code: 'E_SCOPE' });
  await assert.rejects(api.delegate({ ...args, access: 'workspace-write' }), { code: 'E_INPUT' });
  await assert.rejects(api.delegate({ ...args, agent: 'cursor' }), { code: 'E_INPUT' });
  await assert.rejects(api.status({ sessionId: 'some-other-id' }), { code: 'E_NOT_FOUND' });
  assert.equal(f.calls.length, 0);
  await api.delegate(args);
  await assert.rejects(api.delegate({ ...args, task: 'other task' }), { code: 'E_CONFLICT' });
  f.move();
  await assert.rejects(api.send({ sessionId, text: 'No' }), { code: 'E_SCOPE' });
  assert.equal(f.calls.length, 1);
});

test('ambiguous launch survives reconnect without creating a second session', async (t) => {
  const f = fixture(t, { uncertain: true });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    await assert.rejects(createDelegation(f.options).delegate(args), { code: 'E_LAUNCH_UNKNOWN' });
  }
  assert.equal(f.calls.length, 1);
});

test('no fallback to a policy supplied only in the prompt', () => {
  const shim = path.resolve('shims/agent-shim.mjs');
  const codex = { command: 'node', args: [shim, 'codex', 'exec', '--json'], transport: 'codex_exec_json' };
  assert.equal(supportsSandboxedCodex(codex, shim), true);
  assert.equal(supportsSandboxedCodex({ ...codex, args: [...codex.args, '--sandbox=danger-full-access'] }, shim), false);
  assert.equal(supportsSandboxedCodex({ ...codex, args: [...codex.args, '-c', 'sandbox_mode="danger-full-access"'] }, shim), false);
  assert.equal(supportsSandboxedCodex({ ...codex, transport: 'claude_stream_json' }, shim), false);
});
