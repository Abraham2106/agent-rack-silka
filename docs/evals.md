# Evals de Silka

This document explains how quality evals are applied in Silka: what we measure, with what cases, how do we use the
they qualify, how they are used as a merge door and which part is implemented today.
[`evals/`](../evals/README.md).

## Benchmark of tokens and quality evals

Son dos cosas distintas y se complementan:

| | Benchmark de tokens | Evals de calidad |
|---|---|---|
| Pregunta | How much does the manager save by delegating with Silka? | Is the output (a classification, a summary) correct? |
| Code | `scripts/benchmark/` | `evals/` |
| Documento | [`docs/benchmarks/README.md`](benchmarks/README.md) | este |
| Coste | Consume cuota real (`--confirmar-gasto`) | By default none (model fake) |
| What is it? | Tokens of the manager and quality of delegated tasks | Accuracy of cases with expected response |

The tokens' benchmark does not double here. A Benchmark task that breaks quality should
then appear as a case of eval, and a saving of tokens never compensates for a precision under the floor.

## Base conceptual

These seven points summarize the ideas of a course on evals that we take as a guide. They are thus applied in Silka:

** (a) Precision floor according to the cost of the error.** Before measuring, it is decided how much accuracy requires the
A risk classification that sends a dangerous change without human review has a floor
High (0.9 or more). A summary that the reviewer reads anyway may have a minor.
* In Silka: * the floor is `--threshold` of the runner (by default 0.9) and is applied per suite.
*Estado:* implementado.

** (b) Cheapest model above the floor, measured by cost per complete task. ** Not chosen
the most capable model, but the cheapest that passes the floor. The cost is measured by complete task, not by call.
* In Silka: * the runner records tokens and cost **if the supplier reports them **; if not, he writes "no data."
The routing of models by task is the proposal [`openspec/changes/model-routing`](../openspec/changes/model-routing).
**Status:** the evaluation runner is implemented. Model and routing comparisons are future work.

** (c) Small set with own data and expected answers. ** About five to ten cases well
The cases come from real rules of the repo, not from invented examples.
*En Silka:* [`evals/cases/risk.jsonl`](../evals/cases/risk.jsonl) (10 casos de `src/silka/tasks/risk.mjs`)
y [`evals/cases/summaries.jsonl`](../evals/cases/summaries.jsonl) (5 cases of change summary).
* Status: * implemented. Summary cases are example entries; they still do not come from actual tasks.

** (d) Exact fields with code, free text with judge and rubrica.** If the answer is a closed field
(risk level, a list of reasons), is compared to code: it is cheap, determinist and does not discuss.
If it is free text, a judge qualifies each criterion of a heading.
*En Silka:* [`evals/graders/exact.mjs`](../evals/graders/exact.mjs) y
[`evals/graders/rubric.mjs`](../evals/graders/rubric.mjs), con la interfaz `judge(output, rubric)`.
The default judge is simulated and determinist (he seeks words from each criterion).
OpenCode (`--judge opencode`, `opencode/hy4-flash-free` model) is optional and never required.
* State: * implemented, with the simulated judge. The royal judge is written, but has not been executed against the network.

** (e) Fix the prompt with failed cases before uploading model.** When a case fails, the
first step is to look at the prompt and the instructions, do not change the model. The report indicates which case failed
and in which field.
* In Silka: * the report lists the errors with its id and, in the exact, the field, the expected value and the obtained value.
* Status: * the report is implemented; the flow of the review of the prompts is a practice, not a code.

** (f) Block a merge if the smoke eval scores babe.** The `smoke: true` subset is short and fast.
If its accuracy is under the floor, the request press cannot be merged.
* In Silka: * `npm run evals:smoke` comes out with 1 under the floor.
[`.github/workflows/evals-smoke.yml`](../.github/workflows/evals-smoke.yml) runs it on every pull request
with fake model: no network, no secrets and no cost.
* State: * the workflow is on the repo; it has not yet been executed on GitHub. The gate of merge
only activated when the repo has it as a mandatory check in the branch configuration.

** (g) Suite complete by the Battle API when no one waits. ** Full evals, with real models,
are sent in lot to the Message Batches API. It is cheaper and the result comes later.
*En Silka:* [`evals/batch.mjs`](../evals/batch.mjs) the request with all the cases. `--dry-run`
shows the JSON without sending it. Without `ANTHROPIC_API_KEY` comes out with 0 and a notice. With the key, create the lot.
* Status: * skeleton. Create the lot has not been tested against the API. Check the status and download
resultados, y volcarlos al informe, queda **after**.

## What is implemented today and what will be implemented next

**Implementado hoy**
- Runner `evals/run.mjs` con suites `exact` y `rubric`, `--smoke`, `--threshold`, `--model`, `--json`.
- Informe en `evals/reports/` (ignorado por git salvo `.gitkeep`).
- `fake` model by default determinist. Its function is to test the runner and rules, not to measure a LLM.
- Judge simulated with heading. Judge real with OpenCode written, not tested with network.
- `riesgo` (risk.mjs) and `resumen` cases (free text).
- `test/evals.test.mjs` tests, which run in `npm test`.
- `batch.mjs` with `--dry-run` and no key notice.
- Workflow de smoke en pull requests.

**It will apply after **
- Cases of the task sheet (exact fields of the generated data sheet) and the actual classification with model.
- Silka-generated change summary, instead of example inputs.
- Casos del revisor de [`review-guardrails`](../openspec/changes/review-guardrails) and the routing of
  [`model-routing`](../openspec/changes/model-routing), once those changes are available.
- Comparison of models by cost per completed task (point b).
- Check and roll out of the batch results of the Battle API (point g).
- Smoke eval with the royal judge as a compulsory check, if the cost justifies it.

## How to add a case

Each line of `evals/cases/*.jsonl` is a case. Example of exact fields:

```json
{"id":"riesgo-011","suite":"exact","tipo":"riesgo","smoke":true,
 "entrada":{"verifyOk":true,"files":["package.json"],"outOfScope":[],"diffLines":5,"allowNoVerify":false},
 "esperado":{"level":"alto","requiresHuman":true,"reasons":["archivos_sensibles"]}}
```

Example of free text with heading:

```json
{"id":"resumen-006","suite":"rubric","tipo":"resumen","entrada":{"archivos":["x.mjs"],"motivo":"...","verify":"npm test"},
 "rubrica":{"minimo":0.8,"criterios":[{"id":"archivos","descripcion":"Nombra los archivos cambiados","palabras":["x.mjs"]}]}}
```

Rules: `id` is unique throughout the folder; `esperado` only lists the fields that matter; fields
A case that requests a `tipo` other than the existing ones fails with a clear message
before adding a risk case, read `src/silka/tasks/risk.mjs` and
check by hand that the expected result is actually fulfilled.

## How to read the report

```
evals · modelo fake · juez simulado · piso 0.90
exact   10/10  100.0%  OK
rubric   5/5  100.0%  OK
coste: tokens_entrada=sin dato tokens_salida=sin dato usd=sin dato
informe: .../evals/reports/2026-11-22_23-43-56.json
resultado: OK (salida 0)
```

- `ok/total` and precision per suite. `BAJO PISO` marks the suite that does not reach the floor.
- `fallos:` lists the cases that failed, such as `exact/riesgo-003`. In the JSON, each case has
  `diferencias` (field, expected, obtained) or `error` if the model did not respond.
- `coste: sin dato` is right when the supplier does not report use. It is never estimated.
- Output codes: `0` on the floor, `1` under the floor, `2` error of use or configuration.

## How to fix the floor

The floor comes out of the question: how much is a mistake. It goes in `--threshold` and, for the push requests,
In the workflow. A high floor with few cases causes a single failure to block. That's why the smoke must be
small and stable, and the complete suite, which decides model changes, must be wider.
`--threshold 1.01` is a shortcut to check that the lock works: it always comes out with 1.

## How it connects to CI and the Battle API

- **CI (blocker smoke): ** `npm run evals:smoke` in each request. It comes out with 1 if it falls under the floor.
  Fake model, no secrets.
- **Batch API (full suite): ** `node evals/batch.mjs` when there is `ANTHROPIC_API_KEY`.
  `--dry-run` is reviewed before sending it. The lot does not block a request pull: its result
  llega cuando termina.

## Limits

- With the fake model, risk cases are synchronized with `risk.mjs` by construction: they prove that
  the rules do not change without notice, not that a LLM applies them well.
- The simulated judge seeks words; he does not understand the text. That is why the royal judge exists, even if it is not proven today.
- Ten cases per suite do not give a statistically solid figure. They serve to detect large regressions.
- A report without `coste` does not allow to compare models by price: until you have data from the supplier, the
  cost comparison is pending.
