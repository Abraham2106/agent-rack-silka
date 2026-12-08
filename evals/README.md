# Silka evals

How they apply and what is in this folder: [`docs/evals.md`](../docs/evals.md).

## Commands

```
npm run evals          # full suite (exact + rubric), fake model, no network or cost
npm run evals:smoke    # only cases marked smoke: true (what blocks a pull request)
node evals/run.mjs --suite exact --threshold 0.95 --json
node evals/batch.mjs --dry-run     # preview the Batch API request without sending it
```

The runner exits `0` if each suite reaches the floor, `1` if any is below it, and `2` on
a usage/configuration error. The report is saved in `evals/reports/` (ignored by git except `.gitkeep`).

## Structure

- `run.mjs`: CLI. `lib/runner.mjs`: engine. `lib/cases.mjs`: case loading and validation.
- `models.mjs`: adapters (`fake` by default; `opencode/hy4-flash-free` optional).
- `graders/exact.mjs`: exact fields with code. `graders/rubric.mjs` - rubric judge (`judge(output, rubric)`).
- `cases/*.jsonl`: cases. `batch.mjs` - sending the suite to the Batch API (requires `ANTHROPIC_API_KEY`).
