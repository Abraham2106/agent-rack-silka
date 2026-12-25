import { shadowMetrics } from '../src/silka/runs/shadow.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { createPersistentRuns } from '../src/silka/persistent-runs.mjs';
import { createAuthority } from '../src/silka/hub-authority.mjs';
import { startEnsembleSupervisor, wakeOnce } from '../src/silka/ensemble-supervisor.mjs';
import { parseDecision } from '../src/silka/runs/wake-store.mjs';

function fixture(t, runStore, destination) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'coordinator-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  let clock = Date.now();
  const project = { projectSessionId: randomUUID(), name: 'Coordinator' };
  const completionTarget = destination && { projectSessionId: project.projectSessionId, ...destination };
  const reopen = () => createPersistentRuns({ directory, authorize: () => {}, actor: 'owner', runStore, completionTarget,
    now: () => new Date(clock).toISOString() });
  const runs = reopen();
  runs.setup({ projectSessionId: project.projectSessionId });
  const row = runs.openEnsemble(project, { name: project.name, workspace: 'test', purpose: 'check',
    originalRequest: 'check', doneWhen: 'verified', limits: 'local' });
  const post = text => runs.ensembleBoard(row, ['post', randomUUID(), 'note', text], { tree: [{ id: row.id }], remaining: 1 });
  const events = kind => runs.inbox({ runId: row.rootRunId, limit: 100 }).items.filter(e => e.kind === kind);
  const halt = halted => runs.setHalted({ runId: row.rootRunId, halted });
  return { directory, project, row, runs, post, events, halt, reopen, advance: ms => { clock += ms; } };
}

/**
 * Real journal and budget ledger around a fake Rack: sessions only change when
 * the test says so, and Date is mocked so no test waits for a real deadline.
 */
function hub(t, { max = 2, maxAttempts = 3, timeoutMs = 5000, charter = {} } = {}) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coordinator-hub-'));
  const previous = process.env.SILKA_CONFIG_DIR;
  process.env.SILKA_CONFIG_DIR = dir;
  t.after(() => {
    process.env.SILKA_CONFIG_DIR = previous;
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  const project = { projectSessionId: randomUUID(), name: 'Hub' };
  const runs = createPersistentRuns({ directory: path.join(dir, 'persistent-runs'), authorize: () => {}, actor: 'owner' });
  runs.setup({ projectSessionId: project.projectSessionId });
  const row = runs.openEnsemble(project, { name: project.name, workspace: 'test', purpose: 'check',
    originalRequest: 'check', doneWhen: 'verified', limits: 'local', ...charter });
  fs.mkdirSync(path.join(dir, 'delegation/shared'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'delegation/shared/projects.json'),
    JSON.stringify({ projects: [{ id: row.projectSessionId, origin: 'silka-ensemble', root: dir }] }));
  const grant = { id: row.id, project: row.projectSessionId, agent: 'codex', mode: 'read-only', maxTurns: 50,
    expiresAt: new Date(Date.now() + 86400000).toISOString(), coordinator: { maxAttempts, timeoutMs } };
  const guard = createAuthority(path.join(dir, 'authority'), [grant]);
  const receipts = path.join(dir, 'launch-receipts/authority');
  fs.mkdirSync(receipts, { recursive: true });
  const sessions = new Map();
  const cancelled = [];
  const launches = [];
  const rack = { error: null };
  const open = (status, live = status === 'running') => {
    const session = { id: randomUUID(), status, live, controller: { isProcessLive: () => session.live },
      getInfo: () => ({ status: session.status, summary: session.summary }) };
    sessions.set(session.id, session);
    return session;
  };
  const launch = { async handler(payload) {
    launches.push(payload);
    if (rack.error) throw Error(rack.error);
    if ([...sessions.values()].filter(s => s.status === 'running' || s.live).length >= max) {
      throw Error(`Maximum concurrent sessions limit (${max}) reached.`);
    }
    fs.writeFileSync(path.join(receipts, payload.operation + '.json'), JSON.stringify({ version: 1, sessionId: open('running').id }));
  } };
  const ctx = { config: { security: { maxConcurrentSessions: max } }, sessionManager: {
    listSessions: () => [...sessions.values()],
    getSession: id => sessions.get(id),
    cancelSession: id => { cancelled.push(id); Object.assign(sessions.get(id), { status: 'cancelled', live: false }); },
  } };
  const authority = { runs, guard, launch, grants: [grant], ensemble: () => row };
  const state = () => runs.wakes.prepare(row);
  return { dir, row, runs, ctx, authority, sessions, cancelled, launches, rack, open, state,
    pass: () => wakeOnce(ctx, authority, grant, () => {}),
    turns: () => guard.budget(grant).tree[0].turns,
    post: text => runs.send({ runId: row.rootRunId, text }),
    halt: halted => runs.setHalted({ runId: row.rootRunId, halted }),
    /** Ends the bound session with this decision, or with this exact text. */
    finish(answer) {
      const active = state().active;
      Object.assign(sessions.get(active.sessionId), { status: 'completed', live: false, result: { exitCode: 0 },
        summary: typeof answer === 'string' ? answer : JSON.stringify({ epoch: active.epoch, context: 'done', ...answer }) });
    },
    /** The data line of a launched prompt. */
    data: payload => JSON.parse(payload.prompt.split('\n').find(line => line.startsWith('{"epoch":'))),
  };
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

for (const backend of ['file', 'log']) {
  test(backend + ': a halt releases the range without blocking and a resume delivers it again', t => {
    const { row, runs, post, events, halt } = fixture(t, backend);
    post('work');
    const b = runs.wakes.prepare(row).active;
    runs.wakes.step(row, b, { sessionId: 'old' }, 1);
    halt(true);
    const state = runs.wakes.step(row, b, { fail: 'E_HALTED' }, 1);
    assert.equal(state.blocked, undefined);
    assert.equal(state.active, undefined);
    assert.equal(state.cursor, 0);
    assert.equal(events('needs-human').length, 0);
    assert.equal(runs.wakes.prepare(row).active, undefined);
    halt(false);
    const next = runs.wakes.prepare(row).active;
    assert.equal(next.messages[0].text, 'work');
    assert.equal(next.attempt, 1);
    assert.throws(() => runs.wakes.step(row, b, { sessionId: 'late' }, 1), /Stale/);
  });

  test(backend + ': a settled decision survives a halt and commits after it', t => {
    const { row, runs, post, events, halt } = fixture(t, backend);
    post('work');
    const b = runs.wakes.prepare(row).active;
    runs.wakes.step(row, b, { sessionId: 'worker' }, 1);
    runs.wakes.step(row, b, { decision: { epoch: b.epoch, context: 'kept', note: 'paid for' } }, 1);
    halt(true);
    assert.equal(runs.wakes.step(row, b, { fail: 'E_HALTED' }, 1).active?.decision.context, 'kept');
    halt(false);
    assert.equal(runs.wakes.step(row, b, { commit: true }, 1).context, 'kept');
    assert.equal(events('note').filter(e => e.source === 'coordinator').length, 1);
  });

  test(backend + ': unblock retries the same range with fresh attempts and records one event', t => {
    const { row, runs, post, events, reopen, advance } = fixture(t, backend);
    assert.equal(runs.wakes.unblock(row).blocked, undefined);
    post('work');
    const first = runs.wakes.prepare(row).active;
    const second = runs.wakes.step(row, first, { fail: 'timeout' }, 2).active;
    assert.equal(runs.wakes.step(row, second, { fail: 'E_BUDGET_EXHAUSTED' }, 2).blocked, 'E_BUDGET_EXHAUSTED');
    const state = reopen().wakes.unblock(row);
    assert.equal(state.blocked, undefined);
    assert.equal(state.cursor, 0);
    runs.wakes.unblock(row);
    assert.deepEqual(events('unblocked').map(e => [e.source, e.text]), [['coordinator', 'E_BUDGET_EXHAUSTED']]);
    advance(1);
    const next = runs.wakes.prepare(row).active;
    assert.equal(next.attempt, 1);
    assert.equal(next.from, first.from);
    assert.deepEqual(next.messages, first.messages);
  });

  test(backend + ': a message that arrives first does not cancel a pending alarm', t => {
    const { row, runs, post, advance } = fixture(t, backend);
    const decide = (b, decision) => {
      runs.wakes.step(row, b, { sessionId: 'worker' }, 1);
      runs.wakes.step(row, b, { decision: { epoch: b.epoch, context: 'ready', ...decision } }, 1);
      return runs.wakes.step(row, b, { commit: true }, 1);
    };
    const soon = new Date(Date.now() + 600000).toISOString();
    post('first');
    decide(runs.wakes.prepare(row).active, { wakeAt: soon });
    post('second');
    assert.equal(decide(runs.wakes.prepare(row).active, {}).wakeAt, Date.parse(soon));
    post('third');
    const later = new Date(Date.now() + 1200000).toISOString();
    assert.equal(decide(runs.wakes.prepare(row).active, { wakeAt: later }).wakeAt, Date.parse(later));
    advance(600001);
    assert.equal(runs.wakes.prepare(row).active, undefined);
    advance(660000); // The fixture clock starts a little before the alarms were computed.
    const fired = runs.wakes.prepare(row);
    assert.deepEqual(fired.active.messages, []);
    assert.equal(fired.wakeAt, undefined);
  });

  test(backend + ': an alarm that fired into a blocked or halted turn fires again', t => {
    const { row, runs, post, halt, advance } = fixture(t, backend);
    post('timer');
    const b = runs.wakes.prepare(row).active;
    runs.wakes.step(row, b, { sessionId: 'timer' }, 1);
    runs.wakes.step(row, b, { decision: { epoch: b.epoch, context: 'timer', wakeAt: new Date(0).toISOString() } }, 1);
    runs.wakes.step(row, b, { commit: true }, 1);
    advance(60001);
    // An alarm has no messages to deliver again, so dropping it would lose the wake.
    const fired = runs.wakes.prepare(row).active;
    assert.equal(runs.wakes.step(row, fired, { fail: 'failed' }, 1).blocked, 'failed');
    runs.wakes.unblock(row);
    const again = runs.wakes.prepare(row).active;
    assert.deepEqual(again.messages, []);
    halt(true);
    assert.equal(runs.wakes.step(row, again, { fail: 'E_HALTED' }, 1).wakeAt, again.alarm);
  });

  test(backend + ': needs-human is queued for the completion destination once per block', t => {
    const { row, runs, post, events } = fixture(t, backend, { repo: 'example/repo', pr: 7, wakeOnMessages: true });
    const queued = () => {
      const alerts = new Set(events('needs-human').map(e => e.eventId));
      return runs.followups().targets.filter(f => alerts.has(f.eventId)).length;
    };
    post('work');
    runs.wakes.step(row, runs.wakes.prepare(row).active, { fail: 'failed' }, 1);
    assert.equal(events('needs-human').length, 1);
    assert.equal(queued(), 1);
    runs.wakes.prepare(row);
    assert.equal(queued(), 1);
    runs.wakes.unblock(row);
    runs.wakes.step(row, runs.wakes.prepare(row).active, { fail: 'failed' }, 1);
    assert.equal(queued(), 2);
  });
}

test('a halted hub stops the session, keeps the attempt and continues after resume', async t => {
  const h = hub(t, { maxAttempts: 1 });
  h.post('work');
  await h.pass();
  h.halt(true);
  await h.pass();
  assert.equal(h.cancelled.length, 1);
  assert.equal(h.state().blocked, undefined);
  h.halt(false);
  await h.pass();
  assert.equal(h.launches.length, 2);
  assert.equal(h.data(h.launches[1]).messages[0].text, 'work');
  h.finish({ context: 'settled' });
  await h.pass();
  h.halt(true);
  await h.pass();
  assert.equal(h.state().active.decision.context, 'settled');
  h.halt(false);
  await h.pass();
  assert.equal(h.state().context, 'settled');
  assert.equal(h.launches.length, 2);
});

test('a full hub defers the wake without a turn, an attempt or the batch timeout', async t => {
  const h = hub(t, { max: 2, maxAttempts: 1, timeoutMs: 1000 });
  const busy = h.open('running');
  const dying = h.open('cancelled', true); // Settled, but its process still holds a slot.
  h.post('work');
  const operation = h.state().active.operation;
  for (let i = 0; i < 5; i++) {
    await h.pass();
    t.mock.timers.tick(5000);
  }
  assert.equal(h.launches.length, 0);
  assert.equal(h.turns(), 0);
  assert.equal(h.state().active.attempt, 1);
  dying.live = false;
  await h.pass();
  assert.equal(h.launches.length, 1);
  assert.equal(h.launches[0].operation, operation);
  assert.equal(h.turns(), 1);
  await h.pass();
  assert.equal(h.cancelled.length, 0, 'the timeout starts with the session, not with the wait');
  assert.equal(busy.status, 'running');
});

test('a launch that throws retries the same operation with backoff and one charge', async t => {
  const h = hub(t, { maxAttempts: 1, timeoutMs: 1000 });
  h.rack.error = 'temporary';
  h.post('work');
  await h.pass();
  await h.pass();
  assert.equal(h.launches.length, 1, 'the second pass is inside the backoff');
  for (let i = 0; i < 3; i++) {
    t.mock.timers.tick(30000);
    await h.pass();
  }
  h.rack.error = null;
  t.mock.timers.tick(30000);
  await h.pass();
  assert.equal(h.launches.length, 5);
  assert.equal(new Set(h.launches.map(l => l.operation)).size, 1);
  assert.equal(h.turns(), 1);
  assert.equal(h.state().active.attempt, 1);
  assert.ok(h.state().active.sessionId);
});

test('a launch that never works still ends in an operator alert', async t => {
  const h = hub(t, { maxAttempts: 1 });
  h.rack.error = 'permanent';
  h.post('work');
  for (let i = 0; i < 40; i++) {
    await h.pass();
    t.mock.timers.tick(30000);
  }
  assert.equal(h.state().blocked, 'launch-failed');
  assert.equal(h.turns(), 1);
});

const escaped = payload => JSON.stringify(payload.prompt).length;

test('a batch is bounded by prompt size and the rest stays pending', async t => {
  const h = hub(t);
  const sent = Array.from({ length: 12 }, (_, i) => i + ' ' + '"quoted"\\\n'.repeat(250));
  for (const text of sent) h.post(text);
  const seen = [];
  while (seen.length < sent.length) {
    const before = seen.length;
    await h.pass();
    const payload = h.launches.at(-1);
    assert.ok(escaped(payload) < 24000, 'escaped prompt has ' + escaped(payload));
    seen.push(...h.data(payload).messages.map(m => m.text));
    assert.ok(seen.length > before);
    h.finish({});
    await h.pass();
    await h.pass();
  }
  assert.deepEqual(seen, sent);
  assert.ok(h.launches.length > 1);
});

test('one oversized message is truncated with a marker and its event id', async t => {
  const h = hub(t);
  const text = '"'.repeat(12000);
  const { eventId } = h.post(text);
  h.post('next');
  await h.pass();
  assert.ok(escaped(h.launches[0]) < 24000, 'escaped prompt has ' + escaped(h.launches[0]));
  const { messages } = h.data(h.launches[0]);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].eventId, eventId);
  assert.match(messages[0].text, new RegExp('^"+ \\[truncated: \\d+ of 12000 characters shown; full text in event ' + eventId + '\\]$'));
  assert.equal(h.runs.inbox({ runId: h.row.rootRunId }).items.find(e => e.eventId === eventId).text, text);
  h.finish({});
  await h.pass();
  await h.pass();
  await h.pass();
  assert.deepEqual(h.data(h.launches[1]).messages.map(m => m.text), ['next']);
});

test('long charter copies are truncated in the prompt and never in the store', async t => {
  const charter = { originalRequest: 'r"'.repeat(8000), purpose: 'p'.repeat(3000), doneWhen: 'd'.repeat(3000), limits: 'l'.repeat(3000) };
  const h = hub(t, { charter });
  h.post('first');
  await h.pass();
  // The largest context a decision can carry: almost every character needs an escape.
  h.finish({ context: '"'.repeat(4900) });
  await h.pass();
  await h.pass();
  h.post('second');
  await h.pass();
  for (const payload of h.launches) {
    assert.ok(escaped(payload) < 24000, 'escaped prompt has ' + escaped(payload));
    assert.match(h.data(payload).charter.originalRequest, /\[truncated: \d+ of 16000 characters shown; full text in the stored charter\]$/);
  }
  assert.equal(h.launches.length, 2);
  assert.equal(h.data(h.launches[1]).context.length, 4900);
  assert.equal(h.data(h.launches[1]).messages[0].text, 'second');
  assert.equal(h.runs.findEnsemble(h.row.projectSessionId).charter.originalRequest, charter.originalRequest);
});

test('the prompt stays under the bound when every part needs escaping', async t => {
  const quotes = n => '"'.repeat(n);
  const h = hub(t, { charter: { originalRequest: quotes(16000), purpose: quotes(3000), doneWhen: quotes(3000), limits: quotes(3000) } });
  h.post('first');
  await h.pass();
  h.finish({ context: quotes(4900), wakeAt: new Date(Date.now() + 600000).toISOString() });
  await h.pass();
  await h.pass();
  const { eventId } = h.post(quotes(12000));
  await h.pass();
  assert.equal(h.launches.length, 2);
  for (const payload of h.launches) assert.ok(escaped(payload) < 24000, 'escaped prompt has ' + escaped(payload));
  assert.equal(h.data(h.launches[1]).messages[0].eventId, eventId);
  assert.match(h.data(h.launches[1]).messages[0].text, /\[truncated: /);
});

test('the prompt names a pending alarm and an alarm that fired', async t => {
  const h = hub(t);
  h.post('first');
  await h.pass();
  assert.equal(h.data(h.launches[0]).pendingAlarm, undefined);
  const wakeAt = new Date(Date.now() + 600000).toISOString();
  h.finish({ wakeAt });
  await h.pass();
  await h.pass();
  h.post('second');
  await h.pass();
  assert.equal(h.data(h.launches[1]).pendingAlarm, wakeAt);
  h.finish({});
  await h.pass();
  await h.pass();
  t.mock.timers.tick(600001);
  await h.pass();
  assert.deepEqual(h.data(h.launches[2]).messages, []);
  assert.equal(h.data(h.launches[2]).firedAlarm, wakeAt);
});

test('one surrounding fence and null optional fields are accepted, prose is not', () => {
  const body = '{"epoch":2,"context":"ready","note":null,"submit":null,"wakeAt":null,"routes":null}';
  for (const value of [body, '```json\n' + body + '\n```', '```\n' + body + '\n```\n', '```json\r\n' + body + '\r\n```']) {
    assert.deepEqual(parseDecision(value, 2), { epoch: 2, context: 'ready' });
  }
  const inner = JSON.stringify({ epoch: 2, context: 'uses ```js fences``` inside' });
  assert.equal(parseDecision('```json\n' + inner + '\n```', 2).context, 'uses ```js fences``` inside');
  for (const value of ['Here it is:\n```json\n' + body + '\n```', '```json\n' + body + '\n```\nDone.',
    '```json\n```json\n' + body + '\n```\n```', '```json\n' + body + '\n```\n```json\n' + body + '\n```', '```json\n' + body,
    'Sure! ' + body, '```json\n{"epoch":1,"context":"old"}\n```', '{"epoch":2,"context":null}',
    '{"epoch":2,"context":"x","verified":null}', '```json\n{"epoch":2,"context":"token=abcdef"}\n```', 'null', '[]']) {
    assert.equal(parseDecision(value, 2), null, value);
  }
});

test('a rejected decision is recorded with its reason and explained to the next attempt', async t => {
  const h = hub(t, { maxAttempts: 3 });
  h.post('work');
  await h.pass();
  assert.equal(h.data(h.launches[0]).rejected, undefined);
  h.finish({ verified: true });
  await h.pass();
  assert.deepEqual(h.state().history.map(x => [x.result, x.reason]), [['invalid-decision', 'unknown field "verified"']]);
  t.mock.timers.tick(1001);
  await h.pass();
  assert.equal(h.data(h.launches[1]).rejected, 'unknown field "verified"');
  h.finish('I finished the review.');
  await h.pass();
  t.mock.timers.tick(2001);
  await h.pass();
  assert.equal(h.data(h.launches[2]).rejected, 'the answer is not a single JSON object');
  h.finish({});
  await h.pass();
  await h.pass();
  h.post('more');
  await h.pass();
  assert.equal(h.data(h.launches[3]).rejected, undefined);
});

test('a turn that finished is read even when the pass comes after its deadline', async t => {
  const h = hub(t, { maxAttempts: 1, timeoutMs: 1000 });
  h.post('work');
  await h.pass();
  h.finish({ context: 'in time' });
  t.mock.timers.tick(3600000);
  await h.pass();
  await h.pass();
  assert.equal(h.state().context, 'in time');
  h.post('slow');
  await h.pass();
  t.mock.timers.tick(1000);
  await h.pass();
  assert.equal(h.cancelled.length, 1);
  assert.equal(h.state().blocked, 'timeout');
});

test('one configuration directory has one coordinator and a dead owner is replaced', async t => {
  const h = hub(t);
  t.mock.timers.reset();
  const url = new URL('../src/silka/ensemble-supervisor.mjs', import.meta.url).href;
  const other = spawn(process.execPath, ['--input-type=module', '-e',
    `import { startEnsembleSupervisor } from ${JSON.stringify(url)};
     startEnsembleSupervisor({}, { grants: [{ coordinator: {} }], runs: { findEnsemble: () => null } });
     console.log('started'); setTimeout(() => {}, 60000);`], { env: process.env, stdio: ['ignore', 'pipe', 'ignore'] });
  t.after(() => other.kill());
  await once(other.stdout, 'data');
  let second;
  t.after(() => second?.());
  assert.throws(() => { second = startEnsembleSupervisor(h.ctx, h.authority); },
    new RegExp('hub \\(pid ' + other.pid + '\\) already coordinates'));
  // rack-host starts the coordinator after it listens: the error has to end that process too.
  const listening = spawnSync(process.execPath, ['--input-type=module', '-e',
    `import http from 'node:http';
     import { startEnsembleSupervisor } from ${JSON.stringify(url)};
     await new Promise(resolve => http.createServer().listen(0, '127.0.0.1', resolve));
     startEnsembleSupervisor({}, { grants: [{ coordinator: {} }] });`], { env: process.env, encoding: 'utf8', timeout: 30000 });
  assert.equal(listening.status, 1);
  assert.match(listening.stderr, /already coordinates/);
  other.kill();
  await once(other, 'exit');
  const lease = path.join(h.dir, 'hub-coordinator.owner.json');
  const stop = startEnsembleSupervisor(h.ctx, h.authority);
  assert.equal(JSON.parse(fs.readFileSync(lease, 'utf8')).pid, process.pid);
  stop();
  for (let i = 0; i < 50 && fs.existsSync(lease); i++) await delay(20);
  assert.equal(fs.existsSync(lease), false);
});

test('the end of a turn is looked at once, not at the next second', async t => {
  const h = hub(t);
  t.mock.timers.reset();
  let end;
  const manager = Object.assign(h.ctx.sessionManager, { runPromises: new Map(), trackRun(session) { this.runPromises.set(session.id, new Promise(resolve => { end = resolve; })); } });
  let looks = 0;
  const { runs } = h.authority;
  const stop = startEnsembleSupervisor(h.ctx, { ...h.authority, grants: h.authority.grants, runs: { ...runs, findEnsemble: id => { looks++; return runs.findEnsemble(id); } } });
  t.after(stop);
  manager.trackRun({ id: 'one' });
  const next = async () => { const from = looks, start = performance.now(); while (looks === from && performance.now() - start < 5000) await delay(5); return performance.now() - start; };
  await next();
  await delay(100);
  end();
  assert.ok(await next() < 600);
});

test('child boards requested by command are counted apart from graded decisions', t => {
  const { directory, project, row, runs, post } = fixture(t, 'file');
  post('task');
  const b = runs.wakes.prepare(row).active;
  runs.wakes.step(row, b, { sessionId: 'coordinator' }, 1);
  runs.wakes.step(row, b, { decision: { epoch: b.epoch, context: 'ready',
    routes: [{ message: 1, request: false, reason: 'Same scope' }] } }, 1);
  runs.wakes.step(row, b, { commit: true }, 1);
  const views = () => runs.inbox({ runId: row.rootRunId }).items;
  const before = shadowMetrics(views(), []);
  runs.ensembleBoard(row, ['spawn', 'audit', 'Audit the release', '--board', 'new'], { tree: [{ id: row.id }], remaining: 1 });
  assert.deepEqual(shadowMetrics(views(), []), { ...before, commandRequests: 1 });
  assert.equal(before.commandRequests, 0);
  const report = spawnSync(process.execPath, ['scripts/shadow-report.mjs', directory, project.projectSessionId], { encoding: 'utf8' });
  assert.equal(report.status, 0, report.stderr);
  const { metrics, decisions, commandRequests } = JSON.parse(report.stdout);
  assert.equal(metrics.commandRequests, 1);
  assert.equal(decisions.length, 1);
  assert.match(commandRequests[0].text, /^Audit the release/);
});

test('an account out of usage is a wait, not a failed attempt', async t => {
  const h = hub(t, { maxAttempts: 1 });
  h.post('work');
  await h.pass();
  await h.pass();
  const { messages } = h.state().active;
  const run = summary => Object.assign(h.sessions.get(h.state().active.sessionId), { status: 'completed', live: false, result: { exitCode: 1 }, summary });
  for (const [i, minutes] of [5, 10, 20, 40, 60, 60].entries()) {
    run("You've hit your 5-hour limit · resets 1:10pm (America/Chicago)");
    await h.pass();
    assert.match(h.runs.wakes.state(h.row), /^out of usage, next try at /);
    t.mock.timers.tick(minutes * 60000 - 1000);
    await h.pass();
    assert.equal(h.launches.length, i + 1, 'nothing starts before its time');
    t.mock.timers.tick(1000);
    await h.pass();
    await h.pass();
    assert.deepEqual([h.launches.length, h.turns()], [i + 2, i + 2], 'every try is one new charged turn');
  }
  assert.equal(h.runs.wakes.state(h.row), 'active');
  assert.deepEqual([h.state().active.attempt, h.state().active.messages], [1, messages]);

  run('Execution completed with exit code 1. Executed 0 tool calls.\n\nProcess stderr:\n> plan\nError: Too Many Requests');
  await h.pass();
  h.runs.wakes.unblock(h.row);
  await h.pass();
  await h.pass();
  assert.equal(h.launches.length, 8, 'the operator can end the wait');
  h.finish({});
  await h.pass();
  await h.pass();
  assert.deepEqual([h.state().blocked, h.state().active, h.state().context], [undefined, undefined, 'done']);

  h.post('more');
  await h.pass();
  await h.pass();
  run('The module handles a full queue.\nIt says so when the rate limit is reached.');
  await h.pass();
  assert.equal(h.state().blocked, 'failed', 'words in a longer answer are not the reason');
});
