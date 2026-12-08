// Output contract only. Worker eligibility and runtime access are checked at launch.
const resultFormat = 'JSON result: {"summary":"","files":[],"tests":[],"blockers":[]}. Use relative paths. Do not include file contents or secrets. Do not push or merge.';

export function taskEnvelope({ task, acceptance }) {
  return `Task:\n${task}\n\nAcceptance criterion:\n${acceptance}\n\n${resultFormat}`;
}

export function followUpEnvelope(text) {
  return `${text}\n\n${resultFormat}`;
}
