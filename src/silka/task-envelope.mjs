// Output contract only. Worker eligibility and runtime access are checked at launch.
// The result format is a self-editable prompt surface (§7.5): a recorded
// override (persistent-runs selfEditConfig, gated by the eval suite) may
// replace DEFAULT_RESULT_FORMAT; with no override the bytes are unchanged.
export const DEFAULT_RESULT_FORMAT = 'JSON result: {"summary":"","files":[],"tests":[],"blockers":[]}. Use relative paths. Do not include file contents or secrets. Do not push or merge.';

/**
 * @typedef {{ task: string, acceptance: string }} TaskEnvelopeSpec
 * @typedef {{ resultFormat?: string }} TaskEnvelopeOptions
 */

/**
 * @param {TaskEnvelopeOptions | null | undefined} options
 * @returns {string}
 */
function formatOf(options) {
  const override = options?.resultFormat;
  return typeof override === 'string' && override ? override : DEFAULT_RESULT_FORMAT;
}

/**
 * @param {TaskEnvelopeSpec} spec
 * @param {TaskEnvelopeOptions} [options]
 * @returns {string}
 */
export function taskEnvelope({ task, acceptance }, options = {}) {
  return `Task:\n${task}\n\nAcceptance criterion:\n${acceptance}\n\n${formatOf(options)}`;
}

/**
 * @param {string} text
 * @param {TaskEnvelopeOptions} [options]
 * @returns {string}
 */
export function followUpEnvelope(text, options = {}) {
  return `${text}\n\n${formatOf(options)}`;
}
