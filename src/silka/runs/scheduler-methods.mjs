// @ts-check
// Scheduler method domain (TRIAGE-A3-SPLIT-WAVE3): the first method-domain
// migration proof for wave 4. createPersistentRuns builds this factory once
// with the store-core context (runs/store-core.mjs) and delegates one-line
// wrappers, preserving signatures and gate behavior exactly. The factory
// consumes the core only through the context (core.tx, core.runOf,
// core.authorize, core.actor, core.now, core.localNodeId) and imports its
// pure domain helpers directly; it needs no telemetry, workspace or
// completion-target state, which is why this domain was the clean first step.
import {
  normalizeSchedulerConfig, normalizeWakeConfig, schedulerFieldError, assertRelativeSchedulerPath,
} from '../mission-scheduler-config.mjs';
import { fields, assertUuid, integer, uuid } from './run-primitives.mjs';
import { schedulerConfigOf, schedulerStateOf } from './scheduler-helpers.mjs';
import { callerOf, assertRole } from './run-roles.mjs';
import { assertHolder } from './holder-identity.mjs';
import { assertWriter } from './writer-lineage.mjs';

/**
 * @typedef {{ lastAdvancedAt: string|null, readySince: string|null, fileSnapshots: Record<string, number|null>, lastCronFireMinute: number|null, lastMessageEventId: string|null } & Record<string, unknown>} SchedulerStateView
 * @typedef {{ lastAdvancedAt?: string|null, readySince?: string|null, fileSnapshots?: Record<string, number|null>, lastCronFireMinute?: number|null, lastMessageEventId?: string|null }} SchedulerStatePatch
 * @typedef {import('./scheduler-helpers.mjs').SchedulerRun & import('./writer-lineage.mjs').WriterRun & import('./holder-identity.mjs').HolderRun & { id: string }} SchedulerRun
 * @typedef {import('./holder-identity.mjs').HolderDb & { runs: Record<string, SchedulerRun>, grants: Record<string, { participantId: string, role: 'viewer'|'editor'|'coordinator'|'owner', runId: string }> }} SchedulerDb
 * @typedef {{ tx: (<T>(fn: (db: SchedulerDb) => { value: T, changed?: boolean }) => T), runOf: (db: SchedulerDb, id: string) => SchedulerRun, authorize: (projectSessionId: string) => void, actor: string|undefined, now: () => string, localNodeId: string|null }} SchedulerCore
 * @typedef {{ projectSessionId: string }} ListSchedulerRunsArgs
 * @typedef {{ runId: string, priority: number, wake: unknown, hasConfig: boolean, state: SchedulerStateView }} SchedulerRunSummary
 * @typedef {{ projectSessionId: string, runs: SchedulerRunSummary[] }} ListSchedulerRunsResult
 * @typedef {{ runId: string, priority?: number, wake?: unknown, participantId?: string }} SetSchedulerConfigArgs
 * @typedef {{ runId: string, priority: number, wake: unknown }} SetSchedulerConfigResult
 * @typedef {{ runId: string, lastAdvancedAt?: string|null, readySince?: string|null, fileSnapshots?: Record<string, number|null>, lastCronFireMinute?: number|null, lastMessageEventId?: string|null }} UpdateSchedulerStateArgs
 * @typedef {{ runId: string, state: SchedulerStateView }} UpdateSchedulerStateResult
 * @typedef {{ listSchedulerRuns: (args: ListSchedulerRunsArgs) => ListSchedulerRunsResult, setSchedulerConfig: (args: SetSchedulerConfigArgs) => SetSchedulerConfigResult, updateSchedulerState: (args: UpdateSchedulerStateArgs) => UpdateSchedulerStateResult }} SchedulerMethods
 */

/**
 * @param {SchedulerCore} core
 * @returns {SchedulerMethods}
 */
export function createSchedulerMethods(core) {
  return {
    // Discovery for the multi-mission scheduler: every run of one authorized
    // project with its stored scheduler config + state (read-only tx: no
    // write, no notification). Runs without a stored config report defaults
    // with hasConfig=false so callers can apply explicit-config fallbacks.
    /**
     * @param {ListSchedulerRunsArgs} args
     * @returns {ListSchedulerRunsResult}
     */
    listSchedulerRuns(args) {
      fields(args, ['projectSessionId']);
      const { projectSessionId } = args;
      assertUuid(projectSessionId);
      core.authorize(projectSessionId);
      return core.tx((db) => ({
        value: {
          projectSessionId,
          runs: Object.values(db.runs)
            .filter((run) => run.projectId === projectSessionId)
            .sort((a, b) => String(a.id).localeCompare(String(b.id)))
            .map((run) => {
              const config = schedulerConfigOf(run);
              return {
                runId: run.id, projectSessionId,
                priority: config?.priority ?? 0,
                wake: config?.wake ?? normalizeWakeConfig(undefined),
                hasConfig: Boolean(config),
                state: schedulerStateOf(run),
              };
            }),
        },
      }));
    },
    // Seed/replace one run's scheduler config (the seed path for runs opened
    // before open() carried priority/wake). Whole-config replace with the
    // same normalization as open(); unchanged rewrites do not write.
    /**
     * @param {SetSchedulerConfigArgs} args
     * @returns {SetSchedulerConfigResult}
     */
    setSchedulerConfig(args) {
      fields(args, ['runId', 'priority', 'wake', 'participantId'], ['runId']);
      assertUuid(args.runId);
      if (args.priority === undefined && args.wake === undefined) {
        throw schedulerFieldError('priority', 'setSchedulerConfig requires priority and/or wake');
      }
      const config = normalizeSchedulerConfig({ priority: args.priority, wake: args.wake });
      const stored = { priority: config.priority, wake: config.wake };
      return core.tx((db) => {
        const run = core.runOf(db, args.runId);
        // Scheduler config is a coordinator action: role + live-holder gate.
        const caller = callerOf(args.participantId, core.actor);
        assertRole(db, run, caller, 'coordinator');
        assertHolder(db, run, caller, Date.parse(core.now()), core.localNodeId);
        assertWriter(run, core.localNodeId);
        const changed = JSON.stringify(run.schedulerConfig ?? null) !== JSON.stringify(stored);
        if (changed) run.schedulerConfig = stored;
        return { value: { runId: run.id, priority: stored.priority, wake: stored.wake }, changed };
      });
    },
    // Atomic scheduler-state patch inside the existing tx: merges the given
    // fields (fileSnapshots merge per path), and only writes/notifies when a
    // value actually changes — scheduler ticks evaluate state every pass,
    // so unchanged patches must stay free of store writes.
    /**
     * @param {UpdateSchedulerStateArgs} args
     * @returns {UpdateSchedulerStateResult}
     */
    updateSchedulerState(args) {
      fields(args, ['runId', 'lastAdvancedAt', 'readySince', 'fileSnapshots', 'lastCronFireMinute', 'lastMessageEventId'],
        ['runId']);
      assertUuid(args.runId);
      /** @param {unknown} value @param {string} field @returns {string|null} */
      const timestamp = (value, field) => {
        if (value === null) return null;
        if (typeof value !== 'string' || value.length > 64 || !Number.isFinite(Date.parse(value))) {
          throw schedulerFieldError(field, 'must be an ISO timestamp or null');
        }
        return value;
      };
      /** @type {SchedulerStatePatch} */
      const patch = {};
      if (Object.hasOwn(args, 'lastAdvancedAt')) patch.lastAdvancedAt = timestamp(args.lastAdvancedAt, 'lastAdvancedAt');
      if (Object.hasOwn(args, 'readySince')) patch.readySince = timestamp(args.readySince, 'readySince');
      if (Object.hasOwn(args, 'lastCronFireMinute')) {
        const value = args.lastCronFireMinute;
        if (value !== null && (value === undefined || !integer(value) || value < 0)) {
          throw schedulerFieldError('lastCronFireMinute', 'must be a non-negative integer minute timestamp or null');
        }
        patch.lastCronFireMinute = value;
      }
      if (Object.hasOwn(args, 'lastMessageEventId')) {
        const value = args.lastMessageEventId;
        if (value !== null && (typeof value !== 'string' || !uuid.test(value))) {
          throw schedulerFieldError('lastMessageEventId', 'must be an event id or null');
        }
        patch.lastMessageEventId = value;
      }
      if (Object.hasOwn(args, 'fileSnapshots')) {
        const snapshots = args.fileSnapshots;
        if (!snapshots || typeof snapshots !== 'object' || Array.isArray(snapshots)
            || Object.keys(snapshots).length > 64) {
          throw schedulerFieldError('fileSnapshots', 'must be an object of relative path -> mtimeMs|null');
        }
        for (const [entryPath, mtime] of Object.entries(snapshots)) {
          assertRelativeSchedulerPath(entryPath, 'fileSnapshots');
          if (mtime !== null && (!Number.isFinite(mtime) || mtime < 0)) {
            throw schedulerFieldError('fileSnapshots', 'mtime values must be non-negative numbers or null');
          }
        }
        patch.fileSnapshots = { ...snapshots };
      }
      return core.tx((db) => {
        const run = core.runOf(db, args.runId);
        /** @type {SchedulerStateView} */
        const current = schedulerStateOf(run);
        /** @type {SchedulerStateView} */
        const next = { ...current, fileSnapshots: { ...current.fileSnapshots } };
        for (const [key, value] of Object.entries(patch)) {
          if (key === 'fileSnapshots') Object.assign(next.fileSnapshots, value);
          else next[key] = value;
        }
        const changed = JSON.stringify(next) !== JSON.stringify(current);
        if (changed) run.schedulerState = next;
        return { value: { runId: run.id, state: next }, changed };
      });
    },
  };
}
