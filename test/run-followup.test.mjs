import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createPersistentRuns } from '../src/silka/persistent-runs.mjs';
import { runFollowupPass } from '../src/silka/run-followup.mjs';

test('restart recovers exact Rack and OpenCode follow-ups and reconciles ambiguous publication', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-follow-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const projectSessionId = '00000000-0000-4000-8000-000000000001';
  const sessionId = '00000000-0000-4000-8000-000000000002';
  const external = { sessionId: 'ses_existing123', messageId: 'msg_prompt12345' };
  const target = { projectSessionId, repo: 'fixture/repo', pr: 3 };
  let running = true, bound = false, expectedFollowId;
  const make = (completionTarget = target) => createPersistentRuns({ directory, completionTarget, actor: 'fixture',
    authorize: (id) => assert.equal(id, projectSessionId),
    findRackSession: (id, key, followId) => {
      assert.deepEqual([id,key,followId], [projectSessionId,'first',expectedFollowId]);
      return bound ? sessionId : null;
    },
    observe: async () => ({ sessionId, turn: 1, status: running ? 'running' : 'completed' }),
    observeOpenCode: async () => running ? { state: 'pending' } : { state: 'terminal', status: 'completed' },
  });
  const { runId } = make().open({ projectSessionId });
  expectedFollowId = make().reserveDelegation(runId, projectSessionId, 'first').followupId;
  assert.equal(make().reserveDelegation(runId, projectSessionId, 'first').followupId, expectedFollowId);
  const { followupId } = make().follow({ runId, ...external });
  assert.throws(() => make().follow({ ...external, ...make().open({ projectSessionId }) }), { code: 'E_CONFLICT' });
  assert.deepEqual(make({ ...target, pr: 4 }).followups().targets, []);
  const comments = new Map();
  let checks = 0;
  const sweep = (restart) => runFollowupPass({ target, directory,
    call: (name,args) => name === 'silka_run_followups' ? make().followups(args) : make().observe(args),
    publisher: {
      checkTarget: async () => { checks++; },
      publish: async (body) => {
        assert.ok(!comments.has(body), 'must not duplicate a comment');
        comments.set(body, comments.size+1);
        if (!restart) throw Error('ambiguous response after accepted POST');
        return comments.get(body);
      },
      find: async (body) => comments.get(body),
    },
  });
  assert.deepEqual((await sweep(false)).map((r) => r.state), ['unresolved','pending']);
  bound = true;
  assert.deepEqual((await sweep(false)).map((r) => r.state), ['pending','pending']);
  assert.equal(checks, 0);
  running = false;
  assert.ok((await sweep(false)).every((r) => r.state === 'unresolved'));
  const recovered = await sweep(true);
  assert.deepEqual(await sweep(true), recovered);
  assert.deepEqual(recovered.map((r) => r.state), ['sent','sent']);
  assert.equal(comments.size, 2);
  const event = recovered.find((r) => r.id === followupId);
  assert.deepEqual(make().evidence({ eventId: event.eventId }).execution.binding, { adapter: 'opencode', ...external });
  await assert.rejects(runFollowupPass({ target: { ...target, pr: 9 }, directory,
    call: () => make().followups(), publisher: { publish: () => assert.fail('must not publish') } }), { code: 'E_SCOPE' });
});

test('an opted-in question only emits an opaque message ID, never the question or a fake completion', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-question-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const projectSessionId = '00000000-0000-4000-8000-000000000001';
  const target = { projectSessionId, repo: 'fixture/repo', pr: 4, wakeOnMessages: true };
  const make = (completionTarget = target) => createPersistentRuns({ directory, completionTarget, actor: 'fixture', authorize: () => {} });
  const { runId } = make().open({ projectSessionId });
  make({ ...target, wakeOnMessages: false }).send({ runId, text: 'not opted in', to: 'dot' });
  make().send({ runId, text: 'ordinary note' });
  make().send({ runId, text: 'to another worker', to: 'worker' });
  const question = { runId, to: 'dot', text: 'Which keyboard interaction should this use?' };
  const { eventId } = make().send(question, 'question-1');
  assert.deepEqual(make().send(question, 'question-1'), { eventId });
  assert.equal(make().followups().targets.length, 1);
  assert.equal(make({ ...target, wakeOnMessages:false }).followups().targets.length, 0);
  let sent = 0;
  const tick = () => runFollowupPass({ target, directory, call: () => make().followups(),
    publisher: { publish: async (body) => {
      sent++; assert.equal(body, 'silka:message ' + eventId); return 21;
    }},
  });
  assert.deepEqual(await tick(), await tick());
  assert.equal(sent, 1);
  assert.equal(make().evidence({ eventId }).state, 'unavailable'); // no forged execution evidence
  assert.equal(make().inbox({ runId }).items.find((item) => item.eventId === eventId).text, question.text);
});

test('setup is discoverable without GitHub and queues only one native ready notice', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-project-setup-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const projectSessionId = '00000000-0000-4000-8000-000000000001';
  const args = { projectSessionId };
  const target = { ...args, repo: 'fixture/silka', pr: 4, wakeOnMessages: true };
  const make = (completionTarget, allowed = true, actor = 'fixture') => createPersistentRuns({
    directory, completionTarget, actor,
    authorize(id) {
      if (!allowed || id !== projectSessionId) throw Object.assign(new Error('Unavailable'), { code: 'E_NOT_FOUND' });
    },
  });
  assert.equal(make().findSetup(args), null);
  assert.throws(() => make(target).setup({ ...args, pr: 99 }), { code: 'E_INPUT' });
  const setup = make().setup(args);
  assert.deepEqual(make(undefined, true, 'dot').findSetup(args), setup);
  assert.throws(() => make(undefined, false).findSetup(args), { code: 'E_NOT_FOUND' });
  assert.throws(() => make(target, false).setup(args), { code: 'E_NOT_FOUND' });
  assert.deepEqual(make(target).followups().targets, []);
  assert.deepEqual(make(target).setup(args), setup);
  assert.deepEqual(make(target, true, 'reconnected').setup(args), setup);
  assert.equal(make().inbox({ runId: setup.runId }).items.length, 1);
  assert.equal(make().evidence({ eventId: setup.eventId }).state, 'unavailable');
  const other = { ...target, pr: 5 };
  assert.deepEqual(make(other).setup(args), setup);
  assert.deepEqual(make(other).followups().targets, []);
  const posted = [];
  const sweep = () => runFollowupPass({ target, directory, call: () => make(target).followups(),
    publisher: { publish: async (body) => { posted.push(body); return 123; } },
  });
  assert.deepEqual(await sweep(), await sweep());
  assert.deepEqual(posted, ['silka:message ' + setup.eventId]);
});


test('worker replies bind to one observed turn and survive reconnect without duplicate dispatch', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-reply-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const project = '00000000-0000-4000-8000-000000000001';
  const session = '00000000-0000-4000-8000-000000000002';
  let turn = 1, dispatches = 0, behavior = 'send';
  const make = (authorize = () => {}) => createPersistentRuns({ directory, authorize, actor: 'fixture',
    observe: async () => ({ sessionId: session, turn, status: 'completed', evidence: { observed: { exitCode: 0 } } }),
    resumeWorker: async (id, sid, expectedTurn, text) => {
      assert.deepEqual([id, sid, expectedTurn, text], [project, session, turn, 'Make the link describe its action.']);
      dispatches++;
      if (behavior === 'ambiguous') throw Error('lost connection');
      if (behavior === 'stale') throw Object.assign(Error('wrong turn'), { code: 'E_STALE_TURN' });
      return { sessionId: session, accepted: true };
    },
  });
  const { runId } = make().open({ projectSessionId: project });
  const question = async () => {
    const receipt = await make().observe({ runId, projectSessionId: project, sessionId: session, turn });
    return make().send({ runId, to: 'dot', text: 'What should the link say?', replyTo: receipt.eventId }).eventId;
  };
  const text = 'Make the link describe its action.';
  const loose = make().send({ runId, text, to: 'dot' }).eventId;
  await assert.rejects(make().replyWorker({ eventId: loose, text }), { code: 'E_NOT_FOUND' });
  const eventId = await question();
  await assert.rejects(make(() => { throw Object.assign(Error(), { code: 'E_SCOPE' }); }).replyWorker({ eventId, text }), { code: 'E_SCOPE' });
  const results = await Promise.all([make().replyWorker({ eventId, text }), make().replyWorker({ eventId, text })]);
  assert.equal(results[0].eventId, results[1].eventId);
  assert.equal((await make().replyWorker({ eventId, text })).state, 'sent');
  assert.equal(dispatches, 1);
  assert.equal(make().inbox({ runId }).items.filter(x => x.replyTo === eventId).length, 1);
  await assert.rejects(make().replyWorker({ eventId, text: 'Different guidance' }), { code: 'E_CONFLICT' });
  turn = 2;
  behavior = 'ambiguous';
  const missing = await question();
  assert.equal((await make().replyWorker({ eventId: missing, text })).state, 'dispatch_unknown');
  assert.equal((await make().replyWorker({ eventId: missing, text })).state, 'dispatch_unknown');
  assert.equal(dispatches, 2);
  turn = 3;
  behavior = 'stale';
  const stale = await question();
  assert.equal((await make().replyWorker({ eventId: stale, text })).state, 'stale');
  assert.equal((await make().replyWorker({ eventId: stale, text })).state, 'stale');
  assert.equal(dispatches, 3);
});
