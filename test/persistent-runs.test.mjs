import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createPersistentRuns } from '../src/silka/persistent-runs.mjs';
import { watchCompletion } from '../src/silka/project-completion.mjs';

const projectSessionId = '00000000-0000-4000-8000-000000000001';
const sessionId = '00000000-0000-4000-8000-000000000002';
const wrongProject = '00000000-0000-4000-8000-000000000003';
const missingEvent = '00000000-0000-4000-8000-000000000004';
const check = (code) => ({ code });

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-run-v2-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  let current = { sessionId, turn: 1, status: 'running' };
  const make = (project = projectSessionId, actor = 'profile-1') => createPersistentRuns({
    directory, actor,
    authorize(id) {
      if (id !== project) throw Object.assign(new Error('unavailable'), { code: 'E_NOT_FOUND' });
    },
    async observe(id, sid) {
      assert.equal(id, project);
      assert.equal(sid, sessionId);
      return current;
    },
  });
  return { make, directory, set: (o) => { current = { sessionId, ...o }; } };
}

test('free text survives reopen; idempotency uses client metadata, a cursor is per run', (t) => {
  const { make } = fixture(t);
  const a = make();
  const { runId } = a.open({ projectSessionId }, 'open-1');
  assert.deepEqual(make().open({ projectSessionId }, 'open-1'), { runId });
  const note = { runId, text: 'Escribí lo que te sirva' };
  const { eventId } = a.send(note, 'op-1');
  assert.deepEqual(make().send(note, 'op-1'), { eventId });
  assert.throws(() => a.send({ ...note, text: 'distinto' }, 'op-1'), check('E_CONFLICT'));
  assert.throws(() => a.send({ ...note, receipt: { exitCode: 0 } }), check('E_INPUT'));
  assert.notEqual(make().send(note).eventId, make().send(note).eventId);
  assert.notEqual(make(projectSessionId, 'other-profile').send(note, 'op-1').eventId, eventId);
  const p = a.inbox({ runId, limit: 1 });
  assert.equal(p.items.length, 1);
  assert.equal(p.hasMore, true);
  assert.deepEqual(p.items[0], { eventId, source: 'participant', text: note.text });
  assert.equal(make().inbox({ runId, after: p.nextCursor }).items.length, 3);
  const second = a.open({ projectSessionId });
  assert.throws(() => a.inbox({ runId: second.runId, after: p.nextCursor }), check('E_INPUT'));
  assert.throws(() => a.send({ ...note, runId: second.runId, replyTo: eventId }), check('E_NOT_FOUND'));
});

test('runtime receipt binds once to an authenticated exact project, session and turn', async (t) => {
  const { make, set } = fixture(t);
  const a = make();
  const x = a.open({ projectSessionId });
  const y = a.open({ projectSessionId });
  const bind = { ...x, projectSessionId, sessionId, turn: 1 };
  assert.deepEqual(await a.observe(bind), { state: 'pending' });
  await assert.rejects(a.observe({ ...bind, runId: y.runId }), check('E_CONFLICT'));
  await assert.rejects(a.observe({ ...bind, projectSessionId: wrongProject }), check('E_NOT_FOUND'));
  set({ turn: 1, status: 'completed', result: { summary: 'Do not proxy this' }, evidence: { observed: { exitCode: 0 } } });
  const [receipt, again] = await Promise.all([a.observe(bind), make().observe(bind)]);
  assert.deepEqual(receipt, again);
  assert.deepEqual(a.inbox(x).items[0].receipt, { execution: 'exited', exitCode: 0, verification: 'not_verified' });
  assert.equal(make().evidence({ eventId: receipt.eventId }).execution.binding.turn, 1);
  assert.equal(make().evidence({ eventId: receipt.eventId, detail: 'verification' }).execution, undefined);
  assert.equal(make(wrongProject).evidence({ eventId: receipt.eventId }).state, 'unavailable');
  assert.equal(a.evidence({ eventId: missingEvent }).state, 'unavailable');
  assert.throws(() => make(wrongProject).inbox(x), check('E_NOT_FOUND'));
  set({ turn: 2, status: 'failed' });
  const next = await make().observe({ ...bind, turn: 2 });
  assert.notEqual(receipt.eventId, next.eventId);
  assert.equal(a.evidence({ eventId: next.eventId }).execution.exitCode, null);
  assert.deepEqual(await a.observe(bind), receipt); // Historical evidence, not latest Rack state.
  set({ turn: 4, status: 'completed' });
  await assert.rejects(a.observe({ ...bind, turn: 3 }), check('E_STATUS'));
});

test('a nonzero exit code over a completed Rack claim is receipted as failed, preserving the Rack claim', async (t) => {
  const { make, set } = fixture(t);
  const a = make();
  const { runId } = a.open({ projectSessionId });
  const bind = { runId, projectSessionId, sessionId, turn: 1 };
  set({ turn: 1, status: 'completed', evidence: { observed: { exitCode: 1 } } });
  const result = await a.observe(bind);
  assert.equal(result.status, 'failed');
  assert.deepEqual(await make().observe(bind), result); // Replay sees the same normalized status.
  const { execution } = a.evidence({ eventId: result.eventId });
  assert.equal(execution.status, 'failed');
  assert.equal(execution.rackStatus, 'completed');
  assert.equal(execution.execution, 'exited');
  assert.equal(execution.exitCode, 1);
  assert.equal(execution.binding.adapter, 'agent-rack');
  assert.equal(execution.binding.sessionId, sessionId);
  const [item] = a.inbox({ runId }).items;
  assert.deepEqual(item.receipt, { execution: 'exited', exitCode: 1, verification: 'not_verified' });
  assert.match(item.text, /failed/);
});

test('completed Rack claims keep their meaning with a zero or unknown exit code', async (t) => {
  const { make, set } = fixture(t);
  const a = make();
  const { runId } = a.open({ projectSessionId });
  set({ turn: 1, status: 'completed', evidence: { observed: { exitCode: 0 } } });
  const ok = await a.observe({ runId, projectSessionId, sessionId, turn: 1 });
  assert.equal(ok.status, 'completed');
  const exited = a.evidence({ eventId: ok.eventId }).execution;
  assert.equal(exited.status, 'completed');
  assert.equal(exited.rackStatus, 'completed');
  assert.equal(exited.execution, 'exited');
  assert.equal(exited.exitCode, 0);
  // agent-rack may expose no exit code at all: Silka cannot invent one, so the
  // receipt stays honest as terminal_unknown instead of claiming an exit.
  set({ turn: 2, status: 'completed' });
  const unknown = await a.observe({ runId, projectSessionId, sessionId, turn: 2 });
  assert.equal(unknown.status, 'completed');
  const unconfirmed = a.evidence({ eventId: unknown.eventId }).execution;
  assert.equal(unconfirmed.status, 'completed');
  assert.equal(unconfirmed.rackStatus, 'completed');
  assert.equal(unconfirmed.execution, 'terminal_unknown');
  assert.equal(unconfirmed.exitCode, null);
});

test('optional activator uses the persisted event ID; it never publishes state or worker text', async (t) => {
  const { make, set, directory } = fixture(t);
  const r = make(), { runId } = r.open({ projectSessionId });
  const opts = { runId, projectSessionId, sessionId, turn: 1, repo: 'owner/repo', pr: 9,
    stateFile: path.join(directory, 'delivery.json'), timeoutMs: 5000 };
  let emitted = 0;
  const publisher = { publish: async (body) => {
    emitted++;
    const item = r.inbox({ runId }).items[0];
    assert.equal(body, 'silka:completed ' + item.eventId);
    assert.equal(r.evidence({ eventId: item.eventId }).execution.rackStatus, 'failed');
    return 55;
  }};
  let observations = 0;
  const status = () => {
    if (++observations === 2) set({ turn: 1, status: 'failed', evidence: { observed: { exitCode: 3 } } });
    return r.observe({ runId, projectSessionId, sessionId, turn: 1 });
  };
  const p = { publisher, status, sleep: async () => {} };
  const done = await watchCompletion(opts, p);
  assert.equal(done.commentId, 55);
  assert.deepEqual(await watchCompletion(opts, p), done);
  assert.equal(emitted, 1);
  assert.equal(observations, 2);
});

test('invalid durable file fails closed rather than replacing evidence', (t) => {
  const { make, directory } = fixture(t);
  fs.writeFileSync(path.join(directory, 'runs.json'), 'broken');
  assert.throws(() => make().open({ projectSessionId }), check('E_STATE'));
  assert.equal(fs.readFileSync(path.join(directory, 'runs.json'), 'utf8'), 'broken');
});
