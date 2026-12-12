import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseCompletionArgs, watchCompletion, publishRunMessage, githubCompletionPublisher } from '../src/silka/project-completion.mjs';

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
  let bodyFile = null;
  let bodyFileContent = null;
  const publisher = githubCompletionPublisher({ repo: 'owner/repo', pr: 7 }, {
    async exec(file, args) {
      calls.push([file, ...args]);
      if (args.at(-1) === 'user') return { stdout: '{"login":"owner"}' };
      if (args.includes('POST')) {
        // Body text must travel via the @file gh reads, never in argv.
        assert.match(args.at(-1), /^body=@.+$/, 'publish passes the body by file reference');
        assert.equal(args.join(' ').includes('body=marker'), false);
        bodyFile = args.at(-1).slice('body=@'.length);
        bodyFileContent = fs.readFileSync(bodyFile, 'utf8');
        return { stdout: '{"id":37}' };
      }
      return { stdout: JSON.stringify([[{ id: 71, body: 'marker', user: { login: 'other' } },
        { id: 37, body: 'marker', user: { login: 'Owner' } }]]) };
    },
  });
  assert.equal(await publisher.publish('marker'), 37);
  assert.equal(bodyFileContent, 'marker', 'gh reads the exact body from the temp file');
  assert.equal(fs.existsSync(bodyFile), false, 'temp body file removed after publish');
  assert.equal(await publisher.find('marker'), 37);
  assert.deepEqual(calls[0].slice(0, -1),
    ['gh', 'api', '--hostname', 'github.com', 'repos/owner/repo/issues/7/comments', '--method', 'POST', '-F']);
});

test('concurrent observers using the same state cannot both publish; the loser returns the sent record', async (t) => {
  const opts = fixture(t);
  const status = async () => ({ sessionId: opts.sessionId, turn: 1, status: 'completed' });
  let release, entered, publishes = 0;
  const started = new Promise((resolve) => { entered = resolve; });
  const publisher = {
    publish: async () => { publishes++; entered(); await new Promise((resolve) => { release = resolve; }); return 9; },
    find: async () => undefined,
  };
  const noWait = { sleep: async () => {} }; // An instant polling sleep must not starve the in-flight POST.
  const first = watchCompletion(opts, { status, publisher, ...noWait });
  const second = watchCompletion(opts, { status, publisher, ...noWait });
  await started;
  await new Promise((resolve) => setTimeout(resolve, 50)); // Let the loser reach reconciliation while the POST is in flight.
  release();
  const [winner, loser] = await Promise.all([first, second]);
  assert.equal(publishes, 1);
  assert.equal(winner.commentId, 9);
  assert.deepEqual(loser, winner);
});

test('concurrent run-message publishers using the same state publish exactly once', async (t) => {
  const opts = fixture(t);
  const message = { ...opts, stateFile: opts.stateFile + '.message',
    runId: '00000000-0000-4000-8000-000000000003', eventId: '00000000-0000-4000-8000-000000000004' };
  let publishes = 0;
  const publisher = {
    publish: async () => { publishes++; await new Promise((resolve) => setTimeout(resolve, 60)); return 13; },
    find: async () => undefined,
  };
  const [first, second] = await Promise.all([
    publishRunMessage(message, publisher), publishRunMessage(message, publisher),
  ]);
  assert.equal(publishes, 1);
  assert.equal(first.commentId, 13);
  assert.deepEqual(second, first);
});

test('concurrent publishers with different state files publish once and both resolve sent', async (t) => {
  const opts = fixture(t);
  opts.runId = '00000000-0000-4000-8000-000000000003';
  const eventId = '00000000-0000-4000-8000-000000000004';
  const deliveryDirectory = path.join(path.dirname(opts.stateFile), 'shared');
  let publishes = 0, posted;
  const make = () => {
    const publisher = githubCompletionPublisher(opts, { deliveryDirectory });
    publisher.checkTarget = async () => {};
    publisher.publish = async () => {
      publishes++;
      await new Promise((resolve) => setTimeout(resolve, 80)); // First POST stays in flight.
      return (posted = 81);
    };
    publisher.find = async () => posted;
    return publisher;
  };
  const status = async () => ({ state: 'terminal', status: 'failed', eventId });
  const secondOpts = { ...opts, stateFile: opts.stateFile + '.second' };
  const results = await Promise.allSettled([
    watchCompletion(opts, { status, publisher: make() }),
    watchCompletion(secondOpts, { status, publisher: make() }),
  ]);
  // (a) duplicate delivery would show publishes === 2 here.
  assert.equal(publishes, 1, 'expected exactly one publish() call');
  // (b) a single POST whose loser never confirms shows a rejected loser here.
  assert.equal(results[0].status, 'fulfilled', `first publisher must resolve sent, got ${results[0].reason}`);
  assert.equal(results[1].status, 'fulfilled', `second publisher must resolve sent, got ${results[1].reason}`);
  assert.equal(results[0].value.commentId, 81);
  assert.equal(results[1].value.commentId, 81);
});

test('publisher refuses a closed or misbound PR before watching or writing', async (t) => {
  const opts = fixture(t);
  const publisher = githubCompletionPublisher(opts, {
    async exec(_file, args) {
      assert.deepEqual(args, ['api', '--hostname', 'github.com', 'repos/owner/repo/pulls/7']);
      return { stdout: '{"number":7,"state":"closed","base":{"repo":{"full_name":"owner/repo"}}}' };
    },
  });
  await assert.rejects(watchCompletion(opts, { publisher, status: () => assert.fail('must not watch') }), /E_GITHUB/);
  assert.equal(fs.existsSync(opts.stateFile), false);
});

test('bound sent completion and message replay do not take a lock or use the network', async (t) => {
  const opts = fixture(t);
  const message = { ...opts, stateFile: opts.stateFile + '.message',
    runId: '00000000-0000-4000-8000-000000000003', eventId: '00000000-0000-4000-8000-000000000004' };
  const status = async () => ({ sessionId: opts.sessionId, turn: 1, status: 'completed' });
  const publisher = { publish: async () => 42 };
  const completion = await watchCompletion(opts, { status, publisher });
  const note = await publishRunMessage(message, publisher);
  const forbidden = () => assert.fail('must not contact runtime or GitHub');
  let locks = 0;
  const open = fs.openSync;
  const spy = t.mock.method(fs, 'openSync', function (file, ...args) {
    if (typeof file === 'string' && file.endsWith('.lock')) locks++;
    return open.call(this, file, ...args);
  });
  t.after(() => spy.mock.restore());
  const offline = { checkTarget: forbidden, publish: forbidden, find: forbidden };
  assert.deepEqual(await watchCompletion(opts, { status: forbidden, publisher: offline }), completion);
  assert.deepEqual(await publishRunMessage(message, offline), note);
  assert.equal(locks, 0);
  await assert.rejects(watchCompletion({ ...opts, pr: opts.pr + 1 }, { status: forbidden, publisher: offline }), /E_STATE/);
  await assert.rejects(publishRunMessage({ ...message, eventId: opts.sessionId }, offline), /E_STATE/);
  fs.writeFileSync(opts.stateFile, JSON.stringify({ ...completion, commentId: 0 }));
  await assert.rejects(watchCompletion(opts, { status: forbidden, publisher: offline }), /E_STATE/);
  fs.writeFileSync(message.stateFile, JSON.stringify({ ...note, eventId: opts.sessionId }));
  await assert.rejects(publishRunMessage(message, offline), /E_STATE/);
  assert.equal(locks, 4);
});

test('different watcher state files share a single GitHub POST for one run receipt', async (t) => {
  const opts = fixture(t);
  opts.runId = '00000000-0000-4000-8000-000000000003';
  const eventId = '00000000-0000-4000-8000-000000000004';
  const postReady = Promise.withResolvers(), unblocked = Promise.withResolvers();
  let actual = null, count = 0;
  const exec = async (_, args) => {
    if (args.at(-1).endsWith('pulls/7')) return { stdout: '{"number":7,"state":"open","base":{"repo":{"full_name":"owner/repo"}}}' };
    if (args.at(-1) === 'user') return { stdout: '{"login":"owner"}' };
    if (args.includes('POST')) {
      count++;
      if (count > 1) return { stdout: '{"id":82}' };
      postReady.resolve();
      await unblocked.promise;
      actual = { id: 81, body: args.at(-1).slice(5), user: { login: 'owner' } };
      return { stdout: '{"id":81}' };
    }
    return { stdout: JSON.stringify([actual ? [actual] : []]) };
  };
  const make = () => githubCompletionPublisher(opts, { exec, deliveryDirectory: path.join(path.dirname(opts.stateFile), 'shared') });
  const status = async () => ({ state: 'terminal', status: 'failed', eventId });
  const first = watchCompletion(opts, { status, publisher: make() });
  await postReady.promise;
  const second = watchCompletion({ ...opts, stateFile: opts.stateFile + '.second' }, { status, publisher: make() });
  await new Promise((resolve) => setTimeout(resolve, 50)); // Let the loser reach reconciliation while the POST is in flight.
  unblocked.resolve();
  assert.equal((await first).commentId, 81);
  assert.equal((await second).commentId, 81);
  const replay = await watchCompletion({ ...opts, stateFile: opts.stateFile + '.second' }, { status, publisher: make() });
  assert.equal(replay.commentId, 81);
  assert.equal(replay.status, 'failed');
  assert.equal(count, 1);
});
test('a recovery reader cannot reserve publication before the designated publisher', async (t) => {
  const opts = fixture(t);
  const signal = 'silka:completed 00000000-0000-4000-8000-000000000004';
  const make = () => githubCompletionPublisher(opts, {
    deliveryDirectory: path.join(path.dirname(opts.stateFile), 'shared'),
  });
  let posts = 0;
  let posted;
  const reader = make();
  const writer = make();
  for (const publisher of [reader, writer]) {
    publisher.find = async () => posted;
    publisher.publish = async () => { posts++; return (posted = 81); };
  }
  assert.equal(await reader.deliver(signal, { mayPost: false }), undefined);
  assert.equal(posts, 0);
  assert.equal(await writer.deliver(signal, { mayPost: true }), 81);
  assert.equal(await reader.deliver(signal, { mayPost: false }), 81);
  assert.equal(posts, 1);
});

test('the shared claim reconciles an accepted POST after its response is lost', async (t) => {
  const opts = fixture(t);
  const signal = 'silka:completed 00000000-0000-4000-8000-000000000004';
  const make = () => githubCompletionPublisher(opts, {
    deliveryDirectory: path.join(path.dirname(opts.stateFile), 'shared'),
  });
  const publisher = make();
  let posts = 0;
  publisher.find = async () => undefined;
  publisher.publish = async () => { posts++; throw Error('lost response'); };
  await assert.rejects(publisher.deliver(signal, { mayPost: true }), /lost response/);
  const restarted = make();
  restarted.find = async () => undefined;
  restarted.publish = () => assert.fail('must not repeat an uncertain POST');
  assert.equal(await restarted.deliver(signal, { mayPost: true }), undefined);
  restarted.find = async () => 81;
  assert.equal(await restarted.deliver(signal, { mayPost: false }), 81);
  restarted.find = () => assert.fail('must use the durable receipt');
  assert.equal(await restarted.deliver(signal, { mayPost: false }), 81);
  assert.equal(posts, 1);
});
