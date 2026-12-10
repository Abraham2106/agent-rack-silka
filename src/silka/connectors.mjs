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
// chat/email/calendar/voice transports ship as new code-reviewed adapters
// behind this same interface (registered ids added to
// BUILTIN_CONNECTOR_IDS), not as config-loaded plugins.

export const DEFAULT_CONNECTOR_ID = 'github';
export const BUILTIN_CONNECTOR_IDS = Object.freeze(['github', 'webhook']);
export const CONNECTOR_CAPABILITIES = Object.freeze(['deliver', 'find', 'checkTarget']);

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const connectorIdPattern = /^[a-z][a-z0-9_-]{0,63}$/;
const repository = /^[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9_.-]{1,100}$/i;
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

/**
 * Connector registry (composition root): code-registered adapters only.
 *   createConnectorRegistry({ github?: {exec, env, deliveryDirectory},
 *                             webhook?: {send|fetch, find?, env, url, deliveryDirectory},
 *                             connectors?: [customConnector...], telemetry, now })
 * -> { get(id, target?), list(), has(id) }
 * get() with a target returns the target-bound connector; without one it
 * returns the unbound adapter (deliver/find accept an optional target).
 * Unknown ids throw E_CONNECTOR_UNKNOWN — callers (runFollowupPass) turn
 * that into typed per-row unresolved results, never a silent fallback.
 */
export function createConnectorRegistry({ github, webhook, connectors, telemetry, now } = {}) {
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
 * to runFollowupPass for this profile target. Explicit webhook/github opts
 * (or a ready registry handled by the caller) win. For a webhook target
 * with no explicit opts, the REAL fetch transport is injected here — at the
 * composition root only, never as a library default — with auth read from
 * the process environment at publish time. For github (or default) targets
 * this returns undefined so the historical downstream github publisher
 * path (and any injected legacy publisher) is preserved byte-for-byte.
 */
export function connectorRegistryForTarget(target, {
  telemetry, now, webhook, github, connectors, deliveryDirectory,
} = {}) {
  if (webhook || github || connectors) {
    return createConnectorRegistry({ webhook, github, connectors, telemetry, now });
  }
  if ((target?.connector ?? DEFAULT_CONNECTOR_ID) === 'webhook') {
    return createConnectorRegistry({
      webhook: {
        fetch: globalThis.fetch, env: process.env,
        ...(deliveryDirectory ? { deliveryDirectory } : {}),
      },
      telemetry, now,
    });
  }
  return undefined;
}
