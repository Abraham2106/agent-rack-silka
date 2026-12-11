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
export const defaultSchedulerState = () => ({
  lastAdvancedAt: null, readySince: null, fileSnapshots: {},
  lastCronFireMinute: null, lastMessageEventId: null,
});
export function schedulerConfigOf(run) {
  if (!run.schedulerConfig) return null;
  const { priority, wake } = normalizeSchedulerConfig(run.schedulerConfig);
  return { priority, wake };
}
export function schedulerStateOf(run) {
  const state = run.schedulerState && typeof run.schedulerState === 'object' && !Array.isArray(run.schedulerState)
    ? run.schedulerState : {};
  return {
    lastAdvancedAt: typeof state.lastAdvancedAt === 'string' ? state.lastAdvancedAt : null,
    readySince: typeof state.readySince === 'string' ? state.readySince : null,
    fileSnapshots: state.fileSnapshots && typeof state.fileSnapshots === 'object'
      && !Array.isArray(state.fileSnapshots) ? { ...state.fileSnapshots } : {},
    lastCronFireMinute: integer(state.lastCronFireMinute) ? state.lastCronFireMinute : null,
    lastMessageEventId: typeof state.lastMessageEventId === 'string' ? state.lastMessageEventId : null,
  };
}
