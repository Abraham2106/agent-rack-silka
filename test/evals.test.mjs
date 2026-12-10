// Test of evals: determinists, without network, not dependent on times or system processes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { exact } from '../evals/graders/exact.mjs';
import { judgeWithKeywords, judge, meetsThreshold, parseOpenCodeVerdict } from '../evals/graders/rubric.mjs';
import { loadCases, readAllCases, validateCase } from '../evals/lib/cases.mjs';
import { runEvaluation, composeCaseVerdict } from '../evals/lib/runner.mjs';
import { getModel } from '../evals/models.mjs';
import { parseOpenCodeOutput } from '../evals/lib/opencode.mjs';

const RAIZ = join(dirname(fileURLToPath(import.meta.url)), '..');
const CASOS = join(RAIZ, 'evals', 'cases');
const RUN = join(RAIZ, 'evals', 'run.mjs');
const BATCH = join(RAIZ, 'evals', 'batch.mjs');

function runCli(script, args, env = {}) {
  return spawnSync(process.execPath, [script, ...args], {
    encoding: 'utf8',
    env: { ...process.env, ...env },
    timeout: 60_000,
    windowsHide: true,
  });
}

function createTemporaryDirectory() {
  return mkdtempSync(join(tmpdir(), 'silka-evals-'));
}

test('exact: compare only the fields declared and no matter the order of the keys', () => {
  const ok = exact({ level: 'alto', requiresHuman: true, reasons: ['a', 'b'], extra: 1 }, {
    level: 'alto',
    reasons: ['a', 'b'],
  });
  assert.equal(ok.ok, true);

  const mal = exact({ level: 'bajo', reasons: ['b', 'a'] }, { level: 'alto', reasons: ['a', 'b'] });
  assert.equal(mal.ok, false);
  assert.deepEqual(
    mal.diferencias.map((d) => d.campo),
    ['level', 'reasons'],
  );
});

test('exact: an absent field at the exit does not match an expected field', () => {
  const r = exact({}, { requiresHuman: false });
  assert.equal(r.ok, false);
  assert.equal(r.diferencias[0].obtenido, undefined);
});

test('rubric simulated: scores by criteria with fixed words and approves according to minimum', () => {
  const rubrica = {
    minimo: 0.66,
    criterios: [
      { id: 'a', descripcion: 'x', palabras: ['alfa'] },
      { id: 'b', descripcion: 'y', palabras: ['beta', 'gamma'] },
      { id: 'c', descripcion: 'z', palabras: ['delta'] },
    ],
  };
  const r = judgeWithKeywords('Texto con ALFA y gamma', rubrica);
  assert.deepEqual(r.criterios.map((c) => c.ok), [true, true, false]);
  assert.equal(Number(r.score.toFixed(3)), 0.667);
  assert.equal(meetsThreshold(r, rubrica), true);
  assert.equal(meetsThreshold(r, { ...rubrica, minimo: 0.9 }), false);
});

test('rubric: the judge interface (output, rubric) is determinist and does not use network', async () => {
  const rubrica = { criterios: [{ id: 'a', descripcion: 'x', palabras: ['hola'] }] };
  const r1 = await judge('hola mundo', rubrica);
  const r2 = await judge('hola mundo', rubrica);
  assert.deepEqual(r1, r2);
  assert.equal(r1.score, 1);
});

test('rubric: the verdict of OpenCode is interpreted from JSON events; without verdict it fails', () => {
  const rubrica = { criterios: [{ id: 'a', descripcion: 'x' }, { id: 'b', descripcion: 'y' }] };
  const evento = JSON.stringify({ type: 'text', part: { text: '{"criterios":[{"id":"a","ok":true},{"id":"b","ok":false}]}' } });
  const r = parseOpenCodeVerdict(`${evento}\n`, rubrica);
  assert.equal(r.score, 0.5);
  assert.throws(() => parseOpenCodeVerdict('{"type":"text"}\n', rubrica), /did not return a verdict/);
});

test('cases: the two suites exist, the ids are unique and the smoke subset is own and not empty', () => {
  const todos = readAllCases(CASOS);
  const ids = new Set(todos.map((c) => c.id));
  assert.equal(ids.size, todos.length);
  for (const suite of ['exact', 'rubric']) {
    const del = todos.filter((c) => c.suite === suite);
    const smoke = loadCases(CASOS, { suite, smoke: true });
    assert.ok(del.length >= 5 && del.length <= 10, `${suite} tiene ${del.length} casos`);
    assert.ok(smoke.length > 0 && smoke.length < del.length, `${suite} smoke=${smoke.length}`);
  }
});

test('validateCase rejects malformed cases', () => {
  assert.throws(() => validateCase({ id: 'x', suite: 'exact', tipo: 't', entrada: {} }), /needs esperado/);
  assert.throws(() => validateCase({ id: 'x', suite: 'rubric', tipo: 't', entrada: {} }), /rubrica.criterios/);
  assert.throws(() => validateCase({ id: 'x', suite: 'otra', tipo: 't', entrada: {} }), /suite must be/);
});

test('runner: with the fake model the full suite passes the default floor', async () => {
  const r = await runEvaluation({ casosDir: CASOS, piso: 0.9, modelo: getModel('fake') });
  assert.equal(r.resultado, 'ok');
  assert.equal(r.suites.exact.precision, 1);
  assert.equal(r.suites.rubric.precision, 1);
  assert.equal(r.coste.usd, 'sin dato');
});

test('runner: with an impossible floor, result stays below floor', async () => {
  const r = await runEvaluation({ casosDir: CASOS, piso: 1.01, modelo: getModel('fake') });
  assert.equal(r.resultado, 'bajo_piso');
  assert.equal(r.suites.exact.bajo_piso, true);
});

test('runner: --smoke selects only marked cases', async () => {
  const r = await runEvaluation({ casosDir: CASOS, smoke: true, piso: 0, modelo: getModel('fake') });
  assert.equal(r.suites.exact.total, loadCases(CASOS, { suite: 'exact', smoke: true }).length);
  assert.equal(r.suites.rubric.total, loadCases(CASOS, { suite: 'rubric', smoke: true }).length);
});

test('CLI: exits 1 below the floor and 0 at or above it, and saves the report in the given output directory', () => {
  const salida = createTemporaryDirectory();
  try {
    const bajo = runCli(RUN, ['--piso', '1.01', '--salida', salida]);
    assert.equal(bajo.status, 1, bajo.stdout + bajo.stderr);
    assert.match(bajo.stdout, /BELOW THRESHOLD/);

    const sobre = runCli(RUN, ['--piso', '0.5', '--salida', salida]);
    assert.equal(sobre.status, 0, sobre.stdout + sobre.stderr);
    assert.match(sobre.stdout, /Result: OK \(exit 0\)/);
    assert.match(sobre.stdout, /Report: /);
  } finally {
    rmSync(salida, { recursive: true, force: true });
  }
});

test('CLI: --smoke --json reports only marked cases', () => {
  const salida = createTemporaryDirectory();
  try {
    const r = runCli(RUN, ['--smoke', '--json', '--salida', salida]);
    assert.equal(r.status, 0, r.stderr);
    const report = JSON.parse(r.stdout);
    assert.equal(report.smoke, true);
    assert.equal(report.suites.exact.total, loadCases(CASOS, { suite: 'exact', smoke: true }).length);
  } finally {
    rmSync(salida, { recursive: true, force: true });
  }
});

test('CLI: an unknown option or a non-existing model comes out with 2', () => {
  assert.equal(runCli(RUN, ['--opcion-rara']).status, 2);
  const salida = createTemporaryDirectory();
  try {
    assert.equal(runCli(RUN, ['--modelo', 'no-existe', '--salida', salida]).status, 2);
  } finally {
    rmSync(salida, { recursive: true, force: true });
  }
});

test('batch --dry-run shows one request per case and does not make network', () => {
  // A preload that makes any case fail: if the dry-run called the network, the code would not be 0.
  const noNetwork = `data:text/javascript,globalThis.fetch=()=>{throw new Error("network blocked during test")}`;
  const r = spawnSync(process.execPath, ['--import', noNetwork, BATCH, '--dry-run'], {
    encoding: 'utf8',
    env: { ...process.env, ANTHROPIC_API_KEY: 'clave-de-prueba' },
    timeout: 60_000,
    windowsHide: true,
  });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const lote = JSON.parse(r.stdout.slice(0, r.stdout.lastIndexOf('}') + 1));
  assert.equal(lote.requests.length, readAllCases(CASOS).length);
  assert.equal(lote.requests[0].params.model, 'claude-haiku-5-5');
});

test('batch without ANTHROPIC_API_KEY comes out with 0 and a clear message', () => {
  const env = { ...process.env };
  delete env.ANTHROPIC_API_KEY;
  const r = spawnSync(process.execPath, [BATCH], { encoding: 'utf8', env, timeout: 60_000, windowsHide: true });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Missing ANTHROPIC_API_KEY/);
});

test('parseOpenCodeOutput reads the text and adds the reported usage of OpenCode (fixed data)', () => {
  const salida = [
    JSON.stringify({ type: 'step_start', part: {} }),
    JSON.stringify({ type: 'text', part: { text: 'hola ' } }),
    JSON.stringify({ type: 'text', part: { text: 'mundo' } }),
    JSON.stringify({ type: 'step_finish', part: { tokens: { input: 100, output: 7, reasoning: 3, cache: { read: 50, write: 10 } }, cost: 0 } }),
    JSON.stringify({ type: 'step_finish', part: { tokens: { input: 20, output: 1, cache: { read: 0, write: 0 } }, cost: 0.5 } }),
    'línea que no es JSON',
  ].join('\n');
  const r = parseOpenCodeOutput(salida);
  assert.equal(r.texto, 'hola mundo');
  assert.deepEqual(r.uso, { tokens_entrada: 180, tokens_salida: 11, usd: 0.5 });
});

test('runner: a judge pass cannot override a failed deterministic exact check (composeCaseVerdict)', () => {
  // Deterministic-checks-first: judge-pass + exact-fail => case fails.
  assert.equal(composeCaseVerdict({ exactResult: { ok: false }, judgePassed: true }), false);
  assert.equal(composeCaseVerdict({ exactResult: { ok: true }, judgePassed: true }), true);
  assert.equal(composeCaseVerdict({ exactResult: { ok: true }, judgePassed: false }), false);
  assert.equal(composeCaseVerdict({ exactResult: { ok: false }, judgePassed: null }), false);
  assert.equal(composeCaseVerdict({ exactResult: { ok: true }, judgePassed: null }), true);
  assert.equal(composeCaseVerdict({}), false);
});

test('runner: hybrid rubric case with esperado — judge pass + exact fail => case fails', async () => {
  const dir = createTemporaryDirectory();
  try {
    const base = {
      suite: 'rubric', tipo: 'resumen',
      entrada: { archivos: ['a.txt'], motivo: 'motivo de prueba', verify: 'npm test' },
      rubrica: {
        minimo: 0.8,
        criterios: [
          { id: 'cambios', descripcion: 'Nombra los cambios', palabras: ['Cambios'] },
          { id: 'motivo', descripcion: 'Explica el motivo', palabras: ['Motivo'] },
        ],
      },
    };
    // The fake model output contains both keywords (judge score 1), but the
    // deterministic exact expectation {level:'alto'} fails on a text output.
    const hybrid = { ...base, id: 'hibrido-001', esperado: { level: 'alto' } };
    const control = { ...base, id: 'hibrido-002', esperado: {} };
    writeFileSync(join(dir, 'hybrid.jsonl'), `${JSON.stringify(hybrid)}\n${JSON.stringify(control)}\n`, 'utf8');
    const r = await runEvaluation({ casosDir: dir, modelo: getModel('fake') });
    const byCaseId = Object.fromEntries(r.suites.rubric.casos.map((c) => [c.id, c]));
    assert.equal(byCaseId['hibrido-001'].score, 1);
    assert.equal(byCaseId['hibrido-001'].ok, false);
    assert.equal(byCaseId['hibrido-001'].diferencias[0].campo, 'level');
    assert.equal(byCaseId['hibrido-002'].ok, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runner: per-case latency is measured and tokens stay null when the model reports none', async () => {
  const r = await runEvaluation({ casosDir: CASOS, smoke: true, piso: 0, modelo: getModel('fake') });
  for (const suite of Object.values(r.suites)) {
    for (const c of suite.casos) {
      assert.equal(typeof c.latencyMs, 'number');
      assert.ok(c.latencyMs >= 0);
      assert.equal(c.tokensEntrada, null);
      assert.equal(c.tokensSalida, null);
      assert.equal(c.usd, null);
    }
  }
});

test('parseOpenCodeOutput returns null usage (no data) if the provider does not report tokens', () => {
  const r = parseOpenCodeOutput(JSON.stringify({ type: 'text', part: { text: 'ok' } }));
  assert.equal(r.texto, 'ok');
  assert.equal(r.uso, null);
});
