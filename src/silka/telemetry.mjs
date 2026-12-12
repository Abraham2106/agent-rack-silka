import fs from 'node:fs';
import path from 'node:path';
import { redactSecrets } from './redact.mjs';

// Telemetry is optional and best effort. Keep the disabled path cheap.
// Sink failures count as drops and cannot affect run state. The event
// catalog below defines the allowed names. Never emit prompt bodies,
// credentials or raw transport errors.

export const noopTelemetrySink = Object.freeze({ event() {} });

export const TELEMETRY_EVENT_NAMES = Object.freeze([
  'run.delegation_reserved', 'run.send_turn_reserved', 'run.followup_registered',
  'run.sent', 'run.reply_dispatched', 'run.observe_pending', 'run.observe_terminal',
  'run.decision_accepted', 'run.decision_replayed',
  'run.variant_spawned', 'run.variant_exhausted', 'run.variant_selected',
  'run.memory_written', 'run.memory_summarized', 'run.memory_superseded',
  'publish.claim_acquired', 'publish.posted', 'publish.reconcile_found',
  'publish.stale_fallback', 'publish.unresolved', 'supervisor.pass', 'watch.fallback_pickup',
  'connector.deliver_attempted', 'connector.posted', 'connector.reconciled',
  'scheduler.pass_selected', 'scheduler.backpressured', 'scheduler.trigger_fired',
  'presence.heartbeat', 'run.granted', 'run.revoked',
  'run.takeover_claimed', 'run.takeover_denied', 'run.forked',
  'selfedit.proposed', 'selfedit.evaluated', 'selfedit.accepted',
  'selfedit.rejected', 'selfedit.applied', 'selfedit.rolled_back',
  'safety.policy_decision', 'safety.approval_requested', 'safety.approval_decided',
  'safety.approval_consumed',
  'budget.exhausted', 'budget.paused', 'budget.resumed',
  'route.escalated', 'cache.hit', 'cache.miss',
  'run.halted', 'run.resumed', 'rack.snapshot_taken',
  'sync.exported', 'sync.imported', 'sync.conflict', 'sync.failover',
  'sync.autosync_pass', 'sync.autosync_failed',
]);

const TOP_LEVEL_KEYS = ['runId', 'projectSessionId', 'sessionId', 'turn', 'eventId', 'followupId', 'outcome', 'errorCode'];
const ATTRIBUTE_KEYS = ['status', 'execution', 'exitCode', 'action', 'state', 'checkpointIndex',
  'commentId', 'created', 'via', 'messageId', 'receiptEventId', 'code',
  'variantIndex', 'variantCount', 'winnerIndex', 'exhaustReason', 'turnCount', 'wallMs',
  'priority', 'effectivePriority', 'waitMs', 'trigger', 'kind', 'reason',
  'maxConcurrent', 'activeCount', 'blockedRunId', 'holderRunId', 'checked', 'statCalls',
  'participantId', 'effectiveParticipantId', 'role', 'grantedBy', 'holderId', 'previousHolderId',
  'proposalId', 'score', 'target', 'connector',
  'actionKind', 'decision', 'backend', 'enforcement', 'approvalId',
  'attempt', 'agent', 'model', 'dimension', 'cacheKey',
  'spentTurns', 'spentWallMs', 'spentTokensReported', 'tokensState',
  'maxTurns', 'maxWallMs', 'maxTokensReported',
  'halted', 'missions', 'activeWorkers', 'errors',
  'writerNodeId', 'writeEpoch', 'eventCount', 'appendedCount', 'divergenceIndex',
  'stateHash', 'fromNodeId', 'toNodeId', 'alreadyImported', 'fresh', 'runs', 'actualEpoch',
  'syncedRuns', 'nochangeRuns', 'conflictRuns', 'heldRuns', 'errorRuns',
  'pushedAppended', 'importedAppended', 'consecutiveFailures', 'backoffMs'];
const errorCodePattern = /^E_[A-Z_]+$/;

/**
 * @typedef {string | number | boolean} TelemetryValue
 * @typedef {{ runId?: string | null, projectSessionId?: string | null, sessionId?: string | null, turn?: string | number | null, eventId?: string | null, followupId?: string | null, outcome?: string | null, errorCode?: string | null, durationMs?: number | null, attributes?: Record<string, unknown>, [key: string]: unknown }} TelemetryFields
 * @typedef {{ name: string, ts: string, runId?: TelemetryValue, projectSessionId?: TelemetryValue, sessionId?: TelemetryValue, turn?: string | number, eventId?: TelemetryValue, followupId?: TelemetryValue, outcome?: TelemetryValue, errorCode?: string, durationMs?: number, attributes?: Record<string, TelemetryValue>, [key: string]: unknown }} TelemetryEvent
 * @typedef {{ event: (e: TelemetryEvent) => void }} TelemetrySink
 * @typedef {((name: string, fields?: Record<string, unknown>, startedAt?: number | null) => boolean) & { enabled: boolean, sink: TelemetrySink, dropped: () => number }} TelemetryEmitterFn
 * @typedef {{ events: TelemetryEvent[], event: (e: TelemetryEvent) => void }} MemoryTelemetrySink
 * @typedef {{ file: string, event: (e: TelemetryEvent) => void }} JsonlTelemetrySink
 * @typedef {{ count: number, totalMs: number, maxMs: number, avgMs?: number }} TelemetryDurationBucket
 * @typedef {{ total: number, counts: Record<string, number>, durations: Record<string, TelemetryDurationBucket> }} TelemetrySummary
 */

/** @returns {boolean} */
function noopEmit() { return false; }
noopEmit.enabled = false;
noopEmit.sink = noopTelemetrySink;
noopEmit.dropped = () => 0;
const NOOP_EMITTER = noopEmit;

/** @param {unknown} value @returns {TelemetryValue | undefined} */
function cleanValue(value) {
  if (typeof value === 'string') return redactSecrets(value).slice(0, 256);
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value === 'boolean') return value;
  return undefined;
}

/** @param {unknown} value @returns {string} */
function toIsoTimestamp(value) {
  if (typeof value === 'string' && value) return value;
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'number' && Number.isFinite(value)) return new Date(value).toISOString();
  return new Date().toISOString();
}

/** @param {number} value @returns {number} */
function roundMs(value) {
  return Math.round(value * 100) / 100;
}

/**
 * Build one sanitized event object from an emitter call (allowlist + redact).
 * @param {string} name @param {TelemetryFields} [fields] @param {number | null} [startedAt] @param {unknown} [now]
 * @returns {TelemetryEvent}
 */
function buildTelemetryEvent(name, fields = {}, startedAt, now) {
  /** @type {TelemetryEvent} */
  const event = { name: String(name), ts: toIsoTimestamp(now ? /** @type {() => unknown} */ (now)() : undefined) };
  for (const key of TOP_LEVEL_KEYS) {
    if (fields[key] === undefined) continue;
    if (key === 'errorCode') {
      event.errorCode = typeof fields.errorCode === 'string' && errorCodePattern.test(fields.errorCode)
        ? fields.errorCode : 'E_RUNTIME';
      continue;
    }
    const value = cleanValue(fields[key]);
    if (value !== undefined) event[key] = value;
  }
  if (fields.attributes && typeof fields.attributes === 'object' && !Array.isArray(fields.attributes)) {
    /** @type {Record<string, TelemetryValue>} */
    const attributes = {};
    for (const key of ATTRIBUTE_KEYS) {
      const value = cleanValue(fields.attributes[key]);
      if (value !== undefined) attributes[key] = value;
    }
    if (Object.keys(attributes).length) event.attributes = attributes;
  }
  if (startedAt !== undefined && startedAt !== null) {
    event.durationMs = Math.max(0, roundMs(performance.now() - startedAt));
  } else if (typeof fields.durationMs === 'number' && Number.isFinite(fields.durationMs)) {
    event.durationMs = Math.max(0, roundMs(fields.durationMs));
  }
  return event;
}

/**
 * Wrap a sink { event(e) } in an emitter function emit(name, fields, startedAt?).
 * The emitter never throws: sink errors (and bad now()) are swallowed and
 * counted in emit.dropped(). A missing/no-op sink yields the shared disabled
 * emitter (emit.enabled === false, emit() is a single early return).
 * @param {TelemetrySink | null | undefined} sink @param {{ now?: unknown }} [opts] @returns {TelemetryEmitterFn}
 */
export function createTelemetryEmitter(sink, { now } = {}) {
  if (!sink || sink === noopTelemetrySink || typeof sink.event !== 'function') return NOOP_EMITTER;
  let dropped = 0;
  /** @type {TelemetryEmitterFn} */
  const emit = (name, fields = {}, startedAt) => {
    try {
      sink.event(buildTelemetryEvent(name, /** @type {TelemetryFields} */ (fields), startedAt, now));
      return true;
    } catch {
      dropped += 1;
      return false;
    }
  };
  emit.enabled = true;
  emit.sink = sink;
  emit.dropped = () => dropped;
  return emit;
}

/**
 * Normalize an injected telemetry dependency (sink object, emitter function,
 * bare event function, or undefined) into an emitter. Undefined and the
 * no-op sink return the shared disabled emitter at zero allocation.
 * @param {unknown} telemetry @param {{ now?: unknown }} [options] @returns {TelemetryEmitterFn}
 */
export function resolveTelemetryEmitter(telemetry, options = {}) {
  if (!telemetry) return NOOP_EMITTER;
  if (typeof telemetry === 'function') {
    const asFn = /** @type {((e: TelemetryEvent) => void) & { enabled?: unknown }} */ (telemetry);
    return typeof asFn.enabled === 'boolean'
      ? /** @type {TelemetryEmitterFn & ((e: TelemetryEvent) => void)} */ (asFn)
      : createTelemetryEmitter({ event: asFn }, options);
  }
  const asSink = /** @type {{ event?: unknown }} */ (telemetry);
  if (typeof asSink.event === 'function') return createTelemetryEmitter(/** @type {TelemetrySink} */ (asSink), options);
  return NOOP_EMITTER;
}

/**
 * Bind fixed context fields (run/session ids) under per-call fields.
 * @param {unknown} emit @param {TelemetryFields} [context] @returns {TelemetryEmitterFn}
 */
export function bindTelemetryEmitter(emit, context = {}) {
  const e = /** @type {TelemetryEmitterFn} */ (emit);
  if (!emit || e.enabled !== true) return NOOP_EMITTER;
  /** @type {TelemetryEmitterFn} */
  const bound = (name, fields = {}, startedAt) => e(name, { ...context, ...fields }, startedAt);
  bound.enabled = true;
  bound.sink = e.sink;
  bound.dropped = e.dropped;
  return bound;
}

/**
 * In-memory sink for tests: captures sanitized events in order.
 * @returns {MemoryTelemetrySink}
 */
export function createMemoryTelemetrySink() {
  /** @type {TelemetryEvent[]} */
  const events = [];
  return {
    events,
    /** @param {TelemetryEvent} e @returns {void} */
    event(e) { events.push(e); },
  };
}

/**
 * JSONL append sink: one JSON object per line. The directory is created
 * mode 0o700 (like the run store tx) and new files mode 0o600. Opt-in only:
 * the path always comes from explicit config/CLI, never a default.
 * @param {string} file @returns {JsonlTelemetrySink}
 */
export function createJsonlTelemetrySink(file) {
  if (typeof file !== 'string' || !file) throw new Error('A telemetry file path is required.');
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  return {
    file,
    /** @param {TelemetryEvent} e @returns {void} */
    event(e) {
      fs.appendFileSync(file, redactSecrets(JSON.stringify(e)) + '\n', { mode: 0o600 });
    },
  };
}

/**
 * Read a telemetry JSONL file; blank and partial (crash-truncated) lines are skipped.
 * @param {string} file @returns {TelemetryEvent[]}
 */
export function readTelemetryJsonl(file) {
  /** @type {TelemetryEvent[]} */
  const events = [];
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    if (!line.trim()) continue;
    try { events.push(JSON.parse(line)); } catch { /* partial last line after a crash */ }
  }
  return events;
}

/**
 * Tiny summary reader: totals per event name and duration aggregates.
 * @param {readonly TelemetryEvent[] | null | undefined} events @returns {TelemetrySummary}
 */
function summarizeTelemetryEvents(events) {
  /** @type {Record<string, number>} */
  const counts = {};
  /** @type {Record<string, TelemetryDurationBucket>} */
  const durations = {};
  let total = 0;
  for (const event of events ?? []) {
    if (!event || typeof event.name !== 'string') continue;
    total += 1;
    counts[event.name] = (counts[event.name] ?? 0) + 1;
    const bucket = durations[event.name] ??= { count: 0, totalMs: 0, maxMs: 0 };
    if (typeof event.durationMs === 'number' && Number.isFinite(event.durationMs)) {
      bucket.count += 1;
      bucket.totalMs += event.durationMs;
      bucket.maxMs = Math.max(bucket.maxMs, event.durationMs);
    }
  }
  for (const bucket of Object.values(durations)) {
    bucket.totalMs = roundMs(bucket.totalMs);
    bucket.maxMs = roundMs(bucket.maxMs);
    bucket.avgMs = bucket.count ? roundMs(bucket.totalMs / bucket.count) : 0;
  }
  return { total, counts, durations };
}

/** @param {string} file @returns {TelemetrySummary} */
export function summarizeTelemetryFile(file) {
  return summarizeTelemetryEvents(readTelemetryJsonl(file));
}

/**
 * Opt-in file configured on a profile/settings object, if any:
 * telemetryFile: "<path>", telemetry: "<path>", or telemetry: { file: "<path>" }.
 * @param {unknown} config @returns {string | undefined}
 */
export function telemetryFileFromConfig(config) {
  if (!config || typeof config !== 'object') return undefined;
  const cfg = /** @type {{ telemetryFile?: unknown, telemetry?: unknown }} */ (config);
  if (typeof cfg.telemetryFile === 'string' && cfg.telemetryFile) return cfg.telemetryFile;
  if (typeof cfg.telemetry === 'string' && cfg.telemetry) return cfg.telemetry;
  if (cfg.telemetry && typeof cfg.telemetry === 'object') {
    const tel = /** @type {{ file?: unknown }} */ (cfg.telemetry);
    if (typeof tel.file === 'string' && tel.file) return tel.file;
  }
  return undefined;
}

/**
 * Profile-relative resolution for configured telemetry files.
 * @param {string} profile @param {string} file @returns {string}
 */
export function resolveTelemetryFile(profile, file) {
  return path.isAbsolute(file) ? file : path.resolve(path.dirname(profile), file);
}
