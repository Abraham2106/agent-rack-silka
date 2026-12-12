// Load and validate the cases of evals (one JSON per line in evals/cases / * .jsonl).
//
// Format of each case:
//   suite "exact":  { id, suite, tipo, smoke?, entrada, esperado }      esperado = campos exactos
//   suite "rubric": { id, suite, tipo, smoke?, entrada, rubrica }       rubrica = { minimo?, criterios[] }
//   A rubric case may also declare `esperado`: then the deterministic exact
//   check must pass too and a judge pass cannot override its failure
//   (deterministic-checks-first, see lib/runner.mjs composeCaseVerdict).

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

/**
 * @typedef {{ [key: string]: unknown, verifyOk?: boolean, files?: string[], outOfScope?: string[], diffLines?: number, allowNoVerify?: boolean, archivos?: string[], motivo?: string, verify?: string }} EvalEntrada
 * @typedef {{ id: string, suite: string, tipo: string, smoke?: boolean, entrada: EvalEntrada, esperado?: Record<string, unknown>, rubrica?: import('../graders/rubric.mjs').Rubric }} EvalCase
 */

export const SUITES = ['exact', 'rubric'];

/**
 * Validate a case. Returns the case itself or throws with the location.
 * @param {unknown} testCase
 * @param {string} [source]
 * @returns {EvalCase}
 */
export function validateCase(testCase, source = '?') {
  const parsedCase = /** @type {EvalCase} */ (testCase);
  const location = `${source} (${parsedCase?.id ?? 'no id'})`;
  if (!parsedCase || typeof parsedCase !== 'object') throw new Error(`${source}: case is not an object`);
  if (typeof parsedCase.id !== 'string' || !parsedCase.id) throw new Error(`${location}: missing id`);
  if (!SUITES.includes(parsedCase.suite)) throw new Error(`${location}: suite must be exact or rubric`);
  if (typeof parsedCase.tipo !== 'string' || !parsedCase.tipo) throw new Error(`${location}: missing tipo`);
  if (!parsedCase.entrada || typeof parsedCase.entrada !== 'object') throw new Error(`${location}: missing entrada`);
  if (parsedCase.suite === 'exact' && (!parsedCase.esperado || typeof parsedCase.esperado !== 'object')) {
    throw new Error(`${location}: an exact case needs esperado`);
  }
  if (parsedCase.suite === 'rubric' && !Array.isArray(parsedCase.rubrica?.criterios)) {
    throw new Error(`${location}: a rubric case needs rubrica.criterios`);
  }
  return parsedCase;
}

/**
 * Read all the .jsonl in a directory. duplicates are a mistake.
 * @param {string} dir
 * @returns {EvalCase[]}
 */
export function readAllCases(dir) {
  if (!existsSync(dir)) throw new Error(`no case directory: ${dir}`);
  /** @type {EvalCase[]} */
  const cases = [];
  /** @type {Set<string>} */
  const seenIds = new Set();
  for (const file of readdirSync(dir).filter((f) => f.endsWith('.jsonl')).sort()) {
    const lines = readFileSync(join(dir, file), 'utf8').split(/\r?\n/);
    lines.forEach((line, i) => {
      if (!line.trim()) return;
      /** @type {unknown} */
      let testCase;
      try {
        testCase = JSON.parse(line);
      } catch {
        throw new Error(`${file}: ${i + 1} - JSON not valid`);
      }
      const validatedCase = validateCase(testCase, `${file}:${i + 1}`);
      if (seenIds.has(validatedCase.id)) throw new Error(`${file}:${i + 1}: duplicate id ${validatedCase.id}`);
      seenIds.add(validatedCase.id);
      cases.push(validatedCase);
    });
  }
  return cases;
}

/**
 * Filter per suite and, with smoke, by the subset marked "smoke": true.
 * @param {string} dir
 * @param {{ suite?: string, smoke?: boolean }} [options]
 * @returns {EvalCase[]}
 */
export function loadCases(dir, { suite = 'all', smoke = false } = {}) {
  return readAllCases(dir).filter(
    (c) => (suite === 'all' || c.suite === suite) && (!smoke || c.smoke === true),
  );
}
