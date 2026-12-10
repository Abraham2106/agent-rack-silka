// CHAT-VOICE-CONNECTORS slice (MISSION §7.9 chat + §7.12 voice interface):
// two production-shaped adapters behind the existing connector registry —
// a generic chat connector (Slack/Discord/Telegram/WhatsApp-shaped injected
// transport, opaque marker only) and a voice connector (deliver = speak a
// sanitized utterance derived only from the signal; inbound = injected
// transcriber whose text flows through the existing send()/inbox machinery).
// All transports are counting fakes; no vendor SDK, no real network.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createPersistentRuns } from '../src/silka/persistent-runs.mjs';
import { completionTarget, runFollowupPass, watchRunFollowups } from '../src/silka/run-followup.mjs';
import {
  BUILTIN_CONNECTOR_IDS, createConnectorRegistry, createVoiceTranscriber,
  voiceUtteranceForSignal,
} from '../src/silka/connectors.mjs';
import { TELEMETRY_EVENT_NAMES, createMemoryTelemetrySink } from '../src/silka/telemetry.mjs';

const projectSessionId = '00000000-0000-4000-8000-000000000001';
const FIXED_TS = '2026-01-01T00:00:00.000Z';
const fixedNow = () => FIXED_TS;
const uuid2 = '00000000-0000-4000-8000-000000000004';
const CHAT_TOKEN = 'chat-secret-token-value';
const SECRET_TEXT = 'please review ghp_secretvalue12345 now';

function tmp(t, prefix) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

// Persistent-runs fixture holding ONE wakeOnMessages row (a Dot message),
// the simplest end-to-end followup row through runFollowupPass.
function messageFixture(t, target, text = 'a question for dot') {
  const directory = tmp(t, 'silka-chat-voice-');
  const delivery = path.join(directory, 'delivery');
  const make = (completionTargetArg = target, actor = 'fixture') => createPersistentRuns({
    directory, completionTarget: completionTargetArg, actor, authorize: () => {},
  });
  const { runId } = make().open({ projectSessionId });
  const { eventId } = make().send({ runId, to: 'dot', text });
  return {
    directory, delivery, make, runId, eventId,
    call: (name, args) => (name === 'silka_run_followups' ? make().followups(args) : make().observe(args)),
  };
}

const chatTarget = () => ({
  projectSessionId, repo: 'fixture/repo', pr: 5, wakeOnMessages: true,
  connector: 'chat', connectorOptions: { channelId: 'C0123456789' },
});
const voiceTarget = () => ({
  projectSessionId, repo: 'fixture/repo', pr: 5, wakeOnMessages: true,
  connector: 'voice', connectorOptions: { voiceId: 'en-US-AriaNeural', rate: 1.25 },
});
const chatEnv = () => ({ SILKA_CHAT_TOKEN: CHAT_TOKEN });

test('registry: BUILTIN order is github, webhook, chat, voice; capability matrices are transport-driven', (t) => {
  assert.deepEqual([...BUILTIN_CONNECTOR_IDS], ['github', 'webhook', 'chat', 'voice']);
  const directory = tmp(t, 'silka-cv-reg-');
  const registry = createConnectorRegistry({
    github: { exec: async () => ({ stdout: '{}' }), deliveryDirectory: path.join(directory, 'gh') },
    webhook: { send: async () => ({ id: 1 }), deliveryDirectory: path.join(directory, 'wh') },
    chat: { send: async () => ({ id: 'c1' }), env: chatEnv(), deliveryDirectory: path.join(directory, 'chat') },
    voice: {
      speak: async () => ({ id: 'v1' }), env: {},
      deliveryDirectory: path.join(directory, 'voice'),
    },
  });
  assert.deepEqual(registry.list().map((c) => c.id), ['github', 'webhook', 'chat', 'voice']);
  const byId = Object.fromEntries(registry.list().map((c) => [c.id, c.capabilities]));
  // Chat without a find transport: deliver + local checkTarget only.
  assert.deepEqual(byId.chat, ['deliver', 'checkTarget']);
  // Voice is deliver-only unless the transport provides find (no history scan invented).
  assert.deepEqual(byId.voice, ['deliver']);

  const chatFind = createConnectorRegistry({
    chat: {
      send: async () => ({ id: 'c1' }), find: async () => undefined, env: chatEnv(),
      deliveryDirectory: path.join(directory, 'chat2'),
    },
    voice: {
      speak: async () => ({ id: 'v1' }), find: async () => undefined, env: {},
      deliveryDirectory: path.join(directory, 'voice2'),
    },
  });
  const byId2 = Object.fromEntries(chatFind.list().map((c) => [c.id, c.capabilities]));
  assert.deepEqual(byId2.chat, ['deliver', 'find', 'checkTarget']);
  assert.deepEqual(byId2.voice, ['deliver', 'find']);
});

test('T1: chat connector delivers the opaque marker end to end through runFollowupPass exactly once', async (t) => {
  const target = chatTarget();
  const fx = messageFixture(t, target);
  const sink = createMemoryTelemetrySink();
  const sends = [];
  const registry = createConnectorRegistry({
    chat: {
      send: async (payload) => { sends.push(payload); return { id: 'chat-msg-1' }; },
      env: chatEnv(),
      deliveryDirectory: path.join(fx.directory, 'chat-delivery'),
      telemetry: sink, now: fixedNow,
    },
  });
  const pass = () => runFollowupPass({ target, directory: fx.delivery, call: fx.call, connectorRegistry: registry });

  // The followups listing reports the connector id per row/target — and
  // never the channelId (operator plumbing stays off agent surfaces).
  const listing = fx.make().followups();
  assert.equal(listing.target.connector, 'chat');
  assert.equal(listing.targets[0].connector, 'chat');
  assert.ok(!('connectorOptions' in listing.target));
  assert.ok(!JSON.stringify(listing).includes('C0123456789'));

  const first = await pass();
  assert.equal(first.length, 1);
  assert.equal(first[0].state, 'sent');
  assert.equal(first[0].commentId, 'chat-msg-1');
  assert.equal(first[0].connector, 'chat');
  assert.equal(sends.length, 1);
  // Exactly {channelId, text: signal} — the opaque marker is the whole payload.
  assert.deepEqual(sends[0], { channelId: 'C0123456789', text: 'silka:message ' + fx.eventId });

  const second = await pass();
  assert.equal(second[0].state, 'sent');
  assert.equal(second[0].commentId, 'chat-msg-1');
  assert.equal(sends.length, 1, 'second pass must not send again');

  const connectorEvents = sink.events.filter((e) => e.name.startsWith('connector.'));
  assert.deepEqual(connectorEvents.map((e) => e.name), ['connector.deliver_attempted', 'connector.posted']);
  for (const e of connectorEvents) {
    assert.equal(e.attributes.connector, 'chat');
    assert.equal(e.eventId, fx.eventId);
    assert.ok(TELEMETRY_EVENT_NAMES.includes(e.name));
  }
  const serialized = JSON.stringify(sink.events);
  assert.ok(!serialized.includes(CHAT_TOKEN));
  assert.ok(!serialized.includes('C0123456789'));
  assert.ok(!serialized.includes('a question for dot'));
});

test('T2: two racing passes over one chat row send exactly once; loser resolves sent', async (t) => {
  // A find-capable chat transport (exact-marker lookup): the capability
  // gate admits the losing pass as a reconciler instead of a blind poster,
  // and the shared claim resolves it to the claimant's receipt.
  const target = chatTarget();
  const fx = messageFixture(t, target);
  const remote = new Map();
  let sends = 0;
  const registry = createConnectorRegistry({
    chat: {
      send: async ({ text }) => {
        sends++;
        await new Promise((r) => setTimeout(r, 80));
        remote.set(text, 'chat-msg-race');
        return { id: 'chat-msg-race' };
      },
      find: async ({ text }) => remote.get(text),
      env: chatEnv(),
      deliveryDirectory: path.join(fx.directory, 'chat-delivery'),
    },
  });
  const pass = () => runFollowupPass({ target, directory: fx.delivery, call: fx.call, connectorRegistry: registry });
  const [a, b] = await Promise.all([pass(), pass()]);
  assert.equal(sends, 1);
  assert.equal(a[0].state, 'sent');
  assert.equal(b[0].state, 'sent');
  assert.equal(a[0].commentId, 'chat-msg-race');
  assert.equal(b[0].commentId, 'chat-msg-race');
});

test('T3: chat without find refuses an ambiguous prior claim (fail closed); with find it reconciles', async (t) => {
  const target = chatTarget();
  const fx = messageFixture(t, target);
  const remote = new Map();
  let sends = 0;
  // First pass: remote accepts, response is lost (send throws after recording).
  const crashing = createConnectorRegistry({
    chat: {
      send: async ({ text }) => { sends++; remote.set(text, 'chat-remote-1'); throw new Error('lost response after accept'); },
      env: chatEnv(),
      deliveryDirectory: path.join(fx.directory, 'chat-delivery'),
    },
  });
  const r1 = await runFollowupPass({ target, directory: fx.delivery, call: fx.call, connectorRegistry: crashing });
  assert.equal(r1[0].state, 'unresolved');
  assert.equal(sends, 1);

  // Recovery WITHOUT find: the capability gate must refuse before any send.
  const noFind = createConnectorRegistry({
    chat: {
      send: async () => { sends++; return { id: 'chat-remote-2' }; },
      env: chatEnv(),
      deliveryDirectory: path.join(fx.directory, 'chat-delivery'),
    },
  });
  assert.deepEqual(noFind.get('chat', target).capabilities, ['deliver', 'checkTarget']);
  const r2 = await runFollowupPass({ target, directory: fx.delivery, call: fx.call, connectorRegistry: noFind });
  assert.equal(r2[0].state, 'unresolved');
  assert.equal(r2[0].code, 'E_CONNECTOR_CAPABILITY');
  assert.equal(sends, 1, 'recovery pass without find must make zero sends');

  // Recovery WITH find: reconciles to the existing remote receipt, no second send.
  const withFind = createConnectorRegistry({
    chat: {
      send: async () => { sends++; return { id: 'chat-remote-3' }; },
      find: async ({ channelId, text }) => { assert.equal(channelId, 'C0123456789'); return remote.get(text); },
      env: chatEnv(),
      deliveryDirectory: path.join(fx.directory, 'chat-delivery'),
    },
  });
  const r3 = await runFollowupPass({ target, directory: fx.delivery, call: fx.call, connectorRegistry: withFind });
  assert.equal(r3[0].state, 'sent');
  assert.equal(r3[0].commentId, 'chat-remote-1');
  assert.equal(sends, 1, 'recovery with find must reconcile, not send again');
});

test('T4: voice deliver speaks only a signal-derived utterance (no bodies possible), exactly once', async (t) => {
  const target = voiceTarget();
  const fx = messageFixture(t, target, SECRET_TEXT);
  const sink = createMemoryTelemetrySink();
  const speaks = [];
  const registry = createConnectorRegistry({
    voice: {
      speak: async (utterance, options) => { speaks.push({ utterance, options }); return { id: 'utt-1' }; },
      env: {},
      deliveryDirectory: path.join(fx.directory, 'voice-delivery'),
      telemetry: sink, now: fixedNow,
    },
  });
  const pass = () => runFollowupPass({ target, directory: fx.delivery, call: fx.call, connectorRegistry: registry });

  const listing = fx.make().followups();
  assert.equal(listing.targets[0].connector, 'voice');
  assert.equal(listing.target.connector, 'voice');

  const first = await pass();
  assert.equal(first[0].state, 'sent');
  assert.equal(first[0].commentId, 'utt-1');
  assert.equal(first[0].connector, 'voice');
  assert.equal(speaks.length, 1);
  const expected = 'Silka notification. Message event ' + fx.eventId.slice(0, 8) + '.';
  assert.equal(speaks[0].utterance, expected);
  assert.deepEqual(speaks[0].options, { voiceId: 'en-US-AriaNeural', rate: 1.25 });
  assert.ok(!speaks[0].utterance.includes('ghp_secretvalue'));
  assert.ok(!speaks[0].utterance.includes('please review'));
  assert.ok(!speaks[0].utterance.includes(fx.eventId), 'utterance carries only the short deterministic form');

  const second = await pass();
  assert.equal(second[0].state, 'sent');
  assert.equal(second[0].commentId, 'utt-1');
  assert.equal(speaks.length, 1, 'duplicate pass must not speak again');

  const connectorEvents = sink.events.filter((e) => e.name.startsWith('connector.'));
  assert.deepEqual(connectorEvents.map((e) => e.name), ['connector.deliver_attempted', 'connector.posted']);
  for (const e of connectorEvents) assert.equal(e.attributes.connector, 'voice');
  const serialized = JSON.stringify(sink.events);
  assert.ok(!serialized.includes('ghp_secretvalue'));
  assert.ok(!serialized.includes('en-US-AriaNeural'));
  assert.ok(!serialized.includes('Silka notification'));
});

test('utterance derivation is deterministic and signal-only', () => {
  assert.equal(
    voiceUtteranceForSignal('silka:completed ' + uuid2),
    'Silka notification. Completed event 00000000.',
  );
  assert.equal(
    voiceUtteranceForSignal('silka:message ' + uuid2),
    'Silka notification. Message event 00000000.',
  );
  assert.throws(() => voiceUtteranceForSignal('silka:message not-a-uuid'), { code: 'E_INPUT' });
  assert.throws(() => voiceUtteranceForSignal('free text with ghp_secretvalue12345'), { code: 'E_INPUT' });
});

test('voice deliver-only posture: ambiguous claim refuses without find, reconciles with find', async (t) => {
  const target = voiceTarget();
  const fx = messageFixture(t, target);
  const remote = new Map();
  let speaks = 0;
  const crashing = createConnectorRegistry({
    voice: {
      speak: async (utterance) => { speaks++; remote.set(utterance, 'utt-remote-1'); throw new Error('lost response after speak'); },
      env: {},
      deliveryDirectory: path.join(fx.directory, 'voice-delivery'),
    },
  });
  const r1 = await runFollowupPass({ target, directory: fx.delivery, call: fx.call, connectorRegistry: crashing });
  assert.equal(r1[0].state, 'unresolved');
  assert.equal(speaks, 1);

  const noFind = createConnectorRegistry({
    voice: {
      speak: async () => { speaks++; return { id: 'utt-remote-2' }; },
      env: {},
      deliveryDirectory: path.join(fx.directory, 'voice-delivery'),
    },
  });
  assert.deepEqual(noFind.get('voice', target).capabilities, ['deliver']);
  const r2 = await runFollowupPass({ target, directory: fx.delivery, call: fx.call, connectorRegistry: noFind });
  assert.equal(r2[0].state, 'unresolved');
  assert.equal(r2[0].code, 'E_CONNECTOR_CAPABILITY');
  assert.equal(speaks, 1, 'deliver-only voice must not speak past an ambiguous claim');

  const withFind = createConnectorRegistry({
    voice: {
      speak: async () => { speaks++; return { id: 'utt-remote-3' }; },
      find: async ({ utterance }) => remote.get(utterance),
      env: {},
      deliveryDirectory: path.join(fx.directory, 'voice-delivery'),
    },
  });
  const r3 = await runFollowupPass({ target, directory: fx.delivery, call: fx.call, connectorRegistry: withFind });
  assert.equal(r3[0].state, 'sent');
  assert.equal(r3[0].commentId, 'utt-remote-1');
  assert.equal(speaks, 1);
});

test('T5: voice inbound — transcriber wrapper validates, then text flows through send()/inbox', async (t) => {
  const target = voiceTarget();
  const fx = messageFixture(t, target);
  const calls = [];
  const transcriber = createVoiceTranscriber({
    transcribe: async (input) => {
      calls.push(input);
      return { text: 'voice hello sk-secretvalue12345', confidence: 0.92, extra: 'dropped' };
    },
    env: {},
  });
  const heard = await transcriber.transcribe({ audioRef: 'voice-note-1' });
  assert.deepEqual(heard, { text: 'voice hello sk-secretvalue12345', confidence: 0.92 });
  assert.deepEqual(calls, [{ audioRef: 'voice-note-1' }]);

  // The CALLER feeds transcribed text through the existing send() machinery
  // on an instance whose actor is the voice channel: provenance is the
  // event actor, and send() redacts secrets exactly like any participant.
  const voiceRuns = fx.make(target, 'voice');
  const { eventId } = voiceRuns.send({ runId: fx.runId, to: 'dot', text: heard.text });
  const inbox = voiceRuns.inbox({ runId: fx.runId });
  const item = inbox.items.find((entry) => entry.eventId === eventId);
  assert.equal(item.source, 'participant');
  assert.equal(item.to, 'dot');
  assert.ok(!item.text.includes('sk-secretvalue12345'), 'send() redaction applies to voice-inbound text');
  const snapshot = voiceRuns.runSnapshot({ runId: fx.runId });
  const record = snapshot.events.find((entry) => entry.view.eventId === eventId);
  assert.equal(record.actor, 'voice', 'provenance actor is the voice channel actor');

  // The voice connector exposes the same validated transcribe() plumbing.
  const registry = createConnectorRegistry({
    voice: {
      speak: async () => ({ id: 'utt-x' }),
      transcribe: async () => ({ text: 'via connector' }),
      env: {},
      deliveryDirectory: path.join(fx.directory, 'voice-delivery'),
    },
  });
  assert.deepEqual(
    await registry.get('voice', target).transcribe({ audioRef: 'note-2' }),
    { text: 'via connector' },
  );

  // Confidence bounds: present-but-invalid is a typed input error.
  for (const confidence of [1.5, -0.1, 'high', Number.NaN]) {
    const bad = createVoiceTranscriber({
      transcribe: async () => ({ text: 'hi', confidence }), env: {},
    });
    await assert.rejects(bad.transcribe({ audioRef: 'note-3' }), { code: 'E_INPUT' });
  }
  // Empty/non-string transcript text is invalid transport output.
  const empty = createVoiceTranscriber({ transcribe: async () => ({ text: '   ' }), env: {} });
  await assert.rejects(empty.transcribe({ audioRef: 'note-4' }), { code: 'E_INPUT' });
  // Missing transcriber (wrapper and connector) fails closed, typed.
  await assert.rejects(
    createVoiceTranscriber({ env: {} }).transcribe({ audioRef: 'note-5' }),
    { code: 'E_CONNECTOR_TRANSPORT' },
  );
  const deaf = createConnectorRegistry({
    voice: {
      speak: async () => ({ id: 'utt-y' }), env: {},
      deliveryDirectory: path.join(fx.directory, 'voice-delivery-2'),
    },
  });
  await assert.rejects(
    deaf.get('voice', target).transcribe({ audioRef: 'note-6' }),
    { code: 'E_CONNECTOR_TRANSPORT' },
  );
  // Opaque-ref shape is validated before the transport is ever called.
  let transportCalls = 0;
  const guarded = createVoiceTranscriber({
    transcribe: async () => { transportCalls++; return { text: 'hi' }; }, env: {},
  });
  await assert.rejects(guarded.transcribe({ audioRef: 'bad ref!' }), { code: 'E_INPUT' });
  await assert.rejects(guarded.transcribe({}), { code: 'E_INPUT' });
  await assert.rejects(guarded.transcribe({ audioRef: 'ok-ref', bytes: [1, 2] }), { code: 'E_INPUT' });
  assert.equal(transportCalls, 0);
  // A throwing transcriber surfaces as a typed transport error, never raw text.
  const boom = createVoiceTranscriber({
    transcribe: async () => { throw new Error('stt down ghp_secretvalue12345'); }, env: {},
  });
  await assert.rejects(boom.transcribe({ audioRef: 'note-7' }), { code: 'E_CONNECTOR_TRANSPORT' });
});

test('T6: config compat — github default byte-identical, chat/voice closed options, env-token gate', async (t) => {
  const old = { projectSessionId, repo: 'Owner/Repo', pr: 3, wakeOnMessages: true };
  assert.deepEqual(completionTarget(old), {
    projectSessionId, repo: 'owner/repo', pr: 3, wakeOnMessages: true,
    connector: 'github', connectorOptions: {},
  });
  assert.deepEqual(completionTarget({ projectSessionId, repo: 'owner/repo', pr: 3 }), {
    projectSessionId, repo: 'owner/repo', pr: 3, wakeOnMessages: false,
    connector: 'github', connectorOptions: {},
  });

  // Chat: exactly {channelId}, required, bounded token (leading '-' allowed
  // for Telegram-style negative ids). Idempotent re-parse.
  const chat = completionTarget({ ...old, connector: 'chat', connectorOptions: { channelId: 'C0123' } });
  assert.equal(chat.connector, 'chat');
  assert.deepEqual(chat.connectorOptions, { channelId: 'C0123' });
  assert.deepEqual(completionTarget(chat), chat);
  assert.equal(
    completionTarget({ ...old, connector: 'chat', connectorOptions: { channelId: '-1001234567890' } }).connectorOptions.channelId,
    '-1001234567890',
  );
  assert.throws(() => completionTarget({ ...old, connector: 'chat' }), { code: 'E_INPUT' });
  assert.throws(() => completionTarget({ ...old, connector: 'chat', connectorOptions: {} }), { code: 'E_INPUT' });
  assert.throws(() => completionTarget({ ...old, connector: 'chat', connectorOptions: { channelId: 'bad channel!' } }), { code: 'E_INPUT' });
  assert.throws(() => completionTarget({ ...old, connector: 'chat', connectorOptions: { channelId: 'x'.repeat(129) } }), { code: 'E_INPUT' });
  // Credentials never live in a profile: token-shaped keys and values fail.
  assert.throws(() => completionTarget({
    ...old, connector: 'chat', connectorOptions: { channelId: 'C0123', token: CHAT_TOKEN },
  }), { code: 'E_INPUT' });
  assert.throws(() => completionTarget({
    ...old, connector: 'chat', connectorOptions: { channelId: 'C0123', apiKey: 'x' },
  }), { code: 'E_INPUT' });
  assert.throws(() => completionTarget({
    ...old, connector: 'chat', connectorOptions: { channelId: 'xoxb-secret-token-value' },
  }), { code: 'E_INPUT' });

  // Voice: exactly {voiceId?, rate?}, both optional, bounded.
  const voice = completionTarget({ ...old, connector: 'voice', connectorOptions: {} });
  assert.deepEqual(voice.connectorOptions, {});
  assert.deepEqual(completionTarget(voice), voice);
  assert.deepEqual(
    completionTarget({ ...old, connector: 'voice', connectorOptions: { voiceId: 'en-US-AriaNeural', rate: 1.5 } }).connectorOptions,
    { voiceId: 'en-US-AriaNeural', rate: 1.5 },
  );
  assert.throws(() => completionTarget({
    ...old, connector: 'voice', connectorOptions: { voiceId: 'ok', pitch: 2 },
  }), { code: 'E_INPUT' });
  assert.throws(() => completionTarget({
    ...old, connector: 'voice', connectorOptions: { token: 'x' },
  }), { code: 'E_INPUT' });
  assert.throws(() => completionTarget({
    ...old, connector: 'voice', connectorOptions: { voiceId: 'bad voice!' },
  }), { code: 'E_INPUT' });
  for (const rate of [0, -1, 4.5, 'fast', Number.NaN]) {
    assert.throws(() => completionTarget({
      ...old, connector: 'voice', connectorOptions: { rate },
    }), { code: 'E_INPUT' });
  }

  // Env token absent at publish: typed E_CONNECTOR_TRANSPORT, zero sends,
  // row unresolved (never sent).
  const target = chatTarget();
  const fx = messageFixture(t, target);
  let sends = 0;
  const noToken = createConnectorRegistry({
    chat: {
      send: async () => { sends++; return { id: 'never' }; },
      env: {},
      deliveryDirectory: path.join(fx.directory, 'chat-delivery'),
    },
  });
  const rows = await runFollowupPass({ target, directory: fx.delivery, call: fx.call, connectorRegistry: noToken });
  assert.equal(rows[0].state, 'unresolved');
  assert.equal(rows[0].code, 'E_CONNECTOR_TRANSPORT');
  assert.equal(sends, 0);

  // Missing injected transports fail closed the same way (direct adapter use).
  const noTransport = createConnectorRegistry({
    chat: { env: chatEnv(), deliveryDirectory: path.join(fx.directory, 'chat-delivery-2') },
    voice: { env: {}, deliveryDirectory: path.join(fx.directory, 'voice-delivery') },
  });
  await assert.rejects(
    noTransport.get('chat', target).deliver('silka:message ' + uuid2, { mayPost: true }),
    { code: 'E_CONNECTOR_TRANSPORT' },
  );
  await assert.rejects(
    noTransport.get('voice', voiceTarget()).deliver('silka:message ' + uuid2, { mayPost: true }),
    { code: 'E_CONNECTOR_TRANSPORT' },
  );
});

test('chat transport error shapes are typed and never recorded as sent', async (t) => {
  const directory = tmp(t, 'silka-cv-err-');
  const target = chatTarget();
  // Non-2xx-shaped result -> typed transport error, no receipt.
  const failing = createConnectorRegistry({
    chat: {
      send: async () => ({ status: 500 }),
      env: chatEnv(), deliveryDirectory: path.join(directory, 'chat'),
    },
  });
  await assert.rejects(
    failing.get('chat', target).deliver('silka:message ' + uuid2, { mayPost: true }),
    { code: 'E_CONNECTOR_TRANSPORT' },
  );
  // Accepted without a receipt id -> pending-unknown (mirror webhook), no retry.
  let sends = 0;
  const noReceipt = createConnectorRegistry({
    chat: {
      send: async () => { sends++; return {}; },
      env: chatEnv(), deliveryDirectory: path.join(directory, 'chat2'),
    },
  });
  await assert.rejects(
    noReceipt.get('chat', target).deliver('silka:message ' + uuid2, { mayPost: true }),
    { code: 'E_DELIVERY_UNKNOWN' },
  );
  assert.equal(sends, 1);
  // checkTarget is local-only: bad channel shape fails at bind time.
  const registry = createConnectorRegistry({
    chat: { send: async () => ({ id: 'x' }), env: chatEnv(), deliveryDirectory: path.join(directory, 'chat3') },
  });
  assert.throws(
    () => registry.get('chat', { connector: 'chat', connectorOptions: { channelId: 'bad channel!' } }),
    { code: 'E_INPUT' },
  );
  await registry.get('chat', target).checkTarget();
});

test('watchRunFollowups passes explicit chat opts through the composition root (--once)', async (t) => {
  const target = chatTarget();
  const fx = messageFixture(t, target);
  const profile = path.join(fx.directory, 'profile.json');
  fs.writeFileSync(profile, JSON.stringify({ runCompletion: target }));
  const sends = [];
  const rowsSeen = [];
  await watchRunFollowups(profile, {
    once: true,
    directory: fx.delivery,
    connect: async () => ({
      call: fx.call,
      close: async () => {},
    }),
    chat: {
      send: async (payload) => { sends.push(payload); return { id: 'chat-watch-1' }; },
      env: chatEnv(),
      deliveryDirectory: path.join(fx.directory, 'chat-delivery'),
    },
    onRows: (rows) => rowsSeen.push(...rows),
    quiet: true,
  });
  assert.equal(sends.length, 1);
  assert.deepEqual(sends[0], { channelId: 'C0123456789', text: 'silka:message ' + fx.eventId });
  assert.equal(rowsSeen.length, 1);
  assert.equal(rowsSeen[0].state, 'sent');
  assert.equal(rowsSeen[0].connector, 'chat');
  assert.equal(rowsSeen[0].commentId, 'chat-watch-1');
});
