import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createDelegation } from '../src/silka/delegation.mjs';
import { spawn, spawnSync } from 'node:child_process';
import {
  acceptedTurn,
  isDefinitiveNotSentCreateError,
  registerDelegationTools,
  stampForServer,
  supportsSandboxedCodex,
} from '../src/silka/delegation-bridge.mjs';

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
    // Short launch-wait defaults for tests: an unconfirmed launch now polls
    // instead of failing instantly, and the ambiguous-launch test would
    // otherwise sit out the production 10 s wait.
    launchPollMs: 10,
    launchWaitMs: 250,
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
  const call = async (name, callArgs) => {
    const response = await client.callTool({ name, arguments: callArgs });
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

// --- WP-B regressions: shared launches, candidates, definitive errors, states ---

function fakeHub(t, {
  create = async () => ({ status: 'running', sessionId, agentId: 'codex' }),
  status = async () => ({ status: 'running', sessionId, agentId: 'codex', supportsFollowUp: true, turnCount: 1, summary: '' }),
  send = async () => 'ok',
} = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-delegation-wpb-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const root = path.join(dir, 'fixture');
  const calls = [];
  const optionsFor = (fileLeaf, { sharedFile = null, ...extra } = {}) => ({
    file: path.join(dir, fileLeaf),
    ...(sharedFile ? { sharedFile } : {}),
    launchPollMs: 10,
    launchWaitMs: 250,
    resolveWorkspace(alias) {
      if (alias !== 'sample-api') throw Object.assign(new Error('invalid alias'), { code: 'E_SCOPE' });
      return root;
    },
    selectAgent: () => ({ agent: 'codex' }),
    stamp: (prompt) => 'from-test ' + prompt,
    ...extra,
    async callHub(name, payload) {
      calls.push([name, payload]);
      if (name === 'agent_session_create') return create(payload);
      if (name === 'agent_session_status') return status(payload);
      if (name === 'agent_session_send') return send(payload);
      throw new Error('unexpected tool');
    },
  });
  return { dir, root, calls, optionsFor, creates: () => calls.filter(([name]) => name === 'agent_session_create').length };
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('shared registry: a second client mirrors and reuses the first launch', async (t) => {
  const hub = fakeHub(t);
  const sharedFile = path.join(hub.dir, 'shared.json');
  const a = createDelegation(hub.optionsFor('a.json', { sharedFile }));
  const b = createDelegation(hub.optionsFor('b.json', { sharedFile }));
  const first = await a.delegate(args);
  assert.equal(first.sessionId, sessionId);
  assert.equal(first.reused, false);
  const second = await b.delegate(args);
  assert.equal(second.sessionId, sessionId);
  assert.equal(second.reused, true);
  assert.equal(hub.creates(), 1);
  const fromB = await b.status({ sessionId });
  assert.equal(fromB.sessionId, sessionId);
  assert.equal(fromB.status, 'running');
});

test('shared registry: same key with a different spec conflicts without creating', async (t) => {
  const hub = fakeHub(t);
  const sharedFile = path.join(hub.dir, 'shared.json');
  const a = createDelegation(hub.optionsFor('a.json', { sharedFile }));
  const b = createDelegation(hub.optionsFor('b.json', { sharedFile }));
  await a.delegate(args);
  await assert.rejects(b.delegate({ ...args, task: 'Otra tarea distinta.' }), { code: 'E_CONFLICT' });
  assert.equal(hub.creates(), 1);
});

test('concurrent launch through the shared registry: the second waits and reuses', async (t) => {
  const hub = fakeHub(t, {
    create: async () => { await delay(300); return { status: 'running', sessionId, agentId: 'codex' }; },
  });
  const sharedFile = path.join(hub.dir, 'shared.json');
  const timing = { launchPollMs: 10, launchWaitMs: 3_000 };
  const a = createDelegation(hub.optionsFor('a.json', { sharedFile, ...timing }));
  const b = createDelegation(hub.optionsFor('b.json', { sharedFile, ...timing }));
  const firstPromise = a.delegate(args);
  const secondPromise = b.delegate(args);
  const [first, second] = await Promise.all([firstPromise, secondPromise]);
  assert.equal(first.sessionId, sessionId);
  assert.equal(second.sessionId, sessionId);
  assert.equal(first.reused, false);
  assert.equal(second.reused, true);
  assert.equal(hub.creates(), 1);
});

test('concurrent launch on the same ledger: the second instance waits and reuses', async (t) => {
  const hub = fakeHub(t, {
    create: async () => { await delay(300); return { status: 'running', sessionId, agentId: 'codex' }; },
  });
  const timing = { launchPollMs: 10, launchWaitMs: 3_000 };
  const a = createDelegation(hub.optionsFor('ledger.json', timing));
  const b = createDelegation(hub.optionsFor('ledger.json', timing));
  const [first, second] = await Promise.all([a.delegate(args), b.delegate(args)]);
  assert.equal(first.sessionId, sessionId);
  assert.equal(second.sessionId, sessionId);
  assert.equal(hub.creates(), 1);
});

test('candidate launch: mismatched agent persists the session and never re-creates', async (t) => {
  let hubAgent = 'cursor';
  const hub = fakeHub(t, {
    create: async () => ({ status: 'queued', sessionId, agentId: 'cursor' }),
    status: async () => ({ status: 'running', sessionId, agentId: hubAgent, supportsFollowUp: true, turnCount: 1, summary: '' }),
  });
  const api = createDelegation(hub.optionsFor('ledger.json'));
  await assert.rejects(api.delegate(args), { code: 'E_LAUNCH_UNKNOWN' });
  assert.equal(hub.creates(), 1);
  const status = await api.status({ sessionId });
  assert.equal(status.status, 'running');
  await assert.rejects(api.delegate(args), { code: 'E_LAUNCH_UNKNOWN' });
  assert.equal(hub.creates(), 1);
  hubAgent = 'codex';
  const adopted = await api.delegate(args);
  assert.equal(adopted.sessionId, sessionId);
  assert.equal(adopted.reused, true);
  assert.equal(hub.creates(), 1);
});

test('not-sent create clears the reservation and a retry launches', async (t) => {
  let attempts = 0;
  const hub = fakeHub(t, {
    create: async () => {
      attempts += 1;
      if (attempts === 1) throw Object.assign(new Error('fetch failed ECONNREFUSED with verbatim detail'), { code: 'E_NOT_SENT' });
      return { status: 'running', sessionId, agentId: 'codex' };
    },
  });
  const api = createDelegation(hub.optionsFor('ledger.json'));
  await assert.rejects(api.delegate(args), (err) => {
    assert.equal(err.code, 'E_NOT_SENT');
    assert.doesNotMatch(err.message, /ECONNREFUSED|verbatim/);
    return true;
  });
  const retried = await api.delegate(args);
  assert.equal(retried.sessionId, sessionId);
  assert.equal(retried.reused, false);
  assert.equal(attempts, 2);
});

test('prepare failure clears the reservation with a brief scrubbed cause, retry launches', async (t) => {
  let shouldFail = true;
  const hub = fakeHub(t);
  const api = createDelegation(hub.optionsFor('ledger.json', {
    prepareTask: () => {
      if (shouldFail) throw new Error('git worktree add failed token=supersecretvalue en /ruta/sensible');
      return {};
    },
  }));
  await assert.rejects(api.delegate(args), (err) => {
    assert.equal(err.code, 'E_WORKTREE');
    assert.match(err.message, /git worktree add failed/);
    assert.doesNotMatch(err.message, /supersecretvalue/);
    return true;
  });
  shouldFail = false;
  const retried = await api.delegate(args);
  assert.equal(retried.sessionId, sessionId);
  assert.equal(hub.creates(), 1);
});

test('send on cancelled is E_CANCELLED and on expired is E_EXPIRED, without calling send', async (t) => {
  let mode = 'cancelled';
  let sendCalls = 0;
  const hub = fakeHub(t, {
    status: async () => {
      if (mode === 'expired') throw Object.assign(new Error('gone'), { code: 'E_EXPIRED' });
      return { status: mode, sessionId, supportsFollowUp: true, turnCount: 1, summary: '' };
    },
    send: async () => { sendCalls += 1; return 'ok'; },
  });
  const api = createDelegation(hub.optionsFor('ledger.json'));
  await api.delegate(args);
  await assert.rejects(api.send({ sessionId, text: 'Seguí.' }), { code: 'E_CANCELLED' });
  mode = 'expired';
  await assert.rejects(api.send({ sessionId, text: 'Seguí.' }), { code: 'E_EXPIRED' });
  assert.equal(sendCalls, 0);
});

test('status exposes supportsFollowUp/followUpMode only when well-typed', async (t) => {
  let info = { status: 'completed', sessionId, supportsFollowUp: false, followUpMode: 'queue', turnCount: 2, summary: 'listo' };
  const hub = fakeHub(t, { status: async () => info });
  const api = createDelegation(hub.optionsFor('ledger.json'));
  await api.delegate(args);
  const exposed = await api.status({ sessionId });
  assert.equal(exposed.supportsFollowUp, false);
  assert.equal(exposed.followUpMode, 'queue');
  info = { status: 'completed', sessionId, supportsFollowUp: 'yes', followUpMode: '', turnCount: 2, summary: 'listo' };
  const hidden = await api.status({ sessionId });
  assert.equal('supportsFollowUp' in hidden, false);
  assert.equal('followUpMode' in hidden, false);
  info = { status: 'completed', sessionId, supportsFollowUp: true, followUpMode: 'Resume With Spaces', turnCount: 2, summary: 'listo' };
  assert.equal('followUpMode' in await api.status({ sessionId }), false);
  info = { status: 'completed', sessionId, supportsFollowUp: true, followUpMode: '../evil', turnCount: 2, summary: 'listo' };
  assert.equal('followUpMode' in await api.status({ sessionId }), false);
  info = { status: 'completed', sessionId, supportsFollowUp: true, followUpMode: 'resume', turnCount: 2, summary: 'listo' };
  assert.equal((await api.status({ sessionId })).followUpMode, 'resume');
});

test('exitCode non-zero over a completed claim reports failed with an unparsed result', async (t) => {
  const hub = fakeHub(t, {
    status: async () => ({
      status: 'completed', sessionId, exitCode: 1, supportsFollowUp: true, turnCount: 1,
      summary: JSON.stringify({ summary: 'OK', files: ['a'], tests: ['t'], blockers: [] }),
    }),
  });
  const api = createDelegation(hub.optionsFor('ledger.json'));
  await api.delegate(args);
  const result = await api.status({ sessionId });
  assert.equal(result.status, 'failed');
  assert.equal(result.result.structured, false);
  assert.deepEqual(result.result.tests, []);
  assert.deepEqual(result.result.files, []);
  assert.deepEqual(result.result.blockers, []);
  assert.match(result.result.summary, /OK/);
});

test('session root comparison ignores root case on win32', async (t) => {
  if (process.platform !== 'win32') {
    t.skip('root spelling differs only on win32');
    return;
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-delegation-case-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const proper = path.join(dir, 'RepoCase');
  const lowered = path.join(dir, 'repocase');
  const options = {
    file: path.join(dir, 'ledger.json'),
    resolveWorkspace: () => proper,
    selectAgent: () => ({ agent: 'codex' }),
    stamp: (prompt) => prompt,
    async callHub(name) {
      if (name === 'agent_session_create') return { status: 'running', sessionId, agentId: 'codex' };
      if (name === 'agent_session_status') return { status: 'running', sessionId };
      throw new Error('unexpected tool');
    },
  };
  await createDelegation(options).delegate(args);
  const loweredApi = createDelegation({ ...options, resolveWorkspace: () => lowered });
  const result = await loweredApi.status({ sessionId });
  assert.equal(result.status, 'running');
});

test('MCP client never receives hub secrets verbatim in error messages (F1)', async (t) => {
  const f = fixture(t);
  const options = {
    ...f.options,
    async callHub(name) {
      if (name === 'agent_session_create') return { status: 'running', sessionId, agentId: 'codex' };
      if (name === 'agent_session_status') {
        throw Object.assign(
          new Error('hub denied token=supersecretvalue Authorization: Bearer abcdefghij0123456789'),
          { code: 'E_POLICY' },
        );
      }
      throw new Error('unexpected tool');
    },
  };
  const client = await connect(t, options);
  const response = await client.callTool({ name: 'silka_delegate', arguments: args });
  assert.equal(JSON.parse(response.content[0].text).sessionId, sessionId);
  const statusResponse = await client.callTool({ name: 'silka_delegation_status', arguments: { sessionId } });
  const text = statusResponse.content[0].text;
  const result = JSON.parse(text);
  assert.equal(result.code, 'E_POLICY');
  assert.doesNotMatch(text, /supersecretvalue/);
  assert.doesNotMatch(text, /abcdefghij0123456789/);
  assert.match(result.message, /\[redactado\]/);
});

test('stampForServer stamps with the MCP client name, falling back to dot (F5)', () => {
  const stamped = stampForServer({ getClientVersion: () => ({ name: 'opencode' }) }, 'hola', 1);
  assert.match(stamped, /^\[silka depth=1 from=opencode nonce=[a-f0-9]{32}\] hola\n\nFinish the complete deliverable within this turn/);
  const anonymous = stampForServer({ getClientVersion: () => undefined }, 'hola', 2);
  assert.match(anonymous, /^\[silka depth=2 from=dot nonce=[a-f0-9]{32}\] hola\n\nFinish the complete deliverable within this turn/);
  const noVersion = stampForServer({}, 'hola', 1);
  assert.match(noVersion, /from=dot/);
});

test('project-mode schemas carry server patterns/lengths without breaking required/anyOf (F6)', async (t) => {
  const f = fixture(t);
  const fakeProjects = {
    async open() { return {}; },
    async find() { return { matches: [], total: 0, ambiguous: false }; },
    describe() { return {}; },
    delegation() { return { listTasks: async () => ({ tasks: [], total: 0 }) }; },
  };
  const server = new Server({ name: 'silka-test', version: '0.0.0' }, { capabilities: { tools: {} } });
  registerDelegationTools(server, createDelegation(f.options), fakeProjects);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'dot-test', version: '0.0.0' });
  await server.connect(a);
  await client.connect(b);
  t.after(async () => { await client.close(); await server.close(); });
  const listed = (await client.listTools()).tools;
  assert.equal(listed.length, 6);
  const byName = Object.fromEntries(listed.map((tool) => [tool.name, tool]));
  const delegate = byName.silka_delegate;
  assert.equal(delegate.inputSchema.required.includes('workspace'), false);
  assert.deepEqual(delegate.inputSchema.anyOf, [{ required: ['workspace'] }, { required: ['projectSessionId'] }]);
  for (const required of ['role', 'task', 'access', 'acceptance', 'idempotencyKey']) {
    assert.equal(delegate.inputSchema.required.includes(required), true, required);
  }
  assert.equal(delegate.inputSchema.properties.workspace.pattern, '^[a-z][a-z0-9-]{0,63}$');
  assert.equal(delegate.inputSchema.properties.idempotencyKey.pattern, '^[A-Za-z0-9_.:-]{1,128}$');
  assert.equal(delegate.inputSchema.properties.task.minLength, 1);
  assert.equal(delegate.inputSchema.properties.task.maxLength, 12000);
  assert.equal(delegate.inputSchema.properties.acceptance.minLength, 1);
  assert.equal(delegate.inputSchema.properties.acceptance.maxLength, 3000);
  assert.equal(delegate.inputSchema.properties.projectSessionId.pattern, '^[0-9a-f-]{36}$');
  const status = byName.silka_delegation_status;
  assert.equal(status.inputSchema.properties.sessionId.pattern, '^[A-Za-z0-9_-]{8,128}$');
  assert.equal(status.inputSchema.properties.projectSessionId.pattern, '^[0-9a-f-]{36}$');
  const send = byName.silka_delegation_send;
  assert.equal(send.inputSchema.properties.sessionId.pattern, '^[A-Za-z0-9_-]{8,128}$');
  assert.equal(send.inputSchema.properties.text.minLength, 1);
  assert.equal(send.inputSchema.properties.text.maxLength, 12000);
  const open = byName.silka_project_open;
  assert.deepEqual(open.inputSchema.required, ['workspace', 'name']);
  assert.equal(open.inputSchema.properties.workspace.pattern, '^[a-z][a-z0-9-]{0,63}$');
  assert.equal(open.inputSchema.properties.name.minLength, 1);
  assert.equal(open.inputSchema.properties.name.maxLength, 80);
  const find = byName.silka_project_find;
  assert.equal(find.inputSchema.properties.name.minLength, 1);
  assert.equal(find.inputSchema.properties.name.maxLength, 80);
  assert.equal(byName.silka_project_status.inputSchema.properties.projectSessionId.pattern, '^[0-9a-f-]{36}$');
});

// --- WP-C2 regressions ---

test('unverified candidate needs a positive agent match for delegate and send (item 2)', async (t) => {
  let sendCalls = 0;
  /** @type {string | undefined} */
  let reportedAgent = undefined;
  const hub = fakeHub(t, {
    create: async () => ({ status: 'queued', sessionId, agentId: 'cursor' }),
    status: async () => ({
      status: 'completed', sessionId, supportsFollowUp: true, turnCount: 1, summary: 'listo',
      ...(reportedAgent !== undefined ? { agentId: reportedAgent } : {}),
    }),
    send: async () => { sendCalls += 1; return 'ok'; },
  });
  const api = createDelegation(hub.optionsFor('ledger.json'));
  await assert.rejects(api.delegate(args), { code: 'E_LAUNCH_UNKNOWN' });
  assert.equal(hub.creates(), 1);
  // Hub omits agentId: neither delegate-retry nor send may adopt/send yet.
  await assert.rejects(api.send({ sessionId, text: 'Seguí.' }), { code: 'E_LAUNCH_UNKNOWN' });
  assert.equal(sendCalls, 0);
  await assert.rejects(api.delegate(args), { code: 'E_LAUNCH_UNKNOWN' });
  assert.equal(hub.creates(), 1);
  // Positive match: adopts (reused) and send proceeds.
  reportedAgent = 'codex';
  const adopted = await api.delegate(args);
  assert.equal(adopted.reused, true);
  assert.equal(hub.creates(), 1);
  assert.deepEqual(await api.send({ sessionId, text: 'Seguí.' }), { sessionId, accepted: true });
  assert.equal(sendCalls, 1);
});

test('shared placeholder is repaired from the owning ledger session (item 3)', async (t) => {
  const hub = fakeHub(t);
  const sharedFile = path.join(hub.dir, 'shared.json');
  const timing = { launchPollMs: 10, launchWaitMs: 250 };
  const a = createDelegation(hub.optionsFor('a.json', { sharedFile, ...timing }));
  await a.delegate(args);
  assert.equal(hub.creates(), 1);
  // Simulate a crash between own and shared persistence: the shared entry
  // loses its sessionId (placeholder) while the owner ledger keeps it.
  const shared = JSON.parse(fs.readFileSync(sharedFile, 'utf8'));
  const sharedKey = Object.keys(shared.entries)[0];
  delete shared.entries[sharedKey].sessionId;
  fs.writeFileSync(sharedFile, JSON.stringify(shared) + '\n');
  const again = await a.delegate(args);
  assert.equal(again.reused, true);
  const repaired = JSON.parse(fs.readFileSync(sharedFile, 'utf8'));
  assert.equal(repaired.entries[sharedKey].sessionId, sessionId);
  const c = createDelegation(hub.optionsFor('c.json', { sharedFile, ...timing }));
  const third = await c.delegate(args);
  assert.equal(third.sessionId, sessionId);
  assert.equal(third.reused, true);
  assert.equal(hub.creates(), 1);
});

test('isDefinitiveNotSentCreateError only accepts ECONNREFUSED on create (item 4)', () => {
  const refused = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:9'), {
    cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }),
  });
  assert.equal(isDefinitiveNotSentCreateError('agent_session_create', refused), true);
  assert.equal(isDefinitiveNotSentCreateError('agent_session_create', new Error('SSE transport closed')), false);
  assert.equal(isDefinitiveNotSentCreateError('agent_session_status', refused), false);
  assert.equal(
    isDefinitiveNotSentCreateError('agent_session_create', Object.assign(new Error('401 Unauthorized'), { code: 401 })),
    false,
  );
});

test('shared key ignores root case writing on win32 (item 5)', async (t) => {
  if (process.platform !== 'win32') {
    t.skip('root spelling differs only on win32');
    return;
  }
  const hub = fakeHub(t);
  const sharedFile = path.join(hub.dir, 'shared.json');
  const proper = path.join(hub.dir, 'RepoCase');
  const lowered = path.join(hub.dir, 'repocase');
  const a = createDelegation(hub.optionsFor('a.json', { sharedFile, resolveWorkspace: () => proper }));
  const b = createDelegation(hub.optionsFor('b.json', { sharedFile, resolveWorkspace: () => lowered }));
  const first = await a.delegate(args);
  const second = await b.delegate(args);
  assert.equal(second.sessionId, first.sessionId);
  assert.equal(second.reused, true);
  assert.equal(hub.creates(), 1);
  assert.equal((await b.status({ sessionId })).status, 'running');
});

test('follow-up intent is reserved before launch and only its own confirmed session is recovered', async (t) => {
  const { options, calls } = fixture(t);
  const api = createDelegation(options);
  const result = await api.delegate(args, () => {
    assert.equal(calls.length, 0);
    return { followupId: 'followup-one' };
  });
  assert.equal(result.sessionId, sessionId);
  const restarted = createDelegation(options);
  assert.equal(restarted.confirmedSession(args.idempotencyKey, 'followup-one'), sessionId);
  assert.equal(restarted.confirmedSession(args.idempotencyKey, 'wrong'), null);
  await restarted.delegate(args, () => ({ followupId: 'followup-one' }));
  assert.equal(calls.filter(([name]) => name === 'agent_session_create').length, 1);
});

test('runtime observation preserves scope and normalizes failed exit without reading artifacts', async (t) => {
  const f = fixture(t);
  const upstream = f.options.callHub;
  f.options.callHub = async (name, payload) => {
    const row = await upstream(name, payload);
    return name === 'agent_session_status' && row.status === 'completed' ? { ...row, exitCode: 7 } : row;
  };
  f.options.taskChanges = () => assert.fail('wake must not read worktree changes');
  f.options.readVerification = () => assert.fail('wake must not inspect verification');
  const api = createDelegation(f.options);
  await api.delegate(args);
  assert.deepEqual(await api.observeRuntime({ sessionId }), { sessionId, status: 'running', turn: 1 });
  f.complete();
  assert.deepEqual(await api.observeRuntime({ sessionId }), {
    sessionId, status: 'failed', turn: 1, evidence: { observed: { exitCode: 7 } },
  });
  f.move();
  await assert.rejects(api.observeRuntime({ sessionId }), { code: 'E_SCOPE' });
});


test('cancelled cold connection leaves no claim and the same key can launch once', async (t) => {
  const f = fixture(t);
  const ready = Promise.withResolvers();
  const entered = Promise.withResolvers();
  const controller = new AbortController();
  const api = createDelegation({ ...f.options, ensureLaunchReady: () => {
    entered.resolve();
    return ready.promise;
  } });
  const first = api.delegate(args, () => assert.fail('cancelled before follow-up reservation'), controller.signal);
  const cancelled = assert.rejects(first, { code: 'E_NOT_SENT' });
  await entered.promise;
  controller.abort();
  ready.resolve();
  await cancelled;
  assert.equal(fs.existsSync(f.file), false);
  assert.equal(f.calls.length, 0);
  assert.equal((await api.delegate(args)).sessionId, sessionId);
  assert.equal(f.calls.filter(([name]) => name === 'agent_session_create').length, 1);
});

test('cold connection rejection does not reserve a launch or lose its safe retry', async (t) => {
  const f = fixture(t);
  let ready = false;
  const api = createDelegation({ ...f.options, ensureLaunchReady() {
    if (!ready) throw Error('readiness failed');
  } });
  await assert.rejects(api.delegate(args), { code: 'E_NOT_SENT' });
  assert.equal(fs.existsSync(f.file), false);
  assert.equal(f.calls.length, 0);
  ready = true;
  assert.equal((await api.delegate(args)).sessionId, sessionId);
  assert.equal(f.calls.filter(([name]) => name === 'agent_session_create').length, 1);
});


test('MCP cancellation during readiness leaves the same delegation key usable', async (t) => {
  const f = fixture(t);
  const entered = Promise.withResolvers();
  const ready = Promise.withResolvers();
  const cancelled = Promise.withResolvers();
  const api = createDelegation({ ...f.options, ensureLaunchReady: async () => {
    entered.resolve();
    await ready.promise;
  } });
  const server = new Server({ name: 'silka-test', version: '0.0.0' }, { capabilities: { tools: {} } });
  registerDelegationTools(server, { ...api, delegate: (raw, beforeLaunch, signal) => {
    signal.addEventListener('abort', cancelled.resolve, { once: true });
    return api.delegate(raw, beforeLaunch, signal);
  } });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'dot-test', version: '0.0.0' });
  await server.connect(a);
  await client.connect(b);
  t.after(async () => { await client.close(); await server.close(); });
  const controller = new AbortController();
  const request = { name: 'silka_delegate', arguments: args };
  const first = assert.rejects(client.callTool(request, undefined, { signal: controller.signal }));
  await entered.promise;
  controller.abort();
  await cancelled.promise;
  ready.resolve();
  await first;
  const result = await client.callTool(request);
  assert.equal(result.isError, undefined);
  assert.equal(JSON.parse(result.content[0].text).reused, false);
  assert.equal(f.calls.filter(([name]) => name === 'agent_session_create').length, 1);
});

test('persistent project retry keeps the same host operation after losing the acknowledgement', async (t) => {
  const f = fixture(t);
  const worktree = path.join(path.dirname(f.file), 'worktree');
  const calls = [];
  const options = { ...f.options, prepareTask: () => ({ worktreePath: worktree }), validateTask: () => true,
    async durableLaunch(operation, payload) {
      calls.push({ operation, workspace: payload.workspace });
      if (calls.length === 1) throw Error('client lost connection');
      return { sessionId, agentId: 'codex', status: 'interrupted', reused: true };
    },
  };
  const followup = () => ({ followupId: 'fixture-followup' });
  await assert.rejects(createDelegation(options).delegate(args, followup), { code: 'E_LAUNCH_UNKNOWN' });
  const result = await createDelegation(options).delegate(args, followup);
  assert.deepEqual(result, { sessionId, status: 'interrupted', agent: 'codex', reused: true });
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0], calls[1]);
  assert.equal(calls[0].workspace, worktree);
  assert.equal(f.calls.length, 0);
});

test('an accepted ensemble turn is plain text from Rack; only a JSON code is a denial', () => {
  assert.doesNotThrow(() => acceptedTurn(`Successfully sent message to session '${sessionId}'.`));
  assert.throws(() => acceptedTurn('{"code":"E_BUDGET_EXHAUSTED"}'), { code: 'E_BUDGET_EXHAUSTED' });
  assert.throws(() => acceptedTurn({ code: 'E_POLICY' }), { code: 'E_POLICY' });
});

test('a launch refused by a paused ensemble says so and leaves its key free', async (t) => {
  const f = fixture(t);
  let paused = true;
  const api = createDelegation({ ...f.options, prepareTask: () => ({ worktreePath: path.dirname(f.file) }), validateTask: () => true,
    async durableLaunch() {
      if (paused) throw Object.assign(new Error('denied'), { code: 'E_HALTED' });
      return { sessionId, agentId: 'codex', status: 'running' };
    } });
  await assert.rejects(api.delegate(args), { code: 'E_HALTED' });
  paused = false;
  assert.equal((await api.delegate(args)).sessionId, sessionId);
});

test('a durable host gives every launch an operation, also without a run', async (t) => {
  const f = fixture(t);
  const operations = [];
  const options = { ...f.options, prepareTask: () => ({ worktreePath: path.dirname(f.file) }), validateTask: () => true,
    async durableLaunch(operation) {
      operations.push(operation);
      if (operations.length === 1) throw Error('client lost connection');
      return { sessionId, agentId: 'codex', status: 'running', reused: true };
    } };
  await assert.rejects(createDelegation(options).delegate(args), { code: 'E_LAUNCH_UNKNOWN' });
  assert.equal((await createDelegation(options).delegate(args)).sessionId, sessionId);
  assert.match(operations[0], /^[0-9a-f-]{36}$/);
  assert.equal(operations[1], operations[0]);
  assert.equal(f.calls.length, 0, 'the denied agent_session_create is never used');
});

// A separate process owns the first attempt. `exit` dies inside prepareTask;
// `slow` stays alive there longer than the retry waits for it.
const firstAttempt = [
  "import fs from 'node:fs';",
  "import path from 'node:path';",
  "import { createDelegation } from './src/silka/delegation.mjs';",
  "const [file, root, phase, args] = process.argv.slice(1);",
  "const api = createDelegation({ file, resolveWorkspace: () => root, selectAgent: () => ({ agent: 'codex' }), stamp: p => p,",
  "  validateTask: () => true, callHub: async () => { throw Error('unused'); },",
  "  prepareTask() {",
  "    fs.appendFileSync(path.join(path.dirname(file), 'prepared'), 'first\\n');",
  "    if (phase === 'exit') process.exit(42);",
  "    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1200);",
  "    return { worktreePath: path.join(root, 'worktree') };",
  "  },",
  "  async durableLaunch(operation) { return { sessionId: 'session-123456', agentId: 'codex', status: 'running', operation }; } });",
  "await api.delegate(JSON.parse(args));",
].join('\n');

function interruptedPreparation(t) {
  const f = fixture(t);
  const dir = path.dirname(f.file);
  const root = path.join(dir, 'fixture');
  const launches = [];
  const prepared = () => fs.readFileSync(path.join(dir, 'prepared'), 'utf8').trim().split('\n');
  const options = { ...f.options, validateTask: () => true,
    prepareTask() {
      fs.appendFileSync(path.join(dir, 'prepared'), 'retry\n');
      return { worktreePath: path.join(root, 'worktree') };
    },
    async durableLaunch(operation, payload) {
      launches.push({ operation, workspace: payload.workspace });
      return { sessionId, agentId: 'codex', status: 'running' };
    } };
  const command = phase => [process.execPath, ['--input-type=module', '-e', firstAttempt, f.file, root, phase, JSON.stringify(args)],
    { cwd: path.resolve(import.meta.dirname, '..'), encoding: 'utf8', windowsHide: true }];
  const entry = () => Object.values(JSON.parse(fs.readFileSync(f.file, 'utf8')).entries)[0];
  return { dir, options, launches, prepared, command, entry, root };
}

test('a retry prepares the worktree its dead first attempt never recorded and keeps the operation', async (t) => {
  const f = interruptedPreparation(t);
  const crashed = spawnSync(...f.command('exit'));
  assert.equal(crashed.status, 42, crashed.stderr);
  const { launchOperation, worktreePath } = f.entry();
  assert.ok(launchOperation);
  assert.equal(worktreePath, undefined);
  // In production the wait for the owner outlives a dead owner's lock.
  for (const name of fs.readdirSync(f.dir).filter(n => n.endsWith('.lock'))) {
    fs.utimesSync(path.join(f.dir, name), new Date(0), new Date(0));
  }
  assert.equal((await createDelegation(f.options).delegate(args)).sessionId, sessionId);
  assert.deepEqual(f.launches, [{ operation: launchOperation, workspace: path.join(f.root, 'worktree') }]);
  assert.deepEqual(f.prepared(), ['first', 'retry']);
});

test('a retry never creates a second worktree while the first attempt is still preparing', async (t) => {
  const f = interruptedPreparation(t);
  const child = spawn(...f.command('slow'));
  const exited = new Promise(resolve => child.once('exit', resolve));
  while (!fs.existsSync(path.join(f.dir, 'prepared'))) await new Promise(resolve => setTimeout(resolve, 10));
  const { launchOperation } = f.entry();
  assert.equal((await createDelegation(f.options).delegate(args)).sessionId, sessionId);
  assert.equal(await exited, 0);
  assert.deepEqual(f.prepared(), ['first']);
  assert.ok(f.launches.every(({ operation }) => operation === launchOperation));
});

test('a failed preparation on retry reports the worktree, starts nothing and keeps the operation', async (t) => {
  const f = interruptedPreparation(t);
  spawnSync(...f.command('exit'));
  for (const name of fs.readdirSync(f.dir).filter(n => n.endsWith('.lock'))) {
    fs.utimesSync(path.join(f.dir, name), new Date(0), new Date(0));
  }
  const { launchOperation } = f.entry();
  const broken = { ...f.options, prepareTask() { throw Error('worktree already exists'); } };
  await assert.rejects(createDelegation(broken).delegate(args), { code: 'E_WORKTREE' });
  assert.equal(f.launches.length, 0);
  assert.equal(f.entry().launchOperation, launchOperation);
});

// --- Structured-result extraction: prose preamble / trailing prose ---
// Rule under test (T4): the LAST QUALIFYING object wins, where qualifying
// means a parsed JSON object with a string summary AND array files, tests
// and blockers. A later non-qualifying object (summary only, or arrays of
// the wrong type) never upgrades structured, and never masks an earlier
// qualifying object. When nothing qualifies, the legacy whole-text /
// last-paragraph summary extraction still applies (structured stays false).

async function resultForSummary(t, summary) {
  const hub = fakeHub(t, {
    status: async () => ({ status: 'completed', sessionId, supportsFollowUp: true, turnCount: 1, summary }),
  });
  const api = createDelegation(hub.optionsFor('ledger.json'));
  await api.delegate(args);
  return (await api.status({ sessionId })).result;
}

const okResult = { summary: 'Done', files: ['src/a.mjs', '../private'], tests: ['1 passed'], blockers: [] };
const okExtracted = { summary: 'Done', files: ['src/a.mjs'], tests: ['1 passed'], blockers: [], structured: true };

test('structured extraction T1: prose preamble on adjacent line before the JSON object', async (t) => {
  const result = await resultForSummary(t, 'Here is the result:\n' + JSON.stringify(okResult));
  assert.deepEqual(result, okExtracted);
});

test('structured extraction T1b: prose preamble before a fenced JSON object', async (t) => {
  const result = await resultForSummary(t, 'Result:\n```json\n' + JSON.stringify(okResult) + '\n```');
  assert.deepEqual(result, okExtracted);
});

test('structured extraction T2: trailing prose on the line after the JSON object', async (t) => {
  const result = await resultForSummary(t, JSON.stringify(okResult) + '\nHope this helps!');
  assert.deepEqual(result, okExtracted);
});

test('structured extraction T3: braces and escaped quotes inside JSON strings do not break balancing', async (t) => {
  const tricky = 'Result {not json} with "quoted" text and }} braces \\ trailing';
  const result = await resultForSummary(t, 'Preamble:\n' + JSON.stringify(
    { summary: tricky, files: ['src/a.mjs'], tests: ['t'], blockers: [] }));
  assert.equal(result.structured, true);
  assert.equal(result.summary, tricky);
  assert.deepEqual(result.files, ['src/a.mjs']);
});

test('structured extraction T4: two JSON objects, the last qualifying one wins', async (t) => {
  const example = { summary: 'example', files: [], tests: [], blockers: [] };
  const input = 'Example format:\n' + JSON.stringify(example)
    + '\nHere is the actual result:\n' + JSON.stringify(okResult);
  const result = await resultForSummary(t, input);
  assert.deepEqual(result, okExtracted);
});

test('structured extraction T4b: last object lacks required arrays, earlier qualifying object wins', async (t) => {
  const input = JSON.stringify({ summary: 'earlier', files: ['a.mjs'], tests: ['t'], blockers: [] })
    + '\n\n' + JSON.stringify({ summary: 'later-incomplete' });
  const result = await resultForSummary(t, input);
  assert.deepEqual(result, { summary: 'earlier', files: ['a.mjs'], tests: ['t'], blockers: [], structured: true });
});

test('structured extraction T5: malformed near-misses stay unstructured and never throw', async (t) => {
  const missingBrace = await resultForSummary(t,
    'Preamble:\n{"summary":"x","files":[],"tests":[],"blockers":[]');
  assert.equal(missingBrace.structured, false);
  assert.deepEqual(missingBrace.files, []);
  assert.deepEqual(missingBrace.tests, []);
  assert.deepEqual(missingBrace.blockers, []);
  // Missing closing brace: no candidate parses, so summary falls back to the
  // raw prose per the legacy rule (parsed?.summary ?? raw).
  assert.ok(missingBrace.summary.startsWith('Preamble:'));
  assert.match(missingBrace.summary, /"summary":"x"/);
  assert.notEqual(missingBrace.summary, 'x');

  const arraysAsStrings = JSON.stringify({ summary: 'near-miss', files: 'a.mjs', tests: 't', blockers: 'b' });
  const whole = await resultForSummary(t, arraysAsStrings);
  assert.equal(whole.structured, false);
  assert.equal(whole.summary, 'near-miss');
  assert.deepEqual(whole.files, []);
  assert.deepEqual(whole.tests, []);
  assert.deepEqual(whole.blockers, []);

  const embedded = await resultForSummary(t, 'Preamble:\n' + arraysAsStrings);
  assert.equal(embedded.structured, false);
  assert.deepEqual(embedded.files, []);
  assert.deepEqual(embedded.tests, []);
  assert.deepEqual(embedded.blockers, []);
});

test('structured extraction preserved shapes: whole, fenced, last-paragraph JSON and plain prose', async (t) => {
  const json = JSON.stringify({ summary: 'OK', files: ['src/index.mjs'], tests: ['1 passed'], blockers: [] });
  const expected = { summary: 'OK', files: ['src/index.mjs'], tests: ['1 passed'], blockers: [], structured: true };
  assert.deepEqual(await resultForSummary(t, json), expected);
  assert.deepEqual(await resultForSummary(t, '```json\n' + json + '\n```'), expected);
  assert.deepEqual(await resultForSummary(t, 'Nota previa\n\n' + json), expected);
  const prose = await resultForSummary(t, 'Plain prose conclusion, no JSON here.');
  assert.deepEqual(prose, { summary: 'Plain prose conclusion, no JSON here.', files: [], tests: [], blockers: [], structured: false });
});

test('structured extraction T6: secrets inside the JSON are still redacted and oversized brace noise stays bounded', async (t) => {
  const secretResult = await resultForSummary(t, 'Preamble:\n' + JSON.stringify({
    summary: 'done token=supersecretvalue999',
    files: ['src/a.mjs'],
    tests: ['Bearer abcdefghij0123456789 passed'],
    blockers: [],
  }));
  assert.equal(secretResult.structured, true);
  assert.doesNotMatch(JSON.stringify(secretResult), /supersecretvalue999|abcdefghij0123456789/);
  assert.match(secretResult.summary, /\[redactado\]/);
  assert.match(secretResult.tests[0], /\[redactado\]/);

  const unbalancedNoise = await resultForSummary(t, '{'.repeat(20000));
  assert.equal(unbalancedNoise.structured, false);
  assert.equal(unbalancedNoise.summary.length, 1200);
  assert.deepEqual(unbalancedNoise.files, []);

  const emptyGroups = await resultForSummary(t, '{}'.repeat(9000));
  assert.equal(emptyGroups.structured, false);
  assert.equal(emptyGroups.summary.length, 1200);

  // 4000 noise groups before the real object: the real object is the last
  // candidate and still wins, without scanning blowup (single pass, capped
  // parse attempts from the end).
  const afterNoise = await resultForSummary(t, '{}'.repeat(4000) + JSON.stringify(okResult));
  assert.deepEqual(afterNoise, okExtracted);
});

test('a worker the hub forgot can be continued when the hub still has its conversation', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-remembered-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const sent = [];
  let known = { agentId: 'codex', turnCount: 3 };
  const api = createDelegation({
    file: path.join(dir, 'ledger.json'),
    resolveWorkspace: () => dir,
    selectAgent: () => ({ agent: 'codex' }),
    stamp: (prompt) => prompt,
    async callHub(name, payload) {
      if (name === 'agent_session_send') { sent.push(payload); return {}; }
      throw Object.assign(new Error('gone'), { code: 'E_EXPIRED' });
    },
    async durableLaunch() { return { sessionId, agentId: 'codex', status: 'running' }; },
    async conversation() { if (!known) throw new Error('an older hub has no such tool'); return known; },
  });
  await api.delegate({ workspace: 'repo', role: 'implement', access: 'workspace-write', idempotencyKey: 'forgotten-worker-1', task: 'x', acceptance: 'y' });
  assert.deepEqual(await api.status({ sessionId }), { sessionId, status: 'interrupted', nextAction: 'review-worktree', turn: 3, supportsFollowUp: true });
  await assert.rejects(api.send({ sessionId, text: 'go on' }, 2), { code: 'E_STALE_TURN' });
  assert.deepEqual(await api.send({ sessionId, text: 'go on' }, 3), { sessionId, accepted: true });
  assert.match(sent[0].message, /^go on/);
  for (const nothing of [{}, undefined]) {
    known = nothing;
    assert.deepEqual(await api.status({ sessionId }), { sessionId, status: 'interrupted', nextAction: 'review-worktree' });
    await assert.rejects(api.send({ sessionId, text: 'again' }), { code: 'E_LAUNCH_INTERRUPTED' });
  }
  assert.equal(sent.length, 1);
});
