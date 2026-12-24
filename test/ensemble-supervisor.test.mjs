import { shadowMetrics } from '../src/silka/runs/shadow.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createPersistentRuns } from '../src/silka/persistent-runs.mjs';
import { parseDecision } from '../src/silka/runs/wake-store.mjs';

function fixture(t, runStore) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'coordinator-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  let clock = Date.now();
  const project = { projectSessionId: randomUUID(), name: 'Coordinator' };
  const reopen = () => createPersistentRuns({ directory, authorize: () => {}, actor: 'owner', runStore,
    now: () => new Date(clock).toISOString() });
  const runs = reopen();
  runs.setup({ projectSessionId: project.projectSessionId });
  const row = runs.openEnsemble(project, { name: project.name, workspace: 'test', purpose: 'check',
    originalRequest: 'check', doneWhen: 'verified', limits: 'local' });
  const post = text => runs.ensembleBoard(row, ['post', randomUUID(), 'note', text], { tree: [{ id: row.id }], remaining: 1 });
  return { row, runs, post, reopen, advance: ms => { clock += ms; } };
}
for (const backend of ['file','log']) {
  test(backend + ': late replies are fenced, subsequent messages stay queued and output commits once', t => {
    const { row, runs, post, reopen, advance } = fixture(t, backend);
    post('first');
    const first = runs.wakes.prepare(row).active;
    post('next');
    const second = runs.wakes.step(row, first, { fail: 'interrupted' }, 2).active;
    assert.deepEqual(second.messages, first.messages);
    assert.notEqual(second.operation, first.operation);
    assert.throws(() => runs.wakes.step(row, first, { sessionId: 'old' }, 2), /Stale/);
    advance(1001);
    runs.wakes.step(row, second, { sessionId: 'new' }, 2);
    const decision = { epoch: second.epoch, note: 'review', context: 'first complete', submit: 'a'.repeat(40) };
    runs.wakes.step(row, second, { decision }, 2);
    const done = reopen().wakes.step(row, second, { commit: true }, 2);
    assert.equal(done.cursor, first.end);
    assert.throws(() => runs.wakes.step(row, second, { commit: true }, 2), /Stale/);
    const next = runs.wakes.prepare(row).active;
    assert.deepEqual(next.messages.map(v => v.text), ['next']);
    assert.equal(runs.inbox({ runId: row.rootRunId }).items.filter(e => e.kind === 'verification-request').length, 1);
  });

  test(backend + ': retry exhaustion alerts once and never advances the cursor', t => {
    const { row, runs, post, reopen } = fixture(t, backend);
    post('unhandled');
    const first = runs.wakes.prepare(row).active;
    const state = runs.wakes.step(row, first, { fail: 'failed' }, 1);
    assert.equal(state.cursor, 0);
    assert.equal(reopen().wakes.prepare(row).blocked, 'failed');
    assert.equal(runs.wakes.prepare(row).active, undefined);
    assert.equal(runs.inbox({ runId: row.rootRunId }).items.filter(e => e.kind === 'needs-human').length, 1);
  });

  test(backend + ': no self-wake and no session while waiting for an alarm', t => {
    const { row, runs, post, advance } = fixture(t, backend);
    post('timer');
    const b = runs.wakes.prepare(row).active;
    runs.wakes.step(row, b, { sessionId: 'timer' }, 2);
    runs.wakes.step(row, b, { decision: { epoch: b.epoch, context: 'timer', note: 'no loop', wakeAt: new Date(0).toISOString() } }, 2);
    runs.wakes.step(row, b, { commit: true }, 2);
    assert.equal(runs.wakes.prepare(row).active, undefined);
    advance(60001);
    assert.deepEqual(runs.wakes.prepare(row).active.messages, []);
  });
}

test('only current structured results can request a review, never a verdict', () => {
  for (const value of ['bad', '{"epoch":1,"context":"old"}', '{"epoch":2,"context":"x","verified":true}',
    '{"epoch":2,"context":"x","submit":"HEAD"}']) assert.equal(parseDecision(value, 2), null);
  assert.equal(parseDecision('{"epoch":2,"context":"ready"}', 2).context, 'ready');
});

test('shadow decisions reject ambiguous, foreign and executable requests', () => {
  const route = { message: 1, request: true, reason: 'Separate access' };
  const parse = routes => parseDecision(JSON.stringify({ epoch: 1, context: 'ready', routes }), 1, 2);
  assert.ok(parse([route]));
  for (const routes of [[], [route,route], [{ ...route, message: 3 }], [{ ...route, request: 'yes' }],
    [{ ...route, reason: ' ' }], [{ ...route, command: 'execute' }]]) assert.equal(parse(routes), null);
});

for (const backend of ['file', 'log']) {
  test(backend + ': shadow outcomes commit once across restart and only linked grades count', t => {
    const { runs, row, post, reopen } = fixture(t, backend);
    post('first');
    post('second');
    const b = runs.wakes.prepare(row).active;
    runs.wakes.step(row, b, { sessionId: 'coordinator' }, 2);
    const decision = { epoch: b.epoch, context: 'ready', routes: [
      { message: 2, request: false, reason: 'Same scope' },
      { message: 1, request: true, reason: 'Independent audit' },
    ] };
    runs.wakes.step(row, b, { decision }, 2);
    const next = reopen();
    next.wakes.step(row, b, { commit: true }, 2);
    assert.throws(() => next.wakes.step(row, b, { commit: true }, 2), /Stale/);
    assert.equal(next.wakes.prepare(row).active, undefined);
    const views = next.inbox({ runId: row.rootRunId }).items;
    const denied = views.find(v => v.kind === 'child-denied');
    const local = views.find(v => v.kind === 'kept-local');
    assert.equal(denied.replyTo, b.messages[0].eventId);
    assert.equal(JSON.parse(denied.text).allowed, false);
    assert.equal(JSON.parse(denied.text).operation, b.operation);
    const g = { taskId: denied.replyTo, decisionId: denied.eventId, passed: false };
    const partial = shadowMetrics(views, [g]);
    assert.equal(partial.requestRate, 0.5);
    assert.equal(partial.local.passRate, null);
    assert.equal(partial.local.ungraded, 1);
    assert.equal(partial.difference, null);
    assert.equal(shadowMetrics(views, [g, { taskId: local.replyTo, decisionId: local.eventId, passed: true }]).difference, -1);
    assert.throws(() => shadowMetrics(views, [g,g]));
    assert.throws(() => shadowMetrics(views, [{ ...g, decisionId: local.eventId }]));
  });
}
