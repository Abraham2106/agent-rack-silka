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

export const SUITES = ['exact', 'rubric'];

/** Validate a case. Returns the case itself or throws with the location. */
export function validateCase(testCase, source = '?') {
  const location = `${source} (${testCase?.id ?? 'no id'})`;
  if (!testCase || typeof testCase !== 'object') throw new Error(`${source}: case is not an object`);
  if (typeof testCase.id !== 'string' || !testCase.id) throw new Error(`${location}: missing id`);
  if (!SUITES.includes(testCase.suite)) throw new Error(`${location}: suite must be exact or rubric`);
  if (typeof testCase.tipo !== 'string' || !testCase.tipo) throw new Error(`${location}: missing tipo`);
  if (!testCase.entrada || typeof testCase.entrada !== 'object') throw new Error(`${location}: missing entrada`);
  if (testCase.suite === 'exact' && (!testCase.esperado || typeof testCase.esperado !== 'object')) {
    throw new Error(`${location}: an exact case needs esperado`);
  }
  if (testCase.suite === 'rubric' && !Array.isArray(testCase.rubrica?.criterios)) {
    throw new Error(`${location}: a rubric case needs rubrica.criterios`);
  }
  return testCase;
}

/** Read all the .jsonl in a directory. duplicates are a mistake. */
export function readAllCases(dir) {
  if (!existsSync(dir)) throw new Error(`no case directory: ${dir}`);
  const cases = [];
  const seenIds = new Set();
  for (const file of readdirSync(dir).filter((f) => f.endsWith('.jsonl')).sort()) {
    const lines = readFileSync(join(dir, file), 'utf8').split(/\r?\n/);
    lines.forEach((line, i) => {
      if (!line.trim()) return;
      let testCase;
      try {
        testCase = JSON.parse(line);
      } catch {
        throw new Error(`${file}: ${i + 1} - JSON not valid`);
      }
      validateCase(testCase, `${file}:${i + 1}`);
      if (seenIds.has(testCase.id)) throw new Error(`${file}:${i + 1}: duplicate id ${testCase.id}`);
      seenIds.add(testCase.id);
      cases.push(testCase);
    });
  }
  return cases;
}

/** Filter per suite and, with smoke, by the subset marked "smoke": true. */
export function loadCases(dir, { suite = 'all', smoke = false } = {}) {
  return readAllCases(dir).filter(
    (c) => (suite === 'all' || c.suite === suite) && (!smoke || c.smoke === true),
  );
}
