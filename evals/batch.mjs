#!/usr/bin/env node
// The complete suite is sent by Anthropic's Message Batches API (POST / v1/messages/batches).
// Thought to run when no one expects the result: it costs less than the so-called synchronous.
//
// Uso:
//   Node evals/batch.mjs --dry-run shows the JSON of the request; it does not make network
//   Node evals/batch.mjs sends the lot if there is ANTHROPIC_API_KEY; if not, it comes out with 0 and a notice
//   opciones: --modelo <id> (por defecto claude-haiku-5-5), --max-tokens <n> (1024), --casos <dir>
//
// Skeleton: just create the lot. Check the status and download results as next step
// (GET / v1/messages/batches / {id} and results_url). No key is asked for or called to the API.

import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadCases } from './lib/cases.mjs';
import { buildCasePrompt } from './models.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const BATCH_URL = 'https://api.anthropic.com/v1/messages/batches';
const API_VERSION = '2023-06-01';

function parseCliArgs(argv) {
  const o = { dryRun: false, modelo: 'claude-haiku-5-5', maxTokens: 1024, casos: join(HERE, 'cases') };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dry-run') o.dryRun = true;
    else if ((a === '--model' || a === '--modelo')) o.modelo = argv[++i];
    else if (a === '--max-tokens') o.maxTokens = Number(argv[++i]);
    else if ((a === '--cases' || a === '--casos')) o.casos = resolve(argv[++i]);
    else if (a === '--help' || a === '-h') o.ayuda = true;
    else throw new Error(`Unknown option: ${a}`);
  }
  if (!o.modelo) throw new Error('--model requires a value');
  if (!Number.isInteger(o.maxTokens) || o.maxTokens < 1) throw new Error('--max-tokens must be a positive integer');
  return o;
}

/** Lot request: one item per case of the complete suite. */
export function buildBatchRequest(cases, { modelo: model, maxTokens }) {
  return {
    requests: cases.map((testCase) => ({
      custom_id: testCase.id,
      params: {
        model: model,
        max_tokens: maxTokens,
        messages: [{ role: 'user', content: buildCasePrompt(testCase) }],
      },
    })),
  };
}

async function submitBatch(batch, apiKey) {
  const r = await fetch(BATCH_URL, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-api-key': apiKey,
      'anthropic-version': API_VERSION,
    },
    body: JSON.stringify(batch),
  });
  const responseBody = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`The API responded ${r.status}: ${responseBody?.error?.message ?? 'no details'}`);
  return responseBody;
}

async function main(argv) {
  let o;
  try {
    o = parseCliArgs(argv);
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    return 2;
  }
  if (o.ayuda) {
    process.stdout.write('Uso: node evals/batch.mjs [--dry-run] [--model id] [--max-tokens n] [--cases dir]\n');
    return 0;
  }
  let cases;
  try {
    cases = loadCases(o.casos);
  } catch (error) {
    process.stderr.write(`error: ${error.message}\n`);
    return 2;
  }
  const batch = buildBatchRequest(cases, o);

  if (o.dryRun) {
    process.stdout.write(`${JSON.stringify(batch, null, 2)}\n`);
    process.stdout.write(`dry-run: ${cases.length} requests; nada\n was not sent`);
    return 0;
  }
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    process.stdout.write('Missing ANTHROPIC_API_KEY: the batch was not sent. Use --dry-run to preview the request.\n');
    return 0;
  }
  try {
    const creado = await submitBatch(batch, apiKey);
    process.stdout.write(`lote creado: ${creado.id} (${creado.processing_status ?? 'desconocido'}), ${cases.length} peticiones\n`);
    return 0;
  } catch (error) {
    process.stderr.write(`error: ${error.message}\n`);
    return 1;
  }
}

main(process.argv.slice(2)).then((exitCode) => {
  process.exitCode = exitCode;
});
