// @ts-check
// Halt view projection (extracted from the run store module, TRIAGE-A3-SPLIT-WAVE3).
// Pure over the run record; the halt/resume methods stay in the store module
// this wave and will move with a halt method-domain factory later.
/** @typedef {{ at?: string | null, by?: string | null, reason?: string | null }} HaltRecord */
/** @typedef {{ id: string, projectId: string, halted?: HaltRecord | null }} HaltableRun */
/** @typedef {{ runId: string, projectSessionId: string, halted: boolean, halt: { at: string | null, by: string | null, reason: string | null } | null }} HaltView */
/**
 * @param {HaltableRun} run
 * @returns {HaltView}
 */
export function haltViewOf(run) {
  return {
    runId: run.id, projectSessionId: run.projectId, halted: Boolean(run.halted),
    halt: run.halted
      ? { at: run.halted.at ?? null, by: run.halted.by ?? null, reason: run.halted.reason ?? null }
      : null,
  };
}
