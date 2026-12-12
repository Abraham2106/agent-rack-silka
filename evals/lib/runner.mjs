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
import { createClaudeJudge, JUDGE_UNAVAILABLE_REASON } from './judge-real.mjs';
import { redactSecrets } from '../../src/silka/redact.mjs';

/**
 * @typedef {import('../graders/rubric.mjs').JudgeFn} JudgeFn
 * @typedef {JudgeFn & { juez?: string, model?: string | null, preflight?: () => Promise<boolean> }} JudgeFnWithProps
 * @typedef {{ sinDato: boolean, tokens_entrada?: number, tokens_salida?: number, usd?: number }} AccumulatedUsage
 * @typedef {{ tokens_entrada: number | string, tokens_salida: number | string, usd: number | string }} FinalizedUsage
 * @typedef {{ exactResult?: { ok?: boolean } | null, judgePassed?: boolean | null }} ComposeVerdictOptions
 * @typedef {{ id: string, ok: boolean, latencyMs: number, tokensEntrada: number | null, tokensSalida: number | null, usd: number | null, diferencias?: import('../graders/exact.mjs').ExactDifference[], score?: number, reason?: string, error?: string, judgeLatencyMs?: number, judgeTokensEntrada?: number | null, judgeTokensSalida?: number | null, judgeUsd?: number | null }} EvalCaseResult
 * @typedef {{ total: number, ok: number, precision: number, bajo_piso: boolean, casos: EvalCaseResult[] }} EvalSuiteResult
 * @typedef {{ fecha: string, modelo: string, juez: string, judgeModel?: string, piso: number, smoke: boolean, suites: Record<string, EvalSuiteResult>, coste: FinalizedUsage, judgeCoste?: FinalizedUsage, resultado: string }} EvaluationReport
 */

const NO_DATA = 'sin dato';

/**
 * Add the usage reported by the provider. If any case reports no usage, the total is "no data" ('sin dato').
 * @param {AccumulatedUsage} acc
 * @param {import('../graders/rubric.mjs').JudgeUsage | null | undefined} usage
 * @returns {AccumulatedUsage}
 */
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
 * @param {ComposeVerdictOptions} [options]
 * @returns {boolean}
 */
export function composeCaseVerdict({ exactResult = null, judgePassed = null } = {}) {
  if (exactResult && exactResult.ok === false) return false;
  if (judgePassed === null || judgePassed === undefined) return exactResult?.ok === true;
  return judgePassed === true && (!exactResult || exactResult.ok === true);
}

/**
 * @param {number} v
 * @returns {number}
 */
const round2 = (v) => Math.round(v * 100) / 100;

/**
 * Per-case judge usage fields: numbers only when the judge reported them, else null.
 * @param {import('../graders/rubric.mjs').JudgeUsage | null | undefined} uso
 * @returns {{ judgeTokensEntrada: number | null, judgeTokensSalida: number | null, judgeUsd: number | null }}
 */
function judgeUsageFields(uso) {
  return {
    judgeTokensEntrada: typeof uso?.tokens_entrada === 'number' ? uso.tokens_entrada : null,
    judgeTokensSalida: typeof uso?.tokens_salida === 'number' ? uso.tokens_salida : null,
    judgeUsd: typeof uso?.usd === 'number' ? uso.usd : null,
  };
}

/**
 * Per-case usage fields: the model's reported numbers, or null when unreported (never estimated).
 * @param {import('../graders/rubric.mjs').JudgeUsage | null | undefined} usage
 * @returns {{ tokensEntrada: number | null, tokensSalida: number | null, usd: number | null }}
 */
function caseUsageFields(usage) {
  return {
    tokensEntrada: typeof usage?.tokens_entrada === 'number' ? usage.tokens_entrada : null,
    tokensSalida: typeof usage?.tokens_salida === 'number' ? usage.tokens_salida : null,
    usd: typeof usage?.usd === 'number' ? usage.usd : null,
  };
}

/**
 * @param {AccumulatedUsage} acc
 * @returns {FinalizedUsage}
 */
function finalizeUsage(acc) {
  if (acc.sinDato || acc.tokens_entrada === undefined) {
    return { tokens_entrada: NO_DATA, tokens_salida: NO_DATA, usd: NO_DATA };
  }
  return { tokens_entrada: acc.tokens_entrada, tokens_salida: /** @type {number} */ (acc.tokens_salida), usd: /** @type {number} */ (acc.usd) };
}

/**
 * @param {object} opciones
 * @param {string} opciones.casosDir   directory with the .jsonl files
 * @param {'exact'|'rubric'|'all'} [opciones.suite='all']
 * @param {boolean} [opciones.smoke=false]  only cases with smoke: true
 * @param {number} [opciones.piso=0.9]      minimum accuracy per suite (0..1, or higher to force failure)
 * @param {import('../models.mjs').ModelAdapter} opciones.modelo           adapter from getModel()
 * @param {'simulado'|'simulated'|'opencode'|'claude'} [opciones.juez='simulado']
 * @param {JudgeFnWithProps | null} [opciones.judgeFn]        injected judge (output, rubric) -> verdict;
 *   overrides the juez selection. Used by evals/run.mjs for --judge claude and by
 *   tests with a fake exec. A judgeFn with a `preflight()` method is checked
 *   before any case runs, so a missing CLI credits zero cases.
 * @param {string} [opciones.judgeModel]       Claude judge model for juez 'claude'
 *   when no judgeFn is injected.
 * @returns {Promise<EvaluationReport>}
 */
export async function runEvaluation({ casosDir: casesDirectory, suite = 'all', smoke = false, piso: threshold = 0.9, modelo: model, juez: judgeModeInput = 'simulado', judgeFn = null, judgeModel = undefined }) {
  const allCases = loadCases(casesDirectory, { suite, smoke });
  if (allCases.length === 0) throw new Error('There are no cases to run with those filters.');
  const judgeMode = judgeModeInput === 'simulated' ? 'simulado' : judgeModeInput;

  /** @type {JudgeFnWithProps} */
  let gradeText;
  /** @type {string} */
  let judgeLabel = judgeMode;
  if (judgeFn) {
    if (typeof judgeFn !== 'function') throw new TypeError('judgeFn must be a function');
    gradeText = judgeFn;
    if (!judgeMode || judgeMode === 'simulado') judgeLabel = judgeFn.juez ?? 'claude';
  } else if (judgeMode === 'opencode') {
    gradeText = judgeWithOpenCode;
  } else if (judgeMode === 'claude') {
    gradeText = createClaudeJudge({ model: judgeModel });
  } else if (judgeMode === 'simulado') {
    gradeText = judge;
  } else {
    throw new Error(`unknown judge: ${judgeMode}. Options: simulado, opencode, claude`);
  }
  // The simulated default keeps its exact historical report shape; real or
  // injected judges additionally record per-case judge latency/usage.
  const recordJudgeDetails = judgeMode !== 'simulado' || Boolean(judgeFn);
  const effectiveJudgeModel = judgeModel ?? gradeText.model ?? undefined;
  // Preflight (e.g. claude CLI present) runs before any case: a failure here
  // rejects the whole evaluation and credits zero cases.
  if (typeof gradeText.preflight === 'function') await gradeText.preflight();

  /** @type {Record<string, EvalSuiteResult>} */
  const suites = {};
  /** @type {AccumulatedUsage} */
  const cost = { sinDato: false };
  /** @type {AccumulatedUsage} */
  const judgeCost = { sinDato: false };
  for (const name of SUITES) {
    const caseList = allCases.filter((c) => c.suite === name);
    if (caseList.length === 0) continue;
    /** @type {EvalCaseResult[]} */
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
          // Deterministic-checks-first: a rubric case may also declare
          // `esperado`; then the exact check must pass too — the judge
          // cannot override its failure (composeCaseVerdict).
          const exactResult = (testCase.esperado && typeof testCase.esperado === 'object')
            ? exact(output, testCase.esperado)
            : null;
          const judgeStartedAt = performance.now();
          /** @type {import('../graders/rubric.mjs').JudgeVerdict | undefined} */
          let r;
          try {
            r = await gradeText(output, testCase.rubrica);
            if (!r || typeof r !== 'object' || typeof r.score !== 'number' || !Number.isFinite(r.score) || !Array.isArray(r.criterios)) {
              throw new Error('judge returned a malformed verdict (numeric score and criterios are required)');
            }
          } catch (error) {
            // Judge failure/timeout/unparsable verdict: a case failure with
            // reason 'judge-unavailable', never a pass or a credited score.
            const ok = composeCaseVerdict({ exactResult, judgePassed: false });
            cases.push({
              id: testCase.id, ok, reason: JUDGE_UNAVAILABLE_REASON,
              error: redactSecrets(String((/** @type {{ message?: unknown } | null | undefined} */ (error))?.message ?? error)).slice(0, 300),
              latencyMs: latencyMs(),
              ...(recordJudgeDetails ? { judgeLatencyMs: round2(performance.now() - judgeStartedAt), ...judgeUsageFields(null) } : {}),
              ...usageFields,
              ...(exactResult && !exactResult.ok ? { diferencias: exactResult.diferencias } : {}),
            });
          }
          if (r) {
            const judgeLatencyMs = round2(performance.now() - judgeStartedAt);
            const judgePassed = meetsThreshold(r, testCase.rubrica);
            const ok = composeCaseVerdict({ exactResult, judgePassed });
            const judgeUso = r.uso ?? r.usage ?? null;
            if (recordJudgeDetails) Object.assign(judgeCost, accumulateUsage(judgeCost, judgeUso));
            cases.push({
              id: testCase.id, ok, score: Number(r.score.toFixed(2)), latencyMs: latencyMs(),
              ...(recordJudgeDetails ? { judgeLatencyMs, ...judgeUsageFields(judgeUso) } : {}),
              ...usageFields,
              ...(exactResult && !exactResult.ok ? { diferencias: exactResult.diferencias } : {}),
            });
          }
        }
      } catch (error) {
        cases.push({ id: testCase.id, ok: false, error: (/** @type {{ message: string }} */ (error)).message, latencyMs: latencyMs(), ...caseUsageFields(null) });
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
    juez: judgeLabel,
    ...(recordJudgeDetails && effectiveJudgeModel ? { judgeModel: effectiveJudgeModel } : {}),
    piso: threshold,
    smoke,
    suites,
    coste: finalizeUsage(cost),
    ...(recordJudgeDetails ? { judgeCoste: finalizeUsage(judgeCost) } : {}),
    resultado: belowThreshold ? 'bajo_piso' : 'ok',
  };
}
