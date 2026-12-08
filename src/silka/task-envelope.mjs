// Output contract only. Worker eligibility and runtime access are checked at launch.
const resultFormat = 'Resultado JSON: {"summary":"","files":[],"tests":[],"blockers":[]}. Usá rutas relativas; no incluyás contenido de archivos ni secretos. No hagás push ni merge.';

export function taskEnvelope({ task, acceptance }) {
  return `Tarea:\n${task}\n\nCriterio de aceptación:\n${acceptance}\n\n${resultFormat}`;
}

export function followUpEnvelope(text) {
  return `${text}\n\n${resultFormat}`;
}
