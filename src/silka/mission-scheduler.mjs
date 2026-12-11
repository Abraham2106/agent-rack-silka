import fs from 'node:fs';
import path from 'node:path';
import { createMissionSupervisor, callFromRuns } from './mission-supervisor.mjs';
import { completionTarget } from './run-followup.mjs';
import { connectorRegistryForTarget } from './connectors.mjs';
import {
  FALLBACK_POLL_MS, RECONNECT_DELAY_MS, createCoalescingWake, createStoreWatchWake,
} from './watch-wake.mjs';
import { silkaConfigDir } from './paths.mjs';
import {
  createJsonlTelemetrySink, resolveTelemetryEmitter, resolveTelemetryFile, telemetryFileFromConfig,
} from './telemetry.mjs';
import {
  normalizeSchedulerConfig, normalizeWakeConfig, parseCron, cronMatchesMinute, minuteStartMs,
  computeEffectivePriority, schedulerFieldError, DEFAULT_MAX_CONCURRENT, AGING_STEP_MS, AGING_CAP,
} from './mission-scheduler-config.mjs';
import { isSessionLimitError, noteSessionLimit, sessionLimitActive } from './tasks/session-capacity.mjs';
import { assertRunFeatureEnabled, runFeatureEnabled } from './feature-flags.mjs';

/**
 * @typedef {{ onMessageToDot: boolean, cron?: string, onFileChange?: string[] }} WakeConfig
 * @typedef {{ priority: number, wake: WakeConfig, hasConfig: boolean }} NormalizedSchedulerConfig
 * @typedef {{ expression: string, minute: Set<number>, hour: Set<number>, dayOfMonth: Set<number>, month: Set<number>, dayOfWeek: Set<number>, domRestricted: boolean, dowRestricted: boolean }} ParsedCron
 * @typedef {{ lastAdvancedAt: string | null, readySince: string | null, fileSnapshots: Record<string, number | null>, lastCronFireMinute: number | null, lastMessageEventId: string | null }} SchedulerState
 * @typedef {{ readySince?: string | null, lastAdvancedAt?: string, lastCronFireMinute?: number, fileSnapshots?: Record<string, number | null>, lastMessageEventId?: string | null, [key: string]: unknown }} SchedulerPatch
 * @typedef {{ runId: string, checkpoints?: unknown, priority?: number, wake?: WakeConfig }} MissionEntryInput
 * @typedef {{ runId: string, checkpoints: unknown, priority: number, wake: WakeConfig, hasExplicitConfig: boolean }} ExplicitMission
 * @typedef {{ runId: string, checkpoints: unknown, priority: number, wake: WakeConfig, storedHasConfig: boolean, hasExplicitConfig: boolean, state: SchedulerState }} ResolvedMission
 * @typedef {{ runId: string, hasConfig?: boolean, priority?: number, wake?: WakeConfig, state?: { lastAdvancedAt?: string | null, readySince?: string | null, fileSnapshots?: Record<string, number | null>, lastCronFireMinute?: number | null, lastMessageEventId?: string | null } }} StoredSchedulerRun
 * @typedef {{ state: string, ready?: boolean, active?: boolean, terminal?: boolean, [key: string]: unknown }} SupervisorPeek
 * @typedef {{ action: string, sessionId?: string, followupId?: string, state?: string, [key: string]: unknown }} SupervisorPass
 * @typedef {{ pass: () => Promise<SupervisorPass>, peek?: () => Promise<SupervisorPeek> }} MissionSupervisor
 * @typedef {{ checked: number, statCalls: number, activeCount: number, allTerminal: boolean }} TickBase
 * @typedef {{ [key: string]: unknown, state: string, reason?: string, runId?: string, blockedRunId?: string, holderId?: unknown, holderSince?: unknown, holderRunId?: string, pass?: SupervisorPass | null, action?: string, trigger?: string | null, via?: string, priority?: number, effectivePriority?: number, waitMs?: number, checked: number, statCalls: number, activeCount: number, allTerminal: boolean }} TickResult
 * @typedef {(name: string, payload: Record<string, unknown>, startedAt?: number) => void} TelemetryEmitFn
 * @typedef {TelemetryEmitFn & { enabled?: boolean }} TelemetryEmit
 * @typedef {(name: string, args?: Record<string, unknown>) => Promise<unknown>} CallFn
 * @typedef {import('./mission-supervisor.mjs').RunsStore} RunsAdapter
 * @typedef {{ list: (projectSessionId?: string) => StoredSchedulerRun[] | Promise<StoredSchedulerRun[]>, update: (runId: string, patch: SchedulerPatch) => unknown, setConfig?: (args: { runId: string, priority: number, wake: WakeConfig }) => unknown, dotPendingByRun?: () => Record<string, string> | Promise<Record<string, string>> }} SchedulerStore
 * @typedef {{ list: () => StoredSchedulerRun[] | Promise<StoredSchedulerRun[]>, update: (runId: string, patch: SchedulerPatch) => unknown, setConfig?: (args: { runId: string, priority: number, wake: WakeConfig }) => unknown, dotPendingByRun: () => Record<string, string> | Promise<Record<string, string>> }} SchedulerAdapter
 * @typedef {(args: import('./mission-supervisor.mjs').LooseObject, beforeLaunch?: () => (Promise<unknown> | unknown), runId?: string) => Promise<import('./mission-supervisor.mjs').DelegateResult | undefined>} SchedulerDelegateFn
 * @typedef {{ maxConcurrent?: number, delegate?: SchedulerDelegateFn, nodeId?: string, target?: unknown, directory?: string, reserveDelegation?: import('./mission-supervisor.mjs').ReserveDelegationFn, publisher?: unknown, verify?: import('./mission-supervisor.mjs').VerifyFn, readStatusEvidence?: (ctx: import('./mission-supervisor.mjs').LooseObject) => Promise<unknown>, publishPass?: (args: import('./mission-supervisor.mjs').LooseObject) => Promise<import('./mission-supervisor.mjs').PublishRow[]>, memory?: import('./mission-supervisor.mjs').MemoryDep, telemetry?: unknown, connector?: unknown, connectors?: unknown, connectorRegistry?: unknown, [key: string]: unknown }} SupervisorDeps
 * @typedef {{ supervisorDeps?: SupervisorDeps, projectSessionId?: string, maxConcurrent?: number, agingStepMs?: number, agingCap?: number, projectRoot?: string, statSync?: (absolutePath: string) => number | null, capacityReached?: () => boolean, log?: (line: string) => void, telemetry?: unknown, now?: () => unknown, store?: SchedulerStore, call?: CallFn, runs?: RunsAdapter, makeSupervisor?: (mission: ResolvedMission) => MissionSupervisor, checkpointsByRunId?: Map<string, unknown> | Record<string, unknown>, missions?: MissionEntryInput[] }} SchedulerDeps
 * @typedef {{ timeoutMs?: number, sleep?: (ms: number) => unknown, timers?: unknown, signal?: AbortSignal }} WakeWaitArgs
 * @typedef {{ wait: (args?: WakeWaitArgs) => Promise<string>, notify?: () => void, clearPending?: () => void }} WakeGate
 * @typedef {{ once?: boolean, sleep?: (ms: number) => unknown, intervalMs?: number, fallbackMs?: number, wake?: WakeGate, timers?: unknown, signal?: AbortSignal, onPass?: (result: TickResult) => unknown, onTick?: (result: TickResult) => unknown, maxPasses?: number }} WatchOptions
 * @typedef {{ mission: ResolvedMission, sup: MissionSupervisor, peek: SupervisorPeek, fired: string[], cronDue: boolean, currentSnap: Record<string, number | null>, baseline: Record<string, number | null>, dotEventId: string | null, isCandidate: boolean, budgetPaused: boolean, waitMs: number, seedReadySince: boolean, effectivePriority: number, lastAdvancedMs: number | null }} MissionEval
 * @typedef {{ call: CallFn, close: () => Promise<unknown> }} SchedulerConnection
 * @typedef {{ telemetryFile?: string, telemetry?: unknown, now?: () => unknown, directory?: string, connectorRegistry?: unknown, connector?: unknown, connectors?: unknown, webhook?: import('./connectors.mjs').ConnectorRegistryForTargetOpts['webhook'], github?: import('./connectors.mjs').ConnectorRegistryForTargetOpts['github'], chat?: import('./connectors.mjs').ConnectorRegistryForTargetOpts['chat'], voice?: import('./connectors.mjs').ConnectorRegistryForTargetOpts['voice'], fallbackMs?: number, intervalMs?: number, reconnectDelayMs?: number, connect?: () => Promise<SchedulerConnection>, publisher?: unknown, verify?: import('./mission-supervisor.mjs').VerifyFn, readStatusEvidence?: (ctx: import('./mission-supervisor.mjs').LooseObject) => Promise<unknown>, maxConcurrent?: number, projectRoot?: string, once?: boolean, wake?: WakeGate, quiet?: boolean, runsDirectory?: string, signal?: AbortSignal, sleep?: (ms: number) => unknown, timers?: unknown, onTick?: (result: TickResult) => unknown, onPass?: (result: TickResult) => unknown, onFallbackPickup?: (result: TickResult) => void }} WatchMissionsOpts
 * @typedef {{ runCompletion?: unknown, missions?: MissionEntryInput[], scheduler?: { maxConcurrent?: number } | null, nodeId?: unknown, [key: string]: unknown }} SchedulerProfileConfig
 */

// Multi-mission scheduler (MISSION §7.8 smallest slice): ONE loop over MANY
// runs replacing N single-mission watcher loops, deriving everything from
// durable state (the supervisor journal + scheduler state on the run
// records, persistent-runs.mjs). Single-mission semantics are untouched:
// the scheduler only chooses WHICH mission gets the next pass; the pass
// itself is the existing mission-supervisor pass (delegate/publish/
// advance, one action per pass, noop first-class).
//
// Selection rule (deterministic; one mission action per tick):
//   candidates  = missions whose supervisor peek() predicts an action
//                 (delegate/publish/select-variant) OR whose wake trigger
//                 fired this tick (cron minute reached, watched-file mtime
//                 changed vs the stored snapshot, Dot message pending).
//   ranking     = effective priority desc, then oldest lastAdvancedAt
//                 (never advanced = oldest), then runId lexical.
//   aging       = effective = priority + min(AGING_CAP=10,
//                 floor(waitMs / AGING_STEP_MS=60000)); waitMs counts from
//                 the durable readySince (seeded the first tick a mission
//                 is observed ready, cleared when its pass runs — so time
//                 since last advance never counts as waiting). A ready mission
//                 therefore gains +1/minute and eventually ties a higher
//                 priority rival, then wins on oldest lastAdvancedAt:
//                 starvation is bounded by the cap/step above.
//   discovery   = when nothing is a candidate but a started mission is
//                 waiting on its worker, one tick runs ONE pass on the
//                 highest-ranked started mission. peek() cannot see an
//                 externally completed worker (observe-on-pass is the
//                 existing mechanism, watch-wake.mjs header), so without
//                 this pass a scheduler-only deployment could never
//                 publish. Bounded: at most one extra pass per tick.
//
// Backpressure (two sources, both pre-existing mechanisms, no second cap):
//   - maxConcurrent (default 5 = tasks maxConcurrentTasks default and the
//     agent-rack session cap) limits how many missions may be actively
//     in-flight (launched, not terminal). A fresh candidate over the cap
//     reports {state:'backpressured', reason:'max-concurrent'} and is NOT
//     admitted; instead one pass runs on the best slot holder so publishes
//     and verifications still free slots deterministically (admitting
//     nothing at all would deadlock the cap).
//   - the global session limit: capacityReached() defaults to the
//     session-capacity backoff (tasks/session-capacity.mjs) that the task
//     manager already maintains. While active, ticks report
//     {state:'backpressured', reason:'session-capacity'} and advance
//     nothing; a delegate that still hits the hub cap feeds the same
//     backoff via noteSessionLimit and reports backpressured instead of
//     throwing.
//
// Triggers are wake sources, never gates: derivation-ready missions run
// regardless of wake config (single-mission behavior preserved), and a
// fired trigger additionally makes a waiting mission pass-ready for one
// tick. Consumption (lastCronFireMinute, file snapshots, last message
// event id) is recorded durably in the same tick that runs the pass, so a
// restarted scheduler neither refires nor misses a trigger. File-change
// polling is the one deliberate stat loop: one stat per declared path per
// mission per tick (missing file = null snapshot, never an error).
// Message-to-Dot rides the existing store-mutation wake (watch-wake):
// one coalescing gate carries N missions (see watch()).
//
// Idle cost per tick: one peek derivation per mission (snapshot reads, no
// delegate/publish/verify writes), one stat per declared watched path, one
// followups read when message triggers are enabled, and at most ONE real
// pass. Between ticks the watch loop sleeps on the gate: zero passes.
//
// Priority/wake source of truth: the run record (seeded via runs.open
// {priority, wake} or setSchedulerConfig). Explicit mission config passed
// to the scheduler is the fallback for legacy runs without a stored
// config, then defaults (priority 0, onMessageToDot true). Checkpoint
// plans are NOT stored in the run record today (they live in the profile,
// missionFromProfile/watchMission), so watchMissions profiles list
// missions:[{runId, checkpoints, priority?, wake?}] and discovery reads
// priority/wake/state back from the store for exactly those runs.

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
/**
 * @type {(code: string, message: string) => Error & { code: string }}
 */
const fail = (code, message) => Object.assign(new Error(message), { code });
/**
 * @type {() => Error & { code: string }}
 */
const input = () => fail('E_INPUT', 'Invalid mission scheduler arguments.');

/**
 * @param {(() => unknown) | undefined} now
 * @returns {number}
 */
function nowMsOf(now) {
  const value = now ? now() : new Date().toISOString();
  const parsed = value instanceof Date ? value.getTime()
    : typeof value === 'number' ? value : Date.parse(/** @type {string} */ (value));
  return Number.isFinite(parsed) ? parsed : Date.now();
}

/**
 * @param {MissionEntryInput} entry
 * @param {number} index
 * @param {{ requireCheckpoints: boolean }} options
 * @returns {ExplicitMission}
 */
function normalizeMissionEntry(entry, index, { requireCheckpoints }) {
  const field = `missions[${index}]`;
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    throw schedulerFieldError(field, 'mission entries must be objects');
  }
  for (const key of Object.keys(entry)) {
    if (!['runId', 'checkpoints', 'priority', 'wake'].includes(key)) {
      throw schedulerFieldError(`${field}.${key}`, 'unknown mission key');
    }
  }
  if (typeof entry.runId !== 'string' || !uuid.test(entry.runId)) {
    throw schedulerFieldError(`${field}.runId`, 'runId must be a uuid');
  }
  const config = normalizeSchedulerConfig(
    { priority: entry.priority, wake: entry.wake },
    { priorityField: `${field}.priority`, wakeField: `${field}.wake` },
  );
  if (requireCheckpoints && entry.checkpoints === undefined) {
    throw schedulerFieldError(`${field}.checkpoints`, 'checkpoints are required');
  }
  return {
    runId: entry.runId,
    checkpoints: entry.checkpoints,
    priority: config.priority, wake: config.wake, hasExplicitConfig: config.hasConfig,
  };
}

/**
 * @param {string} absolutePath
 * @returns {number | null}
 */
function defaultStatSync(absolutePath) {
  try { return fs.statSync(absolutePath).mtimeMs; } catch { return null; }
}

/**
 * @param {SchedulerDeps} [deps]
 * @returns {{ tick: () => Promise<TickResult>, watch: (opts?: WatchOptions) => Promise<TickResult | undefined>, missions: () => Promise<Array<{ runId: string, priority: number, wake: WakeConfig, state: SchedulerState }>> }}
 */
export function createMissionScheduler(deps = {}) {
  const shared = deps.supervisorDeps ?? {};
  if (shared && (typeof shared !== 'object' || Array.isArray(shared))) throw input();
  const projectSessionId = deps.projectSessionId;
  if (projectSessionId !== undefined && (typeof projectSessionId !== 'string' || !uuid.test(projectSessionId))) {
    throw schedulerFieldError('projectSessionId', 'projectSessionId must be a uuid');
  }
  const maxConcurrent = deps.maxConcurrent ?? shared.maxConcurrent ?? DEFAULT_MAX_CONCURRENT;
  if (!Number.isSafeInteger(maxConcurrent) || maxConcurrent < 1 || maxConcurrent > 1000) {
    throw schedulerFieldError('maxConcurrent', 'maxConcurrent must be an integer between 1 and 1000');
  }
  const agingStepMs = deps.agingStepMs ?? AGING_STEP_MS;
  if (!Number.isSafeInteger(agingStepMs) || agingStepMs < 1) {
    throw schedulerFieldError('agingStepMs', 'agingStepMs must be a positive integer');
  }
  const agingCap = deps.agingCap ?? AGING_CAP;
  if (!Number.isSafeInteger(agingCap) || agingCap < 0 || agingCap > 1000) {
    throw schedulerFieldError('agingCap', 'agingCap must be an integer between 0 and 1000');
  }
  const projectRoot = deps.projectRoot ?? process.cwd();
  if (typeof projectRoot !== 'string' || !projectRoot) {
    throw schedulerFieldError('projectRoot', 'projectRoot must be a directory path');
  }
  const statSync = deps.statSync ?? defaultStatSync;
  if (typeof statSync !== 'function') throw schedulerFieldError('statSync', 'statSync must be a function');
  const capacityReached = deps.capacityReached ?? (() => sessionLimitActive());
  if (typeof capacityReached !== 'function') {
    throw schedulerFieldError('capacityReached', 'capacityReached must be a function');
  }
  /**
   * @type {(line: string) => void}
   */
  const log = deps.log ?? ((line) => console.error(line));
  const emit = /** @type {TelemetryEmit} */ (resolveTelemetryEmitter(deps.telemetry, { now: deps.now }));

  // --- durable scheduler-state adapter over the ONE persistent-runs store
  // (deps.runs instance, deps.call bridge adapter, or an injected store
  // with the same list/update/dotPendingByRun shape). No second store.
  /** @type {SchedulerAdapter} */
  let adapter;
  if (deps.store !== undefined) {
    const store = deps.store;
    if (!store || typeof store.list !== 'function' || typeof store.update !== 'function') {
      throw schedulerFieldError('store', 'store must provide list() and update(runId, patch)');
    }
    adapter = {
      list: () => (/** @type {SchedulerStore} */ (deps.store)).list(projectSessionId),
      update: (runId, patch) => (/** @type {SchedulerStore} */ (deps.store)).update(runId, patch),
      setConfig: store.setConfig ? (args) => (/** @type {(args: { runId: string, priority: number, wake: WakeConfig }) => unknown} */ (store.setConfig))(args) : undefined,
      dotPendingByRun: store.dotPendingByRun ?? (async () => ({})),
    };
  } else if (deps.call || deps.runs) {
    if (!projectSessionId) {
      throw schedulerFieldError('projectSessionId', 'projectSessionId is required with runs/call adapters');
    }
    const runsForCall = deps.runs;
    const call = /** @type {CallFn} */ (deps.call ?? (runsForCall ? callFromRuns(runsForCall) : undefined));
    const dotPendingByRun = async () => {
      /** @type {{ targets?: Array<{ eventId?: string, runId?: string }> } | undefined} */
      let listing;
      try { listing = /** @type {{ targets?: Array<{ eventId?: string, runId?: string }> } | undefined} */ (await call('silka_run_followups', {})); } catch (err) {
        if ((/** @type {{ code?: unknown }} */ (err))?.code === 'E_POLICY') return {};
        throw err;
      }
      /** @type {Record<string, string>} */
      const byRun = {};
      for (const row of listing?.targets ?? []) {
        if (row.eventId && row.runId && !(row.runId in byRun)) byRun[row.runId] = row.eventId;
      }
      return byRun;
    };
    adapter = {
      list: async () => {
        const result = /** @type {{ runs?: StoredSchedulerRun[] } | undefined} */ (await call('silka_run_list_scheduler_runs', { projectSessionId }));
        if (!Array.isArray(result?.runs)) throw fail('E_STATE', 'Scheduler run discovery is unavailable.');
        return result.runs;
      },
      update: (runId, patch) => call('silka_run_update_scheduler_state', { runId, ...patch }),
      setConfig: (args) => call('silka_run_set_scheduler_config', args),
      dotPendingByRun,
    };
  } else {
    throw schedulerFieldError('runs', 'mission scheduler needs a persistent-runs store (runs, call, or store)');
  }
  /**
   * @type {CallFn | undefined}
   */
  const callAdapter = deps.call ?? (deps.runs ? /** @type {CallFn} */ (callFromRuns(deps.runs)) : undefined);
  if (!deps.makeSupervisor) {
    if (typeof callAdapter !== 'function') {
      throw schedulerFieldError('call', 'a call adapter (or makeSupervisor) is required to build mission supervisors');
    }
    if (typeof shared.delegate !== 'function') {
      throw schedulerFieldError('delegate', 'supervisorDeps.delegate is required to build mission supervisors');
    }
  }

  // --- explicit mission definitions (validated at construction)
  /** @type {Map<string, unknown>} */
  const checkpointsByRunId = new Map();
  if (deps.checkpointsByRunId !== undefined) {
    const entries = deps.checkpointsByRunId instanceof Map
      ? [...deps.checkpointsByRunId.entries()] : Object.entries(deps.checkpointsByRunId ?? {});
    for (const [runId, checkpoints] of entries) checkpointsByRunId.set(runId, checkpoints);
  }
  /** @type {ExplicitMission[]} */
  let explicit = [];
  if (deps.missions !== undefined) {
    if (!Array.isArray(deps.missions) || deps.missions.length > 256) {
      throw schedulerFieldError('missions', 'missions must be an array of mission definitions');
    }
    explicit = deps.missions.map((entry, i) => normalizeMissionEntry(entry, i, {
      requireCheckpoints: !deps.makeSupervisor && !checkpointsByRunId.has(/** @type {string} */ (entry?.runId)),
    }));
    const seen = new Set();
    explicit.forEach((entry, i) => {
      if (seen.has(entry.runId)) throw schedulerFieldError(`missions[${i}].runId`, 'duplicate mission runId');
      seen.add(entry.runId);
    });
  }

  /** @type {Map<string, MissionSupervisor>} */
  const supervisors = new Map();
  /**
   * @param {ResolvedMission} mission
   * @returns {MissionSupervisor}
   */
  function supervisorOf(mission) {
    let sup = supervisors.get(mission.runId);
    if (sup) return sup;
    if (deps.makeSupervisor) {
      sup = deps.makeSupervisor(mission);
    } else {
      const delegateFn = /** @type {SchedulerDelegateFn} */ (shared.delegate);
      const delegateForMission = /** @type {import('./mission-supervisor.mjs').DelegateFn} */ ((args, beforeLaunch) => delegateFn(args, beforeLaunch, mission.runId));
      sup = /** @type {MissionSupervisor} */ (createMissionSupervisor({
        projectSessionId, runId: mission.runId, checkpoints: mission.checkpoints,
        ...(shared.nodeId !== undefined ? { nodeId: shared.nodeId } : {}),
        call: callAdapter, target: shared.target, directory: shared.directory,
        delegate: delegateForMission,
        reserveDelegation: shared.reserveDelegation,
        publisher: shared.publisher, verify: shared.verify,
        readStatusEvidence: shared.readStatusEvidence, publishPass: shared.publishPass,
        memory: shared.memory, telemetry: shared.telemetry ?? deps.telemetry, now: deps.now,
      }));
    }
    if (!sup || typeof sup.pass !== 'function') {
      throw schedulerFieldError('makeSupervisor', `mission ${mission.runId} supervisor must provide pass() and peek()`);
    }
    supervisors.set(mission.runId, sup);
    return sup;
  }

  /** @type {Map<string, ParsedCron>} */
  const cronCache = new Map();
  /**
   * @param {string} expression
   * @returns {ParsedCron}
   */
  const parsedCron = (expression) => {
    let parsed = cronCache.get(expression);
    if (!parsed) { parsed = /** @type {ParsedCron} */ (parseCron(expression, 'wake.cron')); cronCache.set(expression, parsed); }
    return parsed;
  };

  /**
   * @returns {Promise<ResolvedMission[]>}
   */
  async function resolveMissions() {
    const stored = await adapter.list();
    /** @type {Map<string, StoredSchedulerRun>} */
    const storedById = new Map((stored ?? []).map((row) => /** @type {[string, StoredSchedulerRun]} */ ([row.runId, row])));
    let entries = explicit;
    if (!entries.length) {
      const ids = checkpointsByRunId.size ? [...checkpointsByRunId.keys()] : [...storedById.keys()];
      entries = ids.map((runId) => ({ runId, checkpoints: checkpointsByRunId.get(runId),
        priority: 0, wake: { onMessageToDot: true }, hasExplicitConfig: false }));
    }
    return entries.map((entry) => {
      const checkpoints = entry.checkpoints ?? checkpointsByRunId.get(entry.runId);
      if (!deps.makeSupervisor && checkpoints === undefined) {
        throw schedulerFieldError('checkpoints',
          `mission ${entry.runId} has no checkpoint plan (the run store does not carry checkpoint plans)`);
      }
      const storedRow = storedById.get(entry.runId);
      /** @type {number} */
      let priority = 0;
      /** @type {WakeConfig} */
      let wake = { onMessageToDot: true };
      if (storedRow?.hasConfig) {
        priority = storedRow.priority ?? 0;
        wake = /** @type {WakeConfig} */ (normalizeWakeConfig(storedRow.wake));
      } else if (entry.hasExplicitConfig) {
        priority = entry.priority;
        wake = entry.wake;
      } else {
        priority = 0;
        wake = { onMessageToDot: true };
      }
      const state = /** @type {{ lastAdvancedAt?: string | null, readySince?: string | null, fileSnapshots?: Record<string, number | null>, lastCronFireMinute?: number | null, lastMessageEventId?: string | null }} */ (storedRow?.state ?? {});
      return {
        runId: entry.runId, checkpoints, priority, wake,
        storedHasConfig: Boolean(storedRow?.hasConfig),
        hasExplicitConfig: Boolean(entry.hasExplicitConfig),
        state: {
          lastAdvancedAt: state.lastAdvancedAt ?? null,
          readySince: state.readySince ?? null,
          fileSnapshots: { ...(state.fileSnapshots ?? {}) },
          lastCronFireMinute: state.lastCronFireMinute ?? null,
          lastMessageEventId: state.lastMessageEventId ?? null,
        },
      };
    });
  }

  /**
   * @param {string} reason
   * @param {{ runId?: string, activeCount?: number, blockedRunId?: string, [key: string]: unknown }} [extra]
   * @returns {void}
   */
  const emitBackpressured = (reason, extra = {}) => {
    if (!emit.enabled) return;
    emit('scheduler.backpressured', {
      ...(extra.runId ? { runId: extra.runId } : {}), projectSessionId, outcome: 'backpressured',
      attributes: { reason, maxConcurrent, activeCount: extra.activeCount ?? 0,
        ...(extra.blockedRunId ? { blockedRunId: extra.blockedRunId } : {}) },
    });
  };

  /**
   * @returns {Promise<TickResult>}
   */
  async function tick() {
    const startedAt = emit.enabled ? performance.now() : 0;
    const now = nowMsOf(deps.now);
    const nowIso = new Date(now).toISOString();
    if (capacityReached()) {
      emitBackpressured('session-capacity');
      return { state: 'backpressured', reason: 'session-capacity', checked: 0, statCalls: 0, activeCount: 0, allTerminal: false };
    }
    const missions = await resolveMissions();
    // Seed legacy runs (opened before open() carried scheduler fields)
    // from explicit/profile mission config, once: afterwards the run
    // record is the source of truth and this is a no-op.
    if (adapter.setConfig) {
      for (const mission of missions) {
        if (!mission.storedHasConfig && mission.hasExplicitConfig) {
          try {
            await adapter.setConfig({ runId: mission.runId, priority: mission.priority, wake: mission.wake });
          } catch (err) {
            // Multiplayer holder claim: scheduler-config seeding is a
            // coordinator action, so a non-holder scheduler reports the run
            // held and advances nothing this tick (no pass runs).
            const errRecord = /** @type {{ code?: unknown, holderId?: unknown, holderSince?: unknown }} */ (err);
            if (errRecord?.code === 'E_HELD') {
              if (emit.enabled) {
                emit('scheduler.backpressured', { runId: mission.runId, projectSessionId,
                  outcome: 'backpressured',
                  attributes: { reason: 'held-by-holder', maxConcurrent, activeCount: 0,
                    blockedRunId: mission.runId } });
              }
              return { state: 'held', reason: 'held-by-holder', runId: mission.runId,
                holderId: errRecord.holderId ?? null, holderSince: errRecord.holderSince ?? null,
                checked: missions.length, statCalls: 0, activeCount: 0, allTerminal: false };
            }
            throw err;
          }
        }
      }
    }
    /** @type {Record<string, string>} */
    let dotByRun = {};
    if (missions.some((mission) => mission.wake.onMessageToDot !== false)) {
      dotByRun = (await adapter.dotPendingByRun()) ?? {};
    }
    /** @type {MissionEval[]} */
    const evals = [];
    let statCalls = 0;
    for (const mission of missions) {
      const sup = supervisorOf(mission);
      if (typeof sup.peek !== 'function') {
        throw schedulerFieldError('makeSupervisor', `mission ${mission.runId} supervisor has no peek()`);
      }
      const peek = await sup.peek();
      /** @type {string[]} */
      const fired = [];
      let cronDue = false;
      if (mission.wake.cron) {
        cronDue = cronMatchesMinute(parsedCron(mission.wake.cron), now)
          && (mission.state.lastCronFireMinute == null || mission.state.lastCronFireMinute < minuteStartMs(now));
        if (cronDue) fired.push('cron');
      }
      let fileFired = false;
      /** @type {Record<string, number | null>} */
      const currentSnap = {};
      /** @type {Record<string, number | null>} */
      const baseline = {};
      for (const rel of mission.wake.onFileChange ?? []) {
        statCalls += 1;
        const value = statSync(path.resolve(projectRoot, rel));
        currentSnap[rel] = value ?? null;
        if (!Object.hasOwn(mission.state.fileSnapshots, rel)) baseline[rel] = /** @type {number | null} */ (currentSnap[rel]);
        else if (mission.state.fileSnapshots[rel] !== currentSnap[rel]) fileFired = true;
      }
      if (fileFired) fired.push('file-change');
      const dotEventId = dotByRun[mission.runId] ?? null;
      if (mission.wake.onMessageToDot !== false && dotEventId !== null
          && dotEventId !== mission.state.lastMessageEventId) fired.push('message');
      // Budget-paused missions (peek state paused-budget) are skipped
      // backpressured-style: never candidates, never discovery/holder passes.
      const budgetPaused = peek.state === 'paused-budget';
      const isCandidate = !budgetPaused && (Boolean(peek.ready) || fired.length > 0);
      let waitMs = 0;
      let seedReadySince = false;
      if (isCandidate) {
        if (mission.state.readySince) waitMs = Math.max(0, now - Date.parse(mission.state.readySince));
        else seedReadySince = true; // first observation ready this stretch: wait starts now
      }
      evals.push({
        mission, sup, peek, fired, cronDue, currentSnap, baseline, dotEventId, isCandidate, budgetPaused,
        waitMs, seedReadySince,
        effectivePriority: computeEffectivePriority(mission.priority, waitMs, { stepMs: agingStepMs, cap: agingCap }),
        lastAdvancedMs: mission.state.lastAdvancedAt ? Date.parse(mission.state.lastAdvancedAt) : null,
      });
    }
    // Durable bookkeeping from evaluation alone: baseline file snapshots,
    // readySince seeds for newly-ready missions, and readySince clearing
    // for missions no longer ready. Changed-only writes (store side).
    for (const ev of evals) {
      /** @type {SchedulerPatch} */
      const patch = {};
      if (Object.keys(ev.baseline).length) {
        patch.fileSnapshots = { ...ev.mission.state.fileSnapshots, ...ev.baseline };
      }
      if (ev.seedReadySince) patch.readySince = nowIso;
      if (!ev.isCandidate && ev.mission.state.readySince) patch.readySince = null;
      if (Object.keys(patch).length) await adapter.update(ev.mission.runId, patch);
    }
    const activeCount = evals.filter((ev) => ev.peek.active && !ev.peek.terminal).length;
    const allTerminal = evals.length > 0 && evals.every((ev) => ev.peek.terminal);
    /** @type {TickBase} */
    const base = { checked: evals.length, statCalls, activeCount, allTerminal };
    const byRank = /** @type {(a: MissionEval, b: MissionEval) => number} */ ((a, b) => (b.effectivePriority - a.effectivePriority)
      || ((a.lastAdvancedMs ?? -Infinity) - (b.lastAdvancedMs ?? -Infinity))
      || a.mission.runId.localeCompare(b.mission.runId));
    const byPriorityThenProgress = /** @type {(a: MissionEval, b: MissionEval) => number} */ ((a, b) => (b.mission.priority - a.mission.priority)
      || ((a.lastAdvancedMs ?? -Infinity) - (b.lastAdvancedMs ?? -Infinity))
      || a.mission.runId.localeCompare(b.mission.runId));

    /**
     * @param {MissionEval} ev
     * @param {string} via
     * @returns {Promise<{ backpressured: true, pass: null, trigger?: undefined } | { backpressured: false, pass: SupervisorPass, trigger: string }>}
     */
    async function runPass(ev, via) {
      /** @type {SupervisorPass} */
      let pass;
      try {
        pass = await ev.sup.pass();
      } catch (err) {
        const errRecord = /** @type {{ message?: unknown }} */ (err);
        const errMessage = errRecord?.message;
        if (isSessionLimitError(errMessage)) {
          noteSessionLimit(log, /** @type {string} */ (errMessage));
          emitBackpressured('session-capacity', { ...base, runId: ev.mission.runId, blockedRunId: ev.mission.runId });
          return { backpressured: true, pass: null };
        }
        throw err;
      }
      const trigger = via === 'candidate' ? (ev.fired[0] ?? 'derivation') : via;
      if (emit.enabled) {
        for (const kind of ev.fired) {
          emit('scheduler.trigger_fired', { runId: ev.mission.runId, projectSessionId,
            outcome: 'fired', attributes: { kind } });
        }
        emit('scheduler.pass_selected', {
          runId: ev.mission.runId, projectSessionId,
          ...(pass.sessionId ? { sessionId: pass.sessionId } : {}),
          ...(pass.followupId ? { followupId: pass.followupId } : {}),
          outcome: 'selected',
          attributes: { priority: ev.mission.priority, effectivePriority: ev.effectivePriority,
            waitMs: ev.waitMs, trigger, action: pass.action },
        }, startedAt);
      }
      /** @type {SchedulerPatch} */
      const patch = { readySince: null };
      if (pass.action !== 'noop') patch.lastAdvancedAt = nowIso;
      if (ev.cronDue) patch.lastCronFireMinute = minuteStartMs(now);
      if (Object.keys(ev.currentSnap).length) {
        patch.fileSnapshots = { ...ev.mission.state.fileSnapshots, ...ev.currentSnap };
      }
      if (ev.fired.includes('message')) patch.lastMessageEventId = ev.dotEventId;
      await adapter.update(ev.mission.runId, patch);
      return { backpressured: false, pass, trigger };
    }

    const candidates = evals.filter((ev) => ev.isCandidate).sort(byRank);
    if (!candidates.length) {
      const started = evals
        .filter((ev) => ev.peek.active && !ev.peek.terminal && !ev.budgetPaused)
        .sort(byPriorityThenProgress);
      if (!started.length) {
        const paused = evals.find((ev) => ev.budgetPaused);
        if (paused) {
          emitBackpressured('budget-exhausted', { ...base, blockedRunId: paused.mission.runId });
          return { state: 'backpressured', reason: 'budget-exhausted',
            blockedRunId: paused.mission.runId, ...base };
        }
        return { state: 'idle', ...base };
      }
      const ev = /** @type {MissionEval} */ (started[0]);
      const ran = await runPass(ev, 'discovery');
      if (ran.backpressured) {
        return { state: 'backpressured', reason: 'session-capacity', blockedRunId: ev.mission.runId, ...base };
      }
      return { state: 'waiting', via: 'discovery', runId: ev.mission.runId, action: ran.pass.action,
        pass: ran.pass, trigger: ev.fired[0] ?? null, priority: ev.mission.priority,
        effectivePriority: ev.effectivePriority, waitMs: ev.waitMs, ...base };
    }

    const selected = /** @type {MissionEval} */ (candidates[0]);
    if (!selected.peek.active && activeCount >= maxConcurrent) {
      emitBackpressured('max-concurrent', { ...base, blockedRunId: selected.mission.runId });
      const holders = evals
        .filter((ev) => ev.peek.active && !ev.peek.terminal && !ev.budgetPaused)
        .sort(byPriorityThenProgress);
      if (!holders.length) {
        return { state: 'backpressured', reason: 'max-concurrent', blockedRunId: selected.mission.runId, ...base };
      }
      const holder = /** @type {MissionEval} */ (holders[0]);
      const ran = await runPass(holder, 'holder-progress');
      if (ran.backpressured) {
        return { state: 'backpressured', reason: 'session-capacity', blockedRunId: selected.mission.runId, ...base };
      }
      return { state: 'backpressured', reason: 'max-concurrent', blockedRunId: selected.mission.runId,
        holderRunId: holder.mission.runId, pass: ran.pass, via: 'holder-progress', ...base };
    }

    const ran = await runPass(selected, 'candidate');
    if (ran.backpressured) {
      return { state: 'backpressured', reason: 'session-capacity', blockedRunId: selected.mission.runId, ...base };
    }
    return { state: 'selected', runId: selected.mission.runId, action: ran.pass.action, pass: ran.pass,
      trigger: ran.trigger, priority: selected.mission.priority,
      effectivePriority: selected.effectivePriority, waitMs: selected.waitMs, ...base };
  }

  // One gate for N missions: the injected wake (or, co-located, this
  // scheduler's runs subscription) is the only wake source besides the
  // labeled fallback timeout; idle produces zero ticks.
  /**
   * @param {WatchOptions} [opts]
   * @returns {Promise<TickResult | undefined>}
   */
  async function watch({ once = false, sleep, intervalMs, fallbackMs, wake, timers, signal, onPass, onTick, maxPasses = Infinity } = {}) {
    const timeoutMs = fallbackMs ?? intervalMs ?? FALLBACK_POLL_MS;
    if (typeof timeoutMs !== 'number' || Number.isNaN(timeoutMs) || timeoutMs < 0) {
      throw schedulerFieldError('fallbackMs', 'fallbackMs must be a non-negative number');
    }
    const gate = /** @type {WakeGate} */ (wake ?? createCoalescingWake());
    if (typeof gate.wait !== 'function') throw schedulerFieldError('wake', 'wake gate must provide wait()');
    /** @type {(() => void) | undefined} */
    let unsubscribe;
    if (!wake && typeof deps.runs?.subscribe === 'function') {
      const runsAdapter = /** @type {RunsAdapter} */ (deps.runs);
      const subscribeFn = /** @type {(cb: () => void) => unknown} */ (runsAdapter.subscribe);
      unsubscribe = /** @type {() => void} */ (subscribeFn(() => (/** @type {() => void} */ (gate.notify))()));
    }
    /** @type {TickResult | undefined} */
    let result;
    let passes = 0;
    try {
      for (;;) {
        if (signal?.aborted) break;
        gate.clearPending?.();
        result = await tick();
        passes += 1;
        const handler = onTick ?? onPass;
        if (handler) await handler(result);
        if (once || passes >= maxPasses) break;
        if (result.allTerminal) break;
        if (signal?.aborted) break;
        const kind = await gate.wait({ timeoutMs, sleep, timers, signal });
        if (kind === 'aborted') break;
      }
      return result;
    } finally {
      unsubscribe?.();
    }
  }

  return {
    tick, watch,
    async missions() {
      return (await resolveMissions()).map((mission) => ({
        runId: mission.runId, priority: mission.priority, wake: mission.wake, state: mission.state,
      }));
    },
  };
}

export { computeEffectivePriority };

/**
 * @param {SchedulerProfileConfig} config
 * @returns {MissionEntryInput[]}
 */
export function missionsFromProfile(config) {
  const missions = config?.missions;
  if (!Array.isArray(missions) || missions.length < 1 || missions.length > 64) {
    throw fail('E_INPUT', 'The profile requires missions: [{runId, checkpoints}].');
  }
  return missions.map((entry, index) => {
    const field = `missions[${index}]`;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw schedulerFieldError(field, 'mission entries must be objects');
    }
    for (const key of Object.keys(entry)) {
      if (!['runId', 'checkpoints', 'priority', 'wake'].includes(key)) {
        throw schedulerFieldError(`${field}.${key}`, 'unknown mission key');
      }
    }
    if (typeof entry.runId !== 'string' || !uuid.test(entry.runId)) {
      throw schedulerFieldError(`${field}.runId`, 'runId must be a uuid');
    }
    const normalized = /** @type {NormalizedSchedulerConfig} */ (normalizeSchedulerConfig(
      { priority: entry.priority, wake: entry.wake },
      { priorityField: `${field}.priority`, wakeField: `${field}.wake` },
    ));
    if (entry.checkpoints === undefined) {
      throw schedulerFieldError(`${field}.checkpoints`,
        'checkpoints are required (the run store does not carry checkpoint plans)');
    }
    return {
      runId: entry.runId, checkpoints: entry.checkpoints,
      ...(normalized.hasConfig ? { priority: normalized.priority, wake: normalized.wake } : {}),
    };
  });
}

// Event-driven multi-mission watcher, same topology as watchMission: the
// watcher process spawns the bridge child that owns the store; ONE wake
// gate (injected, else fs.watch on the run store files) carries every mission, plus
// the labeled 30s safety-net fallback and the preserved reconnect delay.
// Priority/wake/state are discovered from the store per run (the profile
// lists runs + checkpoint plans only, plus optional priority/wake seeds
// for legacy runs without a stored config).
/**
 * @param {string} profile
 * @param {WatchMissionsOpts} [opts]
 * @returns {Promise<TickResult | undefined>}
 */
export async function watchMissions(profile, opts = {}) {
  // The scheduler loop is default-off: refuse before any file read,
  // directory creation or wake-gate allocation while
  // SILKA_RUN_SCHEDULER is unset. (The CLI gate refuses even earlier,
  // before this module loads; this is the library-level gate.)
  assertRunFeatureEnabled('scheduler');
  const config = /** @type {SchedulerProfileConfig} */ (JSON.parse(fs.readFileSync(profile, 'utf8')));
  const target = completionTarget(config.runCompletion);
  const missions = missionsFromProfile(config);
  const schedulerConfig = config.scheduler ?? null;
  if (schedulerConfig !== null) {
    if (typeof schedulerConfig !== 'object' || Array.isArray(schedulerConfig)) {
      throw schedulerFieldError('scheduler', 'scheduler must be an object');
    }
    for (const key of Object.keys(schedulerConfig)) {
      if (key !== 'maxConcurrent') throw schedulerFieldError(`scheduler.${key}`, 'unknown scheduler key');
    }
  }
  const telemetryFile = /** @type {string | undefined} */ (opts.telemetryFile ?? telemetryFileFromConfig(config));
  const telemetry = opts.telemetry
    ?? (telemetryFile ? createJsonlTelemetrySink(resolveTelemetryFile(profile, telemetryFile)) : undefined);
  const emit = /** @type {TelemetryEmit} */ (resolveTelemetryEmitter(telemetry, { now: opts.now }));
  const directory = opts.directory ?? path.join(silkaConfigDir(), 'persistent-runs', 'delivery');
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  // Connector composition root (same rule as watchRunFollowups/watchMission).
  const effectiveConnectorRegistry = opts.connectorRegistry
    ?? (!opts.connector && !opts.connectors && (opts.webhook || opts.github || opts.chat || opts.voice
        || ['webhook', 'chat', 'voice'].includes(target.connector ?? 'github'))
      ? connectorRegistryForTarget(target, { telemetry, now: opts.now, webhook: opts.webhook, github: opts.github, chat: opts.chat, voice: opts.voice })
      : undefined);
  const fallbackMs = opts.fallbackMs ?? opts.intervalMs ?? FALLBACK_POLL_MS;
  const reconnectDelayMs = opts.reconnectDelayMs ?? opts.intervalMs ?? RECONNECT_DELAY_MS;
  for (const value of [fallbackMs, reconnectDelayMs]) {
    if (typeof value !== 'number' || Number.isNaN(value) || value < 0) throw input();
  }
  /**
   * @type {() => Promise<SchedulerConnection>}
   */
  const connect = opts.connect ?? (async () => {
    const env = Object.fromEntries(Object.entries(process.env)
      .filter(([key]) => !/^(?:(?:GH|GITHUB)_(?:ENTERPRISE_)?TOKEN|SILKA_CHAT_TOKEN|SILKA_VOICE_TOKEN)$/i.test(key)));
    const { connectProjectClient } = await import('./project-reconnect.mjs');
    return connectProjectClient(profile, { env });
  });
  /** @type {SchedulerConnection | undefined} */
  let connection;
  /** @type {Map<string, string>} */
  const shown = new Map();
  /**
   * @param {TickResult} r
   * @returns {void}
   */
  const defaultTickHandler = (r) => console.log(JSON.stringify(r.pass ?? r));
  /**
   * @param {TickResult} result
   * @returns {Promise<boolean>}
   */
  const emitTick = async (result) => {
    const key = result.runId ?? result.blockedRunId ?? 'scheduler';
    const line = JSON.stringify(result.pass ?? { state: result.state, reason: result.reason ?? null, runId: result.runId ?? null });
    if (shown.get(key) === line) return false;
    shown.set(key, line);
    (opts.onTick ?? opts.onPass ?? defaultTickHandler)(result);
    return true;
  };
  const runTick = async () => {
    connection ??= await connect();
    const conn = connection;
    const delegateFn = /** @type {SchedulerDelegateFn} */ ((args, _beforeLaunch, runId) => conn.call('silka_delegate',
      { projectSessionId: target.projectSessionId, runId, ...args }));
    const readStatusEvidenceFn = /** @type {(ctx: import('./mission-supervisor.mjs').LooseObject) => Promise<unknown>} */ (opts.readStatusEvidence ?? (async ({ sessionId }) => {
      try {
        return await conn.call('silka_delegation_status',
          { projectSessionId: target.projectSessionId, sessionId });
      } catch { return undefined; }
    }));
    const memoryDeps = {
      summarizeRun: /** @type {NonNullable<import('./mission-supervisor.mjs').MemoryDep['summarizeRun']>} */ ((args) => conn.call('silka_run_summarize_run', args)),
      memoryState: /** @type {NonNullable<import('./mission-supervisor.mjs').MemoryDep['memoryState']>} */ ((args) => conn.call('silka_run_memory_state', args)),
    };
    const scheduler = createMissionScheduler({
      projectSessionId: target.projectSessionId, call: conn.call, missions,
      ...((opts.maxConcurrent ?? schedulerConfig?.maxConcurrent) !== undefined
        ? { maxConcurrent: opts.maxConcurrent ?? schedulerConfig?.maxConcurrent } : {}),
      ...(opts.projectRoot ? { projectRoot: opts.projectRoot } : {}),
      telemetry, now: opts.now,
      supervisorDeps: {
        ...(typeof config.nodeId === 'string' ? { nodeId: config.nodeId } : {}),
        target, directory, publisher: opts.publisher, verify: opts.verify,
        connector: opts.connector, connectors: opts.connectors, connectorRegistry: effectiveConnectorRegistry,
        delegate: delegateFn,
        readStatusEvidence: readStatusEvidenceFn,
        // Run-memory dep only while SILKA_RUN_MEMORY is on in this
        // watcher process: while off, passes carry no memory field and
        // no memory RPCs are made (the supervisor core is unchanged).
        ...(runFeatureEnabled('memory') ? { memory: memoryDeps } : {}),
      },
    });
    return scheduler.tick();
  };
  if (opts.once) {
    try {
      const result = await runTick();
      await emitTick(result);
      return result;
    } finally { await connection?.close().catch(() => {}); }
  }
  if (opts.wake !== undefined && (typeof opts.wake?.wait !== 'function' || typeof opts.wake?.notify !== 'function')) throw input();
  /**
   * @param {unknown} err
   * @returns {void}
   */
  const onStoreWatchError = (err) => {
    if (!opts.quiet) console.error(`[silka watch-missions] store watch unavailable (${(/** @type {{ message?: unknown }} */ (err))?.message ?? err}); safety-net poll every ${fallbackMs}ms`);
  };
  /** @type {{ wake: WakeGate, error: unknown, close: () => void } | null} */
  let storeWatch = null;
  /** @type {WakeGate | undefined} */
  let wakeGate = opts.wake;
  if (!wakeGate) {
    storeWatch = /** @type {{ wake: WakeGate, error: unknown, close: () => void }} */ (createStoreWatchWake(/** @type {{ directory: string, debounceMs?: number, onError: (err: unknown) => void }} */ ({
      directory: opts.runsDirectory ?? path.join(silkaConfigDir(), 'persistent-runs'),
      onError: onStoreWatchError,
    })));
    wakeGate = storeWatch.wake;
    if (!opts.quiet && !storeWatch.error) {
      console.error(`[silka watch-missions] event-driven wake via fs.watch on the run store (runs.json/runs.log/runs.snapshot.json); safety-net poll every ${fallbackMs}ms (fallback only); reconnect retry every ${reconnectDelayMs}ms on error`);
    }
  } else if (!opts.quiet) {
    console.error(`[silka watch-missions] event-driven wake via injected gate; safety-net poll every ${fallbackMs}ms (fallback only); reconnect retry every ${reconnectDelayMs}ms on error`);
  }
  let wakeKind = 'initial';
  /** @type {TickResult | undefined} */
  let result;
  try {
    do {
      if (opts.signal?.aborted) break;
      wakeGate.clearPending?.();
      let failed = false;
      try {
        result = await runTick();
        const changed = await emitTick(result);
        if (wakeKind === 'fallback' && changed && result.runId) {
          if (emit.enabled) {
            emit('watch.fallback_pickup', { runId: result.runId, projectSessionId: target.projectSessionId,
              outcome: 'fallback', attributes: { via: 'fallback-poll', state: result.state } });
          }
          if (opts.onFallbackPickup) opts.onFallbackPickup(result);
          else if (!opts.quiet) console.error('[silka watch-missions] fallback poll picked up work the event wake missed');
        }
        if (result.allTerminal) return result;
      } catch {
        failed = true;
        await connection?.close().catch(() => {});
        connection = undefined;
      }
      if (opts.signal?.aborted) break;
      wakeKind = await wakeGate.wait({
        timeoutMs: failed ? reconnectDelayMs : fallbackMs,
        sleep: opts.sleep, timers: opts.timers, signal: opts.signal,
      });
    } while (wakeKind !== 'aborted');
    return result;
  } finally {
    storeWatch?.close();
    await connection?.close().catch(() => {});
  }
}
