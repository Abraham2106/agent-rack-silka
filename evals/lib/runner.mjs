// Evals engine: applies a model to each case, scores and computes accuracy per suite against the floor.
// It writes nothing to disk; evals/run.mjs does that.
//
// Deterministic-checks-first rule (MISSION §7.3): when a case declares a
// deterministic exact expectation (`esperado`), a judge pass can never
// override a failed exact check. See composeCaseVerdict below; the runner
// applies it to every case (exact suite: exact only; rubric suite: judge,
// plus exact too when the case declares `esperado`).

import { performance } from 'node:perf_hooks';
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

/**
 * Compose the deterministic exact verdict and the judge verdict for one case.
 * Deterministic-checks-first: a failed exact check fails the case regardless
 * of the judge (`judgePassed: true` + `exactResult.ok: false` => false).
 * With no judge result, the exact result alone decides; with neither, the
 * case fails (no evidence of a pass is never a pass).
 */
export function composeCaseVerdict({ exactResult = null, judgePassed = null } = {}) {
  if (exactResult && exactResult.ok === false) return false;
  if (judgePassed === null || judgePassed === undefined) return exactResult?.ok === true;
  return judgePassed === true && (!exactResult || exactResult.ok === true);
}

const round2 = (v) => Math.round(v * 100) / 100;

/** Per-case usage fields: the model's reported numbers, or null when unreported (never estimated). */
function caseUsageFields(usage) {
  return {
    tokensEntrada: typeof usage?.tokens_entrada === 'number' ? usage.tokens_entrada : null,
    tokensSalida: typeof usage?.tokens_salida === 'number' ? usage.tokens_salida : null,
    usd: typeof usage?.usd === 'number' ? usage.usd : null,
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
      const startedAt = performance.now();
      const latencyMs = () => round2(performance.now() - startedAt);
      try {
        const { salida: output, uso: usage } = await model.responder(testCase);
        Object.assign(cost, accumulateUsage(cost, usage));
        const usageFields = caseUsageFields(usage);
        if (testCase.suite === 'exact') {
          const g = exact(output, testCase.esperado);
          const ok = composeCaseVerdict({ exactResult: g, judgePassed: null });
          cases.push({ id: testCase.id, ok, latencyMs: latencyMs(), ...usageFields, ...(g.ok ? {} : { diferencias: g.diferencias }) });
        } else {
          const r = await gradeText(output, testCase.rubrica);
          const judgePassed = meetsThreshold(r, testCase.rubrica);
          // Deterministic-checks-first: a rubric case may also declare
          // `esperado`; then the exact check must pass too — the judge
          // cannot override its failure (composeCaseVerdict).
          const exactResult = (testCase.esperado && typeof testCase.esperado === 'object')
            ? exact(output, testCase.esperado)
            : null;
          const ok = composeCaseVerdict({ exactResult, judgePassed });
          cases.push({
            id: testCase.id, ok, score: Number(r.score.toFixed(2)), latencyMs: latencyMs(), ...usageFields,
            ...(exactResult && !exactResult.ok ? { diferencias: exactResult.diferencias } : {}),
          });
        }
      } catch (error) {
        cases.push({ id: testCase.id, ok: false, error: error.message, latencyMs: latencyMs(), ...caseUsageFields(null) });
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
