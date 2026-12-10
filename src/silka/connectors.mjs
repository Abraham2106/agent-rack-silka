import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { silkaConfigDir } from './paths.mjs';
import {
  CLAIM_STALE_MS, githubCompletionPublisher, makeState, validReceiptId,
} from './project-completion.mjs';
import { resolveTelemetryEmitter } from './telemetry.mjs';

// Universal connector interface (MISSION §7.9, smallest honest slice):
// delivery/wake destinations beyond GitHub plug into the SAME
// followup+claim machinery (run-followup rows -> watchCompletion /
// publishRunMessage -> deliverSignal claim arbitration) instead of forking
// publish logic per channel. A connector is
//   { id, capabilities: ['deliver','find','checkTarget'],
//     deliver(signal, { mayPost }) -> receipt id | undefined,
//     find(signal) -> receipt id | undefined,
//     checkTarget?(), validateTarget?(target), publish?(signal) }
// where `signal` is the opaque marker the existing machinery already builds
// ('silka:completed <eventId>' / 'silka:message <eventId>') and a receipt id
// is a positive integer (GitHub) or a bounded string (webhook receivers).
//
// Capability boundary (fail closed): delivering requires 'deliver',
// reconciliation of an ambiguous prior claim requires 'find' — enforced at
// resolve time in run-followup.mjs and again at the deliverSignal choke
// point in project-completion.mjs, so a deliver-only connector can never
// blind-post past an ambiguous claim.
//
// Claim reuse vs duplication: makeState, CLAIM_STALE_MS and validReceiptId
// are exported from project-completion.mjs and reused here directly (no
// import cycle: this module imports project-completion, never the reverse;
// run-followup imports this module). The GitHub adapter wraps
// githubCompletionPublisher UNCHANGED — its per-[repo,pr,signal] claim is
// not forked. The webhook adapter reuses the same locked makeState
// primitive and stale-claimant rule; only its arbitration loop is restated
// (heartbeat, find-before-post, waiting-claimant, stale fallback) because
// its transport (POST JSON, optional receiver lookup) differs from gh api.
// Extracting one generic arbitration loop over both would mean rewriting
// the green GitHub publisher; the shared primitive is the honest reuse line.
// The chat and voice adapters (below) restate that same webhook-shaped
// arbitration over makeState through ONE shared claimed-deliver helper
// parameterized by transport + binding — real duplication removed between
// the two NEW adapters, with the green GitHub/webhook paths untouched.
//
// Agent-tool boundary: connector operations are NEVER exposed as agent
// tools. Agents keep using the silka_run_* surfaces; connectors are
// operator-configured destinations (profile + composition-root code),
// like the watch-runs configuration itself. No MCP surface is added here.
//
// Hot-load is explicitly NOT done: connectors are code-registered by the
// composition root (registry below), never dynamically imported from a
// profile. A connector carries transport code, claim logic and credential
// handling; importing that from declarative config would execute arbitrary
// code paths outside review and break the capability audit above. Future
// email/calendar transports ship as new code-reviewed adapters behind this
// same interface (registered ids added to BUILTIN_CONNECTOR_IDS), not as
// config-loaded plugins. Chat and voice (§7.9 chat slice + §7.12 voice
// interface) are the two newest code-reviewed adapters: provider-specific
// HTTP/audio details live ONLY inside their injected transport functions.

export const DEFAULT_CONNECTOR_ID = 'github';
// Built-in registration order (documented): github (historical default),
// webhook, chat, voice — ids are appended, never reordered.
export const BUILTIN_CONNECTOR_IDS = Object.freeze(['github', 'webhook', 'chat', 'voice']);
export const CHAT_TOKEN_ENV = 'SILKA_CHAT_TOKEN';
export const VOICE_TOKEN_ENV = 'SILKA_VOICE_TOKEN';
export const CONNECTOR_CAPABILITIES = Object.freeze(['deliver', 'find', 'checkTarget']);

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const connectorIdPattern = /^[a-z][a-z0-9_-]{0,63}$/;
const repository = /^[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9_.-]{1,100}$/i;
const boundedToken = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
// Chat channel ids are bounded tokens across providers (Slack C…,
// Discord snowflakes, Telegram negative group ids, WhatsApp numeric ids).
const chatChannelPattern = /^-?[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const fail = (code, message) => Object.assign(new Error(code + ': ' + message), { code });
const inputError = (message) => fail('E_INPUT', message);

/** Capabilities of a connector-shaped object: explicit array wins, else inferred from shape. */
export function capabilitiesOf(connector) {
  if (Array.isArray(connector?.capabilities)) {
    return connector.capabilities.filter((cap) => CONNECTOR_CAPABILITIES.includes(cap));
  }
  const caps = [];
  if (typeof connector?.deliver === 'function' || typeof connector?.publish === 'function') caps.push('deliver');
  if (typeof connector?.find === 'function') caps.push('find');
  if (typeof connector?.checkTarget === 'function') caps.push('checkTarget');
  return caps;
}

/** Resolve-time capability check: an action that posts requires 'deliver' (or a legacy publish). */
export function assertDeliverCapability(connector) {
  if (!capabilitiesOf(connector).includes('deliver') && typeof connector?.publish !== 'function') {
    throw fail('E_CONNECTOR_CAPABILITY', 'the resolved connector cannot deliver.');
  }
}

function parseSignal(signal) {
  const match = /^silka:(completed|message) ([^\s]+)$/.exec(typeof signal === 'string' ? signal : '');
  if (!match || !uuid.test(match[2])) throw inputError('invalid delivery signal.');
  return { kind: match[1], eventId: match[2] };
}

function receiptIdOf(result) {
  const id = result?.id ?? result?.commentId ?? result;
  return validReceiptId(id) ? id : undefined;
}

/**
 * Validate a webhook destination URL stored in a profile: https anywhere,
 * http only to a loopback host (local receivers), and NO userinfo — profiles
 * never store credentials; auth is injected from the environment at publish
 * time (see createWebhookFetchSend). Returns the URL unchanged.
 */
export function validateWebhookUrl(url) {
  if (typeof url !== 'string' || !url || url.length > 2048 || /[\s\u0000-\u001f\u007f]/.test(url)) {
    throw inputError('webhook connectorOptions.url must be a valid URL.');
  }
  let parsed;
  try { parsed = new URL(url); } catch { throw inputError('webhook connectorOptions.url must be a valid URL.'); }
  if (parsed.username || parsed.password) {
    throw inputError('webhook URL must not carry credentials; inject auth from the environment at publish time.');
  }
  const loopback = ['localhost', '127.0.0.1', '::1'].includes(parsed.hostname);
  if (parsed.protocol === 'https:') {
    if (!parsed.hostname) throw inputError('webhook connectorOptions.url must be a valid URL.');
  } else if (!(parsed.protocol === 'http:' && loopback)) {
    throw inputError('webhook URL must be https, or http to a loopback host only.');
  }
  return url;
}

/**
 * Validate a chat destination channel id stored in a profile: a bounded
 * token only, never a credential — auth is read from SILKA_CHAT_TOKEN in
 * the environment at publish time (see makeChatConnector), mirroring the
 * webhook token rule. Returns the id unchanged.
 */
export function validateChatChannelId(value) {
  if (typeof value !== 'string' || !chatChannelPattern.test(value)) {
    throw inputError('chat connectorOptions.channelId must be a bounded channel token.');
  }
  if (/^(?:xox[baprs]-|ghp_|github_pat_|sk-)/i.test(value)) {
    throw inputError('chat channelId must not carry credentials; inject auth from the environment at publish time.');
  }
  return value;
}

/**
 * Validate+normalize voice profile options: exactly { voiceId?, rate? }.
 * voiceId is the bounded token a TTS sink selects a voice by; rate is the
 * bounded speaking-rate multiplier real TTS sinks accept (0, 4]. Both
 * optional — a sink with built-in defaults needs neither.
 */
export function normalizeVoiceOptions(options) {
  const opts = options ?? {};
  if (!opts || typeof opts !== 'object' || Array.isArray(opts)) {
    throw inputError('connectorOptions must be an object.');
  }
  if (Object.keys(opts).some((key) => key !== 'voiceId' && key !== 'rate')) {
    throw inputError('voice connectorOptions supports only voiceId and rate.');
  }
  const normalized = {};
  if (opts.voiceId !== undefined) {
    if (typeof opts.voiceId !== 'string' || !boundedToken.test(opts.voiceId)) {
      throw inputError('voice connectorOptions.voiceId must be a bounded token.');
    }
    normalized.voiceId = opts.voiceId;
  }
  if (opts.rate !== undefined) {
    if (typeof opts.rate !== 'number' || !Number.isFinite(opts.rate) || opts.rate <= 0 || opts.rate > 4) {
      throw inputError('voice connectorOptions.rate must be a number in (0, 4].');
    }
    normalized.rate = opts.rate;
  }
  return normalized;
}

/**
 * Validate+normalize profile `connectorOptions` for a built-in connector id
 * (used by completionTarget in run-followup.mjs). Unknown connector ids and
 * unknown option keys are E_INPUT: profiles are operator config, and a typo
 * must fail at validation, never silently fall back to another destination.
 * Programmatic custom connectors (registry `connectors`) are not profile
 * built-ins; they resolve by id at pass time instead.
 */
export function normalizeConnectorOptions(connectorId, options) {
  if (!BUILTIN_CONNECTOR_IDS.includes(connectorId)) {
    throw inputError('unknown connector id in runCompletion.');
  }
  const opts = options ?? {};
  if (!opts || typeof opts !== 'object' || Array.isArray(opts)) {
    throw inputError('connectorOptions must be an object.');
  }
  if (connectorId === 'github') {
    if (Object.keys(opts).length) {
      throw inputError('github connectorOptions are not supported; credentials come from the environment, never the profile.');
    }
    return {};
  }
  if (connectorId === 'chat') {
    // chat: exactly { channelId }, required; auth comes from the
    // SILKA_CHAT_TOKEN environment variable at publish time, never a profile.
    if (Object.keys(opts).some((key) => key !== 'channelId')) {
      throw inputError('chat connectorOptions supports only channelId.');
    }
    return { channelId: validateChatChannelId(opts.channelId) };
  }
  if (connectorId === 'voice') {
    // voice: exactly { voiceId?, rate? }, both optional, bounded.
    return normalizeVoiceOptions(opts);
  }
  // webhook: exactly { url }, required.
  if (Object.keys(opts).some((key) => key !== 'url')) {
    throw inputError('webhook connectorOptions supports only url.');
  }
  return { url: validateWebhookUrl(opts.url) };
}

// ---------------------------------------------------------------------------
// GitHub adapter: wraps githubCompletionPublisher UNCHANGED. Binding to a
// target (repo/pr) happens via forTarget(target) / get(id, target); the
// inner publisher (and its shared per-[repo,pr,signal] claim) is created
// per bound target exactly as watchCompletion creates it today.
// ---------------------------------------------------------------------------
function makeGithubConnector({ exec, env, deliveryDirectory, telemetry, now, boundTarget }) {
  const emit = resolveTelemetryEmitter(telemetry, { now });
  const cache = new Map();
  function publisherFor(target) {
    const t = target ?? boundTarget;
    if (!t || typeof t.repo !== 'string' || !Number.isSafeInteger(t.pr) || t.pr < 1) {
      throw fail('E_CONNECTOR_TARGET', 'the github connector requires a repo/pr target.');
    }
    const key = JSON.stringify([t.repo.toLowerCase(), t.pr]);
    if (!cache.has(key)) {
      cache.set(key, githubCompletionPublisher({ repo: t.repo.toLowerCase(), pr: t.pr }, {
        exec, env, deliveryDirectory, telemetry, now,
      }));
    }
    return cache.get(key);
  }
  const connector = {
    id: 'github',
    capabilities: CONNECTOR_CAPABILITIES,
    async deliver(signal, { mayPost = false, target } = {}) {
      const { eventId } = parseSignal(signal);
      const startedAt = emit.enabled ? performance.now() : 0;
      if (emit.enabled) {
        emit('connector.deliver_attempted', { eventId, outcome: 'attempted',
          attributes: { connector: 'github' } }, startedAt);
      }
      const id = await publisherFor(target).deliver(signal, { mayPost });
      if (emit.enabled && validReceiptId(id)) {
        const reconciled = !mayPost;
        emit(reconciled ? 'connector.reconciled' : 'connector.posted',
          { eventId, outcome: reconciled ? 'reconciled' : 'posted',
            attributes: { connector: 'github', commentId: id } }, startedAt);
      }
      return id;
    },
    async find(signal, { target } = {}) {
      parseSignal(signal);
      return publisherFor(target).find(signal);
    },
    async checkTarget(target) {
      await publisherFor(target).checkTarget();
    },
    async publish(signal, { target } = {}) {
      parseSignal(signal);
      return publisherFor(target).publish(signal);
    },
    validateTarget(target) {
      if (!target || typeof target.repo !== 'string' || !repository.test(target.repo)
          || ['.', '..'].includes(target.repo.split('/')[1])
          || !Number.isSafeInteger(target.pr) || target.pr < 1) {
        throw inputError('github connector target requires an explicit repository and PR.');
      }
      return true;
    },
    forTarget(target) {
      return makeGithubConnector({ exec, env, deliveryDirectory, telemetry, now,
        boundTarget: { repo: target?.repo, pr: target?.pr } });
    },
  };
  // The inner publisher emits its precise publish.* events itself when its
  // emitter is enabled; mirror that so deliverSignal skips its generic
  // fallback events, exactly as for a directly supplied github publisher.
  Object.defineProperty(connector, 'telemetryEnabled', { value: emit.enabled });
  return connector;
}

// ---------------------------------------------------------------------------
// Webhook adapter: POSTs JSON { signal, eventId, kind } to an operator
// configured URL via an INJECTED transport. send(payload) -> {id} is the
// test/fake seam; a real fetch runs only when an explicit fetch fn is
// injected (webhook.fetch) — with no send and no fetch the adapter fails
// closed (E_CONNECTOR_TRANSPORT) and never networks by default. Optional
// find(query) is the receiver-side dedup lookup (query = the same payload
// shape): when the receiver can answer "already accepted for this
// eventId?", a crash after accept reconciles through it; without it, the
// local sent-record still reconciles the crash-after-sent-write window,
// and a crash-after-accept-before-sent-write stays unresolved (never a
// blind second POST — the pending claim refuses to re-send).
// ---------------------------------------------------------------------------
async function sendViaFetch(fetchFn, env, timeoutMs, url, payload) {
  const headers = { 'content-type': 'application/json' };
  // Auth from the environment at publish time only (mirrors the GH token
  // stripping in the watch code): the profile stores no credentials and
  // the token is read fresh on every send, never persisted or logged.
  const token = env?.SILKA_WEBHOOK_TOKEN;
  if (typeof token === 'string' && token) headers.Authorization = `Bearer ${token}`;
  const controller = typeof AbortController === 'function' ? new AbortController() : undefined;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : undefined;
  let response;
  try {
    response = await fetchFn(url, {
      method: 'POST', headers, body: JSON.stringify(payload),
      ...(controller ? { signal: controller.signal } : {}),
    });
  } catch {
    throw fail('E_WEBHOOK', 'webhook delivery was not confirmed.');
  } finally {
    if (timer) clearTimeout(timer);
  }
  if (!response?.ok) throw fail('E_WEBHOOK', 'webhook delivery was not confirmed.');
  let body;
  try {
    body = typeof response.json === 'function' ? await response.json() : JSON.parse(await response.text());
  } catch { body = undefined; }
  const id = receiptIdOf(body);
  if (id === undefined) {
    throw fail('E_DELIVERY_UNKNOWN', 'webhook delivery is pending without a receipt; no retry was sent.');
  }
  return id;
}

/**
 * Explicit real-transport builder for composition roots (the watcher):
 * returns a send(payload) that POSTs to payload URL binding. Library/tests
 * inject fakes instead; nothing here runs unless a caller injects fetch.
 */
export function createWebhookFetchSend({ fetch: fetchFn, env = process.env, timeoutMs = 15_000 } = {}) {
  if (typeof fetchFn !== 'function') throw inputError('a fetch function must be injected explicitly.');
  return async (payload, { url } = {}) => {
    if (!url) throw fail('E_CONNECTOR_TARGET', 'webhook fetch transport requires a target URL.');
    return sendViaFetch(fetchFn, env, timeoutMs, validateWebhookUrl(url), payload);
  };
}

function makeWebhookConnector({
  send, find: transportFind, fetch: fetchFn, env = process.env, url: defaultUrl,
  deliveryDirectory, telemetry, now, timeoutMs = 15_000, boundTarget,
}) {
  const emit = resolveTelemetryEmitter(telemetry, { now });
  const dir = deliveryDirectory ?? path.join(silkaConfigDir(), 'persistent-runs', 'webhook-delivery');

  function urlFor(target) {
    const url = target?.connectorOptions?.url ?? boundTarget?.connectorOptions?.url ?? defaultUrl;
    return url === undefined ? undefined : validateWebhookUrl(url);
  }
  function stateFor(signal, target) {
    const parsed = parseSignal(signal);
    const url = urlFor(target);
    const key = createHash('sha256').update(JSON.stringify(['webhook', url ?? '', signal])).digest('hex');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = path.join(dir, key + '.json');
    const state = makeState(file, key, new Set(['message', 'completed', 'failed', 'cancelled']), parsed.eventId);
    const pending = { version: 1, binding: key, eventId: parsed.eventId, status: parsed.kind, phase: 'pending' };
    return { parsed, state, pending };
  }
  async function transportFindId(query, target) {
    // find() transport is optional; the local sent record is checked first
    // by findInternal. The URL is validated even for a lookup so a bad
    // profile target fails before any transport call.
    urlFor(target);
    if (typeof transportFind !== 'function') return undefined;
    return receiptIdOf(await transportFind(query));
  }
  async function findInternal(signal, target, state, parsed) {
    const sent = state.readSent();
    if (sent) return sent.commentId;
    return transportFindId({ signal, eventId: parsed.eventId, kind: parsed.kind }, target);
  }
  async function sendPayload(payload, target) {
    if (typeof send === 'function') {
      const id = receiptIdOf(await send(payload));
      if (id === undefined) {
        throw fail('E_DELIVERY_UNKNOWN', 'webhook delivery is pending without a receipt; no retry was sent.');
      }
      return id;
    }
    if (typeof fetchFn === 'function') {
      const url = urlFor(target);
      if (!url) throw fail('E_CONNECTOR_TARGET', 'webhook fetch transport requires a target URL.');
      return sendViaFetch(fetchFn, env, timeoutMs, url, payload);
    }
    throw fail('E_CONNECTOR_TRANSPORT', 'webhook connector has no transport configured (inject send or fetch).');
  }

  const connector = {
    id: 'webhook',
    capabilities: CONNECTOR_CAPABILITIES,
    async deliver(signal, { mayPost = false, target } = {}) {
      const { parsed, state, pending } = stateFor(signal, target);
      const startedAt = emit.enabled ? performance.now() : 0;
      let finished = false;
      const finish = (id, via) => {
        if (!finished && validReceiptId(id)) {
          finished = true;
          if (emit.enabled) {
            const reconciled = via === 'reconciled';
            emit(reconciled ? 'connector.reconciled' : 'connector.posted',
              { eventId: parsed.eventId, outcome: reconciled ? 'reconciled' : 'posted',
                attributes: { connector: 'webhook', commentId: id } }, startedAt);
          }
        }
        return id;
      };
      if (emit.enabled) {
        emit('connector.deliver_attempted', { eventId: parsed.eventId, outcome: 'attempted',
          attributes: { connector: 'webhook' } }, startedAt);
      }
      const markSent = (id) => state.mutate((existing) => {
        if (existing?.phase === 'sent' && existing.commentId !== id) {
          throw fail('E_STATE', 'inconsistent webhook receipt.');
        }
        return { value: id, next: existing?.phase === 'sent' ? undefined : { ...pending, phase: 'sent', commentId: id } };
      });

      const current = state.readSent();
      if (current) return finish(current.commentId, 'reconciled');

      if (mayPost) {
        // Claim-before-post via the locked mutate (makeState): exactly one
        // claimant per [url, signal] takes the pending record.
        const decision = state.mutate((existing) => {
          if (existing) return { value: { post: false, existing } };
          return { value: { post: true }, next: pending };
        });
        if (decision.existing?.phase === 'sent') return finish(decision.existing.commentId, 'reconciled');
        if (decision.post) {
          // Heartbeat the pending record while find/send are in flight so a
          // concurrent reconciler can tell a live claimant from a crashed one.
          const beat = setInterval(() => {
            try { fs.utimesSync(state.file, new Date(), new Date()); } catch { /* replaced by the sent record */ }
          }, 200);
          beat.unref?.();
          try {
            // Find-before-post: a lost response is reconciled, never blind-retried.
            const found = await findInternal(signal, target, state, parsed);
            if (validReceiptId(found)) return finish(markSent(found), 'reconciled');
            const id = await sendPayload({ signal, eventId: parsed.eventId, kind: parsed.kind }, target);
            return finish(markSent(id), 'posted');
          } finally { clearInterval(beat); }
        }
        // Lost the claim to an existing pending record: fall through to the
        // waiting/reconciler path below (never publish again).
      }

      // Reconciler / waiting-claimant path (mayPost false, or claim lost):
      // the claimant's POST may have landed without a sent record yet.
      const firstFound = await findInternal(signal, target, state, parsed);
      if (validReceiptId(firstFound)) return finish(markSent(firstFound), 'reconciled');
      let graceMs = 0;
      for (;;) {
        const sent = state.readSent();
        if (sent) return finish(sent.commentId, 'reconciled');
        let exists = true;
        let stale = true;
        try {
          stale = Date.now() - fs.statSync(state.file).mtimeMs > CLAIM_STALE_MS;
        } catch { exists = false; /* no live claimant heartbeat */ }
        if (!exists) {
          // No claim visible yet: a claimant may be between its caller-level
          // claim and this adapter-level claim. Wait a bounded grace for it
          // to appear, then reconcile once and return (never take the claim).
          graceMs += 25;
          if (graceMs > 500) {
            const found = await findInternal(signal, target, state, parsed);
            if (validReceiptId(found)) return finish(markSent(found), 'reconciled');
            return state.readSent()?.commentId;
          }
          await delay(25);
          continue;
        }
        if (!stale) { await delay(25); continue; }
        // Stale claimant: exact reconciliation only, never a second POST.
        const found = await findInternal(signal, target, state, parsed);
        if (validReceiptId(found)) return finish(markSent(found), 'reconciled');
        return state.readSent()?.commentId;
      }
    },
    async find(signal, { target } = {}) {
      const { parsed, state } = stateFor(signal, target);
      return findInternal(signal, target, state, parsed);
    },
    async checkTarget(target) {
      // Local validation only — checkTarget never networks.
      const url = urlFor(target);
      if (url === undefined && typeof fetchFn === 'function' && typeof send !== 'function') {
        throw fail('E_CONNECTOR_TARGET', 'webhook fetch transport requires a target URL.');
      }
    },
    // Unclaimed direct-send shim for publisher-shape compatibility. The
    // claimed path is deliver() above; deliverSignal prefers deliver() when
    // present, so publish() is only for direct library callers.
    async publish(signal, { target } = {}) {
      const { parsed } = stateFor(signal, target);
      return sendPayload({ signal, eventId: parsed.eventId, kind: parsed.kind }, target);
    },
    validateTarget(target) {
      if (target?.connector && target.connector !== 'webhook') {
        throw inputError('target connector does not match the webhook connector.');
      }
      validateWebhookUrl(target?.connectorOptions?.url);
      return true;
    },
    forTarget(target) {
      if (target?.connectorOptions?.url !== undefined) validateWebhookUrl(target.connectorOptions.url);
      return makeWebhookConnector({
        send, find: transportFind, fetch: fetchFn, env, url: defaultUrl,
        deliveryDirectory, telemetry, now, timeoutMs, boundTarget: target,
      });
    },
  };
  return connector;
}

// ---------------------------------------------------------------------------
// Chat + voice adapters (§7.9 chat slice, §7.12 voice interface). Both
// mirror the webhook adapter's structure exactly — claim-before-post via
// the locked makeState, heartbeat while the transport is in flight,
// find-before-post, waiting-claimant and stale-claimant reconciliation —
// through the one shared helper below, parameterized by binding and
// transport. The green GitHub/webhook arbitration loops are NOT rewritten.
// Provider-specific HTTP (chat) and audio/speech (voice) details live only
// inside the injected transport functions; Silka core stays agnostic.
//
// Shared payload contract (all connectors): transports receive ONLY the
// opaque signal marker (chat: as `text`; voice: reduced to a short
// utterance derived from kind + eventId bytes) — never message bodies.
// ---------------------------------------------------------------------------

/** Run an injected transport call; uncoded failures become typed transport errors. */
async function callTransport(invoke, failureMessage) {
  try {
    return await invoke();
  } catch (err) {
    if (typeof err?.code === 'string' && /^E_[A-Z_]+$/.test(err.code)) throw err;
    throw fail('E_CONNECTOR_TRANSPORT', failureMessage);
  }
}

/**
 * Receipt id from a chat/voice transport result. A bare id, {id} or
 * {commentId} are accepted (bounded ids via validReceiptId); an explicit
 * non-2xx shape ({ok:false} / status outside 200–299) is a typed transport
 * error. When `required`, a missing/invalid id is the same
 * pending-without-receipt error the webhook adapter raises.
 */
function receiptFromTransport(result, required) {
  if (result && typeof result === 'object') {
    const status = typeof result.status === 'number' ? result.status
      : typeof result.statusCode === 'number' ? result.statusCode : undefined;
    if (result.ok === false || (status !== undefined && (status < 200 || status >= 300))) {
      throw fail('E_CONNECTOR_TRANSPORT', 'transport delivery was not confirmed.');
    }
  }
  const raw = result && typeof result === 'object'
    ? (result.id ?? result.commentId ?? result.utteranceId ?? result.messageId)
    : result;
  const id = validReceiptId(raw) ? raw : undefined;
  if (id === undefined && required) {
    throw fail('E_DELIVERY_UNKNOWN', 'delivery is pending without a receipt; no retry was sent.');
  }
  return id;
}

function transportReceiptId(result) { return receiptFromTransport(result, true); }
function findReceiptId(result) { return receiptFromTransport(result, false); }

/**
 * The webhook-shaped claimed-deliver arbitration, shared by chat and
 * voice: local sent record short-circuits; mayPost takes the locked
 * pending claim, heartbeats it, finds-before-posts, then sends exactly
 * once; losers/reconcilers wait on the sent record, gos stale only into
 * exact find reconciliation, and never blind-post a second copy.
 */
function makeClaimedTransportConnector({
  id, emit, deliveryDirectory, dirName, capabilities,
  bindingParts, sendViaTransport, findViaTransport, checkTargetHere,
  validateTargetHere, forTargetHere, extra = {},
}) {
  const dir = deliveryDirectory ?? path.join(silkaConfigDir(), 'persistent-runs', dirName);
  function stateFor(signal, target) {
    const parsed = parseSignal(signal);
    const parts = bindingParts(target);
    const key = createHash('sha256').update(JSON.stringify([id, ...parts, signal])).digest('hex');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = path.join(dir, key + '.json');
    const state = makeState(file, key, new Set(['message', 'completed', 'failed', 'cancelled']), parsed.eventId);
    const pending = { version: 1, binding: key, eventId: parsed.eventId, status: parsed.kind, phase: 'pending' };
    return { parsed, state, pending };
  }
  async function findInternal(signal, target, state, parsed) {
    const sent = state.readSent();
    if (sent) return sent.commentId;
    return findViaTransport(signal, parsed, target);
  }
  const connector = {
    id,
    capabilities,
    async deliver(signal, { mayPost = false, target } = {}) {
      const { parsed, state, pending } = stateFor(signal, target);
      const startedAt = emit.enabled ? performance.now() : 0;
      let finished = false;
      const finish = (receipt, via) => {
        if (!finished && validReceiptId(receipt)) {
          finished = true;
          if (emit.enabled) {
            const reconciled = via === 'reconciled';
            emit(reconciled ? 'connector.reconciled' : 'connector.posted',
              { eventId: parsed.eventId, outcome: reconciled ? 'reconciled' : 'posted',
                attributes: { connector: id, commentId: receipt } }, startedAt);
          }
        }
        return receipt;
      };
      if (emit.enabled) {
        emit('connector.deliver_attempted', { eventId: parsed.eventId, outcome: 'attempted',
          attributes: { connector: id } }, startedAt);
      }
      const markSent = (receipt) => state.mutate((existing) => {
        if (existing?.phase === 'sent' && existing.commentId !== receipt) {
          throw fail('E_STATE', 'inconsistent ' + id + ' receipt.');
        }
        return { value: receipt, next: existing?.phase === 'sent' ? undefined : { ...pending, phase: 'sent', commentId: receipt } };
      });

      const current = state.readSent();
      if (current) return finish(current.commentId, 'reconciled');

      if (mayPost) {
        // Claim-before-post via the locked mutate (makeState): exactly one
        // claimant per [binding, signal] takes the pending record.
        const decision = state.mutate((existing) => {
          if (existing) return { value: { post: false, existing } };
          return { value: { post: true }, next: pending };
        });
        if (decision.existing?.phase === 'sent') return finish(decision.existing.commentId, 'reconciled');
        if (decision.post) {
          // Heartbeat the pending record while find/send are in flight so a
          // concurrent reconciler can tell a live claimant from a crashed one.
          const beat = setInterval(() => {
            try { fs.utimesSync(state.file, new Date(), new Date()); } catch { /* replaced by the sent record */ }
          }, 200);
          beat.unref?.();
          try {
            // Find-before-post: a lost response is reconciled, never blind-retried.
            const found = await findInternal(signal, target, state, parsed);
            if (validReceiptId(found)) return finish(markSent(found), 'reconciled');
            const receipt = await sendViaTransport(signal, parsed, target);
            return finish(markSent(receipt), 'posted');
          } finally { clearInterval(beat); }
        }
        // Lost the claim to an existing pending record: fall through to the
        // waiting/reconciler path below (never publish/speak again).
      }

      // Reconciler / waiting-claimant path (mayPost false, or claim lost):
      // the claimant's transport call may have landed without a sent
      // record yet. Exact reconciliation only — the capability gate in
      // deliverSignal has already refused connectors without 'find'
      // before this point on the ambiguous-caller path.
      const firstFound = await findInternal(signal, target, state, parsed);
      if (validReceiptId(firstFound)) return finish(markSent(firstFound), 'reconciled');
      let graceMs = 0;
      for (;;) {
        const sent = state.readSent();
        if (sent) return finish(sent.commentId, 'reconciled');
        let exists = true;
        let stale = true;
        try {
          stale = Date.now() - fs.statSync(state.file).mtimeMs > CLAIM_STALE_MS;
        } catch { exists = false; /* no live claimant heartbeat */ }
        if (!exists) {
          // No claim visible yet: a claimant may be between its caller-level
          // claim and this adapter-level claim. Wait a bounded grace for it
          // to appear, then reconcile once and return (never take the claim).
          graceMs += 25;
          if (graceMs > 500) {
            const found = await findInternal(signal, target, state, parsed);
            if (validReceiptId(found)) return finish(markSent(found), 'reconciled');
            return state.readSent()?.commentId;
          }
          await delay(25);
          continue;
        }
        if (!stale) { await delay(25); continue; }
        // Stale claimant: exact reconciliation only, never a second post.
        const found = await findInternal(signal, target, state, parsed);
        if (validReceiptId(found)) return finish(markSent(found), 'reconciled');
        return state.readSent()?.commentId;
      }
    },
    async find(signal, { target } = {}) {
      const { parsed, state } = stateFor(signal, target);
      return findInternal(signal, target, state, parsed);
    },
    async checkTarget(target) {
      // Local validation only — checkTarget never networks (all adapters).
      await checkTargetHere(target);
    },
    // Unclaimed direct-send shim for publisher-shape compatibility (mirror
    // webhook publish): the claimed path is deliver() above.
    async publish(signal, { target } = {}) {
      const parsed = parseSignal(signal);
      return sendViaTransport(signal, parsed, target);
    },
    validateTarget: validateTargetHere,
    forTarget: forTargetHere,
    ...extra,
  };
  return connector;
}

// ---------------------------------------------------------------------------
// Chat adapter: a generic Slack/Discord/Telegram/WhatsApp-shaped surface.
// deliver posts { channelId, text: signal } via the injected
// send(payload) -> {id}; find (only when the transport provides it) looks
// the exact marker up via find({channelId, text: signal}) -> id|undefined.
// No vendor SDK and no provider HTTP live here: the composition root
// injects a transport closing over its provider client. Auth follows the
// webhook pattern: SILKA_CHAT_TOKEN is read from the injected env fresh on
// every publish, never stored in a profile, persisted, or logged — and
// the followup watcher strips it from bridge child envs (run-followup.mjs).
// ---------------------------------------------------------------------------
function makeChatConnector({
  send, find: transportFind, env = process.env, channelId: defaultChannelId,
  deliveryDirectory, telemetry, now, boundTarget,
}) {
  const emit = resolveTelemetryEmitter(telemetry, { now });
  if (defaultChannelId !== undefined) validateChatChannelId(defaultChannelId);
  const capabilities = typeof transportFind === 'function'
    ? ['deliver', 'find', 'checkTarget'] : ['deliver', 'checkTarget'];
  function channelFor(target) {
    const raw = target?.connectorOptions?.channelId
      ?? boundTarget?.connectorOptions?.channelId ?? defaultChannelId;
    if (raw === undefined) {
      throw fail('E_CONNECTOR_TARGET', 'chat connector requires a channelId target.');
    }
    return validateChatChannelId(raw);
  }
  async function sendChat(signal, parsed, target) {
    const channelId = channelFor(target);
    void parsed;
    if (typeof send !== 'function') {
      throw fail('E_CONNECTOR_TRANSPORT', 'chat connector has no transport configured (inject send).');
    }
    const token = env?.SILKA_CHAT_TOKEN;
    if (typeof token !== 'string' || !token) {
      throw fail('E_CONNECTOR_TRANSPORT', 'chat connector requires SILKA_CHAT_TOKEN from the environment at publish time.');
    }
    const result = await callTransport(
      () => send({ channelId, text: signal }), 'chat delivery was not confirmed.',
    );
    return transportReceiptId(result);
  }
  async function findChat(signal, parsed, target) {
    void parsed;
    const channelId = channelFor(target);
    if (typeof transportFind !== 'function') return undefined;
    const result = await callTransport(
      () => transportFind({ channelId, text: signal }), 'chat lookup was not confirmed.',
    );
    return findReceiptId(result);
  }
  return makeClaimedTransportConnector({
    id: 'chat', emit, deliveryDirectory, dirName: 'chat-delivery', capabilities,
    bindingParts: (target) => [channelFor(target)],
    sendViaTransport: sendChat,
    findViaTransport: findChat,
    checkTargetHere: async (target) => { channelFor(target); },
    validateTargetHere(target) {
      if (target?.connector && target.connector !== 'chat') {
        throw inputError('target connector does not match the chat connector.');
      }
      validateChatChannelId(target?.connectorOptions?.channelId);
      return true;
    },
    forTargetHere(target) {
      if (target?.connector && target.connector !== 'chat') {
        throw inputError('target connector does not match the chat connector.');
      }
      if (target?.connectorOptions?.channelId !== undefined) {
        validateChatChannelId(target.connectorOptions.channelId);
      }
      return makeChatConnector({
        send, find: transportFind, env, channelId: defaultChannelId,
        deliveryDirectory, telemetry, now, boundTarget: target,
      });
    },
  });
}

// ---------------------------------------------------------------------------
// Voice adapter (§7.12 smallest honest slice): text-in/text-out channel
// abstraction only — NO microphone/audio pipeline, NO STT/TTS engine.
// Outbound: deliver(signal) speaks a sanitized utterance derived ONLY from
// the signal kind + eventId bytes via the injected speak(utterance,
// {voiceId?, rate?, token?}) sink; bodies can never be spoken because the
// signal carries nothing else. Inbound: transcribe({audioRef}) delegates
// to the injected transcriber and returns validated {text, confidence?};
// the CALLER feeds that text through the existing silka_run_send /
// persistent-runs send() machinery (provenance = that instance's actor,
// redacted by send) — ingestion deliberately does not live in the
// connector. audioRef is an opaque bounded token; no audio bytes, formats
// or capture are handled here. Voice channels rarely support search, so
// capabilities are ['deliver'] unless the transport provides find.
// ---------------------------------------------------------------------------
export function voiceUtteranceForSignal(signal) {
  const { kind, eventId } = parseSignal(signal);
  const label = kind === 'completed' ? 'Completed' : 'Message';
  // Deterministic short form from the eventId bytes (first hex segment).
  return 'Silka notification. ' + label + ' event ' + eventId.slice(0, 8) + '.';
}

async function transcribeVoiceNote(transcribeFn, input) {
  if (typeof transcribeFn !== 'function') {
    throw fail('E_CONNECTOR_TRANSPORT', 'voice connector has no transcriber configured (inject transcribe).');
  }
  if (!input || typeof input !== 'object' || Array.isArray(input)
      || Object.keys(input).some((key) => key !== 'audioRef')
      || typeof input.audioRef !== 'string' || !boundedToken.test(input.audioRef)) {
    throw inputError('voice transcription requires an opaque audioRef token.');
  }
  const result = await callTransport(
    () => transcribeFn({ audioRef: input.audioRef }), 'voice transcription was not confirmed.',
  );
  if (!result || typeof result !== 'object' || Array.isArray(result)) {
    throw inputError('voice transcription returned an invalid result.');
  }
  const { text, confidence } = result;
  if (typeof text !== 'string' || !text.trim() || text.length > 12000) {
    throw inputError('voice transcription returned invalid text.');
  }
  if (confidence !== undefined
      && (typeof confidence !== 'number' || !Number.isFinite(confidence) || confidence < 0 || confidence > 1)) {
    throw inputError('voice transcription confidence must be a number between 0 and 1.');
  }
  return { text: text.trim(), ...(confidence !== undefined ? { confidence } : {}) };
}

/**
 * Standalone transcriber wrapper (the same validation the voice connector
 * exposes as connector.transcribe): createVoiceTranscriber({ transcribe })
 * -> { transcribe({audioRef}) -> {text, confidence?} }. Transport plumbing
 * only — feeding the text into a run stays with the caller via send().
 */
export function createVoiceTranscriber({ transcribe: transcribeFn } = {}) {
  return Object.freeze({
    transcribe: (input) => transcribeVoiceNote(transcribeFn, input),
  });
}

function makeVoiceConnector({
  speak, find: transportFind, transcribe: transcribeFn, env = process.env,
  voiceId: defaultVoiceId, rate: defaultRate,
  deliveryDirectory, telemetry, now, boundTarget,
}) {
  const emit = resolveTelemetryEmitter(telemetry, { now });
  const defaults = normalizeVoiceOptions({
    ...(defaultVoiceId !== undefined ? { voiceId: defaultVoiceId } : {}),
    ...(defaultRate !== undefined ? { rate: defaultRate } : {}),
  });
  const capabilities = typeof transportFind === 'function' ? ['deliver', 'find'] : ['deliver'];
  function optionsFor(target) {
    const merged = { ...defaults };
    const fromTarget = target?.connectorOptions;
    const fromBound = boundTarget?.connectorOptions;
    for (const source of [fromBound, fromTarget]) {
      if (!source) continue;
      const checked = normalizeVoiceOptions(source);
      if (checked.voiceId !== undefined) merged.voiceId = checked.voiceId;
      if (checked.rate !== undefined) merged.rate = checked.rate;
    }
    return normalizeVoiceOptions(merged);
  }
  async function sendVoice(signal, parsed, target) {
    void parsed;
    const options = optionsFor(target);
    if (typeof speak !== 'function') {
      throw fail('E_CONNECTOR_TRANSPORT', 'voice connector has no speech sink configured (inject speak).');
    }
    const utterance = voiceUtteranceForSignal(signal);
    const speakOptions = {};
    if (options.voiceId !== undefined) speakOptions.voiceId = options.voiceId;
    if (options.rate !== undefined) speakOptions.rate = options.rate;
    // Optional cloud-sink auth, read from the env at publish time only
    // (webhook pattern): never stored in a profile, persisted, or logged.
    const token = env?.SILKA_VOICE_TOKEN;
    if (typeof token === 'string' && token) speakOptions.token = token;
    const result = await callTransport(
      () => speak(utterance, speakOptions), 'voice delivery was not confirmed.',
    );
    return transportReceiptId(result);
  }
  async function findVoice(signal, parsed, target) {
    if (typeof transportFind !== 'function') return undefined;
    const options = optionsFor(target);
    const utterance = voiceUtteranceForSignal(signal);
    const result = await callTransport(
      () => transportFind({
        signal, eventId: parsed.eventId, kind: parsed.kind, utterance,
        ...(options.voiceId !== undefined ? { voiceId: options.voiceId } : {}),
      }),
      'voice lookup was not confirmed.',
    );
    return findReceiptId(result);
  }
  return makeClaimedTransportConnector({
    id: 'voice', emit, deliveryDirectory, dirName: 'voice-delivery', capabilities,
    bindingParts: (target) => [optionsFor(target).voiceId ?? ''],
    sendViaTransport: sendVoice,
    findViaTransport: findVoice,
    checkTargetHere: async (target) => { optionsFor(target); },
    validateTargetHere(target) {
      if (target?.connector && target.connector !== 'voice') {
        throw inputError('target connector does not match the voice connector.');
      }
      normalizeVoiceOptions(target?.connectorOptions ?? {});
      return true;
    },
    forTargetHere(target) {
      if (target?.connector && target.connector !== 'voice') {
        throw inputError('target connector does not match the voice connector.');
      }
      if (target?.connectorOptions !== undefined) normalizeVoiceOptions(target.connectorOptions);
      return makeVoiceConnector({
        speak, find: transportFind, transcribe: transcribeFn, env,
        voiceId: defaultVoiceId, rate: defaultRate,
        deliveryDirectory, telemetry, now, boundTarget: target,
      });
    },
    extra: {
      // Inbound plumbing only: validated transcription; ingesting the
      // text into a run is the caller's send() (boundary note above).
      transcribe: (input) => transcribeVoiceNote(transcribeFn, input),
    },
  });
}

/**
 * Connector registry (composition root): code-registered adapters only.
 *   createConnectorRegistry({ github?: {exec, env, deliveryDirectory},
 *                             webhook?: {send|fetch, find?, env, url, deliveryDirectory},
 *                             chat?: {send, find?, env, channelId?, deliveryDirectory},
 *                             voice?: {speak, find?, transcribe?, env, voiceId?, rate?, deliveryDirectory},
 *                             connectors?: [customConnector...], telemetry, now })
 * -> { get(id, target?), list(), has(id) }
 * get() with a target returns the target-bound connector; without one it
 * returns the unbound adapter (deliver/find accept an optional target).
 * Unknown ids throw E_CONNECTOR_UNKNOWN — callers (runFollowupPass) turn
 * that into typed per-row unresolved results, never a silent fallback.
 * A built-in registered without its transport (e.g. chat: {}) still
 * resolves, but publishing through it fails closed with
 * E_CONNECTOR_TRANSPORT — never a silent no-op delivery.
 */
export function createConnectorRegistry({ github, webhook, chat, voice, connectors, telemetry, now } = {}) {
  const adapters = new Map();
  const register = (connector) => {
    if (!connector || typeof connector.id !== 'string' || !connectorIdPattern.test(connector.id)) {
      throw inputError('custom connectors require a valid id.');
    }
    if (adapters.has(connector.id)) throw inputError('duplicate connector id: ' + connector.id);
    adapters.set(connector.id, connector);
  };
  if (github !== undefined && github !== null) {
    register(makeGithubConnector({
      exec: github.exec, env: github.env,
      deliveryDirectory: github.deliveryDirectory,
      telemetry: github.telemetry ?? telemetry, now: github.now ?? now,
      boundTarget: github.repo && github.pr ? { repo: github.repo, pr: github.pr } : undefined,
    }));
  }
  if (webhook !== undefined && webhook !== null) {
    register(makeWebhookConnector({
      send: webhook.send, find: webhook.find, fetch: webhook.fetch,
      env: webhook.env, url: webhook.url,
      deliveryDirectory: webhook.deliveryDirectory,
      telemetry: webhook.telemetry ?? telemetry, now: webhook.now ?? now,
      timeoutMs: webhook.timeoutMs,
    }));
  }
  if (chat !== undefined && chat !== null) {
    register(makeChatConnector({
      send: chat.send, find: chat.find, env: chat.env, channelId: chat.channelId,
      deliveryDirectory: chat.deliveryDirectory,
      telemetry: chat.telemetry ?? telemetry, now: chat.now ?? now,
    }));
  }
  if (voice !== undefined && voice !== null) {
    register(makeVoiceConnector({
      speak: voice.speak, find: voice.find, transcribe: voice.transcribe,
      env: voice.env, voiceId: voice.voiceId, rate: voice.rate,
      deliveryDirectory: voice.deliveryDirectory,
      telemetry: voice.telemetry ?? telemetry, now: voice.now ?? now,
    }));
  }
  if (connectors !== undefined) {
    if (!Array.isArray(connectors)) throw inputError('connectors must be an array of connector objects.');
    for (const connector of connectors) register(connector);
  }
  return {
    get(id, target) {
      const connector = adapters.get(id);
      if (!connector) throw fail('E_CONNECTOR_UNKNOWN', 'unknown connector id: ' + String(id));
      if (target !== undefined && typeof connector.forTarget === 'function') return connector.forTarget(target);
      return connector;
    },
    has(id) { return adapters.has(id); },
    list() {
      return [...adapters.values()].map((connector) => ({
        id: connector.id, capabilities: capabilitiesOf(connector),
      }));
    },
  };
}

/**
 * Watcher composition helper: build the registry a watch loop should pass
 * to runFollowupPass for this profile target. Explicit webhook/github/
 * chat/voice opts (or a ready registry handled by the caller) win. For a
 * webhook target with no explicit opts, the REAL fetch transport is
 * injected here — at the composition root only, never as a library
 * default — with auth read from the process environment at publish time.
 * For chat/voice targets with no explicit opts, a transport-less adapter
 * is registered so rows fail closed with E_CONNECTOR_TRANSPORT (chat
 * additionally needs SILKA_CHAT_TOKEN in the env at publish time); no
 * provider transport is invented here. For github (or default) targets
 * this returns undefined so the historical downstream github publisher
 * path (and any injected legacy publisher) is preserved byte-for-byte.
 */
export function connectorRegistryForTarget(target, {
  telemetry, now, webhook, github, chat, voice, connectors, deliveryDirectory,
} = {}) {
  if (webhook || github || chat || voice || connectors) {
    return createConnectorRegistry({ webhook, github, chat, voice, connectors, telemetry, now });
  }
  const connectorId = target?.connector ?? DEFAULT_CONNECTOR_ID;
  if (connectorId === 'webhook') {
    return createConnectorRegistry({
      webhook: {
        fetch: globalThis.fetch, env: process.env,
        ...(deliveryDirectory ? { deliveryDirectory } : {}),
      },
      telemetry, now,
    });
  }
  if (connectorId === 'chat' || connectorId === 'voice') {
    const opts = {
      env: process.env,
      ...(deliveryDirectory ? { deliveryDirectory } : {}),
    };
    return createConnectorRegistry({
      [connectorId]: opts,
      telemetry, now,
    });
  }
  return undefined;
}
