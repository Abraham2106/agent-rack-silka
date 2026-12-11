// @ts-check
// Scheduler config/state read helpers for the run record (extracted from the run
// store module, TRIAGE-A3-SPLIT-WAVE2). Verified absent from mission-scheduler-config.mjs
// (grep, no matches at this head): that module owns validation/cron math, this module
// owns the stored-record projections. No cycle: imports that module one-way.
import { normalizeSchedulerConfig } from '../mission-scheduler-config.mjs';
import { integer } from './run-primitives.mjs';

// Scheduler config/state on the run record (multi-mission scheduler slice):
// additive fields with the same lazy-migration pattern as the followups /
// setups / variants tables — runs opened before this slice simply have no
// schedulerConfig/schedulerState and read back with defaults
// (priority 0, wake {onMessageToDot:true}, empty state). Config is seeded
// at open() time (or later via setSchedulerConfig for legacy runs); state
// is written only by scheduler ticks through updateSchedulerState, inside
// the existing tx, and only when a value actually changes.
/** @typedef {{ onMessageToDot: boolean, cron?: string, onFileChange?: string[] }} SchedulerWake */
/** @typedef {{ priority?: number, wake?: SchedulerWake }} SchedulerConfigInput */
/** @typedef {{ priority: number, wake: SchedulerWake }} SchedulerConfigView */
/** @typedef {{ lastAdvancedAt?: unknown, readySince?: unknown, fileSnapshots?: Record<string, number | null>, lastCronFireMinute?: unknown, lastMessageEventId?: unknown }} SchedulerStateRaw */
/** @typedef {{ lastAdvancedAt: string | null, readySince: string | null, fileSnapshots: Record<string, number | null>, lastCronFireMinute: number | null, lastMessageEventId: string | null }} SchedulerStateView */
/** @typedef {{ schedulerConfig?: SchedulerConfigInput | null, schedulerState?: SchedulerStateRaw | null }} SchedulerRun */
/** @returns {SchedulerStateView} */
export const defaultSchedulerState = () => ({
  lastAdvancedAt: null, readySince: null, fileSnapshots: {},
  lastCronFireMinute: null, lastMessageEventId: null,
});
/**
 * @param {SchedulerRun} run
 * @returns {SchedulerConfigView | null}
 */
export function schedulerConfigOf(run) {
  if (!run.schedulerConfig) return null;
  const { priority, wake } = normalizeSchedulerConfig(run.schedulerConfig);
  return { priority, wake };
}
/**
 * @param {SchedulerRun} run
 * @returns {SchedulerStateView}
 */
export function schedulerStateOf(run) {
  const state = run.schedulerState && typeof run.schedulerState === 'object' && !Array.isArray(run.schedulerState)
    ? run.schedulerState : {};
  return {
    lastAdvancedAt: typeof state.lastAdvancedAt === 'string' ? state.lastAdvancedAt : null,
    readySince: typeof state.readySince === 'string' ? state.readySince : null,
    fileSnapshots: state.fileSnapshots && typeof state.fileSnapshots === 'object'
      && !Array.isArray(state.fileSnapshots) ? { ...state.fileSnapshots } : {},
    lastCronFireMinute: typeof state.lastCronFireMinute === 'number' && integer(state.lastCronFireMinute) ? state.lastCronFireMinute : null,
    lastMessageEventId: typeof state.lastMessageEventId === 'string' ? state.lastMessageEventId : null,
  };
}
