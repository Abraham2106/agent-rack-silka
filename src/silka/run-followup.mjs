import fs from 'node:fs';
import path from 'node:path';
import { publishRunMessage, watchCompletion } from './project-completion.mjs';
import { silkaConfigDir } from './paths.mjs';
import {
  createJsonlTelemetrySink, resolveTelemetryEmitter, resolveTelemetryFile, telemetryFileFromConfig,
} from './telemetry.mjs';
import {
  FALLBACK_POLL_MS, RECONNECT_DELAY_MS, createStoreWatchWake,
} from './watch-wake.mjs';
import {
  assertDeliverCapability, connectorRegistryForTarget, createConnectorRegistry,
  normalizeConnectorOptions,
} from './connectors.mjs';

/**
 * @typedef {{ [key: string]: unknown }} LooseObject
 * @typedef {Error & { code: string }} CodedError
 * @typedef {{ projectSessionId?: unknown, repo?: unknown, pr?: unknown, wakeOnMessages?: unknown, connector?: unknown, connectorOptions?: unknown }} CompletionTargetInput
 * @typedef {{ projectSessionId: string, repo: string, pr: number, wakeOnMessages: boolean, connector: string, connectorOptions: LooseObject }} CompletionTarget
 * @typedef {(name: string, args: LooseObject) => Promise<unknown>} CallFn
 * @typedef {{ id: string, runId: string, projectSessionId: string, sessionId?: string, messageId?: string, turn?: number, eventId?: string }} FollowupRow
 * @typedef {{ target?: CompletionTarget | null, targets?: FollowupRow[] }} FollowupListing
 * @typedef {{ id: string, state: string, code?: string, eventId?: string, commentId?: unknown, [key: string]: unknown }} PublishResult
 * @typedef {{ publisher: unknown, connectorId: string, mode: string, error?: unknown }} PassResolution
 * @typedef {{ target?: CompletionTarget | null, directory?: string, call: CallFn, publisher?: unknown, connector?: unknown, connectors?: unknown, connectorRegistry?: unknown, telemetry?: unknown, now?: unknown }} RunFollowupPassOpts
 * @typedef {{ id?: string, forTarget?: (target: unknown) => unknown, [key: string]: unknown }} ConnectorLike
 * @typedef {{ call: CallFn, close: () => Promise<unknown> }} ProjectConnection
 * @typedef {import('./project-completion.mjs').StatusResult} StatusResult
 * @typedef {import('./watch-wake.mjs').WakeGate} WakeGate
 * @typedef {{ once?: boolean, telemetry?: unknown, telemetryFile?: string, now?: unknown, connect?: () => Promise<ProjectConnection>, directory?: string, runsDirectory?: string, wake?: unknown, publisher?: unknown, connector?: unknown, connectors?: unknown, connectorRegistry?: unknown, webhook?: unknown, github?: unknown, chat?: unknown, voice?: unknown, fallbackMs?: number, reconnectDelayMs?: number, sleep?: unknown, timers?: unknown, signal?: AbortSignal, log?: (line: string) => void, onRows?: (rows: PublishResult[]) => (Promise<unknown> | unknown), onFallbackPickup?: (rows: PublishResult[]) => void, quiet?: boolean }} WatchRunFollowupsOpts
 */

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const repository = /^[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9_.-]{1,100}$/i;
/** @type {(code: string, message: string) => CodedError} */
const error = (code, message) => Object.assign(new Error(code + ': ' + message), { code });

// runCompletion gains optional `connector` (default 'github' — old profiles
// parse with identical old-field semantics plus this default) and optional
// `connectorOptions` (validated per connector in connectors.mjs: webhook
// {url} https-or-loopback, chat {channelId}, voice {voiceId?, rate?} — all
// credential-free, auth comes from the environment at publish time; github
// stores no options at all). Unknown connector ids fail here with E_INPUT;
// ids that are only registered programmatically still resolve (or fail
// typed) at pass time in runFollowupPass when a target object is supplied
// directly.
/**
 * @param {unknown} value
 * @returns {CompletionTarget}
 */
export function completionTarget(value) {
  const { projectSessionId, repo, pr, wakeOnMessages = false, connector, connectorOptions } = /** @type {CompletionTargetInput} */ (value ?? {});
  const repoName = typeof repo === 'string' ? repo.split('/')[1] : undefined;
  if (!value || Object.keys(/** @type {LooseObject} */ (value)).some((key) => !['projectSessionId', 'repo', 'pr', 'wakeOnMessages', 'connector', 'connectorOptions'].includes(key))
    || typeof projectSessionId !== 'string' || !uuid.test(projectSessionId)
    || typeof repo !== 'string' || !repository.test(repo) || repoName === '.' || repoName === '..'
    || !Number.isSafeInteger(pr) || /** @type {number} */ (pr) < 1 || typeof wakeOnMessages !== 'boolean') throw error('E_INPUT', 'runCompletion requires an explicit project, repository and PR.');
  const connectorId = connector ?? 'github';
  if (typeof connectorId !== 'string') throw error('E_INPUT', 'runCompletion.connector must be a connector id.');
  /** @type {LooseObject} */
  let normalizedOptions;
  try {
    normalizedOptions = normalizeConnectorOptions(connectorId, connectorOptions);
  } catch (err) {
    if ((/** @type {{ code?: unknown } | null | undefined} */ (err))?.code === 'E_INPUT') throw err;
    throw error('E_INPUT', 'runCompletion connector options are invalid.');
  }
  return { projectSessionId: /** @type {string} */ (projectSessionId), repo: /** @type {string} */ (repo).toLowerCase(), pr: /** @type {number} */ (pr), wakeOnMessages: /** @type {boolean} */ (wakeOnMessages), connector: connectorId, connectorOptions: normalizedOptions };
}

// Resolve the delivery publisher for a pass at pass start, by
// target.connector (default 'github'). Precedence: an explicitly supplied
// connector registry / connector list / single resolved connector wins;
// a legacy raw `publisher` keeps serving github targets exactly as before;
// with neither, github targets keep the historical downstream default
// publisher (undefined here) and non-github targets fail typed — an
// unknown connector id is NEVER a silent fallback to github. Resolution
// and the 'deliver' capability check happen once, before any row posts.
/**
 * @param {{ target?: CompletionTarget | null, publisher?: unknown, connector?: unknown, connectors?: unknown, connectorRegistry?: unknown }} opts
 * @returns {PassResolution}
 */
function resolvePassPublisher({ target, publisher, connector, connectors, connectorRegistry }) {
  const connectorId = target?.connector ?? 'github';
  try {
    if (connectorRegistry || connectors) {
      const registry = /** @type {import('./connectors.mjs').ConnectorRegistry} */ (connectorRegistry ?? createConnectorRegistry({ connectors: /** @type {import('./connectors.mjs').Connector[] | undefined} */ (connectors) }));
      const resolved = registry.get(connectorId, /** @type {import('./connectors.mjs').ConnectorTarget | undefined} */ (target));
      assertDeliverCapability(resolved);
      return { publisher: resolved, connectorId, mode: 'connector' };
    }
    if (connector) {
      const connectorObj = /** @type {ConnectorLike} */ (connector);
      if (connectorObj.id && connectorObj.id !== connectorId) {
        throw error('E_CONNECTOR_UNKNOWN', 'unknown connector id: ' + connectorId);
      }
      const resolved = typeof connectorObj.forTarget === 'function' ? connectorObj.forTarget(target) : connectorObj;
      assertDeliverCapability(/** @type {import('./connectors.mjs').Connector} */ (resolved));
      return { publisher: resolved, connectorId, mode: 'connector' };
    }
    if (publisher) {
      if (connectorId !== 'github') throw error('E_CONNECTOR_UNKNOWN', 'unknown connector id: ' + connectorId);
      return { publisher, connectorId, mode: 'legacy' };
    }
    if (connectorId !== 'github') throw error('E_CONNECTOR_UNKNOWN', 'unknown connector id: ' + connectorId);
    return { publisher: undefined, connectorId, mode: 'default-github' };
  } catch (err) {
    return { publisher: undefined, connectorId, mode: 'connector', error: err };
  }
}

/**
 * @param {RunFollowupPassOpts} opts
 * @returns {Promise<PublishResult[]>}
 */
export async function runFollowupPass({ target, directory, call, publisher, connector, connectors, connectorRegistry, telemetry, now }) {
  const emit = resolveTelemetryEmitter(telemetry, { now });
  const tgt = /** @type {CompletionTarget} */ (target);
  const dir = /** @type {string} */ (directory);
  const listing = /** @type {FollowupListing} */ (await call('silka_run_followups', {}));
  const { target: authorized, targets } = listing;
  if (authorized?.projectSessionId !== tgt.projectSessionId || authorized?.repo !== tgt.repo
      || authorized?.pr !== tgt.pr || Boolean(authorized.wakeOnMessages) !== Boolean(tgt.wakeOnMessages)
      || (authorized.connector ?? 'github') !== (tgt.connector ?? 'github') || !Array.isArray(targets)) {
    throw error('E_SCOPE', 'The profile target does not match.');
  }
  const resolution = resolvePassPublisher({ target, publisher, connector, connectors, connectorRegistry });
  const resolvedPublisher = resolution.publisher;
  const connectorField = resolution.mode === 'connector' ? { connector: resolution.connectorId } : {};
  /** @type {PublishResult[]} */
  const results = [];
  for (const row of targets) {
    if (row.projectSessionId !== tgt.projectSessionId || !/^[a-f0-9]{64}$/.test(row.id)) {
      throw error('E_SCOPE', 'Follow-up record is out of scope.');
    }
    const { id, runId, projectSessionId, sessionId, messageId, turn, eventId } = row;
    const rowStartedAt = emit.enabled ? performance.now() : 0;
    if (resolution.error) {
      const resError = /** @type {{ code?: unknown, message?: unknown } | null | undefined} */ (resolution.error);
      const code = /** @type {string} */ (resError?.code ?? /^E_[A-Z_]+/.exec(String(resError?.message ?? ''))?.[0] ?? 'E_RUNTIME');
      results.push({ id, state: 'unresolved', code, ...connectorField });
      if (emit.enabled) {
        emit('publish.unresolved', { runId, projectSessionId, ...(eventId ? { eventId } : {}),
          ...(sessionId ? { sessionId } : {}), ...(messageId ? {} : turn != null ? { turn } : {}),
          followupId: id, outcome: 'unresolved', errorCode: code,
          attributes: { code, connector: resolution.connectorId, ...(messageId ? { messageId } : {}) } }, rowStartedAt);
      }
      continue;
    }
    if (eventId) {
      if (!tgt.wakeOnMessages || !uuid.test(eventId)) throw error('E_SCOPE', 'Message notification is not authorized.');
      // Safety policy (§7.10): this publish carries only an opaque marker
      // (a notification, not content), so kind 'publish' + markerOnly
      // allows it without approval in safety-policy.mjs. Content publishes
      // would be kind 'publish' without markerOnly and stay gated there;
      // they do not flow through this pass.
      try {
        const result = await publishRunMessage({ ...tgt, runId, eventId, stateFile: path.join(dir, id + '.json'), telemetry, now }, resolvedPublisher);
        results.push({ id, state: 'sent', eventId, commentId: result.commentId, ...connectorField });
      } catch (err) {
        const errLike = /** @type {{ code?: unknown, message?: unknown } | null | undefined} */ (err);
        const code = /** @type {string} */ (errLike?.code ?? /^E_[A-Z_]+/.exec(String(errLike?.message ?? ''))?.[0] ?? 'E_RUNTIME');
        results.push({ id, state: 'unresolved', code, ...connectorField });
        if (emit.enabled) {
          emit('publish.unresolved', { runId, projectSessionId, eventId, followupId: id,
            outcome: 'unresolved', errorCode: code, attributes: { code, ...connectorField } }, rowStartedAt);
        }
      }
      continue;
    }
    if (!sessionId) {
      results.push({ id, state: 'unresolved', ...connectorField });
      if (emit.enabled) {
        emit('publish.unresolved', { runId, projectSessionId, followupId: id, outcome: 'unresolved' }, rowStartedAt);
      }
      continue;
    }
    const args = { runId, projectSessionId, sessionId, ...(messageId ? { messageId } : { turn }) };
    const stateFile = path.join(dir, id + '.json');
    try {
      /** @type {(() => Promise<StatusResult>) | undefined} */
      let status;
      // Do not contact GitHub during polling. A reserved delivery must be
      // reconciled even when the original runtime is no longer available.
      if (!fs.existsSync(stateFile)) {
        const observed = /** @type {StatusResult} */ (await call('silka_run_observe', args));
        if (observed.state === 'pending') { results.push({ id, state: 'pending', ...connectorField }); continue; }
        if (observed.state !== 'terminal') throw error('E_STATUS', 'The turn status could not be verified.');
        status = async () => observed;
      }
      const receipt = await watchCompletion({ ...tgt, ...args, stateFile, timeoutMs: 1 }, {
        publisher: resolvedPublisher, telemetry, now, status: status ?? (() => call('silka_run_observe', args)),
      });
      results.push({ id, state: 'sent', eventId: receipt.eventId, commentId: receipt.commentId, ...connectorField });
    } catch (err) {
      const errLike = /** @type {{ code?: unknown, message?: unknown } | null | undefined} */ (err);
      const code = /** @type {string} */ (errLike?.code ?? /^E_[A-Z_]+/.exec(String(errLike?.message ?? ''))?.[0] ?? 'E_RUNTIME');
      results.push({ id, state: 'unresolved', code, ...connectorField });
      if (emit.enabled) {
        emit('publish.unresolved', { runId, projectSessionId, sessionId,
          ...(messageId ? {} : { turn }), followupId: id, outcome: 'unresolved', errorCode: code,
          attributes: { code, ...connectorField, ...(messageId ? { messageId } : {}) } }, rowStartedAt);
      }
    }
  }
  return results;
}

// Event-driven watcher: after the initial pass, the loop sleeps on a wake
// gate (idle = zero passes) until the store changes or the labeled safety
// net fires. Production wake source is fs.watch on the local runs store —
// the watcher process holds no store instance; the bridge child it spawns
// writes runs.json on this same filesystem (see watch-wake.mjs topology).
// FALLBACK_POLL_MS (30s) is a safety net only, printed at startup; a fallback
// pass that finds new rows emits watch.fallback_pickup. On error the old
// close-and-reconnect semantics (and its 1500ms cadence) are preserved,
// raced against the same gate. Injecting `wake` (a createCoalescingWake()
// gate), `connect`, `timers`/`sleep`, or `signal` replaces those sources
// for co-located/library use and tests; `runsDirectory` overrides the store
// directory watched by default. --once mode is unchanged: one pass, errors
// propagate, no watcher armed.
/**
 * @param {string} profile
 * @param {WatchRunFollowupsOpts} [opts]
 * @returns {Promise<void>}
 */
export async function watchRunFollowups(profile, {
  once = false, telemetry: telemetryOpt, telemetryFile, now,
  connect, directory: deliveryDirectory, runsDirectory, wake, publisher,
  connector, connectors, connectorRegistry, webhook, github, chat, voice,
  fallbackMs = FALLBACK_POLL_MS, reconnectDelayMs = RECONNECT_DELAY_MS,
  sleep, timers, signal, log = (line) => console.log(line), onRows, onFallbackPickup, quiet = false,
} = {}) {
  const config = JSON.parse(fs.readFileSync(profile, 'utf8'));
  const target = completionTarget(config.runCompletion);
  const resolvedFile = telemetryFile ?? telemetryFileFromConfig(config);
  const telemetry = telemetryOpt
    ?? (resolvedFile ? createJsonlTelemetrySink(resolveTelemetryFile(profile, resolvedFile)) : undefined);
  // Connector composition root: an explicit registry/connector/connectors
  // (or explicit webhook/github/chat/voice factory opts) is passed through
  // to the pass; for a webhook profile target with none of those, the
  // registry is built here with the real fetch transport injected
  // explicitly at this root (auth from the process env at publish time),
  // and for chat/voice targets a transport-less adapter is registered so
  // rows fail closed with E_CONNECTOR_TRANSPORT until a transport is
  // injected. Github targets and legacy injected publishers keep the
  // historical path untouched.
  const effectiveConnectorRegistry = connectorRegistry
    ?? (!connector && !connectors && (webhook || github || chat || voice
        || ['webhook', 'chat', 'voice'].includes(target.connector ?? 'github'))
      ? connectorRegistryForTarget(target, /** @type {Parameters<typeof connectorRegistryForTarget>[1]} */ ({ telemetry, now, webhook, github, chat, voice }))
      : undefined);
  const directory = deliveryDirectory ?? path.join(silkaConfigDir(), 'persistent-runs', 'delivery');
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  for (const value of [fallbackMs, reconnectDelayMs]) {
    if (typeof value !== 'number' || Number.isNaN(value) || value < 0) {
      throw error('E_INPUT', 'Watcher fallback and reconnect delays must be non-negative numbers.');
    }
  }
  const emit = resolveTelemetryEmitter(telemetry, { now });
  const connectFn = connect ?? (async () => {
    const { connectProjectClient } = await import('./project-reconnect.mjs');
    // Bridge children never inherit publisher credentials: GitHub tokens
    // (existing rule) plus the chat/voice connector tokens, which are
    // read only by this watcher process from its env at publish time.
    const env = Object.fromEntries(Object.entries(process.env)
      .filter(([key]) => !/^(?:(?:GH|GITHUB)_(?:ENTERPRISE_)?TOKEN|SILKA_CHAT_TOKEN|SILKA_VOICE_TOKEN)$/i.test(key)));
    return connectProjectClient(profile, { env });
  });
  /** @type {ProjectConnection | undefined} */
  let connection;
  /** @type {Map<string, string>} */
  const shown = new Map();
  /**
   * @param {PublishResult[]} rows
   * @returns {PublishResult[]}
   */
  const printRows = (rows) => {
    /** @type {PublishResult[]} */
    const changed = [];
    for (const row of rows) {
      const line = JSON.stringify(row);
      if (shown.get(row.id) !== line) { shown.set(row.id, line); log(line); changed.push(row); }
    }
    return changed;
  };
  if (once) {
    try {
      connection = await connectFn();
      const rows = await runFollowupPass({ target, directory, call: (/** @type {ProjectConnection} */ (connection)).call, publisher, connector, connectors, connectorRegistry: effectiveConnectorRegistry, telemetry, now });
      printRows(rows);
      onRows?.(rows);
    } finally { await connection?.close().catch(() => {}); }
    return;
  }
  const wakeLike = /** @type {{ wait?: unknown, notify?: unknown } | null | undefined} */ (wake);
  if (wake !== undefined && (typeof wakeLike?.wait !== 'function' || typeof wakeLike?.notify !== 'function')) {
    throw error('E_INPUT', 'Injected wake must be a coalescing wake gate.');
  }
  /** @type {{ wake: WakeGate, error: unknown, close: () => void } | null} */
  let storeWatch = null;
  /** @type {WakeGate | undefined} */
  let wakeGate = /** @type {WakeGate | undefined} */ (wake);
  if (!wakeGate) {
    storeWatch = createStoreWatchWake({
      directory: runsDirectory ?? path.join(silkaConfigDir(), 'persistent-runs'),
      onError: (err) => {
        if (!quiet) console.error(`[silka watch-runs] store watch unavailable (${(/** @type {{ message?: unknown } | null | undefined} */ (err))?.message ?? err}); safety-net poll every ${fallbackMs}ms`);
      },
    });
    wakeGate = storeWatch.wake;
    if (!quiet && !storeWatch.error) {
      console.error(`[silka watch-runs] event-driven wake via fs.watch on the run store (runs.json/runs.log/runs.snapshot.json); safety-net poll every ${fallbackMs}ms (fallback only); reconnect retry every ${reconnectDelayMs}ms on error`);
    }
  } else if (!quiet) {
    console.error(`[silka watch-runs] event-driven wake via injected gate; safety-net poll every ${fallbackMs}ms (fallback only); reconnect retry every ${reconnectDelayMs}ms on error`);
  }
  let wakeKind = 'initial';
  try {
    do {
      if (signal?.aborted) break;
      // Mutations already visible to this pass's fresh reads must not
      // schedule another pass; mutations during the pass re-arm the gate.
      wakeGate.clearPending?.();
      let failed = false;
      try {
        connection ??= await connectFn();
        const rows = await runFollowupPass({ target, directory, call: (/** @type {ProjectConnection} */ (connection)).call, publisher, connector, connectors, connectorRegistry: effectiveConnectorRegistry, telemetry, now });
        const changed = printRows(rows);
        onRows?.(rows);
        if (wakeKind === 'fallback' && changed.length) {
          if (emit.enabled) {
            emit('watch.fallback_pickup', { projectSessionId: target.projectSessionId,
              outcome: 'fallback', attributes: { via: 'fallback-poll' } });
          }
          if (onFallbackPickup) onFallbackPickup(rows);
          else if (!quiet) console.error('[silka watch-runs] fallback poll picked up work the event wake missed');
        }
      } catch {
        failed = true;
        await connection?.close().catch(() => {});
        connection = undefined;
      }
      if (signal?.aborted) break;
      wakeKind = await wakeGate.wait({ timeoutMs: failed ? reconnectDelayMs : fallbackMs, sleep, timers, signal });
    } while (wakeKind !== 'aborted');
  } finally {
    storeWatch?.close();
    await connection?.close().catch(() => {});
  }
}

