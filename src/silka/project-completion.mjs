import fs from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { silkaConfigDir } from './paths.mjs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { withFileLock, writeDurableJson } from './lock.mjs';
import { bindTelemetryEmitter, resolveTelemetryEmitter } from './telemetry.mjs';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const terminal = new Set(['completed', 'failed', 'cancelled']);
const positive = (n) => Number.isSafeInteger(n) && n > 0;
const fail = (message) => new Error(message);
// A pending record with an mtime older than this has no live claimant: its
// publisher stopped refreshing it (see the heartbeats in deliver/deliverSignal).
// Exported for the connector adapters (connectors.mjs), which reuse this exact
// stale-claimant rule instead of restating it.
export const CLAIM_STALE_MS = 2000;

// A delivery receipt id: GitHub comment ids are positive integers; generic
// connectors (webhook receivers) may return bounded string ids. Anything else
// (0, '', null, oversized) is not a receipt. Exported for connectors.mjs.
export function validReceiptId(value) {
  return positive(value) || (typeof value === 'string' && value.length >= 1 && value.length <= 256);
}

export { parseCompletionArgs } from './completion-args.mjs';

// Shared delivery-state primitive (claim-before-post via a locked mutate,
// sent records written by atomic rename). Exported so connector adapters in
// connectors.mjs reuse the SAME locked-claim semantics instead of copying a
// second state file; connectors.mjs imports this module and nothing here
// imports connectors.mjs, so there is no import cycle. The optional
// `isValidId` lets a connector accept its own receipt-id shape; the default
// (validReceiptId: positive int or bounded string) preserves every existing
// GitHub record check — github ids are positive ints and are unaffected.
export function makeState(file, binding, statuses = terminal, expectedEventId, { isValidId = validReceiptId } = {}) {
  function read() {
    let current;
    try { current = JSON.parse(fs.readFileSync(file, 'utf8')); }
    catch (err) { if (err.code !== 'ENOENT') throw fail('E_STATE: could not read the local record.'); }
    if (current && (current.version !== 1 || current.binding !== binding || typeof current.eventId !== 'string' || !uuid.test(current.eventId)
      || (expectedEventId !== undefined && current.eventId !== expectedEventId)
      || !['pending', 'sent'].includes(current.phase) || !statuses.has(current.status)
      || (current.phase === 'sent' && !isValidId(current.commentId)))) {
      throw fail('E_STATE: record is invalid or bound to a different turn, session or target.');
    }
    return current;
  }

  return {
    file,
    readSent() {
      // An exact sent receipt is terminal; its writer only uses atomic rename.
      try {
        const value = read();
        if (value?.phase === 'sent') return value;
      } catch { /* retry under lock */ }
      return undefined;
    },
    mutate(fn) {
      return withFileLock(file + '.lock', () => {
        const { value, next } = fn(read());
        if (next) writeDurableJson(file, next);
        return value;
      });
    },
  };
}

export function githubCompletionPublisher({ repo, pr }, { exec = promisify(execFile), env = process.env,
  deliveryDirectory = path.join(silkaConfigDir(), 'persistent-runs', 'github-delivery'), telemetry, now } = {}) {
  const emit = resolveTelemetryEmitter(telemetry, { now });
  const endpoint = `repos/${repo}/issues/${pr}/comments`;
  async function api(...args) {
    try {
      const { stdout } = await exec('gh', ['api', '--hostname', 'github.com', ...args], {
        env: { ...env, GH_PROMPT_DISABLED: '1' }, timeout: 15_000, maxBuffer: 2 * 1024 * 1024, windowsHide: true,
      });
      return JSON.parse(stdout);
    } catch { throw fail('E_GITHUB: operation not confirmed; check local gh access.'); }
  }
  const publisher = {
    async deliver(signal, { mayPost }) {
      const startedAt = emit.enabled ? performance.now() : 0;
      // Both watch-completion and watch-runs may observe the same event.
      // Reserve by destination and the opaque marker, never by caller state path.
      const key = createHash('sha256').update(JSON.stringify([repo.toLowerCase(), pr, signal])).digest('hex');
      const file = path.join(deliveryDirectory, key + '.json');
      fs.mkdirSync(deliveryDirectory, { recursive: true, mode: 0o700 });
      const eventId = signal.split(' ')[1];
      const state = makeState(file, key, new Set(['message']), eventId);
      const current = state.readSent();
      if (current) return current.commentId;
      const pending = { version: 1, binding: key, eventId, status: 'message', phase: 'pending' };
      const decision = state.mutate((existing) => {
        // A reconciliation-only caller must not take the publisher's claim.
        if (existing || !mayPost) return { value: { post: false, existing } };
        return { value: { post: true }, next: pending };
      });
      if (decision.existing?.phase === 'sent') return decision.existing.commentId;
      const markSent = (id) => state.mutate((existing) => {
        if (existing?.phase === 'sent' && existing.commentId !== id) throw fail('E_STATE: inconsistent GitHub receipt.');
        return { value: id, next: existing?.phase === 'sent' ? undefined : { ...pending, phase: 'sent', commentId: id } };
      });
      if (decision.post) {
        if (emit.enabled) {
          emit('publish.claim_acquired', { eventId, outcome: 'claimed', attributes: { via: 'publisher' } }, startedAt);
        }
        // The pending record is the claim. Refresh its mtime while find/POST are
        // in flight so a concurrent reconciler can tell a live claimant (wait
        // for its sent record) from a crashed one (exact-marker reconcile).
        const beat = setInterval(() => {
          try { fs.utimesSync(file, new Date(), new Date()); } catch { /* replaced by the sent record */ }
        }, 200);
        beat.unref?.();
        try {
          // Reconcile historical deliveries before POST; a lost response is never retried blindly.
          const found = await publisher.find(signal);
          if (positive(found)) {
            if (emit.enabled) {
              emit('publish.reconcile_found', { eventId, outcome: 'found',
                attributes: { via: 'pre-post', commentId: found } }, startedAt);
            }
            return markSent(found);
          }
          const id = await publisher.publish(signal);
          if (!positive(id)) return state.readSent()?.commentId;
          if (emit.enabled) {
            emit('publish.posted', { eventId, outcome: 'posted',
              attributes: { via: 'publish', commentId: id } }, startedAt);
          }
          return markSent(id);
        } finally { clearInterval(beat); }
      }
      if (!decision.existing) {
        // No claimant: reconcile once, promptly; never take the publisher's claim.
        const found = await publisher.find(signal);
        if (!positive(found)) return state.readSent()?.commentId;
        if (emit.enabled) {
          emit('publish.reconcile_found', { eventId, outcome: 'found',
            attributes: { via: 'reconcile-only', commentId: found } }, startedAt);
        }
        return markSent(found);
      }
      // A claimant owns the pending record. Its POST may have landed without a
      // sent record yet; otherwise wait while it heartbeats, and only a stale
      // claimant falls back to exact-marker reconciliation. Never publish again.
      const found = await publisher.find(signal);
      if (positive(found)) {
        if (emit.enabled) {
          emit('publish.reconcile_found', { eventId, outcome: 'found',
            attributes: { via: 'waiting-claimant', commentId: found } }, startedAt);
        }
        return markSent(found);
      }
      for (;;) {
        const sent = state.readSent();
        if (sent) return sent.commentId;
        let stale = true;
        try { stale = Date.now() - fs.statSync(file).mtimeMs > CLAIM_STALE_MS; } catch { /* no live claimant heartbeat */ }
        if (stale) {
          const id = await publisher.find(signal);
          if (!positive(id)) return state.readSent()?.commentId;
          if (emit.enabled) {
            emit('publish.stale_fallback', { eventId, outcome: 'found',
              attributes: { via: 'stale-claimant', commentId: id } }, startedAt);
          }
          return markSent(id);
        }
        await delay(25);
      }
    },
    async checkTarget() {
      const target = await api(`repos/${repo}/pulls/${pr}`);
      if (target?.number !== pr || target?.state !== 'open'
          || target?.base?.repo?.full_name?.toLowerCase() !== repo) {
        throw fail('E_GITHUB: the target is not the specified open PR.');
      }
    },
    async publish(body) {
      // Body text travels in a 0600 temp file gh reads via -F body=@file
      // (gh api --help: a field value starting with @ is read from that
      // file), never in argv where any local process could read it from
      // the process list. The file is removed once gh has consumed it.
      const file = path.join(os.tmpdir(), 'silka-gh-body-' + randomUUID() + '.txt');
      fs.writeFileSync(file, String(body), { mode: 0o600 });
      try {
        return (await api(endpoint, '--method', 'POST', '-F', 'body=@' + file)).id;
      } finally {
        fs.rmSync(file, { force: true });
      }
    },
    async find(body) {
      const user = await api('user');
      if (typeof user?.login !== 'string' || !user.login) throw fail('E_GITHUB: could not verify the author.');
      const pages = await api(endpoint + '?per_page=100', '--paginate', '--slurp');
      if (!Array.isArray(pages) || pages.some((page) => !Array.isArray(page))) throw fail('E_GITHUB: invalid comments.');
      const matches = pages.flat().filter((c) => c.body === body
        && c.user?.login?.toLowerCase() === user.login.toLowerCase() && positive(c.id));
      if (matches.length > 1) throw fail('E_DELIVERY_UNKNOWN: more than one matching test comment exists.');
      return matches[0]?.id;
    },
  };
  // Lets deliverSignal skip its generic fallback events when this publisher
  // already emits the precise claim/posted/reconcile events itself.
  Object.defineProperty(publisher, 'telemetryEnabled', { value: emit.enabled });
  return publisher;
}

// Connector capability view for the deliverSignal gate below, duck-typed so
// this module never imports connectors.mjs (which imports this module — no
// cycle). An explicit `capabilities` array wins; otherwise capabilities are
// inferred from the publisher shape, which keeps every pre-connector fake
// publisher ({publish,find} etc.) working unchanged.
function publisherCapabilities(publisher) {
  if (Array.isArray(publisher?.capabilities)) return publisher.capabilities;
  const caps = [];
  if (typeof publisher?.deliver === 'function' || typeof publisher?.publish === 'function') caps.push('deliver');
  if (typeof publisher?.find === 'function') caps.push('find');
  if (typeof publisher?.checkTarget === 'function') caps.push('checkTarget');
  return caps;
}

// A resolved connector (from connectors.mjs) binds itself to this call's
// target (repo/pr for github, connectorOptions.url for webhook) via
// forTarget when it provides one; a plain connector/publisher object is used
// as-is. Connectors are operator-configured destinations resolved by the
// watcher/operator — never agent tools (see connectors.mjs boundary note).
// The 'deliver' capability requirement is enforced at pass resolution
// (run-followup.mjs) for registry/connector mode; the raw publisher slot
// here also accepts find-only recovery publishers, whose safety is the
// deliverSignal gate below (reconciliation requires 'find').
function bindConnector(connector, opts) {
  return typeof connector?.forTarget === 'function' ? connector.forTarget(opts) : connector;
}

export async function watchCompletion(opts, { status, publisher, connector, now = Date.now, sleep = delay, telemetry } = {}) {
  const emit = resolveTelemetryEmitter(telemetry, { now });
  const { projectSessionId, sessionId, turn, messageId, repo, pr, stateFile, timeoutMs, runId } = opts;
  const context = { projectSessionId, sessionId, ...(runId ? { runId } : {}), ...(messageId ? {} : { turn }) };
  const target = messageId ? { messageId } : { turn };
  const binding = JSON.stringify([projectSessionId, sessionId, messageId ?? turn, repo, pr, ...(runId ? [runId] : [])]);
  const state = makeState(stateFile, binding);
  const existing = state.readSent() ?? state.mutate((value) => ({ value }));
  if (existing?.phase === 'sent') return existing;
  publisher ??= connector ? bindConnector(connector, opts) : undefined;
  publisher ??= githubCompletionPublisher(opts, { telemetry: bindTelemetryEmitter(emit, context) });
  if (!existing) await publisher.checkTarget?.();
  let connection;
  if (!existing && !status) {
    const { connectProjectClient } = await import('./project-reconnect.mjs');
    const env = Object.fromEntries(Object.entries(process.env)
      .filter(([key]) => !/^(?:GH|GITHUB)_(?:ENTERPRISE_)?TOKEN$/i.test(key)));
    connection = await connectProjectClient(opts.profile, { env });
  }
  const readStatus = status ?? (() => runId
    ? connection.call('silka_run_observe', { runId, projectSessionId, sessionId, ...target })
    : connection.call('silka_delegation_status', { projectSessionId, sessionId }));

  let current = existing;
  let post = false;
  try {
    const deadline = now() + timeoutMs;
    while (!current) {
      const observed = await readStatus();
      if (runId && observed?.state !== 'pending'
          && (observed?.state !== 'terminal' || !uuid.test(observed.eventId ?? '') || !terminal.has(observed.status))) {
        throw fail('E_STATUS: could not verify the run event.');
      }
      const receipt = runId ? { ...observed, sessionId, turn } : observed;
      if (!runId && (receipt?.sessionId !== sessionId || (receipt.turn != null && !positive(receipt.turn))
        || (receipt.turn ?? 1) > turn || ['unavailable', 'launch-unknown'].includes(receipt.status))) {
        throw fail('E_STATUS: could not verify the session or turn.');
      }
      if (runId ? receipt.state === 'terminal' : receipt.turn === turn && terminal.has(receipt.status)) {
        const decision = state.mutate((value) => {
          if (value) return { value: { current: value, post: false } };
          const next = { version: 1, binding, phase: 'pending', eventId: runId ? receipt.eventId : randomUUID(), status: receipt.status };
          return { value: { current: next, post: true }, next };
        });
        ({ current, post } = decision);
        break;
      }
      if (now() >= deadline) throw fail('E_TIMEOUT: the turn has not finished yet.');
      await sleep(Math.min(1000, Math.max(0, deadline - now())));
    }
  } finally { await connection?.close().catch(() => {}); }
  if (current.phase === 'sent') return current;

  return deliverSignal(state, current, post, publisher, 'silka:completed ', emit, context);
}

export async function publishRunMessage(opts, publisher, telemetry, connector) {
  const emit = resolveTelemetryEmitter(telemetry ?? opts.telemetry, { now: opts.now });
  const { projectSessionId, runId, eventId, repo, pr, stateFile } = opts;
  if (![projectSessionId, runId, eventId].every((value) => typeof value === 'string' && uuid.test(value))) {
    throw fail('E_INPUT: invalid run message.');
  }
  const context = { runId, projectSessionId };
  const binding = JSON.stringify([projectSessionId, runId, eventId, repo, pr, 'message']);
  const state = makeState(stateFile, binding, new Set(['message']), eventId);
  const existing = state.readSent() ?? state.mutate((value) => ({ value }));
  if (existing?.phase === 'sent') return existing;
  publisher ??= connector ? bindConnector(connector, opts) : undefined;
  publisher ??= githubCompletionPublisher(opts, { telemetry: bindTelemetryEmitter(emit, context) });
  if (!existing) await publisher.checkTarget?.();
  const { current, post } = state.mutate((value) => {
    if (value) return { value: { current: value, post: false } };
    const next = { version: 1, binding, phase: 'pending', eventId, status: 'message' };
    return { value: { current: next, post: true }, next };
  });
  if (current.phase === 'sent') return current;
  return deliverSignal(state, current, post, publisher, 'silka:message ', emit, context);
}

async function deliverSignal(state, current, post, publisher, prefix, emit, context = {}) {
  const startedAt = emit?.enabled ? performance.now() : 0;
  const signal = prefix + current.eventId;
  const markSent = (commentId) => state.mutate((value) => {
    if (value?.eventId !== current.eventId || (value.phase === 'sent' && value.commentId !== commentId)) {
      throw fail('E_STATE: the receipt does not match the reserved event.');
    }
    const next = { ...current, phase: 'sent', commentId };
    return { value: next, next: value.phase === 'sent' ? undefined : next };
  });
  // Capability gate (connectors slice): reconciliation requires 'find'. When
  // this caller did NOT win the claim (`post` false) a prior claim exists and
  // its outcome is ambiguous — a connector without find capability must refuse
  // here instead of letting its deliver() blind-post a second copy. This is
  // the single choke point for watchCompletion and publishRunMessage alike.
  // Scoped to connector-shaped publishers (explicit capabilities, or a
  // deliver()-delegating publisher): a legacy publish-only publisher keeps
  // its historical wait-for-sent loop below, and only refuses (typed, at the
  // stale point) when reconciliation would actually need its missing find.
  const caps = publisherCapabilities(publisher);
  if (!post && !caps.includes('find')
      && (Array.isArray(publisher?.capabilities) || typeof publisher?.deliver === 'function')) {
    throw fail('E_CONNECTOR_CAPABILITY: the resolved connector cannot reconcile an ambiguous delivery (find capability required).');
  }
  if (publisher.deliver) {
    // The publisher's shared claim (publisher.deliver) arbitrates and waits.
    // A github publisher with its own sink emits the precise events itself
    // (telemetryEnabled); otherwise emit generic claim/posted here so an
    // externally supplied publisher still leaves a trace.
    const precise = publisher.telemetryEnabled === true;
    if (!precise && emit?.enabled && post) {
      emit('publish.claim_acquired', { ...context, eventId: current.eventId, outcome: 'claimed',
        attributes: { via: 'deliver' } }, startedAt);
    }
    const commentId = await publisher.deliver(signal, { mayPost: post });
    if (!validReceiptId(commentId)) throw fail('E_DELIVERY_UNKNOWN: delivery is pending without a receipt; no retry was sent.');
    if (!precise && emit?.enabled) {
      emit('publish.posted', { ...context, eventId: current.eventId, outcome: 'posted',
        attributes: { via: 'deliver', commentId } }, startedAt);
    }
    return markSent(commentId);
  }
  if (post) {
    if (emit?.enabled) {
      emit('publish.claim_acquired', { ...context, eventId: current.eventId, outcome: 'claimed',
        attributes: { via: 'caller' } }, startedAt);
    }
    // The pending record is the claim, made atomic by the locked mutate in the
    // caller. Refresh its mtime while the POST is in flight so a concurrent
    // reconciler can tell a live claimant (wait for its sent record) from a
    // crashed one (reconcile by exact marker; never publish again blindly).
    const beat = setInterval(() => {
      try { fs.utimesSync(state.file, new Date(), new Date()); } catch { /* replaced by the sent record */ }
    }, 200);
    beat.unref?.();
    try {
      const commentId = await publisher.publish(signal);
      if (!validReceiptId(commentId)) throw fail('E_DELIVERY_UNKNOWN: delivery is pending without a receipt; no retry was sent.');
      if (emit?.enabled) {
        emit('publish.posted', { ...context, eventId: current.eventId, outcome: 'posted',
          attributes: { via: 'publish', commentId } }, startedAt);
      }
      return markSent(commentId);
    } finally { clearInterval(beat); }
  }
  for (;;) {
    const sent = state.readSent();
    if (sent) return sent;
    let stale = true;
    try { stale = Date.now() - fs.statSync(state.file).mtimeMs > CLAIM_STALE_MS; } catch { /* no live claimant heartbeat */ }
    if (stale) {
      if (typeof publisher.find !== 'function') {
        throw fail('E_CONNECTOR_CAPABILITY: the resolved connector cannot reconcile an ambiguous delivery (find capability required).');
      }
      const commentId = await publisher.find(signal);
      if (!validReceiptId(commentId)) throw fail('E_DELIVERY_UNKNOWN: delivery is pending without a receipt; no retry was sent.');
      if (emit?.enabled) {
        emit('publish.stale_fallback', { ...context, eventId: current.eventId, outcome: 'found',
          attributes: { via: 'stale-claimant', commentId } }, startedAt);
      }
      return markSent(commentId);
    }
    // Pace with a real timer, not the caller's polling sleep: an instant
    // injected sleep would spin on microtasks and starve the claimant's POST.
    await delay(25);
  }
}
