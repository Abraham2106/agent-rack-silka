// Free text caliber with heading. Interface: judge (output, rubric) - > {score, criteria}.
//
// - judge () simulated and determinist judge: each criterion is met if the output contains
//                    one of his "words" (without distinguishing capital letters).
// - juezOpenCode () optional real judge: ask a LLM (OpenCode, free model) to mark each
//                    criterion. It is only used with --juez opencode; if OpenCode is not present, it fails with clear error.
//
// Heading: {minimum?: number (0.. 1, default 1), criteria: [{id, description, words?}}

import { runOpenCode } from '../lib/opencode.mjs';

/**
 * @typedef {{ id: string, descripcion?: string, description?: string, palabras?: unknown[] }} RubricCriterion
 * @typedef {{ minimo?: number, criterios?: RubricCriterion[] }} Rubric
 * @typedef {{ id: string, ok: boolean }} CriterionResult
 * @typedef {{ tokens_entrada?: number, tokens_salida?: number, usd?: number | null }} JudgeUsage
 * @typedef {{ juez: string, score: number, criterios: CriterionResult[], uso?: JudgeUsage | null, usage?: JudgeUsage | null }} JudgeVerdict
 * @typedef {(output: unknown, rubric: Rubric | null | undefined) => Promise<JudgeVerdict>} JudgeFn
 */

export const DEFAULT_JUDGE_MODEL = 'opencode/hy4-flash-free';

/**
 * Simulated judge: determinist, for testing and for default mode.
 * @param {unknown} output
 * @param {Rubric | null | undefined} rubric
 * @returns {JudgeVerdict}
 */
export function judgeWithKeywords(output, rubric) {
  const text = String(output ?? '').toLowerCase();
  const criteria = (rubric?.criterios ?? []).map((c) => ({
    id: c.id,
    ok: (c.palabras ?? []).some((p) => text.includes(String(p).toLowerCase())),
  }));
  const passedCount = criteria.filter((c) => c.ok).length;
  return {
    juez: 'simulado',
    score: criteria.length ? passedCount / criteria.length : 0,
    criterios: criteria,
  };
}

/**
 * Public interface using the runner. By default, the simulated judge.
 * @param {unknown} output
 * @param {Rubric | null | undefined} rubric
 * @returns {Promise<JudgeVerdict>}
 */
export async function judge(output, rubric) {
  return judgeWithKeywords(output, rubric);
}

/**
 * Decide whether a judge's result reaches the minimum of the heading.
 * @param {{ score: number }} result
 * @param {Rubric | null | undefined} rubric
 * @returns {boolean}
 */
export function meetsThreshold(result, rubric) {
  return result.score >= (rubric?.minimo ?? 1);
}

/**
 * Text of the petition to the royal judge. No case data beyond the heading and exit.
 * @param {unknown} output
 * @param {Rubric | null | undefined} rubric
 * @returns {string}
 */
export function buildJudgePrompt(output, rubric) {
  const caseList = (rubric?.criterios ?? []).map((c) => `- ${c.id}: ${c.descripcion}`).join('\n');
  return [
    'Eres un juez estricto. Evalúa la respuesta según cada criterio de la rúbrica.',
    'Criterios:',
    caseList,
    'Respuesta a evaluar (entre <<< y >>>):',
    `<<<${String(output ?? '')}>>>`,
    'Responde solo con JSON de esta forma: {"criterios":[{"id":"<id>","ok":true|false}]}',
  ].join('\n');
}

/**
 * Collect all the texts of a nested JSON object (the output of OpenCode comes as events).
 * @param {unknown} value
 * @param {string[]} [collected]
 * @returns {string[]}
 */
function collectText(value, collected = []) {
  if (typeof value === 'string') collected.push(value);
  else if (Array.isArray(value)) value.forEach((v) => collectText(v, collected));
  else if (value && typeof value === 'object') Object.values(value).forEach((v) => collectText(v, collected));
  return collected;
}

/**
 * It interprets the output of `opencode run --format json`: it seeks the JSON criteria between the texts.
 * He makes a mistake if he doesn't find it; he never makes up a verdict.
 * @param {unknown} stdout
 * @param {Rubric | null | undefined} rubric
 * @returns {JudgeVerdict}
 */
export function parseOpenCodeVerdict(stdout, rubric) {
  const fragments = [];
  for (const line of String(stdout ?? '').split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      collectText(JSON.parse(line), fragments);
    } catch {
      fragments.push(line);
    }
  }
  const verdictPattern = /\{[^{}]*"criterios"[\s\S]*?\]\s*\}/;
  const match = fragments.map((f) => f.match(verdictPattern)).find(Boolean);
  if (!match) throw new Error('the judge did not return a verdict with "criterios"');
  /** @type {{ criterios: CriterionResult[] }} */
  const verdict = JSON.parse(match[0]);
  /** @type {Map<string, boolean>} */
  const byId = new Map(verdict.criterios.map((c) => /** @type {[string, boolean]} */ ([c.id, c.ok === true])));
  const criteria = (rubric?.criterios ?? []).map((c) => ({ id: c.id, ok: byId.get(c.id) === true }));
  const passedCount = criteria.filter((c) => c.ok).length;
  return { juez: DEFAULT_JUDGE_MODEL, score: criteria.length ? passedCount / criteria.length : 0, criterios: criteria };
}

/**
 * Optional real judge with OpenCode. It is not required: if `opencode` is not in the PATH,
 * It makes a clear mistake and the runner marks the case as a mistake (not as a right one).
 * @param {unknown} output
 * @param {Rubric | null | undefined} rubric
 * @returns {Promise<JudgeVerdict>}
 */
export async function judgeWithOpenCode(output, rubric) {
  const r = await runOpenCode(buildJudgePrompt(output, rubric), { modelo: DEFAULT_JUDGE_MODEL });
  return parseOpenCodeVerdict(r.stdout, rubric);
}
