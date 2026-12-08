import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer } from 'node:http';
import { createOpenCodeObserver } from '../src/silka/opencode-observer.mjs';
import { createPersistentRuns } from '../src/silka/persistent-runs.mjs';
import { parseCompletionArgs, watchCompletion } from '../src/silka/project-completion.mjs';

const sessionId = 'ses_existing123';
const messageId = 'msg_prompt12345';
const projectSessionId = '00000000-0000-4000-8000-000000000001';
const info = (role, more) => ({ info: { role, sessionID: sessionId, ...more }, parts: [] });
const user = info('user', { id: messageId });
const assistant = info('assistant', { id: 'msg_answer12345', parentID: messageId, time: { completed: 42 }, finish: 'stop' });

async function server(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'silka-opencode-')));
  const state = { messages: [user, assistant], status: { [sessionId]: { type: 'busy' } }, directory: root };
  const calls = [];
  const http = createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    calls.push([req.method, url.pathname, url.searchParams.get('directory')]);
    const value = {
      ['/session/' + sessionId]: { id: sessionId, directory: state.directory },
      '/session/status': state.status,
      ['/session/' + sessionId + '/message']: state.messages,
    }[url.pathname];
    if (value === undefined) { res.writeHead(404).end(); return; }
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(value));
  });
  await new Promise((resolve) => http.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => http.close(() => {
    fs.rmSync(root, { recursive: true, force: true });
    resolve();
  })));
  return { root, state, calls, observe: createOpenCodeObserver('http://127.0.0.1:' + http.address().port, { env: {} }) };
}

test('exact OpenCode user message: busy, intermediate tools, another workspace and stale IDs never confirm', async (t) => {
  const { observe, root, state, calls } = await server(t);
  const run = () => observe(root, sessionId, messageId);
  assert.deepEqual(await run(), { state: 'pending' });
  state.status = {}; // The server omits idle sessions.
  state.messages = [user, { ...assistant, info: { ...assistant.info, finish: 'tool-calls' } }];
  assert.deepEqual(await run(), { state: 'pending' });
  state.messages = [user, { ...assistant, info: { ...assistant.info, parentID: 'msg_other12345' } }];
  assert.deepEqual(await run(), { state: 'pending' });
  state.messages = [user, assistant];
  assert.deepEqual(await run(), { state: 'terminal', status: 'completed' });
  await assert.rejects(observe(root, sessionId, 'msg_missing12345'), { code: 'E_NOT_FOUND' });
  state.directory = path.dirname(root);
  await assert.rejects(run(), { code: 'E_NOT_FOUND' });
  assert.deepEqual(calls.at(-1), ['GET', '/session/' + sessionId, root]);
  assert.ok(calls.every(([method]) => method === 'GET'));
});

test('errors and cancellation are terminal, but never become process exit codes', async (t) => {
  const { observe, root, state } = await server(t);
  state.status = {};
  for (const [name, status] of [['APIError', 'failed'], ['MessageAbortedError', 'cancelled']]) {
    state.messages = [user, { ...assistant, info: { ...assistant.info, error: { name, data: { message: 'not exported' } } } }];
    assert.deepEqual(await observe(root, sessionId, messageId), { state: 'terminal', status });
  }
});

test('existing OpenCode session -> scoped receipt -> the same opaque activator, across reconnect', async (t) => {
  const { observe, root, state } = await server(t);
  const make = () => createPersistentRuns({ directory: root, actor: 'profile',
    authorize: (id) => assert.equal(id, projectSessionId),
    observe: () => assert.fail('must not use Rack'), observeOpenCode: (_, sid, mid) => observe(root, sid, mid) });
  const { runId } = make().open({ projectSessionId });
  const request = { runId, projectSessionId, sessionId, messageId };
  assert.deepEqual(await make().observe(request), { state: 'pending' });
  await assert.rejects(make().observe({ ...request, runId: make().open({ projectSessionId }).runId }), { code: 'E_CONFLICT' });
  await assert.rejects(make().observe({ ...request, status: 'completed' }), { code: 'E_INPUT' });
  const args = [projectSessionId, sessionId, '--config', 'profile.json', '--repo', 'owner/repo',
    '--pr', '7', '--state', path.join(root, 'delivery.json'), '--run', runId, '--message', messageId];
  const opts = parseCompletionArgs(args);
  assert.throws(() => parseCompletionArgs([...args, '--turn', '1']), /E_INPUT/);
  let sent = 0;
  const result = await watchCompletion(opts, {
    status: () => make().observe(request), sleep: async () => { state.status = {}; },
    publisher: { publish: async (body) => {
      sent++;
      const item = make().inbox({ runId }).items[0];
      assert.equal(body, 'silka:completed ' + item.eventId);
      const { execution, verification } = make().evidence({ eventId: item.eventId });
      assert.deepEqual(execution.binding, { adapter: 'opencode', sessionId, messageId });
      assert.equal(execution.exitCode, null);
      assert.deepEqual(verification, { state: 'not_verified' });
      return 12;
    }},
  });
  assert.deepEqual(await watchCompletion(opts), result);
  assert.equal(sent, 1);
});

test('only a privately configured loopback origin is accepted', () => {
  for (const url of ['http://localhost:8080', 'https://127.0.0.1:8080', 'http://127.0.0.1',
    'http://127.0.0.1:8080/api', 'http://user:pass@127.0.0.1:8080', 'http://example.com:8080']) {
    assert.throws(() => createOpenCodeObserver(url), { code: 'E_INPUT' });
  }
});

test('desktop V2 binds an exact user message to the durable idle marker, not a model step', async () => {
  const root = fs.realpathSync(os.tmpdir());
  const base = '/api/session/' + sessionId;
  const calls = [];
  const row = (id, type, created, extra) => ({ id, type, time: { created }, ...extra });
  const historicalIdle = row('msg_oldidle123', 'idle', 1, { outcome: 'succeeded' });
  const prompt = row(messageId, 'user', 2);
  const step = row('msg_step123456', 'assistant', 3, { finish: 'stop' });
  const steered = row('msg_steer12345', 'user', 4);
  const idle = (outcome) => row('msg_newidle123', 'idle', 5, { outcome });
  let messages = [steered, step, prompt, historicalIdle];
  let directory = root;
  const observe = createOpenCodeObserver('http://127.0.0.1:12345', { env: {}, async fetchImpl(url) {
    calls.push(url.pathname);
    if (url.pathname === base) return Response.json({ data: { id: sessionId, location: { directory } } });
    if (url.pathname === '/session/' + sessionId) return new Response(null, { status: 404 });
    assert.equal(url.pathname, base + '/message');
    return Response.json({ data: messages, cursor: { previous: null, next: null } });
  }});
  assert.deepEqual(await observe(root, sessionId, messageId), { state: 'pending' });
  for (const [outcome, status] of [['succeeded','completed'], ['failed','failed'], ['interrupted','cancelled']]) {
    messages = [idle(outcome), steered, step, prompt, historicalIdle];
    assert.deepEqual(await observe(root, sessionId, messageId), { state: 'terminal', status });
  }
  await assert.rejects(observe(root, sessionId, 'msg_missing12345'), { code: 'E_NOT_FOUND' });
  directory = path.dirname(root);
  await assert.rejects(observe(root, sessionId, messageId), { code: 'E_NOT_FOUND' });
  assert.equal(calls.at(-1), base);
});

test('V2 authentication failure does not silently downgrade to legacy paths', async () => {
  const calls = [];
  const observe = createOpenCodeObserver('http://127.0.0.1:12345', { env: {}, async fetchImpl(url) {
    calls.push(url.pathname);
    return Response.json({}, { status: 401 });
  }});
  await assert.rejects(observe(os.tmpdir(), sessionId, messageId), { code: 'E_OPENCODE' });
  assert.deepEqual(calls, ['/api/session/' + sessionId]);
});


test('transitional V2 metadata can recover an exact V1 turn after rechecking workspace identity', async () => {
  const root = fs.realpathSync(os.tmpdir());
  const endpoint = '/session/' + sessionId;
  let legacyRoot = root;
  const observe = createOpenCodeObserver('http://127.0.0.1:12345', { env: {}, async fetchImpl(url) {
    const responses = {
      ['/api' + endpoint]: { data: { id: sessionId, location: { directory: root } } },
      ['/api' + endpoint + '/message']: { data: [] },
      [endpoint]: { id: sessionId, directory: legacyRoot },
      [endpoint + '/message']: [user, assistant],
      '/session/status': {},
    };
    assert.ok(Object.hasOwn(responses, url.pathname));
    return Response.json(responses[url.pathname]);
  }});
  assert.deepEqual(await observe(root, sessionId, messageId), { state: 'terminal', status: 'completed' });
  legacyRoot = path.dirname(root);
  await assert.rejects(observe(root, sessionId, messageId), { code: 'E_NOT_FOUND' });
});
