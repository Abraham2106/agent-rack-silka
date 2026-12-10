#!/usr/bin/env node
// Silka evaluation CLI. Usage:
//   node evals/run.mjs [--suite exact|rubric|all] [--smoke] [--piso 0.9] [--modelo fake|opencode/hy4-flash-free]
//                      [--juez simulado|opencode|claude] [--judge-model <id>] [--json] [--casos <dir>] [--salida <dir>]
//
// Exit codes: 0 = all suites meet the threshold; 1 = at least one suite falls below it;
// 2 = error of use or configuration (unknown option, malformed case, non-existing model).

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runEvaluation } from './lib/runner.mjs';
import { createClaudeJudge } from './lib/judge-real.mjs';
import { getModel } from './models.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const HELP = `Usage: node evals/run.mjs [options]
  --suite exact|rubric|all   suite to run (default: all)
  --smoke                    run only cases with smoke: true
  --threshold <n>                 minimum accuracy per suite, 0–1 (default: 0.9)
  --model <id>              fake (default) or opencode/hy4-flash-free
  --judge simulated|opencode|claude  free-text judge (default: simulated)
  --judge-model <id>        Claude judge model (claude judge only; default:
                            SILKA_EVAL_JUDGE_MODEL, else the claude CLI default)
  --json                     print the full report as JSON
  --cases <dir>              case directory (default: evals/cases)
  --output <dir>             report directory (default: evals/reports)`;

function parseCliArgs(argv) {
  const o = { suite: 'all', smoke: false, piso: 0.9, modelo: 'fake', juez: 'simulado', judgeModel: undefined, json: false, casos: join(HERE, 'cases'), salida: join(HERE, 'reports') };
  const value = (i, name) => {
    if (argv[i + 1] === undefined || argv[i + 1].startsWith('--')) throw new Error(`${name} requires a value`);
    return argv[i + 1];
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    switch (a) {
      case '--suite': o.suite = value(i++, a); break;
      case '--smoke': o.smoke = true; break;
      case '--threshold': case '--piso': o.piso = Number(value(i++, a)); break;
      case '--model': case '--modelo': o.modelo = value(i++, a); break;
      case '--judge': case '--juez': {
        const judge = value(i++, a);
        o.juez = judge === 'simulated' ? 'simulado' : judge;
        break;
      }
      case '--judge-model': case '--juez-modelo': o.judgeModel = value(i++, a); break;
      case '--json': o.json = true; break;
      case '--cases': case '--casos': o.casos = resolve(value(i++, a)); break;
      case '--output': case '--salida': o.salida = resolve(value(i++, a)); break;
      case '--help': case '-h': o.ayuda = true; break;
      default: throw new Error(`unknown option: ${a}`);
    }
  }
  if (!['exact', 'rubric', 'all'].includes(o.suite)) throw new Error('--suite must be exact, rubric, or all');
  if (!['simulado', 'opencode', 'claude'].includes(o.juez)) throw new Error('--judge must be simulated, opencode, or claude');
  if (!Number.isFinite(o.piso) || o.piso < 0) throw new Error('--threshold must be a number >= 0');
  return o;
}

/** File name with date and time, no characters invalid in Windows. */
function reportFilename(timestamp) {
  return `${timestamp.slice(0, 19).replace(/:/g, '-').replace('T', '_')}.json`;
}

function formatSummary(report) {
  const lines = [`evals · model ${report.modelo} · judge ${report.juez === 'simulado' ? 'simulated' : report.juez} · threshold ${report.piso.toFixed(2)}${report.smoke ? ' · smoke' : ''}`];
  for (const [name, s] of Object.entries(report.suites)) {
    const pct = (s.precision * 100).toFixed(1).padStart(5);
    lines.push(`${name.padEnd(7)} ${s.ok}/${s.total}  ${pct}%  ${s.bajo_piso ? 'BELOW THRESHOLD' : 'OK'}`);
  }
  const failures = Object.entries(report.suites).flatMap(([n, s]) => s.casos.filter((c) => !c.ok).map((c) => `${n}/${c.id}`));
  if (failures.length) lines.push(`Failures: ${failures.join(', ')}`);
  const usageLabel = (value) => value === 'sin dato' ? 'unavailable' : value;
  lines.push(`Usage: input_tokens=${usageLabel(report.coste.tokens_entrada)} output_tokens=${usageLabel(report.coste.tokens_salida)} usd=${usageLabel(report.coste.usd)}`);
  return lines.join('\n');
}

async function main(argv) {
  let o;
  try {
    o = parseCliArgs(argv);
  } catch (error) {
    process.stderr.write(`${error.message}\n${HELP}\n`);
    return 2;
  }
  if (o.ayuda) {
    process.stdout.write(`${HELP}\n`);
    return 0;
  }
  // --judge claude: real LLM judge via the local claude CLI. The model comes
  // from --judge-model or SILKA_EVAL_JUDGE_MODEL (else the CLI default).
  // Credentials are never read or passed here: the CLI handles its own
  // env/config auth, and its preflight runs inside runEvaluation before any
  // case is judged (a missing CLI exits 2 below and credits zero cases).
  let judgeFn;
  let judgeModel;
  if (o.juez === 'claude') {
    judgeModel = (o.judgeModel && o.judgeModel.trim()) || (process.env.SILKA_EVAL_JUDGE_MODEL || '').trim() || undefined;
    judgeFn = createClaudeJudge({ model: judgeModel });
  }
  let report;
  try {
    report = await runEvaluation({
      casosDir: o.casos,
      suite: o.suite,
      smoke: o.smoke,
      piso: o.piso,
      modelo: getModel(o.modelo),
      juez: o.juez,
      judgeFn,
      judgeModel,
    });
  } catch (error) {
    process.stderr.write(`error: ${error.message}\n`);
    return 2;
  }
  mkdirSync(o.salida, { recursive: true });
  const reportPath = join(o.salida, reportFilename(report.fecha));
  writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');

  const exitCode = report.resultado === 'ok' ? 0 : 1;
  if (o.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    process.stdout.write(`${formatSummary(report)}\nReport: ${reportPath}\n`);
    process.stdout.write(`Result: ${report.resultado === 'ok' ? 'OK' : 'BELOW THRESHOLD'} (exit ${exitCode})\n`);
  }
  return exitCode;
}

main(process.argv.slice(2)).then((exitCode) => {
  process.exitCode = exitCode;
});
