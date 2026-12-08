import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseCompletionArgs, watchCompletion, githubCompletionPublisher } from '../src/silka/project-completion.mjs';

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-completion-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return parseCompletionArgs([
    '00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000002',
    '--config', 'profile.json', '--repo', 'owner/repo', '--pr', '7', '--state', path.join(dir, 'state.json'),
  ]);
}

test('only a confirmed terminal delegation emits one opaque marker; restart does not send again', async (t) => {
  for (const outcome of ['completed', 'failed', 'cancelled']) {
    const opts = fixture(t);
    let observed = 0, sends = 0;
    const status = async () => ({
      sessionId: opts.sessionId, turn: 1, status: ++observed === 1 ? 'running' : outcome,
      result: { summary: 'do not transmit' },
    });
    const publisher = { publish: async (body) => {
      assert.equal(observed, 2);
      assert.match(body, /^silka:completed [a-f0-9-]{36}$/);
      assert.equal(JSON.parse(fs.readFileSync(opts.stateFile)).phase, 'pending');
      sends++; return 42;
    } };
    const result = await watchCompletion(opts, { status, publisher, sleep: async () => {} });
    assert.equal(result.status, outcome);
    assert.equal(result.commentId, 42);
    assert.deepEqual(await watchCompletion(opts, { status, publisher }), result);
    assert.equal(sends, 1);
    assert.equal(observed, 2);
    await assert.rejects(watchCompletion({ ...opts, pr: 8 }, { status, publisher }), /E_STATE/);
  }
});

test('crash or uncertain POST reconciles exact receipt and never blindly sends again', async (t) => {
  const opts = fixture(t);
  const status = async () => ({ sessionId: opts.sessionId, turn: 1, status: 'failed' });
  let body;
  const publish = async (value) => { body = value; throw Error('lost response'); };
  await assert.rejects(watchCompletion(opts, { status, publisher: { publish } }), /lost response/);
  await assert.rejects(watchCompletion(opts, { publisher: {
    find: async (value) => { assert.equal(value, body); },
    publish: () => assert.fail('duplicate POST'),
  } }), /E_DELIVERY_UNKNOWN/);
  const result = await watchCompletion(opts, { publisher: {
    find: async (value) => { assert.equal(value, body); return 21; },
  } });
  assert.equal(result.phase, 'sent');
  assert.equal(result.commentId, 21);
});

test('wrong session, advanced turn, and timeout never publish', async (t) => {
  const opts = fixture(t);
  const publisher = { publish: () => assert.fail('must not publish') };
  for (const receipt of [
    { sessionId: 'wrong', status: 'completed' },
    { sessionId: opts.sessionId, turn: 2, status: 'completed' },
    { sessionId: opts.sessionId, status: 'unavailable' },
  ]) await assert.rejects(watchCompletion(opts, { status: async () => receipt, publisher }), /E_STATUS/);
  let tick = 0;
  await assert.rejects(watchCompletion(opts, {
    status: async () => ({ sessionId: opts.sessionId, status: 'running' }), publisher,
    now: () => (tick += opts.timeoutMs + 1),
  }), /E_TIMEOUT/);
  assert.equal(fs.existsSync(opts.stateFile), false);
});

test('GitHub adapter binds explicit host, target, exact body and authenticated sender', async () => {
  const calls = [];
  const publisher = githubCompletionPublisher({ repo: 'owner/repo', pr: 7 }, {
    async exec(file, args) {
      calls.push([file, ...args]);
      if (args.at(-1) === 'user') return { stdout: '{"login":"owner"}' };
      if (args.includes('POST')) return { stdout: '{"id":37}' };
      return { stdout: JSON.stringify([[{ id: 71, body: 'marker', user: { login: 'other' } },
        { id: 37, body: 'marker', user: { login: 'Owner' } }]]) };
    },
  });
  assert.equal(await publisher.publish('marker'), 37);
  assert.equal(await publisher.find('marker'), 37);
  assert.deepEqual(calls[0], ['gh', 'api', '--hostname', 'github.com', 'repos/owner/repo/issues/7/comments', '--method', 'POST', '-f', 'body=marker']);
});

test('concurrent observers using the same state cannot both publish', async (t) => {
  const opts = fixture(t);
  const status = async () => ({ sessionId: opts.sessionId, turn: 1, status: 'completed' });
  let release, entered;
  const started = new Promise((resolve) => { entered = resolve; });
  const publisher = {
    publish: async () => { entered(); await new Promise((resolve) => { release = resolve; }); return 9; },
    find: async () => undefined,
  };
  const first = watchCompletion(opts, { status, publisher });
  await started;
  try {
    await assert.rejects(watchCompletion(opts, { status, publisher }), /E_DELIVERY_UNKNOWN/);
  } finally { release(); }
  assert.equal((await first).commentId, 9);
});

test('publisher refuses a closed or misbound PR before watching or writing', async (t) => {
  const opts = fixture(t);
  const publisher = githubCompletionPublisher(opts, {
    async exec(file, args) {
      assert.deepEqual(args, ['api', '--hostname', 'github.com', 'repos/owner/repo/pulls/7']);
      return { stdout: '{"number":7,"state":"closed","base":{"repo":{"full_name":"owner/repo"}}}' };
    },
  });
  await assert.rejects(watchCompletion(opts, { publisher, status: () => assert.fail('must not watch') }), /E_GITHUB/);
  assert.equal(fs.existsSync(opts.stateFile), false);
});
