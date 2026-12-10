// Output contract only. Worker eligibility and runtime access are checked at launch.
// The result format is a self-editable prompt surface (§7.5): a recorded
// override (persistent-runs selfEditConfig, gated by the eval suite) may
// replace DEFAULT_RESULT_FORMAT; with no override the bytes are unchanged.
export const DEFAULT_RESULT_FORMAT = 'JSON result: {"summary":"","files":[],"tests":[],"blockers":[]}. Use relative paths. Do not include file contents or secrets. Do not push or merge.';

function formatOf(options) {
  const override = options?.resultFormat;
  return typeof override === 'string' && override ? override : DEFAULT_RESULT_FORMAT;
}

export function taskEnvelope({ task, acceptance }, options = {}) {
  return `Task:\n${task}\n\nAcceptance criterion:\n${acceptance}\n\n${formatOf(options)}`;
}

export function followUpEnvelope(text, options = {}) {
  return `${text}\n\n${formatOf(options)}`;
}
