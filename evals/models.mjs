// Model adapters for the evals.
//
// - fake (by default): determinist, without network or cost. For "risk" type cases respond with
//   the actual function of src/silka/tasks/risk.mjs, so the suite works as a regression test
//   For free text returns a fixed template. It does not measure the quality of a LLM.
// - opencode/hy4-flash-free: optional real adapter. Use OpenCode with the free model; if not
//   instalado, falla con error claro. Nunca es obligatorio.

import { runOpenCode } from './lib/opencode.mjs';
import { assessRisk } from '../src/silka/tasks/risk.mjs';
import { DEFAULT_JUDGE_MODEL } from './graders/rubric.mjs';

/** Text of the request that receives a real model for a case. */
export function buildCasePrompt(testCase) {
  if (testCase.suite === 'exact') {
    return [
      'Aplica las reglas de clasificación de riesgo de Silka a la entrada y responde solo con JSON',
      'con los campos "level" (bajo|medio|alto), "requiresHuman" (boolean) y "reasons" (array de strings).',
      `Entrada: ${JSON.stringify(testCase.entrada)}`,
    ].join('\n');
  }
  return [
    'Resume para un revisor humano, en español, los cambios descritos. Incluye los archivos, el motivo',
    'y cómo se verificó.',
    `Entrada: ${JSON.stringify(testCase.entrada)}`,
  ].join('\n');
}

const fake = {
  nombre: 'fake',
  coste: 'sin dato',
  async responder(testCase) {
    if (testCase.suite === 'exact') {
      if (testCase.tipo !== 'riesgo') {
        throw new Error(`tipo exacto no soportado por el modelo fake: ${testCase.tipo}`);
      }
      const { level, requiresHuman, reasons } = assessRisk(testCase.entrada);
      return { salida: { level, requiresHuman, reasons }, uso: null };
    }
    const e = testCase.entrada ?? {};
    const files = (e.archivos ?? []).join(', ');
    const output = `Cambios en ${files}. Motivo: ${e.motivo ?? 'sin dato'}. Verificación: ${e.verify ?? 'sin dato'}.`;
    return { salida: output, uso: null };
  },
};

const opencode = {
  nombre: DEFAULT_JUDGE_MODEL,
  coste: 'gratis (modelo de OpenCode)',
  async responder(testCase) {
    const r = await runOpenCode(buildCasePrompt(testCase), { modelo: DEFAULT_JUDGE_MODEL });
    // The text comes out of events `text`; the use of `step_finish` (null = sin dato, nunca se estima).
    // The exact fields are only compared if the answer contains valid JSON.
    if (testCase.suite === 'exact') {
      const inicio = r.texto.indexOf('{');
      const fin = r.texto.lastIndexOf('}');
      if (inicio < 0 || fin < inicio) throw new Error('la respuesta no contiene JSON');
      return { salida: JSON.parse(r.texto.slice(inicio, fin + 1)), uso: r.uso };
    }
    return { salida: r.texto, uso: r.uso };
  },
};

export const MODELS = { fake, [DEFAULT_JUDGE_MODEL]: opencode };

/** Returns the order id adapter. It makes a mistake if the id does not exist. */
export function getModel(id = 'fake') {
  const m = MODELS[id];
  if (!m) throw new Error(`modelo desconocido: ${id}. Opciones: ${Object.keys(MODELS).join(', ')}`);
  return m;
}
