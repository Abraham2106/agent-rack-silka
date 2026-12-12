// `silka doctor`: check the Silka environment and say, by point, if okay, what fails and how
// fix it. Just read: no point modifies files, processes or settings (DR-04).
import { defaultChecks, makeContext } from './checks.mjs';
import { point, STATUS, summarize, toJson, toText } from './result.mjs';

/**
 * @typedef {import('./checks.mjs').DoctorCheck} DoctorCheck
 * @typedef {import('./checks.mjs').DoctorContext} DoctorContext
 * @typedef {import('./result.mjs').DoctorPoint} DoctorPoint
 * @typedef {{ json?: boolean, checks?: DoctorCheck[], ctx?: DoctorContext }} DiagnoseOpts
 * @typedef {{ points: DoctorPoint[], exitCode: number, output: string }} Diagnosis
 */

/**
 * One that throws does not bury the diagnosis: it is as if it fails.
 * @param {DoctorCheck[]} checks
 * @param {DoctorContext} ctx
 * @returns {Promise<DoctorPoint[]>}
 */
export async function runChecks(checks, ctx) {
  /** @type {DoctorPoint[]} */
  const points = [];
  for (const check of checks) {
    try {
      const out = await check(ctx);
      points.push(...(Array.isArray(out) ? out : [out]));
    } catch (err) {
      points.push(point({
        id: check.name || 'comprobacion',
        name: check.name || 'Check',
        status: STATUS.FAIL,
        cause: `Check failed: ${err instanceof Error ? err.message : String(err)}`,
        fix: 'Review the error and run silka doctor again',
      }));
    }
  }
  return points;
}

/**
 * Run the diagnosis and return {points, exitCode, output} without printing anything.
 * `ctx` can replace parts (the tests use it); by default, the real environment.
 * @param {DiagnoseOpts} [opts]
 * @returns {Promise<Diagnosis>}
 */
export async function diagnose({ json = false, checks = defaultChecks(), ctx } = {}) {
  const context = ctx ?? await makeContext();
  const points = await runChecks(checks, context);
  return {
    points,
    exitCode: summarize(points).exitCode,
    output: json ? toJson(points) : toText(points),
  };
}

/**
 * `silka doctor [--json]` Subcommand. Returns the exit code (1 if there is any failure).
 * @param {string[]} [args]
 * @returns {Promise<number>}
 */
export async function doctorCommand(args = []) {
  const { output, exitCode } = await diagnose({ json: args.includes('--json') });
  console.log(output);
  return exitCode;
}
