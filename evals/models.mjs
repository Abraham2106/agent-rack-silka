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

/**
 * @typedef {{ salida: unknown, uso: import('./lib/opencode.mjs').TokenUsage | null }} ModelResponse
 * @typedef {{ nombre: string, coste: string, responder: (testCase: import('./lib/cases.mjs').EvalCase) => Promise<ModelResponse> }} ModelAdapter
 * @typedef {{ verifyOk: boolean, files?: string[] | null, outOfScope?: string[] | null, diffLines: number, allowNoVerify?: boolean }} RiskEntrada
 */

/**
 * Text of the request that receives a real model for a case.
 * @param {import('./lib/cases.mjs').EvalCase} testCase
 * @returns {string}
 */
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

/** @type {ModelAdapter} */
const fake = {
  nombre: 'fake',
  coste: 'sin dato',
  async responder(testCase) {
    if (testCase.suite === 'exact') {
      if (testCase.tipo !== 'riesgo') {
        throw new Error(`unsupported exact case type for the fake model: ${testCase.tipo}`);
      }
      const { level, requiresHuman, reasons } = assessRisk(/** @type {RiskEntrada} */ (testCase.entrada));
      return { salida: { level, requiresHuman, reasons }, uso: null };
    }
    const e = testCase.entrada ?? {};
    const files = (e.archivos ?? []).join(', ');
    const output = `Cambios en ${files}. Motivo: ${e.motivo ?? 'sin dato'}. Verificación: ${e.verify ?? 'sin dato'}.`;
    return { salida: output, uso: null };
  },
};

/** @type {ModelAdapter} */
const opencode = {
  nombre: DEFAULT_JUDGE_MODEL,
  coste: 'gratis (modelo de OpenCode)',
  async responder(testCase) {
    const r = await runOpenCode(buildCasePrompt(testCase), { modelo: DEFAULT_JUDGE_MODEL });
    // Text comes from `text` events; usage from `step_finish` (null = sin dato, never estimated).
    // The exact fields are only compared if the answer contains valid JSON.
    if (testCase.suite === 'exact') {
      const inicio = r.texto.indexOf('{');
      const fin = r.texto.lastIndexOf('}');
      if (inicio < 0 || fin < inicio) throw new Error('the response contains no JSON');
      return { salida: JSON.parse(r.texto.slice(inicio, fin + 1)), uso: r.uso };
    }
    return { salida: r.texto, uso: r.uso };
  },
};

/** @type {Record<string, ModelAdapter>} */
export const MODELS = { fake, [DEFAULT_JUDGE_MODEL]: opencode };

/**
 * Returns the adapter for an id. Throws if the id does not exist.
 * @param {string} [id]
 * @returns {ModelAdapter}
 */
export function getModel(id = 'fake') {
  const m = MODELS[id];
  if (!m) throw new Error(`unknown model: ${id}. Options: ${Object.keys(MODELS).join(', ')}`);
  return m;
}
