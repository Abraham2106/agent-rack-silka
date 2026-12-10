// CONNECTORS slice (MISSION §7.9): a universal connector interface over the
// existing followup + claim machinery. GitHub becomes connector #1 behind the
// interface (wrapping githubCompletionPublisher unchanged); a generic
// WebhookConnector with an injectable transport proves a second destination
// end to end through runFollowupPass without touching publish logic.
// All transports are fakes/stubs; no real GitHub or network calls.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createPersistentRuns } from '../src/silka/persistent-runs.mjs';
import { completionTarget, runFollowupPass } from '../src/silka/run-followup.mjs';
import { watchCompletion } from '../src/silka/project-completion.mjs';
import { createConnectorRegistry } from '../src/silka/connectors.mjs';
import { TELEMETRY_EVENT_NAMES, createMemoryTelemetrySink } from '../src/silka/telemetry.mjs';

const projectSessionId = '00000000-0000-4000-8000-000000000001';
const sessionId = '00000000-0000-4000-8000-000000000002';
const FIXED_TS = '2026-01-01T00:00:00.000Z';
const fixedNow = () => FIXED_TS;
const uuid2 = '00000000-0000-4000-8000-000000000004';

function tmp(t, prefix) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

// Persistent-runs fixture holding ONE wakeOnMessages row (a Dot message),
// the simplest end-to-end followup row through runFollowupPass.
function messageFixture(t, target) {
  const directory = tmp(t, 'silka-connectors-');
  const delivery = path.join(directory, 'delivery');
  const make = (completionTargetArg = target) => createPersistentRuns({
    directory, completionTarget: completionTargetArg, actor: 'fixture', authorize: () => {},
  });
  const { runId } = make().open({ projectSessionId });
  const { eventId } = make().send({ runId, to: 'dot', text: 'a question for dot' });
  return {
    directory, delivery, make, runId, eventId,
    call: (name, args) => (name === 'silka_run_followups' ? make().followups(args) : make().observe(args)),
  };
}

const webhookTarget = () => ({
  projectSessionId, repo: 'fixture/repo', pr: 5, wakeOnMessages: true,
  connector: 'webhook', connectorOptions: { url: 'https://hooks.example.com/incoming' },
});

test('T1: registry github adapter delegates to the real publisher semantics', async (t) => {
  const directory = tmp(t, 'silka-conn-gh-');
  const calls = [];
  let postedBody;
  const exec = async (file, args) => {
    calls.push([file, ...args]);
    if (args.at(-1) === 'user') return { stdout: '{"login":"owner"}' };
    if (args.includes('POST')) {
      // Body travels via -F body=@<tempfile> (never argv); read it like gh.
      const spec = args.at(-1);
      postedBody = spec.startsWith('body=@')
        ? fs.readFileSync(spec.slice('body=@'.length), 'utf8')
        : spec.slice('body='.length);
      return { stdout: '{"id":37}' };
    }
    if (args.join(' ').includes('pulls/')) {
      return { stdout: JSON.stringify({ number: 7, state: 'open', base: { repo: { full_name: 'owner/repo' } } }) };
    }
    return { stdout: JSON.stringify([[{ id: 99, body: 'other', user: { login: 'owner' } },
      { id: 37, body: postedBody, user: { login: 'Owner' } }]]) };
  };
  const registry = createConnectorRegistry({
    github: { exec, deliveryDirectory: path.join(directory, 'gh-delivery') },
  });
  assert.deepEqual(registry.list().map((c) => c.id), ['github']);
  assert.throws(() => registry.get('nosuch'), { code: 'E_CONNECTOR_UNKNOWN' });

  const bound = registry.get('github', { repo: 'owner/repo', pr: 7, connector: 'github' });
  assert.equal(bound.id, 'github');
  assert.deepEqual([...bound.capabilities], ['deliver', 'find', 'checkTarget']);
  await bound.checkTarget();

  const signal = 'silka:completed ' + uuid2;
  assert.equal(await bound.deliver(signal, { mayPost: true }), 37);
  assert.equal(postedBody, signal);
  assert.equal(calls.filter((c) => c.includes('POST')).length, 1);
  // Shared claim: replay returns the durable receipt without a second POST.
  assert.equal(await bound.deliver(signal, { mayPost: false }), 37);
  assert.equal(calls.filter((c) => c.includes('POST')).length, 1);
  // Exact-body + authenticated-sender find semantics are the publisher's own.
  assert.equal(await bound.find(signal), 37);

  // The resolved connector drives watchCompletion exactly like a publisher.
  const stateFile = path.join(directory, 'state.json');
  const opts = {
    projectSessionId, sessionId, turn: 1, repo: 'owner/repo', pr: 7,
    stateFile, timeoutMs: 1000,
  };
  const status = async () => ({ sessionId, turn: 1, status: 'completed' });
  const postsBefore = calls.filter((c) => c.includes('POST')).length;
  const result = await watchCompletion(opts, { status, connector: bound });
  assert.equal(result.commentId, 37);
  assert.equal(calls.filter((c) => c.includes('POST')).length, postsBefore + 1);
  assert.deepEqual(await watchCompletion(opts, { status, connector: bound }), result);
  assert.equal(calls.filter((c) => c.includes('POST')).length, postsBefore + 1);
});

test('T2: webhook connector delivers end to end through runFollowupPass exactly once', async (t) => {
  const target = webhookTarget();
  const fx = messageFixture(t, target);
  const sink = createMemoryTelemetrySink();
  const sends = [];
  const registry = createConnectorRegistry({
    webhook: {
      send: async (payload) => { sends.push(payload); return { id: 501 }; },
      deliveryDirectory: path.join(fx.directory, 'webhook-delivery'),
      telemetry: sink, now: fixedNow,
    },
  });
  assert.deepEqual(registry.list().map((c) => c.id), ['webhook']);
  const pass = () => runFollowupPass({ target, directory: fx.delivery, call: fx.call, connectorRegistry: registry });

  // The followups listing reports the destination connector id (additive),
  // but never the webhook URL (operator plumbing stays out of agent surfaces).
  const listing = fx.make().followups();
  assert.equal(listing.target.connector, 'webhook');
  assert.equal(listing.targets[0].connector, 'webhook');
  assert.ok(!('connectorOptions' in listing.target));

  const first = await pass();
  assert.equal(first.length, 1);
  assert.equal(first[0].state, 'sent');
  assert.equal(first[0].commentId, 501);
  assert.equal(first[0].connector, 'webhook');
  assert.equal(sends.length, 1);
  assert.deepEqual(sends[0], { signal: 'silka:message ' + fx.eventId, eventId: fx.eventId, kind: 'message' });

  const second = await pass();
  assert.equal(second[0].state, 'sent');
  assert.equal(second[0].commentId, 501);
  assert.equal(sends.length, 1, 'sent short-circuit: second pass must not send again');

  // Connector telemetry: ids + outcome only, no URL, no payload bodies.
  const connectorEvents = sink.events.filter((e) => e.name.startsWith('connector.'));
  assert.deepEqual(connectorEvents.map((e) => e.name), ['connector.deliver_attempted', 'connector.posted']);
  for (const e of connectorEvents) {
    assert.equal(e.attributes.connector, 'webhook');
    assert.equal(e.eventId, fx.eventId);
    assert.ok(TELEMETRY_EVENT_NAMES.includes(e.name));
  }
  const serialized = JSON.stringify(sink.events);
  assert.ok(!serialized.includes('hooks.example.com'));
  assert.ok(!serialized.includes('a question for dot'));
});

test('T3: two racing passes over one webhook row send exactly once; loser resolves sent', async (t) => {
  const target = webhookTarget();
  const fx = messageFixture(t, target);
  let sends = 0;
  const registry = createConnectorRegistry({
    webhook: {
      send: async () => { sends++; await new Promise((r) => setTimeout(r, 80)); return { id: 601 }; },
      deliveryDirectory: path.join(fx.directory, 'webhook-delivery'),
    },
  });
  const pass = () => runFollowupPass({ target, directory: fx.delivery, call: fx.call, connectorRegistry: registry });
  const [a, b] = await Promise.all([pass(), pass()]);
  assert.equal(sends, 1);
  assert.equal(a[0].state, 'sent');
  assert.equal(b[0].state, 'sent');
  assert.equal(a[0].commentId, 601);
  assert.equal(b[0].commentId, 601);
});

test('T4: a deliver-only connector refuses an ambiguous prior claim (fail closed, zero new sends)', async (t) => {
  const target = { ...webhookTarget(), connector: 'deliver-only' };
  const fx = messageFixture(t, target);
  let sends = 0;
  // First pass: remote accepts, response is lost (deliver throws after recording).
  const first = {
    id: 'deliver-only', capabilities: ['deliver'],
    checkTarget: async () => {},
    deliver: async () => { sends++; throw new Error('lost response after accept'); },
  };
  const pass1 = () => runFollowupPass({
    target, directory: fx.delivery, call: fx.call,
    connectorRegistry: createConnectorRegistry({ connectors: [first] }),
  });
  const r1 = await pass1();
  assert.equal(r1[0].state, 'unresolved');
  assert.equal(sends, 1);

  // Recovery pass: the SAME deliver-only shape would blindly succeed if called.
  // The capability gate must refuse before deliver: ambiguous claim + no find.
  const second = {
    id: 'deliver-only', capabilities: ['deliver'],
    checkTarget: async () => {},
    deliver: async () => { sends++; return 900; },
  };
  const r2 = await runFollowupPass({
    target, directory: fx.delivery, call: fx.call,
    connectorRegistry: createConnectorRegistry({ connectors: [second] }),
  });
  assert.equal(r2[0].state, 'unresolved');
  assert.equal(r2[0].code, 'E_CONNECTOR_CAPABILITY');
  assert.equal(sends, 1, 'recovery pass must make zero sends');

  // Resolve-time matrix: a find-only connector cannot deliver at all.
  const finder = { id: 'finder', capabilities: ['find'], find: async () => 1 };
  const r3 = await runFollowupPass({
    target: { ...target, connector: 'finder' }, directory: fx.delivery,
    call: (name, args) => (name === 'silka_run_followups'
      ? { target: { ...fx.make().followups().target, connector: 'finder' },
        targets: fx.make().followups().targets }
      : fx.make().observe(args)),
    connectorRegistry: createConnectorRegistry({ connectors: [finder] }),
  });
  assert.equal(r3[0].state, 'unresolved');
  assert.equal(r3[0].code, 'E_CONNECTOR_CAPABILITY');
});

test('T5: runCompletion config compat — defaults, unknown connector, webhook URL rules', () => {
  const old = { projectSessionId, repo: 'Owner/Repo', pr: 3, wakeOnMessages: true };
  const parsed = completionTarget(old);
  // Byte-compatible semantics for old profiles: same normalized old fields,
  // plus the connector default.
  assert.deepEqual(parsed, {
    projectSessionId, repo: 'owner/repo', pr: 3, wakeOnMessages: true,
    connector: 'github', connectorOptions: {},
  });
  assert.deepEqual(completionTarget({ projectSessionId, repo: 'owner/repo', pr: 3 }), {
    projectSessionId, repo: 'owner/repo', pr: 3, wakeOnMessages: false,
    connector: 'github', connectorOptions: {},
  });

  const hook = completionTarget({
    ...old, connector: 'webhook', connectorOptions: { url: 'https://hooks.example.com/incoming' },
  });
  assert.equal(hook.connector, 'webhook');
  assert.deepEqual(hook.connectorOptions, { url: 'https://hooks.example.com/incoming' });
  // Idempotent re-parse of a normalized target.
  assert.deepEqual(completionTarget(hook), hook);

  assert.throws(() => completionTarget({ ...old, connector: 'chat' }), { code: 'E_INPUT' });
  assert.throws(() => completionTarget({ ...old, connector: 'WEBHOOK' }), { code: 'E_INPUT' });
  // Webhook URL: https, or http only to localhost; userinfo (stored credentials) rejected.
  assert.throws(() => completionTarget({
    ...old, connector: 'webhook', connectorOptions: { url: 'http://hooks.example.com/incoming' },
  }), { code: 'E_INPUT' });
  assert.equal(completionTarget({
    ...old, connector: 'webhook', connectorOptions: { url: 'http://localhost:8787/incoming' },
  }).connectorOptions.url, 'http://localhost:8787/incoming');
  assert.equal(completionTarget({
    ...old, connector: 'webhook', connectorOptions: { url: 'http://127.0.0.1:8787/incoming' },
  }).connector, 'webhook');
  assert.throws(() => completionTarget({
    ...old, connector: 'webhook', connectorOptions: { url: 'https://user:pass@hooks.example.com/incoming' },
  }), { code: 'E_INPUT' });
  assert.throws(() => completionTarget({ ...old, connector: 'webhook', connectorOptions: {} }), { code: 'E_INPUT' });
  assert.throws(() => completionTarget({ ...old, connector: 'webhook' }), { code: 'E_INPUT' });
  // No credentials/options are stored for github; unknown option keys fail closed.
  assert.throws(() => completionTarget({ ...old, connectorOptions: { token: 'x' } }), { code: 'E_INPUT' });
  assert.throws(() => completionTarget({
    ...old, connector: 'webhook', connectorOptions: { url: 'https://hooks.example.com/x', apiKey: 'x' },
  }), { code: 'E_INPUT' });
  assert.throws(() => completionTarget({ ...old, bogus: 1 }), { code: 'E_INPUT' });
});

test('unknown connector id at resolve time -> typed unresolved rows, never a silent github fallback', async (t) => {
  const target = { ...webhookTarget(), connector: 'nosuch' };
  const fx = messageFixture(t, target);
  let ghExecs = 0;
  let sends = 0;
  const registry = createConnectorRegistry({
    github: { exec: async () => { ghExecs++; return { stdout: '{}' }; }, deliveryDirectory: path.join(fx.directory, 'gh') },
    webhook: { send: async () => { sends++; return { id: 1 }; }, deliveryDirectory: path.join(fx.directory, 'wh') },
  });
  const rows = await runFollowupPass({ target, directory: fx.delivery, call: fx.call, connectorRegistry: registry });
  assert.equal(rows[0].state, 'unresolved');
  assert.equal(rows[0].code, 'E_CONNECTOR_UNKNOWN');
  assert.equal(rows[0].connector, 'nosuch');
  assert.equal(ghExecs, 0);
  assert.equal(sends, 0);
});

test('T6: crash after webhook accept reconciles via find on recovery without a second send', async (t) => {
  const target = webhookTarget();
  const fx = messageFixture(t, target);
  const sink = createMemoryTelemetrySink();
  const remote = new Map(); // fake receiver dedup store, keyed by signal
  let sends = 0;
  const crashing = createConnectorRegistry({
    webhook: {
      send: async (payload) => {
        sends++;
        remote.set(payload.signal, 700 + sends);
        throw new Error('lost response after accept');
      },
      find: async ({ signal }) => remote.get(signal),
      deliveryDirectory: path.join(fx.directory, 'webhook-delivery'),
      telemetry: sink, now: fixedNow,
    },
  });
  const r1 = await runFollowupPass({
    target, directory: fx.delivery, call: fx.call, connectorRegistry: crashing,
  });
  assert.equal(r1[0].state, 'unresolved');
  assert.equal(sends, 1);

  // Recovery: fresh adapter over the same local claim file + same receiver store.
  const recovered = createConnectorRegistry({
    webhook: {
      send: async () => { sends++; return { id: 999 }; },
      find: async ({ signal }) => remote.get(signal),
      deliveryDirectory: path.join(fx.directory, 'webhook-delivery'),
      telemetry: sink, now: fixedNow,
    },
  });
  const r2 = await runFollowupPass({
    target, directory: fx.delivery, call: fx.call, connectorRegistry: recovered,
  });
  assert.equal(r2[0].state, 'sent');
  assert.equal(r2[0].commentId, 701);
  assert.equal(sends, 1, 'recovery must reconcile via find, not send again');
  const names = sink.events.filter((e) => e.name.startsWith('connector.')).map((e) => e.name);
  assert.deepEqual(names, ['connector.deliver_attempted', 'connector.deliver_attempted', 'connector.reconciled']);
});

test('webhook real transport runs ONLY behind an injected fetch; auth comes from env at publish time', async (t) => {
  const directory = tmp(t, 'silka-conn-fetch-');
  const sink = createMemoryTelemetrySink();
  const captured = [];
  const fakeFetch = async (url, opts) => {
    captured.push({ url, opts });
    return { ok: true, status: 200, json: async () => ({ id: 777 }) };
  };
  const registry = createConnectorRegistry({
    webhook: {
      fetch: fakeFetch, env: { SILKA_WEBHOOK_TOKEN: 'tok-secret-value' },
      deliveryDirectory: path.join(directory, 'wh'), telemetry: sink, now: fixedNow,
    },
  });
  const bound = registry.get('webhook', webhookTarget());
  const signal = 'silka:message ' + uuid2;
  assert.equal(await bound.deliver(signal, { mayPost: true }), 777);
  assert.equal(captured.length, 1);
  assert.equal(captured[0].url, 'https://hooks.example.com/incoming');
  assert.equal(captured[0].opts.method, 'POST');
  assert.equal(captured[0].opts.headers.Authorization, 'Bearer tok-secret-value');
  assert.deepEqual(JSON.parse(captured[0].opts.body), { signal, eventId: uuid2, kind: 'message' });
  const serialized = JSON.stringify(sink.events);
  assert.ok(!serialized.includes('tok-secret-value'));
  assert.ok(!serialized.includes('hooks.example.com'));

  // No send and no injected fetch: fail closed, and the global fetch is never used.
  const offline = createConnectorRegistry({
    webhook: { deliveryDirectory: path.join(directory, 'wh2') },
  });
  const unbound = offline.get('webhook', webhookTarget());
  const globalFetch = t.mock.method(globalThis, 'fetch', async () => assert.fail('must not network by default'));
  await assert.rejects(unbound.deliver('silka:message ' + uuid2, { mayPost: true }), { code: 'E_CONNECTOR_TRANSPORT' });
  assert.equal(globalFetch.mock.callCount(), 0);
  globalFetch.mock.restore();
});

test('webhook adapter accepts string receipt ids end to end', async (t) => {
  const target = webhookTarget();
  const fx = messageFixture(t, target);
  let sends = 0;
  const registry = createConnectorRegistry({
    webhook: {
      send: async () => { sends++; return { id: 'rcpt-abc-123' }; },
      deliveryDirectory: path.join(fx.directory, 'webhook-delivery'),
    },
  });
  const rows = await runFollowupPass({
    target, directory: fx.delivery, call: fx.call, connectorRegistry: registry,
  });
  assert.equal(rows[0].state, 'sent');
  assert.equal(rows[0].commentId, 'rcpt-abc-123');
  const again = await runFollowupPass({
    target, directory: fx.delivery, call: fx.call, connectorRegistry: registry,
  });
  assert.equal(again[0].state, 'sent');
  assert.equal(sends, 1);
});
