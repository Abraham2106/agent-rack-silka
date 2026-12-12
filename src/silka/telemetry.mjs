import fs from 'node:fs';
import path from 'node:path';
import { redactSecrets } from './redact.mjs';

// Minimal structured telemetry for run lifecycle steps (TELEMETRY-MIN).
// OpenTelemetry-compatible SHAPE only (plain JSON, no SDK dependency):
// each event is { name, ts (ISO), runId?, projectSessionId?, sessionId?,
// turn?, eventId?, followupId?, durationMs?, outcome?, errorCode?,
// attributes? {status, execution, exitCode, action, state,
// checkpointIndex, commentId, created, via, messageId, receiptEventId, code} }.
// Only ids, codes, counts and durations are carried: free text (task,
// criterion, draft, message bodies) is never a field, the emitter copies an
// allowlist and redacts string values, and the JSONL sink re-redacts.
//
// Event catalog (name -> emitted from):
//   run.delegation_reserved  persistent-runs reserveDelegation (outcome created|reused)
//   run.send_turn_reserved   persistent-runs reserveSendTurn (sessionId, turn, outcome)
//   run.followup_registered  persistent-runs follow (OpenCode sessionId/messageId)
//   run.sent                 persistent-runs send (outcome created|replayed)
//   run.reply_dispatched     persistent-runs replyWorker (outcome sent|stale|dispatch_unknown|replayed)
//   run.observe_pending      persistent-runs observe (not at target turn / not finished)
//   run.observe_terminal     persistent-runs observe (receipt minted; outcome terminal|replayed,
//                            attributes status/execution/exitCode)
//   run.decision_accepted    persistent-runs acceptDecision (first acceptance)
//   run.decision_replayed    persistent-runs acceptDecision (identical replay)
//   run.variant_spawned      persistent-runs spawnVariants (per variant row; outcome created|reused)
//   run.variant_exhausted    persistent-runs markVariantExhausted (first marking only)
//   run.variant_selected     persistent-runs selectVariant (outcome selected|replayed)
//   run.memory_written       persistent-runs writeMemory (outcome created|replayed)
//   run.memory_summarized    persistent-runs summarizeRun (outcome created|reused)
//   run.memory_superseded    persistent-runs supersedeMemory (first marking only)
//   publish.claim_acquired   project-completion deliverSignal / github publisher.deliver
//   publish.posted           publisher.publish / publisher.deliver returned a comment id
//   publish.reconcile_found  existing comment found by exact marker (attributes.via)
//   publish.stale_fallback   claimant went stale; exact-marker reconcile found the comment
//   publish.unresolved       run-followup row could not be delivered (errorCode)
//   connector.deliver_attempted connectors.mjs adapter deliver() entry (attributes.connector)
//   connector.posted         connector deliver returned a receipt via its post path
//   connector.reconciled     connector deliver returned a receipt found by find/local record
//                            (connector events carry connector id + signal eventId + outcome
//                             only — never payload bodies, URLs, or credentials)
//   supervisor.pass          mission-supervisor pass (attributes action/state/checkpointIndex,
//                            outcome = derived state, or errorCode when the pass throws)
//   watch.fallback_pickup    watcher loops (run-followup/mission-supervisor): a fallback
//                            safety-net pass found work the event wake missed
//                            (outcome fallback, attributes via=fallback-poll)
//   scheduler.pass_selected  mission-scheduler: the tick ran one mission pass
//                            (attributes priority/effectivePriority/waitMs/trigger/action)
//   scheduler.backpressured  mission-scheduler: nothing admitted this tick
//                            (attributes reason=session-capacity|max-concurrent|held-by-holder,
//                            maxConcurrent, activeCount, blockedRunId)
//   scheduler.trigger_fired  mission-scheduler: a wake trigger fired for the
//                            selected mission (attributes kind=cron|file-change|message)
//   presence.heartbeat       persistent-runs presence (MULTIPLAYER slice): only
//                            first-seen and expiry transitions — heartbeats inside
//                            the TTL are frequent by design and stay silent so
//                            the stream keeps signal density (outcome first-seen|expired)
//   run.granted              persistent-runs grantRun (attributes participantId/role/grantedBy)
//   run.revoked              persistent-runs revokeGrant (first revocation only)
//   run.takeover_claimed     persistent-runs takeoverRun (holder transfer only)
//   run.takeover_denied      persistent-runs takeoverRun CAS denial (errorCode E_HELD)
//   run.forked               persistent-runs forkRun (first creation only;
//                            source/atEvent ids + prefix count, no texts)
//   selfedit.proposed        persistent-runs proposeSelfEdit (proposal id,
//                            kind, target — never patch value or rationale)
//   selfedit.evaluated       persistent-runs evaluateSelfEdit (id/kind/score)
//   selfedit.accepted        persistent-runs evaluateSelfEdit (gate pass)
//   selfedit.rejected        persistent-runs evaluateSelfEdit (gate fail)
//   selfedit.applied         persistent-runs applySelfEdit (first apply only)
//   selfedit.rolled_back     persistent-runs rollbackSelfEdit / auto-rollback
//                            in reevaluateSelfEdit (first rollback only)
//   safety.policy_decision   safety-policy guard (SANDBOX-SAFETY): outcome is
//                            the decision (allow|deny|approve-required), attributes carry
//                            actionKind/decision/backend/enforcement/reason codes only
//   safety.approval_requested persistent-runs requestApproval (created|replayed)
//   safety.approval_decided  persistent-runs decideApproval (approved|denied)
//   safety.approval_consumed persistent-runs consumeApproval (one-time use)
//   budget.exhausted         persistent-runs markBudgetPaused (first marking;
//                            spend is turns/wall, tokens-reported-or-null only)
//   budget.paused            persistent-runs markBudgetPaused (first marking)
//   budget.resumed           persistent-runs setBudget (pause cleared by a raise)
//   run.halted / run.resumed persistent-runs setHalted (transition only;
//                            attributes carry the halted boolean, no texts)
//   rack.snapshot_taken      rack CLI handler (counts only: missions,
//                            activeWorkers, errors, halted)
//   route.escalated          mission-supervisor retry delegate (attempt>0;
//                            agent/model ids only, never prompt text)
//   cache.hit / cache.miss   persistent-runs semantic cache lookup (key hash
//                            only; exact normalized-text equality, §budget.mjs)
//   sync.exported            run-sync exportRun (runId/fromEventId, counts,
//                            writer/epoch, stateHash — never event texts)
//   sync.imported            run-sync importRun commits (appended/already
//                            imported counts, writer/epoch after adoption)
//   sync.conflict            run-sync refusal (errorCode E_CONFLICT,
//                            divergenceIndex when canonical prefix diverged)
//   sync.failover            run-sync failoverRun writer transfer (from/to
//                            node ids + epochs; ids only)
//   sync.autosync_pass       run-sync-loop pass (outcome synced|nochange|
//                            conflict|held|error, runs count, durationMs,
//                            per-outcome run counts + pushed/imported counts
//                            + consecutiveFailures/backoffMs; counts only)
//   sync.autosync_failed     run-sync-loop refused pass (errorCode + safe
//                            extras divergenceIndex/actualEpoch + the same
//                            outcome counts; ids/codes only, never URLs
//                            with credentials or packet bodies)
//
// Hot-path budget: the default sink is a no-op. resolveTelemetryEmitter(undefined)
// returns one shared disabled emitter; call sites guard on `emit.enabled`
// before computing a duration or allocating the fields object, and emit()
// itself returns immediately when disabled (no now(), no performance.now(),
// no allocation, no I/O). When enabled, per-event cost is one timestamp from
// the caller's injected now(), one sink call, and for the JSONL sink one
// appendFileSync. Sink errors are swallowed by the emitter (counted via
// emit.dropped()) so telemetry can never break send/observe/pass.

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

/**
 * @returns {boolean}
 */
function noopEmit() { return false; }
noopEmit.enabled = false;
noopEmit.sink = noopTelemetrySink;
noopEmit.dropped = () => 0;
const NOOP_EMITTER = noopEmit;

/**
 * @param {unknown} value
 * @returns {TelemetryValue | undefined}
 */
function cleanValue(value) {
  if (typeof value === 'string') return redactSecrets(value).slice(0, 256);
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value === 'boolean') return value;
  return undefined;
}

/**
 * @param {unknown} value
 * @returns {string}
 */
function toIsoTimestamp(value) {
  if (typeof value === 'string' && value) return value;
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'number' && Number.isFinite(value)) return new Date(value).toISOString();
  return new Date().toISOString();
}

/**
 * @param {number} value
 * @returns {number}
 */
function roundMs(value) {
  return Math.round(value * 100) / 100;
}

/**
 * Build one sanitized event object from an emitter call (allowlist + redact).
 * @param {string} name
 * @param {TelemetryFields} [fields]
 * @param {number | null} [startedAt]
 * @param {unknown} [now]
 * @returns {TelemetryEvent}
 */
export function buildTelemetryEvent(name, fields = {}, startedAt, now) {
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
 * @param {TelemetrySink | null | undefined} sink
 * @param {{ now?: unknown }} [opts]
 * @returns {TelemetryEmitterFn}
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
 * @param {unknown} telemetry
 * @param {{ now?: unknown }} [options]
 * @returns {TelemetryEmitterFn}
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
  if (typeof asSink.event === 'function') {
    return createTelemetryEmitter(/** @type {TelemetrySink} */ (asSink), options);
  }
  return NOOP_EMITTER;
}

/**
 * Bind fixed context fields (run/session ids) under per-call fields.
 * @param {unknown} emit
 * @param {TelemetryFields} [context]
 * @returns {TelemetryEmitterFn}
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
    /**
     * @param {TelemetryEvent} e
     * @returns {void}
     */
    event(e) { events.push(e); },
  };
}

/**
 * JSONL append sink: one JSON object per line. The directory is created
 * mode 0o700 (like the run store tx) and new files mode 0o600. Opt-in only:
 * the path always comes from explicit config/CLI, never a default.
 * @param {string} file
 * @returns {JsonlTelemetrySink}
 */
export function createJsonlTelemetrySink(file) {
  if (typeof file !== 'string' || !file) throw new Error('A telemetry file path is required.');
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  return {
    file,
    /**
     * @param {TelemetryEvent} e
     * @returns {void}
     */
    event(e) {
      fs.appendFileSync(file, redactSecrets(JSON.stringify(e)) + '\n', { mode: 0o600 });
    },
  };
}

/**
 * Read a telemetry JSONL file; blank and partial (crash-truncated) lines are skipped.
 * @param {string} file
 * @returns {TelemetryEvent[]}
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
 * @param {readonly TelemetryEvent[] | null | undefined} events
 * @returns {TelemetrySummary}
 */
export function summarizeTelemetryEvents(events) {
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

/**
 * @param {string} file
 * @returns {TelemetrySummary}
 */
export function summarizeTelemetryFile(file) {
  return summarizeTelemetryEvents(readTelemetryJsonl(file));
}

/**
 * Opt-in file configured on a profile/settings object, if any:
 * telemetryFile: "<path>", telemetry: "<path>", or telemetry: { file: "<path>" }.
 * @param {unknown} config
 * @returns {string | undefined}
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
 * @param {string} profile
 * @param {string} file
 * @returns {string}
 */
export function resolveTelemetryFile(profile, file) {
  return path.isAbsolute(file) ? file : path.resolve(path.dirname(profile), file);
}
