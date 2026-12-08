# Evals de Silka

How they apply and what is in this folder: [`docs/evals.md`](../docs/evals.md).

## Commands

```
npm run evals          # suite completa (exact + rubric), modelo fake, sin red ni coste
npm run evals:smoke    # solo los casos marcados smoke: true (es lo que bloquea un pull request)
node evals/run.mjs --suite exact --threshold 0.95 --json
node evals/batch.mjs --dry-run     # preview the Batch API request without sending it
```

El runner sale con `0` if each suite gets to the floor, with `1` if any of them are under the floor and with `2` si hay
an error of use. The report is saved in `evals/reports/` (ignored by git except `.gitkeep`).

## Estructura

- `run.mjs`: CLI. `lib/runner.mjs`: motor. `lib/cases.mjs`: case loading and validation.
- `models.mjs`: adaptadores (`fake` por defecto; `opencode/hy4-flash-free` opcional).
- `graders/exact.mjs`: exact fields with code. `graders/rubric.mjs` - judge with heading (`judge(output, rubric)`).
- `cases/*.jsonl`: cases. `batch.mjs` - sending the suite to the Battle API (requires `ANTHROPIC_API_KEY`).
