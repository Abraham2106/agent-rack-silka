// Evals engine: applies a model to each case, scores and computes accuracy per suite against the floor.
// It writes nothing to disk; evals/run.mjs does that.

import { loadCases, SUITES } from './cases.mjs';
import { exact } from '../graders/exact.mjs';
import { meetsThreshold, judge, judgeWithOpenCode } from '../graders/rubric.mjs';

const NO_DATA = 'sin dato';

/** Add the usage reported by the provider. If any case reports no usage, the total is "no data" ('sin dato'). */
function accumulateUsage(acc, usage) {
  if (acc.sinDato) return acc;
  if (!usage || typeof usage.tokens_entrada !== 'number') return { sinDato: true };
  return {
    sinDato: false,
    tokens_entrada: (acc.tokens_entrada ?? 0) + usage.tokens_entrada,
    tokens_salida: (acc.tokens_salida ?? 0) + (usage.tokens_salida ?? 0),
    usd: (acc.usd ?? 0) + (typeof usage.usd === 'number' ? usage.usd : 0),
  };
}

function finalizeUsage(acc) {
  if (acc.sinDato || acc.tokens_entrada === undefined) {
    return { tokens_entrada: NO_DATA, tokens_salida: NO_DATA, usd: NO_DATA };
  }
  return { tokens_entrada: acc.tokens_entrada, tokens_salida: acc.tokens_salida, usd: acc.usd };
}

/**
 * @param {object} opciones
 * @param {string} opciones.casosDir   directory with the .jsonl files
 * @param {'exact'|'rubric'|'all'} [opciones.suite='all']
 * @param {boolean} [opciones.smoke=false]  only cases with smoke: true
 * @param {number} [opciones.piso=0.9]      minimum accuracy per suite (0..1, or higher to force failure)
 * @param {object} opciones.modelo           adapter from getModel()
 * @param {'simulado'|'opencode'} [opciones.juez='simulado']
 */
export async function runEvaluation({ casosDir: casesDirectory, suite = 'all', smoke = false, piso: threshold = 0.9, modelo: model, juez: judgeMode = 'simulado' }) {
  const allCases = loadCases(casesDirectory, { suite, smoke });
  if (allCases.length === 0) throw new Error('There are no cases to run with those filters.');
  const gradeText = judgeMode === 'opencode' ? judgeWithOpenCode : judge;

  const suites = {};
  const cost = { sinDato: false };
  for (const name of SUITES) {
    const caseList = allCases.filter((c) => c.suite === name);
    if (caseList.length === 0) continue;
    const cases = [];
    for (const testCase of caseList) {
      try {
        const { salida: output, uso: usage } = await model.responder(testCase);
        Object.assign(cost, accumulateUsage(cost, usage));
        if (testCase.suite === 'exact') {
          const g = exact(output, testCase.esperado);
          cases.push({ id: testCase.id, ok: g.ok, ...(g.ok ? {} : { diferencias: g.diferencias }) });
        } else {
          const r = await gradeText(output, testCase.rubrica);
          cases.push({ id: testCase.id, ok: meetsThreshold(r, testCase.rubrica), score: Number(r.score.toFixed(2)) });
        }
      } catch (error) {
        cases.push({ id: testCase.id, ok: false, error: error.message });
      }
    }
    const ok = cases.filter((c) => c.ok).length;
    const precision = Number((ok / cases.length).toFixed(4));
    suites[name] = { total: cases.length, ok, precision, bajo_piso: precision < threshold, casos: cases };
  }

  const belowThreshold = Object.values(suites).some((s) => s.bajo_piso);
  return {
    fecha: new Date().toISOString(),
    modelo: model.nombre,
    juez: judgeMode,
    piso: threshold,
    smoke,
    suites,
    coste: finalizeUsage(cost),
    resultado: belowThreshold ? 'bajo_piso' : 'ok',
  };
}
